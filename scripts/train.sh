#!/bin/bash
# Train a standard LoRA for Krull on the Grow training set and turn it into a
# Halogen (.hgn) model for AMD Strix Halo (gfx1151). Separate on-demand tool,
# not part of the running stack: compose profile `train` (services train,
# train-gpu), run with `docker compose run --rm` as the repo owner. The BF16
# base and the .hgn step come from ./krull heretic, which this calls.
#
# Usage: ./krull train <command> [options]
#
#   prepare --name NAME [--source SRC] [--no-heretic] [--yes]
#       Make sure a BF16 base exists for run NAME and build the image. By
#       default the base is SRC with yanauto's Heretic edit applied
#       (./krull heretic apply), so the trained model keeps the active
#       model's behaviour; --no-heretic trains on the plain download
#       (./krull heretic download). A base is shared by every run that uses
#       the same SRC. Downloads about 72 GB the first time.
#   run --name NAME [--method sft|dpo] [--epochs N] [--rank N] [--alpha N]
#       [--lr X] [--max-len N] [--batch N] [--grad-accum N] [--save-steps N]
#       [--beta X] [--experts] [--min-examples N] [--yes]
#       LoRA on the GPU with the engine unloaded, one of two ways:
#         sft (default): TRL SFTTrainer on data/grow/training/approved.jsonl,
#           the approved examples (at least 50).
#         dpo: TRL DPOTrainer on data/grow/training/preferences.jsonl, the
#           approved preference pairs (at least 100); the reference is the
#           base with the adapter disabled. --beta (default 0.1) is DPO's.
#       The file is copied into data/train/runs/NAME/data/ on the first
#       start; checkpoints go there too, and the same command resumes from
#       the newest one with the first start's settings and method. Krull
#       Home's Training runs panel starts the same step with its Start button.
#   merge --name NAME [--yes]
#       Fold the adapter into the BF16 base (PEFT merge_and_unload, CPU,
#       about 70 GB of memory) -> data/train/work/NAME-merged/.
#   quant --name NAME [--text FILE ...] [--yes]
#       ./krull heretic quant on the merged model -> data/models/NAME/
#       (krull-model.json source "train" with the recipe). Calibration text
#       defaults to the run's own examples (or pairs). Strix Halo only, ~1.5 h.
#   build
#       Build the krull-train image (prepare does this too).
#   status
#       Bases, runs, merged models and free disk.
#   clean NAME [--yes]
#       Delete NAME's run folder, merged model and quant copy after asking.
#       Never data/models/ and never a base (./krull heretic clean does those).
#
# NAME: letters, digits, . _ - ; it is also the finished model's folder name
# under data/models/, which must not exist yet.
# SRC: thinkingcap (default; what the active halogen-models-thinkingcap-
# qwen4-heretic pack was made from), qwen4, org/name[@revision], or a BF16
# folder inside data/heretic/ (used as it is).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd -P)"
TRAIN_DIR="$PROJECT_DIR/data/train"
RUNS="$TRAIN_DIR/runs"
TWORK="$TRAIN_DIR/work"
HERETIC_DIR="$PROJECT_DIR/data/heretic"
HWORK="$HERETIC_DIR/work"
MODELS="$PROJECT_DIR/data/models"
GROW_APPROVED="$PROJECT_DIR/data/grow/training/approved.jsonl"
GROW_PREFERENCES="$PROJECT_DIR/data/grow/training/preferences.jsonl"
ENV_FILE="${KRULL_ENV_FILE:-$PROJECT_DIR/.env}"
HERETIC="$SCRIPT_DIR/heretic.sh"
# shellcheck source=lib/krull-backend.sh
source "$SCRIPT_DIR/lib/krull-backend.sh"
IMAGE=krull-train:peft0.22-trl1.19
TRAINER=/opt/krull-train/krull_train.py
# Below this many approved examples a LoRA mostly learns noise (and the page
# keeps Start disabled); --min-examples lowers it for a test run.
MIN_EXAMPLES=50
# A preference pair teaches only the difference between two answers, and
# with few of them DPO latches onto whatever happens to separate them
# (length, a phrase). Same page rule: krull-home/server/lib/train.ts.
MIN_PREFERENCES=100
GB_RUN=5       # checkpoints (adapter + optimizer state, two kept)
GB_MERGED=72   # merged BF16 copy

