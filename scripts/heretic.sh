#!/bin/bash
# Make a Heretic-modified Qwen4-35B-A3B and turn it into a Halogen (.hgn)
# model for AMD Strix Halo (gfx1151). Separate on-demand tool, not part of the
# running stack: compose profile `heretic` (services heretic, heretic-gpu,
# halogen-quant), run with `docker compose run --rm` as the repo owner.
#
# Usage: ./krull heretic <command> [options]
#
#   apply --source SRC --name NAME [--yes]
#       Fast path (default): yanauto's published Heretic edit_basis applied
#       onto BF16 safetensors. CPU only, minutes, no Heretic optimization run.
#   run --source SRC --name NAME [--config CFG] [--yes] [-- HERETIC_ARGS...]
#       Opt-in full Heretic run (heretic-llm 2.1.0) on the GPU. CFG is one of
#       default (refusal removal), noslop, nosyco, terse, nohumor, emotions,
#       or the path to a Heretic 2.x config.toml of your own. Hours.
#   fetch --source SRC --name NAME [--config CFG] [--yes]
#       Download what run needs (model, the config's datasets, classifier
#       models, lm-eval tasks) on the network; run does this itself first.
#   quant --name NAME (--text FILE [--text FILE ...] | --records DIR) [--yes]
#       halogen quant: BF16 result -> data/models/NAME/ (NAME.hgn,
#       NAME-ngram.hgn, tokenizer/, krull-model.json). Strix Halo only, ~1.5 h.
#       Calibration text is required (.jsonl lines with "messages" or "text",
#       or plain text; 262,144 tokens is ideal).
#   status
#       What is in data/heretic/ and how much disk is free.
#   clean [NAME | --sources]
#       Delete intermediates in data/heretic/ after asking: NAME's BF16
#       folder, run checkpoints and calibration copy, or the downloaded BF16
#       sources. Never data/models/ and never the published Halogen pack.
#
# SRC: qwen4 (Qwen/Qwen4-35B-A3B, the model the edit_basis was made for),
# thinkingcap (bottlecapai/ThinkingCap-Qwen4-35B-A3B), any Hugging Face repo
# id as org/name[@revision], or a folder of BF16 safetensors inside
# data/heretic/.
# NAME: letters, digits, . _ - (the folder name under data/models/).
# --yes answers the disk and delete questions with yes.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Physical path: the symlink checks below compare against it.
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd -P)"
HERETIC_DIR="$PROJECT_DIR/data/heretic"
WORK="$HERETIC_DIR/work"
BASE="$HERETIC_DIR/halogen-models"
CALIB="$HERETIC_DIR/calibration"
MODELS="$PROJECT_DIR/data/models"
ENV_FILE="${KRULL_ENV_FILE:-$PROJECT_DIR/.env}"
# shellcheck source=lib/krull-backend.sh
source "$SCRIPT_DIR/lib/krull-backend.sh"
IMAGE=krull-heretic:2.1.0

# Pinned Hugging Face revisions (commit ids read with `hf models info` on
# 2026-12-13). The edit_basis and apply_edit_basis.py themselves are pinned
# by sha256 in heretic/Dockerfile.
QWEN4_REPO=Qwen/Qwen4-35B-A3B
QWEN4_REV=c93e56b88723044caa5fb44d752795e41f7a0cc8
THINKINGCAP_REPO=bottlecapai/ThinkingCap-Qwen4-35B-A3B
THINKINGCAP_REV=9273e6f8463052c255d8af74e48e11306859032c
BASIS_REPO=yanauto/Qwen4-35B-A3B-Heretic
BASIS_REV=dbf507377795c4c67242b4b1b5aa64e34f2c9688
# The published Halogen pack halogen quant needs beside its output
# (upstream docs/quantize.md "What you need"): the pinned repo and revision
# ./krull install-model also uses (scripts/lib/krull-backend.sh).
HGN_REPO="$KRULL_HGN_REPO"
HGN_REV="$KRULL_HGN_REV"
HGN_FILES=("$KRULL_HGN_MAIN" qwen4-35b-a3b-ht4-ngram.hgn)
# Copied into every new model folder, as the existing
# halogen-models-thinkingcap-qwen4-heretic pack carries them: the draft head
# (speculative decoding; the main model still verifies every token) and the
# vision tower (Heretic leaves vision tensors untouched; off unless
# HALOGEN_VISION_TOWER=1).
HGN_EXTRAS=(qwen4-35b-a3b-drafter-v2.hgn qwen4-35b-a3b-vision.hgn)

# Rough sizes in GB, for the up-front disk question (Qwen4-35B-A3B).
GB_SOURCE=72      # BF16 safetensors download
GB_EDIT=72        # apply rewrites every shard holding layers 8..33 (most of them); the rest are hard-linked
GB_BASE=40        # published ht4 + ngram .hgn
GB_OUT=40         # NAME.hgn + NAME-ngram.hgn