die() { echo "ERROR: $*" >&2; exit 1; }
usage() { sed -n '2,49p' "$0" | sed 's/^# \{0,1\}//'; }

ASSUME_YES=0
confirm() {
    [ "$ASSUME_YES" = 1 ] && return 0
    [ -t 0 ] || die "$1 (no terminal to ask on; re-run with --yes)"
    local a
    read -r -p "$1 [y/N] " a
    [[ "$a" =~ ^[Yy] ]]
}

# no_links, gpu_groups, refuse_if_engine_running, power_guard: as in heretic.sh.
# shellcheck source=lib/krull-tools.sh
source "$SCRIPT_DIR/lib/krull-tools.sh"

OWNER_UID="$(stat -c %u "$PROJECT_DIR")"
OWNER_GID="$(stat -c %g "$PROJECT_DIR")"
check_owner() {
    [ "$(id -u)" != 0 ] || die "run ./krull train as the repo owner, not root"
    [ "$OWNER_UID" != 0 ] && [ "$OWNER_GID" != 0 ] || die "$PROJECT_DIR is owned by root; nothing here runs as root"
    [ "$(id -u)" = "$OWNER_UID" ] || die "run ./krull train as the owner of $PROJECT_DIR (uid $OWNER_UID)"
    local d
    for d in "$RUNS" "$TWORK"; do no_links "$TRAIN_DIR" "$d" path; mkdir -p "$d"; done
    no_links "$HERETIC_DIR" "$HWORK" path; mkdir -p "$HWORK"
}

compose() { docker compose --project-directory "$PROJECT_DIR" -f "$PROJECT_DIR/docker-compose.yml" --profile train "$@"; }
# run_tool SERVICE [docker compose run options] -- CMD...
run_tool() {
    local svc="$1"; shift
    local opts=()
    while [ $# -gt 0 ] && [ "$1" != -- ]; do opts+=("$1"); shift; done
    shift
    # Every bind source checked as a path right before the run (Docker
    # follows a symlink there on the host).
    no_links "$TRAIN_DIR" "$RUNS" path
    no_links "$TRAIN_DIR" "$TWORK" path
    no_links "$HERETIC_DIR" "$HWORK" path
    compose run --rm --label "krull.guard=$$" --user "$OWNER_UID:$OWNER_GID" "${opts[@]}" "$svc" "$@"
}

ensure_image() {
    docker image inspect "$IMAGE" >/dev/null 2>&1 && return 0
    echo "[+] Building $IMAGE (once; the ROCm PyTorch base is a download of several GB, shared with krull-heretic)..."
    compose build train
}

check_name() {
    [[ "${1:-}" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$ ]] || die "--name must be letters, digits, . _ - (up to 64), not starting with ."
}
check_new_model() {
    [ ! -e "$MODELS/$1" ] || die "data/models/$1 already exists; pick another --name (nothing there is ever replaced)"
}

# One training container at a time, from here or from Krull Home's Start.
refuse_if_training() {
    local up="" f
    for f in label=com.docker.compose.service=train-gpu label=com.docker.compose.service=train label=krull.train; do
        up="$up$(docker ps --format '{{.Names}} ' --filter "$f" 2>/dev/null)"
    done
    [ -z "$up" ] || die "a training container is already running ($up); wait for it or cancel it on the Autopoiesis page"
}

free_gb() { df -BG --output=avail "$1" | tail -1 | tr -dc 0-9; }
disk_question() {  # disk_question NEED_GB WHAT
    local free; free="$(free_gb "$TRAIN_DIR")"
    echo "    Disk: about $1 GB more under data/ ($2); ${free} GB free there."
    [ "$free" -ge "$1" ] || echo "    WARNING: that is not enough; the step would stop part-way."
    confirm "Continue?" || die "stopped; nothing was changed"
}

# read_field FILE KEY: one top-level string value of a JSON file, never through a link.
read_field() {
    python3 -I -c '
import json, os, sys
try:
    fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd) as f: v = json.load(f).get(sys.argv[2], "")
except (OSError, ValueError): v = ""
print(v if isinstance(v, str) else json.dumps(v))
' "$1" "$2"
}