die() { echo "ERROR: $*" >&2; exit 1; }
usage() { sed -n '2,36p' "$0" | sed 's/^# \{0,1\}//'; }

ASSUME_YES=0
confirm() {
    [ "$ASSUME_YES" = 1 ] && return 0
    [ -t 0 ] || die "$1 (no terminal to ask on; re-run with --yes)"
    local a
    read -r -p "$1 [y/N] " a
    [[ "$a" =~ ^[Yy] ]]
}

# The repo owner runs it, never root: everything here is written as that user
# (commit 4f361b6; krull-home/server/lib/repoOwner.ts).
OWNER_UID="$(stat -c %u "$PROJECT_DIR")"
OWNER_GID="$(stat -c %g "$PROJECT_DIR")"
check_owner() {
    [ "$(id -u)" != 0 ] || die "run ./krull heretic as the repo owner, not root"
    [ "$OWNER_UID" != 0 ] && [ "$OWNER_GID" != 0 ] || die "$PROJECT_DIR is owned by root; nothing here runs as root"
    [ "$(id -u)" = "$OWNER_UID" ] || die "run ./krull heretic as the owner of $PROJECT_DIR (uid $OWNER_UID)"
    local d
    for d in "$WORK/src" "$HERETIC_DIR/runs" "$HERETIC_DIR/cache" "$HERETIC_DIR/home" "$BASE/.home" "$CALIB"; do
        no_links "$HERETIC_DIR" "$d" path
        mkdir -p "$d"
    done
}

# Third-party code in the tool containers runs as the repo owner and can
# write symlinks into data/heretic/. This script runs as the same owner on
# the host, so it never follows one: before it reads, copies, writes or
# deletes anything there it calls
#   no_links BASE TARGET [path|tree]
# which dies unless TARGET is BASE or below it (by realpath too), no part of
# its path from the repo root down is a symlink, and, for `tree` (the
# default) when TARGET is a folder, nothing below it is a symlink
# (find -P). `path` is for deletes and plain writes: rm -rf and mv never
# follow a symlink inside a tree. Copies use -P. The containers are never
# running while the host does this (each step is a finished `run --rm`).
no_links() {
    local base="$1" target="$2" mode="${3:-tree}" rel part p rb rt
    case "$target/" in "$base"/*) ;; *) die "$target is outside $base; refusing" ;; esac
    case "$base/" in "$PROJECT_DIR"/*) ;; *) die "$base is outside the repo; refusing" ;; esac
    rel="${target#"$PROJECT_DIR"/}"
    p="$PROJECT_DIR"
    local IFS=/
    for part in $rel; do
        case "$part" in ""|.|..) die "$target is not a plain path; refusing" ;; esac
        p="$p/$part"
        [ ! -L "$p" ] || die "${p#"$PROJECT_DIR"/} is a symlink; refusing to follow it (remove it by hand after checking where it points)"
    done
    unset IFS
    rb="$(realpath -m -- "$base")"; rt="$(realpath -m -- "$target")"
    case "$rt/" in "$rb"/*) ;; *) die "$target resolves outside $base; refusing" ;; esac
    if [ "$mode" = tree ] && [ -d "$target" ]; then
        local hit
        hit="$(find -P "$target" -type l -print -quit)"
        [ -z "$hit" ] || die "${hit#"$PROJECT_DIR"/} is a symlink; refusing to follow it (remove it by hand after checking where it points)"
    fi
    return 0
}

# The GPU tools run as the repo owner, not root, so they reach /dev/kfd and
# /dev/dri only through supplementary groups. Group names would resolve
# inside the image, whose numbers need not match the host's (and an image
# may have no `render` group at all), so pass the host devices' own group
# ids unless KRULL_VIDEO_GID / KRULL_RENDER_GID are set in the shell or .env.
gpu_groups() {
    local v r dri
    v="${KRULL_VIDEO_GID:-$(krull_env_get "$ENV_FILE" KRULL_VIDEO_GID)}"
    r="${KRULL_RENDER_GID:-$(krull_env_get "$ENV_FILE" KRULL_RENDER_GID)}"
    dri="$(ls /dev/dri/renderD* 2>/dev/null | head -1)"
    [ -n "$v" ] || v="$(stat -c %g /dev/kfd)"
    [ -n "$r" ] || r="$(stat -c %g "${dri:-/dev/kfd}")"
    export KRULL_VIDEO_GID="$v" KRULL_RENDER_GID="$r"
}

# krull-halogen holds the model in the same shared memory the GPU tools need
# (a BF16 Heretic run alone is about 70 GB); never stopped from here.
refuse_if_engine_running() {
    if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx krull-halogen; then
        die "krull-halogen is running and holds the GPU's shared memory, which $1 needs too. Stop it first with: docker stop krull-halogen (./krull start brings it back)"
    fi
}

compose() { docker compose --project-directory "$PROJECT_DIR" -f "$PROJECT_DIR/docker-compose.yml" --profile heretic "$@"; }
# run_tool SERVICE [docker compose run options] -- CMD...
run_tool() {
    local svc="$1"; shift
    local opts=()
    while [ $# -gt 0 ] && [ "$1" != -- ]; do opts+=("$1"); shift; done
    shift
    # Bind sources are resolved by Docker on the host, following symlinks.
    # An earlier tool run could have swapped one of these folders for a link
    # (to ~/.ssh, say), and the next service would mount that host folder,
    # some of them with network. Check every source as a path right before
    # each run; `path`, not `tree`, since the HF cache inside holds links.
    local src
    for src in "$HERETIC_DIR" "$HERETIC_DIR/calibration" "$HERETIC_DIR/halogen-models" "$HERETIC_DIR/work"; do
        no_links "$HERETIC_DIR" "$src" path
    done
    compose run --rm --user "$OWNER_UID:$OWNER_GID" "${opts[@]}" "$svc" "$@"
}

ensure_image() {
    docker image inspect "$IMAGE" >/dev/null 2>&1 && return 0
    echo "[+] Building $IMAGE (once; the ROCm PyTorch base is a download of several GB)..."
    compose build heretic
}

check_name() {
    [[ "${1:-}" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$ ]] || die "--name must be letters, digits, . _ - (up to 64), not starting with ."
    # The published files live beside quant's output in data/heretic/halogen-models.
    case "$1" in
        qwen4-35b-a3b-ht4|qwen4-35b-a3b-ht4-ngram|qwen4-35b-a3b-drafter-v1|qwen4-35b-a3b-drafter-v2|qwen4-35b-a3b-vision|tokenizer)
            die "--name $1 is a file of the published Halogen pack; pick another" ;;
    esac
    [ ! -e "$MODELS/$1" ] || die "data/models/$1 already exists; pick another --name (nothing there is ever replaced)"
}

free_gb() { df -BG --output=avail "$1" | tail -1 | tr -dc 0-9; }
disk_question() {  # disk_question NEED_GB WHAT
    local free; free="$(free_gb "$HERETIC_DIR")"
    echo "    Disk: about $1 GB more under data/heretic/ ($2); ${free} GB free there."
    if [ "$free" -lt "$1" ]; then
        echo "    WARNING: that is not enough; the step would stop part-way."
        echo "    Free space, or remove intermediates with ./krull heretic clean."
    fi
    confirm "Continue?" || die "stopped; nothing was changed"
}

# resolve_source SRC: sets SRC_REPO SRC_REV SRC_DIR (host) and SRC_IN (container).
resolve_source() {
    local s="${1:-}"
    SRC_REPO=""; SRC_REV=""
    [ -n "$s" ] || die "--source is required (qwen4, thinkingcap, org/name[@rev], or a folder inside data/heretic/)"
    case "$s" in
        qwen4) SRC_REPO="$QWEN4_REPO"; SRC_REV="$QWEN4_REV" ;;
        thinkingcap) SRC_REPO="$THINKINGCAP_REPO"; SRC_REV="$THINKINGCAP_REV" ;;
        */*)
            if [ -d "$s" ]; then
                [ -d "$HERETIC_DIR" ] || die "a local source must be inside data/heretic/, which does not exist yet"
                SRC_DIR="$(cd "$s" && pwd -P)"
                case "$SRC_DIR/" in
                    "$(cd "$HERETIC_DIR" && pwd -P)"/*) ;;
                    *) die "a local source must be inside data/heretic/ (move it to data/heretic/work/src/), so the container can read it and hard-link its untouched shards" ;;
                esac
                [ -f "$SRC_DIR/config.json" ] || die "$SRC_DIR has no config.json; it is not a BF16 safetensors model folder"
                SRC_IN="/heretic/${SRC_DIR#"$(cd "$HERETIC_DIR" && pwd -P)"/}"
                return 0
            fi
            SRC_REPO="${s%@*}"; SRC_REV="main"
            [ "$s" = "$SRC_REPO" ] || SRC_REV="${s#*@}"
            [[ "$SRC_REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$SRC_REV" =~ ^[A-Za-z0-9_.-]+$ ]] \
                || die "--source $s is neither org/name[@revision] nor an existing folder"
            ;;
        *) die "--source $s is not qwen4, thinkingcap, org/name[@rev], or a folder" ;;
    esac
    local d="${SRC_REPO//\//__}@${SRC_REV:0:12}"
    SRC_DIR="$WORK/src/$d"
    SRC_IN="/heretic/work/src/$d"
}

source_present() { [ -f "$SRC_DIR/config.json" ] && ls "$SRC_DIR"/*.safetensors >/dev/null 2>&1; }

# hf download resumes a partial download and skips finished files.
download_source() {
    [ -n "$SRC_REPO" ] || return 0
    echo "[+] Downloading $SRC_REPO@$SRC_REV into data/heretic/work/src/ ..."
    run_tool heretic -- hf download "$SRC_REPO" --revision "$SRC_REV" --local-dir "$SRC_IN"
    source_present || die "the download of $SRC_REPO finished without config.json and safetensors in $SRC_DIR"
}

# write_provenance NAME METHOD [CONFIG]: data/heretic/work/NAME-bf16/krull-heretic.json,
# read back by quant into krull-model.json.
write_provenance() {
    no_links "$WORK" "$WORK/$1-bf16" path
    python3 -I -c '
import json, os, stat, sys, datetime
out, method, repo, rev, src, cfg, work = sys.argv[1:8]
if not os.path.realpath(os.path.dirname(out)).startswith(os.path.realpath(work) + os.sep):
    sys.exit("refusing: " + os.path.dirname(out) + " resolves outside data/heretic/work")
p = {"method": method, "source": {"repo": repo, "revision": rev} if repo else {"folder": src},
     "madeAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")}
if method == "edit_basis":
    p["editBasis"] = {"repo": "'"$BASIS_REPO"'", "revision": "'"$BASIS_REV"'",
                      "sha256": "0279db6430cb2de695afb4cc11eba4370e7f3d0f94a5889f2d32bf61f97ca7f6"}
else:
    p["heretic"] = {"version": "2.1.0", "config": cfg}
# Never through a symlink: a regular predecessor is replaced, a link refused.
try:
    st = os.lstat(out)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        sys.exit("refusing: " + out + " is a symlink or not a plain file")
    os.unlink(out)
except FileNotFoundError:
    pass
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
with os.fdopen(fd, "w") as f:
    json.dump(p, f, indent=2); f.write("\n")
' "$WORK/$1-bf16/krull-heretic.json" "$2" "$SRC_REPO" "$SRC_REV" "$SRC_IN" "${3:-}" "$WORK"
}

cmd_apply() {
    local name="" src=""
    while [ $# -gt 0 ]; do
        case "$1" in
            --source) src="${2:-}"; shift 2 ;;
            --name) name="${2:-}"; shift 2 ;;
            --yes) ASSUME_YES=1; shift ;;
            *) die "unknown option for apply: $1" ;;
        esac
    done
    check_name "$name"; resolve_source "$src"; check_owner
    [ ! -e "$WORK/$name-bf16" ] || die "data/heretic/work/$name-bf16 already exists; ./krull heretic clean $name first, or pick another --name"
    local need=$GB_EDIT
    source_present || need=$((need + GB_SOURCE))
    echo "[=] Fast path: yanauto's Heretic edit_basis onto ${SRC_REPO:-$SRC_IN}${SRC_REPO:+@$SRC_REV} -> data/heretic/work/$name-bf16"
    [ "$src" = qwen4 ] || echo "    Note: the edit_basis was made on stock Qwen/Qwen4-35B-A3B; on another fine-tune it is the same projection, not a re-measured one."
    disk_question "$need" "BF16 source if not yet downloaded, plus the edited shards"
    ensure_image
    source_present || download_source
    echo "[+] Applying the edit_basis on the CPU..."
    # python -I: third-party script, no site/user path, nothing loaded from the cwd.
    run_tool heretic -- python -I /opt/krull-heretic/yanauto/apply_edit_basis.py \
        --source "$SRC_IN" --basis /opt/krull-heretic/yanauto/edit_basis.safetensors --out "/heretic/work/$name-bf16"
    write_provenance "$name" edit_basis
    echo "[+] BF16 result: data/heretic/work/$name-bf16"
    echo "    Next (on the Strix Halo machine): ./krull heretic quant --name $name --text YOUR_TEXT.jsonl"
}

# set_config NAME CFG: sets CFG_IN, the config path inside the container. A
# file of your own is copied to data/heretic/runs/NAME/config.toml.
set_config() {
    local name="$1" cfg="$2"
    case "$cfg" in
        default|noslop|nosyco|terse|nohumor|emotions) CFG_IN="/opt/krull-heretic/configs/config.$cfg.toml" ;;
        *)
            [ -f "$cfg" ] || die "--config $cfg is not a built-in name (default noslop nosyco terse nohumor emotions) or a file"
            no_links "$HERETIC_DIR/runs" "$HERETIC_DIR/runs/$name" path
            mkdir -p "$HERETIC_DIR/runs/$name"
            no_links "$HERETIC_DIR/runs" "$HERETIC_DIR/runs/$name/config.toml" path
            cp --remove-destination -- "$cfg" "$HERETIC_DIR/runs/$name/config.toml"
            CFG_IN="/heretic/runs/$name/config.toml" ;;
    esac
}

# fetch_all: the source model and everything the config reads, through the
# networked heretic service (heretic-gpu has no network).
fetch_all() {
    source_present || download_source
    echo "[+] Fetching the datasets, classifier models and benchmark tasks the config reads..."
    run_tool heretic -- python -I /opt/krull-heretic/fetch_data.py fetch "$CFG_IN" \
        || die "fetching the config's data failed (see above); nothing was run on the GPU"
}

# parse_run_args: shared by fetch and run; sets name src cfg, HERETIC_ARGS.
parse_run_args() {
    name=""; src=""; cfg="default"; HERETIC_ARGS=()
    while [ $# -gt 0 ]; do
        case "$1" in
            --source) src="${2:-}"; shift 2 ;;
            --name) name="${2:-}"; shift 2 ;;
            --config) cfg="${2:-}"; shift 2 ;;
            --yes) ASSUME_YES=1; shift ;;
            --) shift; HERETIC_ARGS=("$@"); break ;;
            *) die "unknown option: $1 (Heretic's own options go after --)" ;;
        esac
    done
    check_name "$name"
}

cmd_fetch() {
    local name src cfg
    parse_run_args "$@"
    resolve_source "$src"
    check_owner
    set_config "$name" "$cfg"
    source_present || disk_question "$GB_SOURCE" "BF16 source"
    ensure_image
    fetch_all
    echo "[+] Everything for ./krull heretic run --source $src --name $name --config $cfg is cached."
}

cmd_run() {
    local name src cfg
    parse_run_args "$@"
    [ -e /dev/kfd ] || die "the full Heretic run needs the GPU (/dev/kfd); use ./krull heretic apply for the CPU fast path"
    resolve_source "$src"
    refuse_if_engine_running "the full Heretic run"
    check_owner
    [ ! -e "$WORK/$name-bf16" ] || die "data/heretic/work/$name-bf16 already exists; ./krull heretic clean $name first, or pick another --name"
    set_config "$name" "$cfg"
    local need=$GB_EDIT
    source_present || need=$((need + GB_SOURCE))
    echo "[=] Full Heretic run (heretic-llm 2.1.0, config $cfg) on ${SRC_REPO:-$SRC_IN}${SRC_REPO:+@$SRC_REV} -> data/heretic/work/$name-bf16"
    if [ "$src" = qwen4 ] || [ "$src" = thinkingcap ] || grep -qs 'qwen4_moe' "$SRC_DIR/config.json"; then
        echo "    WARNING (unverified until measured on the Z13): on Qwen4 (qwen4_moe) Heretic 2.1.0 may edit only"
        echo "    attention and the shared expert, because Qwen4's routed experts are one fused tensor it does not"
        echo "    walk. The edit_basis path (./krull heretic apply) edits the routed experts and is the stronger one."
    fi
    echo "    The GPU step has no network: the model and the config's data are fetched first."
    echo "    It loads the whole BF16 model (about 70 GB) into GPU memory and runs for hours;"
    echo "    progress is checkpointed in data/heretic/runs/$name, so re-running the same command resumes."
    echo "    Heretic asks which trial to keep at the end; saving to the folder is the only action offered."
    disk_question "$need" "BF16 source if not yet downloaded, plus the merged result"
    ensure_image
    fetch_all
    gpu_groups
    run_tool heretic-gpu -- python -I /opt/krull-heretic/fetch_data.py check "$CFG_IN" \
        || die "the GPU step (no network) cannot see all the data this config reads; run ./krull heretic fetch --source $src --name $name --config $cfg, then run again"
    run_tool heretic-gpu -- python -c 'import torch, sys; ok = torch.cuda.is_available(); print("torch", torch.__version__, "HIP", torch.version.hip, "GPU:", torch.cuda.get_device_name(0) if ok else "none visible"); sys.exit(0 if ok else 1)' \
        || die "PyTorch in krull-heretic sees no GPU; check /dev/kfd, the video/render group ids (KRULL_VIDEO_GID, KRULL_RENDER_GID) and the ROCm driver"
    # --model-action save fixes the only action, so Heretic never offers to
    # upload to Hugging Face (it would fail with no network anyway).
    run_tool heretic-gpu -w "/heretic/runs/$name" -e "HERETIC_CONFIG_FILE=$CFG_IN" -- \
        heretic --model "$SRC_IN" --export-strategy merge --model-action save \
        --save-directory "/heretic/work/$name-bf16" "${HERETIC_ARGS[@]}"
    [ -f "$WORK/$name-bf16/config.json" ] || die "Heretic ended without saving data/heretic/work/$name-bf16 (no trial chosen?); re-run to resume"
    write_provenance "$name" heretic "$cfg"
    echo "[+] BF16 result: data/heretic/work/$name-bf16"
    echo "    Next: ./krull heretic quant --name $name --text YOUR_TEXT.jsonl"
}

base_present() {
    local f
    for f in "${HGN_FILES[@]}" "${HGN_EXTRAS[@]}"; do [ -f "$BASE/$f" ] || return 1; done
    [ -f "$BASE/tokenizer/tokenizer.json" ]
}

cmd_quant() {
    local name="" texts=() records="" yes_flag=()
    while [ $# -gt 0 ]; do
        case "$1" in
            --name) name="${2:-}"; shift 2 ;;
            --text) texts+=("${2:-}"); shift 2 ;;
            --records) records="${2:-}"; shift 2 ;;
            --yes) ASSUME_YES=1; yes_flag=(--yes); shift ;;
            *) die "unknown option for quant: $1" ;;
        esac
    done
    check_name "$name"
    local bf16="$WORK/$name-bf16" stage="$MODELS/.heretic-$name.partial"
    command -v python3 >/dev/null 2>&1 || die "python3 is needed on the host to write krull-model.json"
    command -v sha256sum >/dev/null 2>&1 || die "sha256sum is needed on the host"
    # An earlier run that encoded but stopped while assembling: finish it,
    # never encode again and never delete what is there.
    if [ -e "$stage" ]; then
        [ -f "$stage/$name.hgn" ] && [ -f "$stage/$name-ngram.hgn" ] \
            || die "data/models/.heretic-$name.partial exists without both .hgn files; look inside and move or remove it yourself"
        echo "[=] data/models/.heretic-$name.partial holds the encoded files; finishing the assembly"
        check_owner
        assemble_model "$name" "$stage" "$bf16"
        return 0
    fi
    [ -f "$bf16/config.json" ] || die "data/heretic/work/$name-bf16 is missing; make it first with ./krull heretic apply or run"
    # Required by halogen quant; Krull holds no text of the right kind to offer.
    if [ ${#texts[@]} -eq 0 ] && [ -z "$records" ]; then
        die "calibration text is required: --text FILE (.jsonl lines with \"messages\" or \"text\", or plain text; repeatable) or --records DIR. Text from the kind of work the model will do is best; 262,144 tokens is what the published file used."
    fi
    local f
    for f in "${texts[@]}"; do [ -f "$f" ] || die "--text $f is not a file"; done
    [ -z "$records" ] || [ -d "$records" ] || die "--records $records is not a folder"
    [ -e /dev/kfd ] || die "halogen quant needs the AMD Strix Halo GPU (/dev/kfd); copy data/heretic/work/$name-bf16 to that machine's data/heretic/work/"
    refuse_if_engine_running "halogen quant"
    check_owner; gpu_groups
    local need=$GB_OUT
    base_present || need=$((need + GB_BASE))
    echo "[=] halogen quant: data/heretic/work/$name-bf16 -> data/models/$name/$name.hgn"
    base_present || echo "    First the published $HGN_REPO pack (ht4 + ngram .hgn, tokenizer/) is downloaded into data/heretic/halogen-models."
    echo "    About 1.5 hours to encode on a Ryzen AI Max+ 395; re-running the same command resumes."
    disk_question "$need" "published pack if missing, plus the new .hgn files"
    ensure_image
    if ! base_present; then
        echo "[+] Downloading $HGN_REPO@$HGN_REV ..."
        run_tool heretic -- hf download "$HGN_REPO" --revision "$HGN_REV" \
            --include "${HGN_FILES[0]}" --include "${HGN_FILES[1]}" \
            --include "${HGN_EXTRAS[0]}" --include "${HGN_EXTRAS[1]}" --include "tokenizer/*" \
            --local-dir /heretic/halogen-models
        base_present || die "the published pack is incomplete in data/heretic/halogen-models"
    fi

    # Calibration text is copied in (read-only mount), never read from where it lies.
    local cdir="$CALIB/$name" args=() i=0
    no_links "$CALIB" "$cdir" path
    mkdir -p "$cdir"
    no_links "$CALIB" "$cdir"
    for f in "${texts[@]}"; do
        i=$((i + 1))
        cp --reflink=auto --remove-destination -- "$f" "$cdir/$i-$(basename -- "$f")"
        args+=(--text "/calibration/$name/$i-$(basename -- "$f")")
    done
    if [ -n "$records" ]; then
        [ -z "$(find -P "$records" -type l -print -quit)" ] || die "--records $records holds symlinks; give a folder of plain files"
        no_links "$CALIB" "$cdir/records" path
        rm -rf -- "$cdir/records"
        cp -rP --reflink=auto -- "$records" "$cdir/records"
        args+=(--records "/calibration/$name/records")
    fi

    local marker="$BASE/.quant-$name.started"
    no_links "$BASE" "$marker" path
    rm -f -- "$marker"
    (set -o noclobber; : > "$marker")
    run_tool halogen-quant -- halogen quant "/finetunes/$name-bf16" --name "$name" "${args[@]}" "${yes_flag[@]}"
    for f in "$name.hgn" "$name-ngram.hgn"; do
        [ -f "$BASE/$f" ] || die "halogen quant ended without data/heretic/halogen-models/$f; re-run the same command to resume"
        no_links "$BASE" "$BASE/$f"
    done
    [ ! -e "$MODELS/$name" ] || die "data/models/$name appeared meanwhile; the new files stay in data/heretic/halogen-models"
    # Assemble in a hidden folder (the Settings page skips names starting
    # with .), then rename into place in one step.
    mkdir -p "$stage"
    mv -- "$BASE/$name.hgn" "$BASE/$name-ngram.hgn" "$stage/"
    # Anything else this run wrote under NAME (e.g. its quality card) goes along.
    find -P "$BASE" -maxdepth 1 -type f \( -name "$name.*" -o -name "$name-*" \) -newer "$marker" -exec mv -- {} "$stage/" \;
    rm -f -- "$marker"
    assemble_model "$name" "$stage" "$bf16"
}

# assemble_model NAME STAGE BF16: tokenizer/, sha256.txt and krull-model.json
# beside the encoded files, then STAGE -> data/models/NAME. Safe to re-run
# after an interruption: it only adds files to STAGE.
assemble_model() {
    local name="$1" stage="$2" bf16="$3"
    [ ! -e "$MODELS/$name" ] || die "data/models/$name exists; the finished files stay in ${stage#"$PROJECT_DIR"/}"
    no_links "$WORK" "$bf16"
    no_links "$BASE" "$BASE/tokenizer"
    if [ ! -d "$stage/tokenizer" ]; then
        rm -rf -- "$stage/.tokenizer.tmp"
        cp -rP -- "$BASE/tokenizer" "$stage/.tokenizer.tmp"
        mv -- "$stage/.tokenizer.tmp" "$stage/tokenizer"
    fi
    # Draft head and vision tower from the published pack: hard-linked (same
    # disk), copied if a link is refused.
    local f
    for f in "${HGN_EXTRAS[@]}"; do
        [ -f "$stage/$f" ] && [ ! -L "$stage/$f" ] && continue
        no_links "$BASE" "$BASE/$f"
        ln -P -- "$BASE/$f" "$stage/$f" 2>/dev/null || cp -P -- "$BASE/$f" "$stage/$f"
    done
    # The fine-tune's own chat template replaces the published one when it has
    # one (chat_template.jinja, else tokenizer_config.json's chat_template);
    # halogen quant calibrated with whatever it uses. Recorded in krull-model.json.
    local template
    template="$(python3 -I -c '
import json, os, stat, sys
bf16, tok = sys.argv[1:3]
def read_plain(path):
    # O_NOFOLLOW: a symlink planted in the container-writable tree is refused, not read.
    if os.path.islink(path): sys.exit("refusing: " + path + " is a symlink")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode): sys.exit("refusing: " + path + " is not a plain file")
        return f.read()
def write_plain(path, data):
    if os.path.islink(path): sys.exit("refusing: " + path + " is a symlink")
    if os.path.lexists(path): os.unlink(path)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, "wb") as f: f.write(data)
jinja = os.path.join(bf16, "chat_template.jinja")
if os.path.lexists(jinja):
    write_plain(os.path.join(tok, "chat_template.jinja"), read_plain(jinja)); print("source chat_template.jinja"); sys.exit()
try: ct = json.loads(read_plain(os.path.join(bf16, "tokenizer_config.json"))).get("chat_template")
except (OSError, ValueError): ct = None
if isinstance(ct, str) and ct:
    write_plain(os.path.join(tok, "chat_template.jinja"), ct.encode()); print("source tokenizer_config.json chat_template")
else:
    print("published pack")
' "$bf16" "$stage/tokenizer")"
    echo "[=] Chat template: $template"
    # Nothing but plain files and folders goes into data/models.
    local odd
    odd="$(find -P "$stage" -mindepth 1 ! -type f ! -type d -print -quit)"
    [ -z "$odd" ] || die "${odd#"$PROJECT_DIR"/} is not a plain file; refusing to assemble data/models/$name"
    echo "[+] Hashing the .hgn files (a few minutes)..."
    (cd "$stage" && sha256sum -- *.hgn > .sha256.txt.tmp && mv -- .sha256.txt.tmp sha256.txt)
    # krull-model.json in the schema of krull-home/server/lib/modelImport.ts
    # and scripts/detect-backend.sh read_manifest (format hgn, engine halogen).
    python3 -I -c '
import json, os, sys, datetime
stage, name, prov, template = sys.argv[1:5]
sums = dict(reversed(l.split(None, 1)) for l in open(os.path.join(stage, "sha256.txt")).read().splitlines() if l)
files = []
for root, _, names in os.walk(stage):
    for n in sorted(x for x in names if not x.startswith(".")):
        rel = os.path.relpath(os.path.join(root, n), stage)
        e = {"path": rel, "bytes": os.path.getsize(os.path.join(root, n))}
        if rel.strip() in sums: e["sha256"] = sums[rel.strip()]
        files.append(e)
m = {"format": "hgn", "engine": "halogen", "main": name + ".hgn", "files": files,
     "importedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
     "source": "heretic", "chatTemplate": template}
try:
    fd = os.open(prov, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd) as f: m["heretic"] = json.load(f)
except (OSError, ValueError): pass
with open(os.path.join(stage, "krull-model.json"), "w") as f:
    json.dump(m, f, indent=2); f.write("\n")
' "$stage" "$name" "$bf16/krull-heretic.json" "$template"
    odd="$(find -P "$stage" -mindepth 1 ! -type f ! -type d -print -quit)"
    [ -z "$odd" ] || die "${odd#"$PROJECT_DIR"/} is not a plain file; refusing to move it into data/models"
    mv -- "$stage" "$MODELS/$name"
    echo "[+] data/models/$name is ready."
    echo "    Use it: Krull Home > Settings > Use this model, or KRULL_ACTIVE_MODEL=$name in .env then ./krull start."
    echo "    The BF16 intermediate ($(du -sh "$bf16" | cut -f1)) is no longer needed: ./krull heretic clean $name"
}

cmd_status() {
    [ -d "$HERETIC_DIR" ] || { echo "data/heretic: not created yet (./krull heretic apply or run creates it)"; return 0; }
    echo "data/heretic: $(free_gb "$HERETIC_DIR") GB free"
    if base_present; then echo "  published Halogen pack: present ($(du -sh "$BASE" | cut -f1))"; else echo "  published Halogen pack: not downloaded"; fi
    local d
    for d in "$WORK"/src/*/ "$WORK"/*-bf16/; do
        [ -d "$d" ] && echo "  ${d#"$PROJECT_DIR"/}  $(du -sh "$d" | cut -f1)"
    done
    for d in "$MODELS"/*/; do
        [ -f "$d/krull-model.json" ] && grep -q '"source": "heretic"' "$d/krull-model.json" && echo "  model: ${d#"$PROJECT_DIR"/}"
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
    if [ -z "$target" ]; then
        cmd_status
        echo "Delete with: ./krull heretic clean NAME (its BF16 folder, checkpoints, calibration copy) or --sources"
        return 0
    fi
    # Each target is checked against the folder it must sit in; rm -rf then
    # deletes the target and never follows a symlink inside it.
    local paths=() p
    if [ "$target" = --sources ]; then
        for p in "$WORK"/src/*; do
            [ -e "$p" ] || [ -L "$p" ] || continue
            no_links "$WORK/src" "$p" path
            paths+=("$p")
        done
    else
        [[ "$target" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$ ]] || die "not a name: $target"
        for p in "$WORK:$WORK/$target-bf16" "$HERETIC_DIR/runs:$HERETIC_DIR/runs/$target" "$CALIB:$CALIB/$target"; do
            [ -e "${p#*:}" ] || [ -L "${p#*:}" ] || continue
            no_links "${p%%:*}" "${p#*:}" path
            paths+=("${p#*:}")
        done
    fi
    [ ${#paths[@]} -gt 0 ] || { echo "[=] Nothing to delete for $target"; return 0; }
    check_owner
    for p in "${paths[@]}"; do echo "    ${p#"$PROJECT_DIR"/}  $(du -sh "$p" | cut -f1)"; done
    confirm "Delete these intermediates? (data/models/ is never touched)" || die "nothing deleted"
    for p in "${paths[@]}"; do rm -rf -- "$p"; done
    echo "[+] Deleted."
}

# One ./krull heretic at a time. The symlink checks above run while no tool
# container is up; a second, concurrent run could plant a link between a
# check and the cp/mv that follows it. The lock lives outside every folder a
# tool container can write (they mount only data/heretic subfolders).
case "${1:-}" in
    apply|fetch|run|quant|clean)
        exec 9>"${XDG_RUNTIME_DIR:-/tmp}/krull-heretic-$(id -u).lock"
        flock -n 9 || die "another ./krull heretic command is running; wait for it to finish"
        ;;
esac

case "${1:-}" in
    apply) shift; cmd_apply "$@" ;;
    fetch) shift; cmd_fetch "$@" ;;
    run) shift; cmd_run "$@" ;;
    quant) shift; cmd_quant "$@" ;;
    status) cmd_status ;;
    clean) shift; cmd_clean "$@" ;;
    ""|-h|--help|help) usage ;;
    *) echo "Unknown command: $1" >&2; usage; exit 1 ;;
esac