# write_json FILE PYEXPR ARGS...: write the JSON value PYEXPR (argv in a) to
# FILE, replacing a plain file, refusing a link.
write_json() {
    local file="$1" expr="$2"; shift 2
    python3 -I -c '
import json, os, stat, sys, datetime
out, expr, a = sys.argv[1], sys.argv[2], sys.argv[3:]
now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
def load(p):
    try:
        fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd) as f: return json.load(f)
    except (OSError, ValueError): return None
v = eval(expr)
try:
    st = os.lstat(out)
    if not stat.S_ISREG(st.st_mode): sys.exit("refusing: " + out + " is a symlink or not a plain file")
    os.unlink(out)
except FileNotFoundError: pass
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
with os.fdopen(fd, "w") as f: json.dump(v, f, indent=2); f.write("\n")
' "$file" "$expr" "$@"
}

# base_of NAME: sets BASE_REL (inside data/heretic/work) from runs/NAME/base.json.
base_of() {
    local f="$RUNS/$1/base.json"
    no_links "$RUNS" "$f" path
    [ -f "$f" ] || die "run $1 has no base yet; first: ./krull train prepare --name $1"
    BASE_REL="$(read_field "$f" base)"
    [[ "$BASE_REL" =~ ^[A-Za-z0-9_.@/-]+$ && "$BASE_REL" != *..* ]] || die "$f names no usable base"
    no_links "$HWORK" "$HWORK/$BASE_REL" path
    [ -f "$HWORK/$BASE_REL/config.json" ] && ls "$HWORK/$BASE_REL"/*.safetensors >/dev/null 2>&1 \
        || die "the base data/heretic/work/$BASE_REL is missing or incomplete; run ./krull train prepare --name $1 again"
}

cmd_build() { check_owner; ensure_image; }

cmd_prepare() {
    local name="" src="thinkingcap" heretic=1 yes=()
    while [ $# -gt 0 ]; do
        case "$1" in
            --name) name="${2:-}"; shift 2 ;;
            --source) src="${2:-}"; shift 2 ;;
            --no-heretic) heretic=0; shift ;;
            --yes) ASSUME_YES=1; yes=(--yes); shift ;;
            *) die "unknown option for prepare: $1" ;;
        esac
    done
    check_name "$name"; check_new_model "$name"; check_owner
    local rel=""
    if [ -d "$src" ]; then
        local real; real="$(cd "$src" && pwd -P)"
        case "$real/" in "$(cd "$HWORK" && pwd -P)"/*) ;; *) die "a local base must be a BF16 folder inside data/heretic/work/" ;; esac
        rel="${real#"$(cd "$HWORK" && pwd -P)"/}"
        heretic=0
        echo "[=] Base: data/heretic/work/$rel, used as it is"
    elif [ "$heretic" = 1 ]; then
        # One Heretic base per source, shared by runs: train-base-<source>-heretic.
        local slug
        slug="$(printf '%s' "${src%@*}" | tr 'A-Z/' 'a-z-' | tr -cd 'a-z0-9._-' | cut -c1-40)"
        [ "$src" = "${src%@*}" ] || slug="$slug-$(printf '%s' "${src#*@}" | tr -cd 'A-Za-z0-9' | cut -c1-12)"
        local bname="train-base-$slug-heretic"
        rel="$bname-bf16"
        if [ -f "$HWORK/$rel/config.json" ]; then
            echo "[=] Base data/heretic/work/$rel is already there"
        else
            echo "[=] Base: $src with yanauto's Heretic edit, as the active model has it -> data/heretic/work/$rel"
            "$HERETIC" apply --source "$src" --name "$bname" "${yes[@]}"
        fi
    else
        local dir; dir="$("$HERETIC" source-dir --source "$src")"
        "$HERETIC" download --source "$src" "${yes[@]}"
        rel="${dir#"$HWORK"/}"
        echo "[=] Base: the plain download, data/heretic/work/$rel (no Heretic edit)"
    fi
    no_links "$RUNS" "$RUNS/$name" path
    mkdir -p "$RUNS/$name"
    no_links "$RUNS" "$RUNS/$name/base.json" path
    write_json "$RUNS/$name/base.json" '{"base": a[0], "source": a[1], "heretic": a[2] == "1", "preparedAt": now}' "$rel" "$src" "$heretic"
    ensure_image
    echo "[+] Run $name is prepared (base data/heretic/work/$rel)."
    echo "    Next: stop the engine, then Start on the Autopoiesis page, or ./krull train run --name $name"
}

cmd_run() {
    local name="" min="" method=sft args=() given=0
    while [ $# -gt 0 ]; do
        case "$1" in
            --name) name="${2:-}"; shift 2 ;;
            --method) [[ "${2:-}" =~ ^(sft|dpo)$ ]] || die "--method is sft (examples) or dpo (preference pairs)"; method="$2"; given=1; shift 2 ;;
            --epochs|--rank|--alpha|--lr|--max-len|--batch|--grad-accum|--save-steps|--beta)
                [[ "${2:-}" =~ ^[0-9]+([.][0-9]+)?([eE]-?[0-9]+)?$ ]] || die "$1 needs a number"
                args+=("$1" "$2"); given=1; shift 2 ;;
            --experts) args+=(--experts); given=1; shift ;;
            --min-examples) [[ "${2:-}" =~ ^[1-9][0-9]*$ ]] || die "--min-examples needs a whole number"; min="$2"; shift 2 ;;
            --yes) ASSUME_YES=1; shift ;;
            *) die "unknown option for run: $1" ;;
        esac
    done
    check_name "$name"; check_new_model "$name"
    [ -e /dev/kfd ] || die "the LoRA run needs the AMD GPU (/dev/kfd)"
    refuse_if_engine_running "the LoRA run"
    refuse_if_training
    check_owner
    base_of "$name"
    local run="$RUNS/$name" copy
    no_links "$RUNS" "$run"
    if [ -f "$run/data/approved.jsonl" ] || [ -f "$run/data/preferences.jsonl" ]; then
        # A resumed run keeps its first start's settings and method (command.json).
        if [ -f "$run/command.json" ]; then
            [ "$given" = 0 ] || echo "    A resumed run keeps its first start's settings; the options given now are ignored."
            mapfile -t args < <(python3 -I -c 'import json,sys; [print(x) for x in json.load(open(sys.argv[1]))["args"]]' "$run/command.json")
            method=sft
            local i
            for ((i = 0; i + 1 < ${#args[@]}; i++)); do [ "${args[$i]}" = --method ] && method="${args[$((i + 1))]}"; done
        elif [ -f "$run/data/preferences.jsonl" ]; then
            method=dpo
        else
            method=sft
        fi
        if [ "$method" = dpo ]; then copy="$run/data/preferences.jsonl"; else copy="$run/data/approved.jsonl"; fi
        [ -f "$copy" ] || die "run $name started as $method but has no data/$(basename "$copy"); start a new run instead"
        echo "[=] Resuming run $name ($method) with its own copy ($(grep -c . "$copy") $([ "$method" = dpo ] && echo pairs || echo examples))"
    else
        local src what
        if [ "$method" = dpo ]; then
            src="$GROW_PREFERENCES" copy="$run/data/preferences.jsonl" what="approved preference pairs"
            min="${min:-$MIN_PREFERENCES}"
        else
            src="$GROW_APPROVED" copy="$run/data/approved.jsonl" what="approved examples"
            min="${min:-$MIN_EXAMPLES}"
        fi
        # The Grow repo is the repo owner's; still, never through a link.
        no_links "$PROJECT_DIR/data" "$src" path
        [ -f "$src" ] || die "data/grow/training/$(basename "$src") does not exist; approve $what on the Autopoiesis page first"
        local n; n="$(grep -c . "$src" || true)"
        if [ "$n" -lt "$min" ]; then
            die "only $n $what (at least $min wanted; a LoRA on fewer mostly learns noise). Approve more, or pass --min-examples N for a test run"
        fi
        mkdir -p "$run/data"
        cp --remove-destination -- "$src" "$copy"
        [ "$method" = sft ] || args=(--method "$method" "${args[@]}")
        write_json "$run/command.json" '{"args": a, "startedBy": "./krull train run", "at": now}' "${args[@]}"
        echo "[=] Run $name ($method): $n $what copied into data/train/runs/$name/data/"
    fi
    echo "    Base data/heretic/work/$BASE_REL (BF16, about 70 GB loaded into GPU memory). Hours, not minutes."
    echo "    Progress: data/train/runs/$name/progress.json, also shown on the Autopoiesis page."
    disk_question "$GB_RUN" "checkpoints"
    ensure_image
    gpu_groups
    run_tool train-gpu -- python -c 'import torch, sys; ok = torch.cuda.is_available(); print("torch", torch.__version__, "HIP", torch.version.hip, "GPU:", torch.cuda.get_device_name(0) if ok else "none visible"); sys.exit(0 if ok else 1)' \
        || die "PyTorch in krull-train sees no GPU; check /dev/kfd, the video/render group ids (KRULL_VIDEO_GID, KRULL_RENDER_GID) and the ROCm driver"
    power_guard
    run_tool train-gpu -- python -I "$TRAINER" train --run "/runs/$name" --base "/bases/$BASE_REL" "${args[@]}"
    [ -f "$run/adapter/adapter_config.json" ] || die "the run ended without an adapter; run the same command to resume"
    echo "[+] Adapter: data/train/runs/$name/adapter"
    echo "    Next: ./krull train merge --name $name, then ./krull train quant --name $name"
}

cmd_merge() {
    local name=""
    while [ $# -gt 0 ]; do
        case "$1" in
            --name) name="${2:-}"; shift 2 ;;
            --yes) ASSUME_YES=1; shift ;;
            *) die "unknown option for merge: $1" ;;
        esac
    done
    check_name "$name"; check_owner; base_of "$name"
    no_links "$RUNS" "$RUNS/$name/adapter"
    [ -f "$RUNS/$name/adapter/adapter_config.json" ] || die "run $name has no adapter yet; ./krull train run --name $name"
    no_links "$TWORK" "$TWORK/$name-merged" path
    [ ! -e "$TWORK/$name-merged" ] || die "data/train/work/$name-merged already exists; ./krull train clean $name first"
    # The whole BF16 model is loaded into memory, which the engine also holds.
    refuse_if_engine_running "the merge (about 70 GB of memory)"
    refuse_if_training
    disk_question "$GB_MERGED" "merged BF16 copy"
    ensure_image
    power_guard
    run_tool train -- python -I "$TRAINER" merge --base "/bases/$BASE_REL" --adapter "/runs/$name/adapter" --out "/work/$name-merged"
    [ -f "$TWORK/$name-merged/config.json" ] || die "the merge ended without data/train/work/$name-merged"
    echo "[+] Merged BF16 model: data/train/work/$name-merged"
    echo "    Next (on the Strix Halo machine): ./krull train quant --name $name"
}

cmd_quant() {
    local name="" texts=() yes=()
    while [ $# -gt 0 ]; do
        case "$1" in
            --name) name="${2:-}"; shift 2 ;;
            --text) texts+=("${2:-}"); shift 2 ;;
            --yes) ASSUME_YES=1; yes=(--yes); shift ;;
            *) die "unknown option for quant: $1" ;;
        esac
    done
    check_name "$name"; check_new_model "$name"; check_owner; base_of "$name"
    local merged="$TWORK/$name-merged" dest="$HWORK/$name-bf16"
    no_links "$TWORK" "$merged"
    [ -f "$merged/config.json" ] || die "data/train/work/$name-merged is missing; ./krull train merge --name $name first"
    # ./krull heretic quant reads data/heretic/work/NAME-bf16: a hard-linked
    # copy of the merged folder (same disk, no extra space), with the recipe
    # it copies into krull-model.json.
    no_links "$HWORK" "$dest" path
    if [ -e "$dest" ]; then
        [ "$(read_field "$dest/krull-heretic.json" method)" = lora ] \
            || die "data/heretic/work/$name-bf16 exists and is not this run's; pick another --name"
        echo "[=] data/heretic/work/$name-bf16 is there from an earlier quant; reusing it"
    else
        cp -alP -- "$merged" "$dest.partial"
        no_links "$HWORK" "$dest.partial"
        local baseprov="$HWORK/$BASE_REL/krull-heretic.json"
        no_links "$HWORK" "$baseprov" path
        write_json "$dest.partial/krull-heretic.json" '{"method": "lora", "madeAt": now,
 "train": {"name": a[0], "base": "data/heretic/work/" + a[1], "baseRecipe": load(a[2]),
           "prepared": load(a[3]), "run": load(a[4]), "command": load(a[5])}}' \
            "$name" "$BASE_REL" "$baseprov" "$RUNS/$name/base.json" "$RUNS/$name/run.json" "$RUNS/$name/command.json"
        mv -- "$dest.partial" "$dest"
    fi
    if [ ${#texts[@]} -eq 0 ]; then
        # The run's own examples as calibration text: only their messages,
        # one {"messages": [...]} per line. A DPO run's are its pairs'
        # prompts with the chosen answer.
        local calib="$TWORK/$name-calibration.jsonl" data="$RUNS/$name/data/approved.jsonl"
        [ -f "$data" ] || data="$RUNS/$name/data/preferences.jsonl"
        no_links "$TWORK" "$calib" path
        no_links "$RUNS" "$data" path
        python3 -I -c '
import json, sys
src, out = sys.argv[1:3]
n = 0
with open(out, "w") as o:
    for line in open(src, encoding="utf-8"):
        try: ex = json.loads(line)
        except ValueError: continue
        m = ex.get("messages")
        if not m and isinstance(ex.get("prompt"), list) and isinstance(ex.get("chosen"), str):
            m = ex["prompt"] + [{"role": "assistant", "content": ex["chosen"]}]
        if isinstance(m, list) and m:
            o.write(json.dumps({"messages": m}, ensure_ascii=False) + "\n"); n += 1
print(n)
' "$data" "$calib" >/dev/null
        texts=("$calib")
        echo "[=] Calibration text: the run's own examples or pairs (data/train/work/$name-calibration.jsonl)."
        echo "    That is likely far less than the 262,144 tokens the published file used; pass --text FILE for more."
    fi
    local targs=() f
    for f in "${texts[@]}"; do targs+=(--text "$f"); done
    "$HERETIC" quant --name "$name" "${targs[@]}" "${yes[@]}"
}

cmd_status() {
    [ -d "$TRAIN_DIR" ] || { echo "data/train: not created yet (./krull train prepare creates it)"; return 0; }
    echo "data/train: $(free_gb "$TRAIN_DIR") GB free"
    if docker image inspect "$IMAGE" >/dev/null 2>&1; then echo "  image $IMAGE: built"; else echo "  image $IMAGE: not built (./krull train build)"; fi
    local d
    for d in "$RUNS"/*/; do
        [ -d "$d" ] || continue
        local n; n="$(basename "$d")"
        local phase="" status=""
        [ -f "$d/progress.json" ] && phase="$(read_field "$d/progress.json" phase)"
        [ -f "$d/run.json" ] && status="$(read_field "$d/run.json" status)"
        echo "  run $n: base $( [ -f "$d/base.json" ] && read_field "$d/base.json" base || echo '(not prepared)'), ${status:-not started}${phase:+ (last phase: $phase)}, $(du -sh "$d" | cut -f1)"
    done
    for d in "$TWORK"/*-merged/; do [ -d "$d" ] && echo "  merged: ${d#"$PROJECT_DIR"/}  $(du -sh "$d" | cut -f1)"; done
    for d in "$MODELS"/*/; do
        [ -f "$d/krull-model.json" ] && grep -q '"source": "train"' "$d/krull-model.json" && echo "  model: ${d#"$PROJECT_DIR"/}"
    done
    return 0
}

cmd_clean() {
    local target=""
    while [ $# -gt 0 ]; do
        case "$1" in
            --yes) ASSUME_YES=1; shift ;;
            *) target="$1"; shift ;;
        esac
    done
    if [ -z "$target" ]; then cmd_status; echo "Delete with: ./krull train clean NAME"; return 0; fi
    check_name "$target"
    local paths=() p
    for p in "$RUNS:$RUNS/$target" "$TWORK:$TWORK/$target-merged" "$TWORK:$TWORK/$target-calibration.jsonl"; do
        [ -e "${p#*:}" ] || [ -L "${p#*:}" ] || continue
        no_links "${p%%:*}" "${p#*:}" path
        paths+=("${p#*:}")
    done
    # The hard-linked quant input, only when it is this run's.
    if [ -e "$HWORK/$target-bf16" ]; then
        no_links "$HWORK" "$HWORK/$target-bf16" path
        [ "$(read_field "$HWORK/$target-bf16/krull-heretic.json" method)" = lora ] && paths+=("$HWORK/$target-bf16")
    fi
    [ ${#paths[@]} -gt 0 ] || { echo "[=] Nothing to delete for $target"; return 0; }
    refuse_if_training
    check_owner
    for p in "${paths[@]}"; do echo "    ${p#"$PROJECT_DIR"/}  $(du -sh "$p" | cut -f1)"; done
    confirm "Delete these? (data/models/ and the bases are never touched)" || die "nothing deleted"
    for p in "${paths[@]}"; do rm -rf -- "$p"; done
    echo "[+] Deleted."
}

# One ./krull train at a time (the symlink checks above run while no tool
# container is up). heretic.sh, which prepare and quant call, has its own lock.
case "${1:-}" in
    prepare|run|merge|quant|clean|build)
        exec 9>"${XDG_RUNTIME_DIR:-/tmp}/krull-train-$(id -u).lock"
        flock -n 9 || die "another ./krull train command is running; wait for it to finish"
        ;;
esac

case "${1:-}" in
    prepare) shift; cmd_prepare "$@" ;;
    run) shift; cmd_run "$@" ;;
    merge) shift; cmd_merge "$@" ;;
    quant) shift; cmd_quant "$@" ;;
    build) cmd_build ;;
    status) cmd_status ;;
    clean) shift; cmd_clean "$@" ;;
    ""|-h|--help|help) usage ;;
    *) echo "Unknown command: $1" >&2; usage; exit 1 ;;
esac
