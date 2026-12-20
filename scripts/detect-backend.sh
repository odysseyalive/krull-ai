#!/bin/bash
# Pick Krull's inference engine from the hardware, with no user choice.
#
#   Halogen   on AMD Strix Halo (gfx1151, /dev/kfd up) with >= 48 GiB of
#             unified memory: the published Halogen pack in krull-halogen
#   Strata    on a GPU Strata supports that can hold a Qwen4 pack (>= 6 GiB)
#   llama.cpp llama-server on the CPU everywhere else
#
# Usage: scripts/detect-backend.sh [--write]
#   Prints KEY=VALUE lines. With --write, also sets them in .env
#   (delete-then-append per key; every other key is left alone).
#
# Strata's own `strata update --check` is NOT used as the test: it picks an
# engine even for GPUs it cannot run (it chose the Intel Arc SYCL engine for
# a UHD 620 with no compute runtime). This script uses a hardware allowlist:
#   - NVIDIA RTX 20 or newer (compute capability >= 7.5), driver working
#   - AMD Radeon RX 6000/7000/9000 and AI PRO R9700 (RDNA2+ PCI device IDs),
#     amdgpu driver loaded
#   - AMD Ryzen AI Max / Strix Halo (Radeon 8060S, PCI 1002:1586), unified RAM
#   - Apple silicon (Darwin arm64), unified RAM
# Intel Arc needs a container model prep in Strata, so it is not auto-picked.
# A Strix Halo goes to Halogen instead when a KFD topology node reports
# gfx_target_version 110501 (gfx1151; it also means /dev/kfd, which the
# container needs, is up) and its unified memory reaches KRULL_HGN_MIN_GIB
# (48, scripts/lib/krull-backend.sh). Below that, or with no KFD node, it
# keeps the Strata pick for its memory. Halogen's model is then the shipped
# pack: KRULL_MODEL_FILE=halogen-qwen4-35b-a3b-ht4/qwen4-35b-a3b-ht4.hgn,
# downloaded by ./krull install-model.
#
# An imported model overrides the pick: .env KRULL_ACTIVE_MODEL=<name> names
# data/models/<name>/, whose krull-model.json says format gguf or hgn.
#   gguf -> llama.cpp, KRULL_MODEL_FILE=<name>/<main>: on the GPU through
#           Vulkan (krull-llm-vulkan, backend and profile vulkan; AMD, NVIDIA
#           or Intel) when the model and its cache fit the GPU's memory, on
#           the CPU (krull-llm) otherwise. KRULL_CONTEXT comes from the GGUF's
#           own metadata and that memory. .env KRULL_GGUF_CPU=1 forces the
#           CPU; KRULL_GPU_MEM_GIB=<n> states the GPU's memory where the
#           driver does not report it (Intel Arc). Linux only: Docker on macOS
#           has no GPU, so an imported GGUF there stays on the CPU at 64K.
#           One LoRA add-on listed in the manifest's `loras` can be loaded with
#           it: .env KRULL_UNCENSORED=1 takes the first one marked uncensored,
#           else KRULL_ADDON=<path in the model folder> names one. Neither, or
#           an add-on that does not fit the model: the normal version.
#   hgn  -> Halogen (krull-halogen, profile halogen) on AMD Strix Halo
#           (gfx1151, PCI ID or KFD node, any memory) only; elsewhere a
#           warning and the pick above.
#   crucible -> Crucible (krull-crucible, profile crucible) for Mistral 5 Nano,
#           on AMD Strix Halo with a KFD node and KRULL_CRUCIBLE_MIN_GIB (80)
#           of unified memory only; elsewhere a warning and the pick above.
#           KRULL_UNCENSORED=1 makes the uncensored version the one Krull
#           uses, when the model folder has its add-on file.
# A missing or invalid manifest is a warning and the pick above. This script
# never writes KRULL_ACTIVE_MODEL; it removes KRULL_MODEL_FILE (and
# KRULL_MMPROJ_FILE, KRULL_DRAFT_*, KRULL_LORA_FILE, KRULL_REASONING_EFFORT, KRULL_MODEL_SAMPLING, KRULL_LLM_HOST, KRULL_CRUCIBLE_*) when neither an imported
# model nor the shipped Halogen pack is in use. KRULL_HALOGEN_DIR names the one data/models folder
# krull-halogen mounts (the imported model's, or the shipped pack's).
#
# Test overrides (env): KRULL_SYSFS_ROOT (default /sys; the PCI scan and the
# KFD topology under class/kfd both read below it), KRULL_MEMINFO
# (default /proc/meminfo), KRULL_STRATA_PORT (default .env, then 8080),
# KRULL_NVIDIA_SMI (default nvidia-smi), KRULL_ENV_FILE
# (default .env next to the repo root), KRULL_MODELS_DIR
# (default data/models next to the repo root), KRULL_DRI_DIR (default
# /dev/dri).
#
# KRULL_PLAN=1 also prints what Krull Home's import preview shows, after the
# keys: PLAN_NEED_MIB and PLAN_HAVE_MIB (a GGUF on the GPU), and one PLAN_NOTE
# line for each thing left out or not picked, with the reason.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="${KRULL_ENV_FILE:-$PROJECT_DIR/.env}"
# shellcheck source=lib/krull-backend.sh
source "$SCRIPT_DIR/lib/krull-backend.sh"

WRITE=0
case "${1:-}" in
    --write) WRITE=1 ;;
    "") ;;
    -h|--help) sed -n '2,69p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
esac

STRATA_PORT="$(krull_strata_port "$ENV_FILE")"
SYSFS_ROOT="${KRULL_SYSFS_ROOT:-/sys}"
MEMINFO="${KRULL_MEMINFO:-/proc/meminfo}"
NVIDIA_SMI="${KRULL_NVIDIA_SMI:-nvidia-smi}"
MODELS_DIR="${KRULL_MODELS_DIR:-$PROJECT_DIR/data/models}"
DRI_DIR="${KRULL_DRI_DIR:-/dev/dri}"

note() { echo "# $*" >&2; }
# why <text>: a note that explains why something was left out or not picked.
WHY_NOTES=()
why() { note "$*"; WHY_NOTES+=("$*"); }

# Total system RAM in GiB (rounded down).
ram_gib() {
    if [ "$(uname -s)" = "Darwin" ]; then
        echo $(( $(sysctl -n hw.memsize) / 1073741824 ))
    elif [ -r "$MEMINFO" ]; then
        awk '/^MemTotal:/ { printf "%d\n", $2 / 1048576 + 0.5 }' "$MEMINFO"
    else
        echo 0
    fi
}

# Is this AMD PCI device ID an RDNA2+ discrete Radeon (RX 6000/7000/9000,
# AI PRO R9700)? Ranges are the Navi 2x/3x/4x ID blocks; cards below 6 GiB
# in them (RX 6400/6500) are dropped by the VRAM test afterwards.
amd_rdna2_plus() {
    local id=$(( 16#${1#0x} ))
    { [ "$id" -ge $((16#73a0)) ] && [ "$id" -le $((16#73ff)) ]; } ||  # Navi 21/22/23
    { [ "$id" -ge $((16#7420)) ] && [ "$id" -le $((16#749f)) ]; } ||  # Navi 24, 31/32/33
    { [ "$id" -ge $((16#7550)) ] && [ "$id" -le $((16#755f)) ]; } ||  # Navi 48 (RX 9070, R9700)
    { [ "$id" -ge $((16#7590)) ] && [ "$id" -le $((16#759f)) ]; }     # Navi 44 (RX 9060)
}

# Best Strata-capable memory found so far: BEST_GIB, BEST_KIND (card|unified)
BEST_GIB=0
BEST_KIND=""
BEST_WHAT=""
consider() {  # consider <gib> <kind> <description>
    if [ "$1" -gt "$BEST_GIB" ]; then
        BEST_GIB="$1"; BEST_KIND="$2"; BEST_WHAT="$3"
    fi
}

# --- Apple silicon ---
if [ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "arm64" ]; then
    consider "$(ram_gib)" unified "Apple silicon"
fi

# --- PCI scan (Linux): display-class devices only (class 0x03xxxx) ---
HAS_NVIDIA=false
HAS_STRIX_HALO=false
STRIX_GIB=0
STRIX_GC=""  # graphics core version from amdgpu's own table, for kfd_gfx1151
for dev in "$SYSFS_ROOT"/bus/pci/devices/*; do
    [ -r "$dev/vendor" ] && [ -r "$dev/device" ] && [ -r "$dev/class" ] || continue
    vendor=$(cat "$dev/vendor" 2>/dev/null) || continue
    device=$(cat "$dev/device" 2>/dev/null) || continue
    class=$(cat "$dev/class" 2>/dev/null) || continue
    case "$class" in 0x03*) ;; *) continue ;; esac
    case "$vendor:$device" in
        0x10de:*)
            HAS_NVIDIA=true
            ;;
        0x1002:0x1586)
            HAS_STRIX_HALO=true
            gc="$dev/ip_discovery/die/0/GC/0"
            STRIX_GC="$(cat "$gc/major" "$gc/minor" "$gc/revision" 2>/dev/null | tr '\n' .)" || STRIX_GC=""
            # Unified memory = system RAM + the BIOS VRAM carve-out, which
            # MemTotal leaves out (a 128 GB box set to 96 GB VRAM shows ~31 GiB).
            carve=0
            [ -r "$dev/mem_info_vram_total" ] && carve=$(cat "$dev/mem_info_vram_total")
            STRIX_GIB=$(( $(ram_gib) + (carve + 536870912) / 1073741824 ))
            consider "$STRIX_GIB" unified "AMD Strix Halo (Radeon 8060S)"
            ;;
        0x1002:*)
            if amd_rdna2_plus "$device"; then
                if [ -r "$dev/mem_info_vram_total" ]; then
                    # Round to the nearest GiB: a "24 GB" card reports 23.98 GiB.
                    vram=$(( ($(cat "$dev/mem_info_vram_total") + 536870912) / 1073741824 ))
                    consider "$vram" card "AMD Radeon $device (${vram} GiB)"
                else
                    note "AMD Radeon $device found but the amdgpu driver reports no VRAM; using CPU"
                fi
            fi
            ;;
        0x8086:*)
            note "Intel GPU $device: not auto-supported by Strata (Intel Arc needs a container model prep)"
            ;;
    esac
done

# --- NVIDIA: compute capability and VRAM from the driver ---
if $HAS_NVIDIA; then
    if smi_out=$("$NVIDIA_SMI" --query-gpu=compute_cap,memory.total --format=csv,noheader,nounits 2>/dev/null) \
        && [ -n "$smi_out" ]; then
        while IFS=', ' read -r cap mib; do
            [ -n "$cap" ] || continue
            major=${cap%%.*}; minor=${cap#*.}
            cc=$(( major * 10 + minor ))
            gib=$(( (${mib%%.*} + 512) / 1024 ))  # nearest GiB: a 4090 reports 24564 MiB
            if [ "$cc" -ge 75 ]; then
                consider "$gib" card "NVIDIA compute ${cap} (${gib} GiB)"
            else
                note "NVIDIA compute ${cap} (${gib} GiB) is older than RTX 20 (7.5); using CPU"
            fi
        done <<< "$smi_out"
    else
        note "NVIDIA GPU present but nvidia-smi cannot query it (driver not loaded?); Strata needs a working driver, using CPU"
    fi
fi

# AMD Strix Halo (gfx1151), the only GPU Halogen's engine runs on: the PCI ID
# the scan above found, or a KFD topology node reporting gfx_target_version
# 110501 (gfx 11.5.1). The KFD node also means /dev/kfd is up, which the
# container needs, so a PCI match without one is reported.
# The kernel refuses to show a GPU's node to a container that was not given the
# GPU, which is how the Settings page runs this script. The node is there all
# the same, so a refused one counts when amdgpu's table says 11.5.1.
kfd_gfx1151() {
    local p text refused=false
    for p in "$SYSFS_ROOT"/class/kfd/kfd/topology/nodes/*/properties; do
        [ -e "$p" ] || continue
        if ! text="$(cat "$p" 2>/dev/null)"; then refused=true; continue; fi
        printf '%s\n' "$text" | grep -x 'gfx_target_version 110501' >/dev/null && return 0
    done
    $refused && [ "$STRIX_GC" = 11.5.1. ]
}
has_gfx1151() {
    kfd_gfx1151 && return 0
    if $HAS_STRIX_HALO; then
        note "Strix Halo (PCI 1002:1586) found, but no KFD topology node reports gfx1151; Halogen needs /dev/kfd (amdgpu with KFD)"
        return 0
    fi
    return 1
}

# --- Pack and context from memory ---
BACKEND=llamacpp
VARIANT="$KRULL_GGUF_VARIANT"
# 64K on CPU: Qwen4 keeps a KV cache in only 10 of its 40 layers (~10-20 KB
# per token, ~1.3 GB at 64K), and Claude Code's prompt plus krull-claude's
# ~33K compaction reserve does not fit in 16K.
CONTEXT=65536
if [ -n "$BEST_KIND" ]; then
    if [ "$BEST_KIND" = unified ] && [ "$BEST_GIB" -ge 96 ]; then
        BACKEND=strata; VARIANT=ultra;    CONTEXT=131072
    elif [ "$BEST_GIB" -ge 24 ]; then
        BACKEND=strata; VARIANT=balanced; CONTEXT=65536
    elif [ "$BEST_GIB" -ge 12 ]; then
        BACKEND=strata; VARIANT=compact;  CONTEXT=65536
    elif [ "$BEST_GIB" -ge 6 ]; then
        BACKEND=strata; VARIANT=compact;  CONTEXT=32768
    else
        note "$BEST_WHAT has ${BEST_GIB} GiB, below the 6 GiB every Qwen4 pack needs; using CPU"
    fi
fi

# halogen_context <model_dir> <main_file> <unified_gib>: prints the longest
# context Halogen should serve: the largest power of two from 1M down to
# 128K that the model's config allows (max_position_embeddings) and whose
# KV pool fits memory. Halogen's pool holds min(2 x context, 1M) positions
# (its entrypoint default), each about 1.25 x the fp16 K+V of the
# full-attention layers (Qwen4 35B-A3B: 10 of 40 layers, 20 KiB raw;
# Halogen measures 24.7 KiB). Memory left for the pool is the unified
# total less the weights and 40 GiB for the n-gram table's page cache
# (19 GiB), working memory (~13 GiB), the prompt cache and the OS. 128K
# when anything is unreadable, as before this was sized.
halogen_context() {
    command -v python3 >/dev/null 2>&1 || { echo 131072; return; }
    python3 -I -c '
import json, os, sys
d, main, gib = sys.argv[1], sys.argv[2], int(sys.argv[3] or 0)
try:
    c = json.load(open(os.path.join(d, "config.json")))
    t = c.get("text_config", c)
    max_pos = int(t["max_position_embeddings"])
    layers = int(t["num_hidden_layers"])
    types = t.get("layer_types")
    full = types.count("full_attention") if isinstance(types, list) else \
        layers // int(t.get("full_attention_interval", 1))
    per_pos = full * 2 * int(t["num_key_value_heads"]) * int(t["head_dim"]) * 2 * 1.25
    weights = os.path.getsize(main) / 2**30
except (OSError, ValueError, KeyError, TypeError, ZeroDivisionError):
    print(131072); sys.exit()
budget = (gib - weights - 40) * 2**30
ctx = 1 << 20
while ctx > 131072:
    pool = max(ctx, min(2 * ctx, 1 << 20))
    if ctx <= max_pos and pool * per_pos <= budget:
        break
    ctx //= 2
print(ctx)
' "$1" "$2" "$3" 2>/dev/null || echo 131072
}

# --- AMD Strix Halo: Halogen's published pack, when the box can hold it ---
# MODEL_FILE: the file the engine loads, relative to data/models.
# HALOGEN_DIR: the data/models folder krull-halogen mounts (halogen only).
MODEL_FILE=""
MMPROJ_FILE=""
DRAFT_FILE=""
DRAFT_TYPE=""
DRAFT_N_MAX=""
LORA_FILE=""
REASONING_EFFORT=""
HALOGEN_DIR=""
# MODEL: the model id Krull asks the engine for. CRUCIBLE_*: the folder
# krull-crucible mounts, its uncensored add-on and its user (crucible only).
MODEL="$KRULL_DEFAULT_MODEL"
CRUCIBLE_DIR=""
CRUCIBLE_ABLATE=""
CRUCIBLE_USER=""
if $HAS_STRIX_HALO; then
    # Only the KFD node counts here, not the PCI ID alone: without /dev/kfd
    # the container cannot start, and Strata is the engine that still runs.
    if [ "$STRIX_GIB" -lt "$KRULL_HGN_MIN_GIB" ]; then
        note "AMD Strix Halo has ${STRIX_GIB} GiB unified memory, below the ${KRULL_HGN_MIN_GIB} GiB Halogen's pack needs; keeping the pick for its memory"
    elif ! kfd_gfx1151; then
        note "Strix Halo (PCI 1002:1586) found, but no KFD topology node reports gfx1151; Halogen needs /dev/kfd (amdgpu with KFD), keeping the pick for its memory"
    else
        # 128K, as Strata's ultra pack on the same box. Halogen's default KV
        # pool (524,288 positions = 4 slots x 131072) holds it.
        BACKEND=halogen; VARIANT=hgn; CONTEXT=131072
        HALOGEN_DIR="$KRULL_HGN_DIR"
        MODEL_FILE="$KRULL_HGN_DIR/$KRULL_HGN_MAIN"
        note "Halogen on AMD Strix Halo (gfx1151, ${STRIX_GIB} GiB unified memory), published pack $KRULL_HGN_DIR"
    fi
fi

# --- Imported model: KRULL_ACTIVE_MODEL and its krull-model.json ---
# The name and the manifest's `main` end up in .env (sourced as bash by
# start.sh and update.sh) and in compose paths, so both must be plain
# names; anything else is refused with a warning and never written.

# read_manifest <name>: prints "<format> <main> <mmproj> <draft> <lora>" (- for
# none) for a valid $MODELS_DIR/<name>/krull-model.json, or the reason it is
# not and fails. <mmproj> is the manifest's mmproj, else the first files[]
# entry named mmproj*.gguf (GGUF only), <draft> the manifest's draft model
# (GGUF) or uncensored add-on (crucible), <lora> the one of its loras that
# KRULL_UNCENSORED or KRULL_ADDON picks (GGUF only); each is kept only if it is
# a plain relative path that exists. A draft can never be the main file.
read_manifest() {
    local dir="$MODELS_DIR/$1" out
    case "$1" in
        .*|*[!A-Za-z0-9._-]*) echo "the name is not a plain folder name"; return 1 ;;
    esac
    [ -f "$dir/krull-model.json" ] || { echo "$dir/krull-model.json is missing"; return 1; }
    command -v python3 >/dev/null 2>&1 || { echo "python3 is needed to read krull-model.json"; return 1; }
    out="$(python3 -I -c '
import json, re, sys
try:
    m = json.load(open(sys.argv[1]))
    fmt, engine, main = m["format"], m["engine"], m["main"]
    ok = (fmt, engine) in (("gguf", "llamacpp"), ("hgn", "halogen"), ("crucible", "crucible"))
except (OSError, ValueError, KeyError, TypeError):
    print("krull-model.json needs format, engine and main"); sys.exit(1)
if not ok:
    print("format/engine must be gguf/llamacpp, hgn/halogen or crucible/crucible"); sys.exit(1)
def plain(p):
    return isinstance(p, str) and re.fullmatch(r"[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*", p) \
        and not any(s in (".", "..") for s in p.split("/"))
if not plain(main):
    print("main must be a plain relative path inside the model folder"); sys.exit(1)
mmproj = m.get("mmproj") if fmt == "gguf" else ""
if not plain(mmproj) or mmproj == main: mmproj = ""
if fmt == "gguf" and not mmproj and isinstance(m.get("files"), list):
    for f in m["files"]:
        p = f.get("path") if isinstance(f, dict) else None
        name = p.rsplit("/", 1)[-1].lower() if isinstance(p, str) else ""
        if plain(p) and p != main and name.startswith("mmproj") and name.endswith(".gguf"):
            mmproj = p
            break
draft = m.get({"gguf": "draft", "crucible": "ablate"}.get(fmt))
if draft is not None and draft == main:
    print("main names the draft model, not the model itself"); sys.exit(1)
loras = m.get("loras") if fmt == "gguf" else None
loras = [l for l in loras if isinstance(l, dict) and plain(l.get("path")) and l["path"] != main] if isinstance(loras, list) else []
lora = next((l["path"] for l in loras if (l.get("uncensored") is True if sys.argv[2] == "1" else l["path"] == sys.argv[3])), "-")
print(fmt, main, mmproj or "-", draft if draft is not None and plain(draft) else "-", lora)
' "$dir/krull-model.json" "$UNCENSORED" "$ADDON")" || { echo "$out"; return 1; }
    local fmt main mmproj draft lora
    read -r fmt main mmproj draft lora <<< "$out"
    [ -f "$dir/$main" ] || { echo "its main file $main is missing"; return 1; }
    if [ "$mmproj" != - ] && [ ! -f "$dir/$mmproj" ]; then
        note "imported model $1: listed vision projector $mmproj is missing; starting without it"
        mmproj=-
    fi
    if [ "$draft" != - ] && [ ! -f "$dir/$draft" ]; then
        note "imported model $1: listed $([ "$fmt" = crucible ] && echo "uncensored add-on" || echo "draft model") $draft is missing; starting without it"
        draft=-
    fi
    if [ "$lora" != - ] && [ ! -f "$dir/$lora" ]; then
        note "imported model $1: listed add-on $lora is missing; using the normal version"
        lora=-
    fi
    echo "$fmt $main $mmproj $draft $lora"
}

# --- Imported GGUF: the GPU through Vulkan, or the CPU ---

# vulkan_gpu: finds the GPU llama.cpp's Vulkan build would use and sets
# VK_MIB (memory the model may take on it) and VK_WHAT; VK_MIB stays 0 when
# there is none. Wider than the Strata list above: any GPU whose kernel
# driver has a render node. A graphics card counts its own memory less 1 GiB
# for the desktop; a GPU that shares system RAM counts what its driver may
# use less 1 GiB, and leaves 8 GiB for the rest of the stack and an eighth
# of RAM for llama.cpp's prompt cache. A card wins over shared memory, as in llama.cpp.
VK_MIB=0
VK_WHAT=""
vulkan_gpu() {
    local dev vendor device class vram gtt pool room mib smi_out ram set_gib shared_mib=0 shared_what=""
    [ "$(uname -s)" != "Darwin" ] || return 0
    # The container needs /dev/dri itself. krull-home runs this script too and
    # cannot see the host's, so there the render node in sysfs has to do.
    if [ ! -e /.dockerenv ] || [ -n "${KRULL_DRI_DIR:-}" ]; then
        ls "$DRI_DIR"/renderD* >/dev/null 2>&1 || { why "no $DRI_DIR render node, so no GPU for llama.cpp"; return 0; }
    fi
    ram=$(( $(ram_gib) * 1024 ))
    set_gib="$(krull_env_get "$ENV_FILE" KRULL_GPU_MEM_GIB)"
    case "$set_gib" in *[!0-9]*) note "KRULL_GPU_MEM_GIB=$set_gib is not a whole number; ignored"; set_gib="" ;; esac
    for dev in "$SYSFS_ROOT"/bus/pci/devices/*; do
        [ -r "$dev/vendor" ] && [ -r "$dev/device" ] && [ -r "$dev/class" ] || continue
        vendor=$(cat "$dev/vendor" 2>/dev/null) || continue
        device=$(cat "$dev/device" 2>/dev/null) || continue
        class=$(cat "$dev/class" 2>/dev/null) || continue
        case "$class" in 0x03*) ;; *) continue ;; esac
        case "$vendor" in 0x1002|0x10de|0x8086) ;; *) continue ;; esac
        if ! ls -d "$dev"/drm/renderD* >/dev/null 2>&1; then
            why "GPU $vendor:$device has no render node (driver not loaded?); not used"
            continue
        fi
        mib=0; pool=0; room=$ram
        case "$vendor:$device" in
            0x1002:*)
                vram=0; gtt=0
                [ -r "$dev/mem_info_vram_total" ] && vram=$(( $(cat "$dev/mem_info_vram_total") / 1048576 ))
                [ -r "$dev/mem_info_gtt_total" ] && gtt=$(( $(cat "$dev/mem_info_gtt_total") / 1048576 ))
                # amdgpu has mem_busy_percent on graphics cards only, not on APUs.
                if [ -e "$dev/mem_busy_percent" ] || amd_rdna2_plus "$device"; then
                    mib=$(( vram - 1024 ))
                else
                    # The carve-out is the GPU's and not in MemTotal; GTT is
                    # the system RAM amdgpu lets the GPU use.
                    pool=$(( vram + gtt )); room=$(( ram + vram ))
                fi
                ;;
            0x10de:*)
                # Vulkan in a container needs NVIDIA's container runtime, which
                # docker-compose.gpu.yml asks for (start.sh makes the same test).
                if ! smi_out=$("$NVIDIA_SMI" --query-gpu=compute_cap,memory.total --format=csv,noheader,nounits 2>/dev/null) || [ -z "$smi_out" ]; then
                    why "NVIDIA GPU present but nvidia-smi cannot query it (driver not loaded?); not used"
                    continue
                elif ! docker info 2>/dev/null | grep -i nvidia >/dev/null; then
                    why "NVIDIA GPU present but Docker has no NVIDIA container runtime (install nvidia-container-toolkit); not used"
                    continue
                fi
                mib=$(( $(printf '%s\n' "$smi_out" | awk -F', *' '$2 + 0 > m { m = $2 + 0 } END { print int(m) }') - 1024 ))
                ;;
            0x8086:0x490[5-9]|0x8086:0x56*|0x8086:0xe2*)  # DG1, Arc A and B series
                if [ -z "$set_gib" ]; then
                    # llama.cpp would pick this card over any shared-memory GPU.
                    why "Intel Arc $device: its driver does not report the memory size; set KRULL_GPU_MEM_GIB in .env to use it"
                    VK_MIB=0; VK_WHAT=""
                    return 0
                fi
                mib=1
                ;;
            0x8086:*)
                pool=$(( ram * 3 / 4 ))  # the share Mesa's Intel driver offers
                ;;
        esac
        if [ -n "$set_gib" ]; then
            mib=$(( set_gib * 1024 - 1024 )); pool=0
        fi
        if [ "$pool" -gt 0 ]; then
            mib=$(( room - 8192 - ram / 8 ))
            [ "$mib" -le $(( pool - 1024 )) ] || mib=$(( pool - 1024 ))
            [ "$mib" -le "$shared_mib" ] || { shared_mib=$mib; shared_what="GPU $vendor:$device, shared memory"; }
        elif [ "$mib" -gt "$VK_MIB" ]; then
            VK_MIB=$mib; VK_WHAT="GPU $vendor:$device"
        fi
    done
    [ "$VK_MIB" -gt 0 ] || { VK_MIB=$shared_mib; VK_WHAT="$shared_what"; }
}

# gguf_plan <gpu_mib> <ram_gib> <dir> <main> <mmproj|-> <draft|-> <lora|->:
# reads the GGUF headers (plan in scripts/lib/model_files.py) and prints
# "<gpu_context> <cpu_context> <need_mib> <draft_type> <lora> <cpu_need_mib> <thinking_levels>".
# gpu_context is the longest context (the model's own limit, else in steps of
# 8K, from 1M down to 32K) whose weights, cache and working memory fit
# gpu_mib, or 0 when none does; need_mib is what that context (or 32K) takes.
# cpu_context is the same for system RAM, 64K at most as on the shipped GGUF,
# and cpu_need_mib what the model takes there.
# draft_type is llama.cpp's --spec-type for the draft, - without one, or the
# reason it is left out: unreadable, or nofit (the model fits only without it).
# lora is ok, - without one, or misfit, with the reason on a second line.
# thinking_levels are the reasoning_effort levels its chat template lists, any
# when it takes one without listing them, - when it has none.
# Cache per token, from llama.cpp's llama-kv-cache.cpp: fp16 keys and values
# of each full-attention layer; sliding-window layers keep only their window,
# recurrent layers nothing that grows. A layer of unknown kind counts in full.
# Working memory is fitted to one published run (a 30B with draft and vision
# at 128K on a Strix Halo, 24.4 GiB) and not measured here. Fails with the
# reason when the file cannot be read, and with status 3 when it is a draft or
# an add-on.
gguf_plan() {
    command -v python3 >/dev/null 2>&1 || { echo "python3 is needed to read the GGUF"; return 1; }
    python3 -I -B "$SCRIPT_DIR/lib/model_files.py" plan "$@" 2>/dev/null
}

# Which version of the model to use (see the top of this file). KRULL_ADDON
# reaches python only as an argument, and only a path the manifest lists.
UNCENSORED="$(krull_env_get "$ENV_FILE" KRULL_UNCENSORED)"
ADDON="$(krull_env_get "$ENV_FILE" KRULL_ADDON)"
PLAN_NEED=""
ACTIVE_MODEL="$(krull_env_get "$ENV_FILE" KRULL_ACTIVE_MODEL)"
if [ -n "$ACTIVE_MODEL" ]; then
    if MANIFEST="$(read_manifest "$ACTIVE_MODEL")"; then
        read -r FORMAT MAIN MMPROJ DRAFT LORA <<< "$MANIFEST"
        PLAN=""; PLAN_STATUS=0
        if [ "$FORMAT" = gguf ]; then
            FORCE_CPU="$(krull_env_get "$ENV_FILE" KRULL_GGUF_CPU)"
            [ "$FORCE_CPU" = 1 ] || vulkan_gpu
            PLAN="$(gguf_plan "$VK_MIB" "$(ram_gib)" "$MODELS_DIR/$ACTIVE_MODEL" "$MAIN" "$MMPROJ" "$DRAFT" "$LORA")" || PLAN_STATUS=$?
        fi
        if [ "$PLAN_STATUS" -eq 3 ]; then
            why "KRULL_ACTIVE_MODEL=$ACTIVE_MODEL ignored: $MAIN: $PLAN; using the engine picked above"
        elif [ "$FORMAT" = gguf ]; then
            # llama.cpp loads it, on the GPU when it fits and else on the CPU,
            # as the shipped GGUF; Strata serves only its own packs.
            # KRULL_MODEL_VARIANT keeps naming the shipped GGUF, which
            # ./krull install-model and the Settings page read.
            BACKEND=llamacpp; VARIANT="$KRULL_GGUF_VARIANT"; CONTEXT=65536
            LORA_STATE=""; CPU_NEED=0; LEVELS=-
            MODEL_FILE="$ACTIVE_MODEL/$MAIN"
            HALOGEN_DIR=""
            [ "$MMPROJ" = - ] || MMPROJ_FILE="$ACTIVE_MODEL/$MMPROJ"
            [ "$PLAN_STATUS" -ne 0 ] || read -r _ _ _ _ LORA_STATE CPU_NEED LEVELS <<< "$PLAN"
            if [ "$(uname -s)" = "Darwin" ]; then
                :  # Docker on macOS has no GPU: the CPU at 64K
            elif [ "$PLAN_STATUS" -ne 0 ]; then
                why "imported model $ACTIVE_MODEL: ${PLAN:-its GGUF metadata cannot be read}; using the CPU at context $CONTEXT"
            else
                read -r GPU_CONTEXT CONTEXT NEED_MIB DRAFT_KIND _ <<< "$PLAN"
                if [ "$FORCE_CPU" = 1 ]; then
                    why "KRULL_GGUF_CPU=1: the imported GGUF runs on the CPU"
                elif [ "$GPU_CONTEXT" -gt 0 ]; then
                    BACKEND=vulkan; CONTEXT="$GPU_CONTEXT"
                    case "$DRAFT_KIND" in
                        draft-*) DRAFT_FILE="$ACTIVE_MODEL/$DRAFT"; DRAFT_TYPE="$DRAFT_KIND" ;;
                        nofit) why "the model fits the GPU only without its draft model $DRAFT; starting without it" ;;
                        unreadable) why "draft model $DRAFT cannot be read; starting without it" ;;
                    esac
                    PLAN_NEED="$NEED_MIB"
                    note "$VK_WHAT: about $NEED_MIB of $VK_MIB MiB at context $CONTEXT"
                elif [ "$VK_MIB" -gt 0 ]; then
                    why "$VK_WHAT: the model needs about $NEED_MIB MiB and $VK_MIB MiB is there; using the CPU"
                fi
            fi
            if [ "$BACKEND" != vulkan ] && [ "$CPU_NEED" -gt $(( $(ram_gib) * 1024 )) ]; then
                why "the model needs about $(( CPU_NEED / 1024 )) GiB of memory and this machine has $(ram_gib) GiB, so it would be read from disk all the time and be very slow"
            fi
            if [ "$LORA" = - ]; then
                [ "$UNCENSORED" != 1 ] || note "KRULL_UNCENSORED=1, but $ACTIVE_MODEL has no uncensored add-on; using the normal version"
                [ "$UNCENSORED" = 1 ] || [ -z "$ADDON" ] || note "KRULL_ADDON is not an add-on of $ACTIVE_MODEL; using the normal version"
            elif [ "$LORA_STATE" = ok ]; then
                LORA_FILE="$ACTIVE_MODEL/$LORA"
            else
                why "add-on $LORA left out: $([ "$PLAN_STATUS" -eq 0 ] && printf '%s\n' "$PLAN" | sed -n 2p || echo "the model's own metadata cannot be read"); using the normal version"
            fi
            # A block-drafting model proposes a block at once; llama.cpp would
            # use 3 tokens of it. 6 was the best of the published runs, and
            # took one 30B from 13 to 18-31 tokens/s here (3 was not measured).
            [ "$DRAFT_TYPE" != draft-dflash ] || DRAFT_N_MAX=6
            # How hard a model with thinking levels thinks when a request does not
            # say. Left alone, a template may take its highest.
            THINKING="$(krull_env_get "$ENV_FILE" KRULL_THINKING_LEVEL)"
            # Not every model has medium (Qwen4 does not): those keep their default.
            [ -n "$THINKING" ] || case ",$LEVELS," in ,any,|*,medium,*) THINKING=medium ;; *) THINKING=default ;; esac
            if [ "$LEVELS" != - ] && [ "$THINKING" != default ]; then
                case "$THINKING" in
                    minimal|low|medium|high|xhigh|max)
                        case ",$LEVELS," in
                            ,any,|*",$THINKING,"*) REASONING_EFFORT="$THINKING"; note "thinking level $THINKING (KRULL_THINKING_LEVEL)" ;;
                            *) why "this model has no thinking level $THINKING (it has ${LEVELS//,/, }); using its own default" ;;
                        esac ;;
                    *) why "KRULL_THINKING_LEVEL is not a thinking level; using the model's own default" ;;
                esac
            fi
            if [ "$BACKEND" != vulkan ] && [ "$DRAFT" != - ]; then
                why "draft model $DRAFT is used on the GPU only"
            fi
            note "imported GGUF model $ACTIVE_MODEL ($MAIN$([ "$MMPROJ" = - ] || echo ", vision $MMPROJ")${DRAFT_FILE:+, draft $DRAFT}${LORA_FILE:+, add-on $LORA}) on llama.cpp"
        elif [ "$FORMAT" = crucible ]; then
            # Its container needs /dev/kfd, so the PCI ID alone is not enough.
            if ! kfd_gfx1151; then
                $HAS_STRIX_HALO && WHY="found a Strix Halo, but its GPU driver's compute interface (/dev/kfd) is not up" \
                    || WHY="this machine has no AMD Strix Halo GPU (gfx1151)"
                why "imported model $ACTIVE_MODEL runs only on Crucible, on an AMD Strix Halo: $WHY; using the engine picked above"
            elif [ "$STRIX_GIB" -lt "$KRULL_CRUCIBLE_MIN_GIB" ]; then
                why "imported model $ACTIVE_MODEL needs ${KRULL_CRUCIBLE_MIN_GIB} GiB of unified memory on Crucible and this machine has ${STRIX_GIB}; using the engine picked above"
            else
                BACKEND=crucible; VARIANT=crucible; CONTEXT="$KRULL_CRUCIBLE_CONTEXT"
                MODEL="$KRULL_CRUCIBLE_MODEL"
                MODEL_FILE="$ACTIVE_MODEL/$MAIN"
                HALOGEN_DIR=""
                CRUCIBLE_DIR="$ACTIVE_MODEL"
                # The engine runs as the folder's owner, with no capabilities.
                CRUCIBLE_USER="$(stat -c %u:%g "$MODELS_DIR/$ACTIVE_MODEL")"
                [ "$DRAFT" = - ] || CRUCIBLE_ABLATE="$ACTIVE_MODEL/$DRAFT"
                WHICH="the normal version"
                if [ "$UNCENSORED" = 1 ]; then
                    if [ -n "$CRUCIBLE_ABLATE" ]; then
                        MODEL="$MODEL-ablit"; WHICH="the uncensored version (KRULL_UNCENSORED=1)"
                    else
                        note "KRULL_UNCENSORED=1, but $ACTIVE_MODEL has no uncensored add-on; using the normal version"
                    fi
                fi
                note "imported model $ACTIVE_MODEL on Crucible (gfx1151, ${STRIX_GIB} GiB unified memory), $WHICH"
            fi
        elif has_gfx1151; then
            # 128K, as Strata's ultra pack on the same box. Halogen's KV pool
            # (HALOGEN_KV_SLOTS x context) must hold it: checked on the Z13.
            BACKEND=halogen; VARIANT=hgn; CONTEXT=131072
            MODEL_FILE="$ACTIVE_MODEL/$MAIN"
            HALOGEN_DIR="$ACTIVE_MODEL"
            note "imported Halogen model $ACTIVE_MODEL ($MAIN) on Halogen (gfx1151)"
        else
            why "imported Halogen model $ACTIVE_MODEL needs an AMD Strix Halo GPU (gfx1151), which this machine lacks; using the engine picked above"
        fi
    else
        why "KRULL_ACTIVE_MODEL=$ACTIVE_MODEL ignored: $MANIFEST; using the engine picked above"
    fi
fi

if [ "$BACKEND" = halogen ]; then
    # Sized from the model and the machine, not fixed (see halogen_context).
    CONTEXT="$(halogen_context "$MODELS_DIR/$HALOGEN_DIR" "$MODELS_DIR/$MODEL_FILE" "$STRIX_GIB")"
    note "Halogen context $CONTEXT (model limit, KV per token and ${STRIX_GIB} GiB unified memory)"
    UPSTREAM_URL="http://krull-halogen:8731/v1"
    TIMEOUT=""      # GPU engine: the proxy keeps its own 180/300 s defaults
elif [ "$BACKEND" = crucible ]; then
    UPSTREAM_URL="http://krull-crucible:8790/v1"
    TIMEOUT=""      # as Halogen; a 15K-token prompt took 11.6 s to read
elif [ "$BACKEND" = strata ]; then
    note "Strata on $BEST_WHAT (${BEST_GIB} GiB ${BEST_KIND} memory)"
    UPSTREAM_URL="http://host.docker.internal:${STRATA_PORT}/v1"
    TIMEOUT=""      # unset: the proxy keeps its own 180/300 s defaults
elif [ "$BACKEND" = vulkan ]; then
    note "llama.cpp llama-server on the GPU (Vulkan)"
    UPSTREAM_URL="http://krull-llm-vulkan:8090/v1"
    # As on the CPU, and llama-server's own limit: a long prompt can take many
    # minutes to read (published: 111K tokens in 7 min on a Strix Halo), past
    # the proxy's 300 s, and a reply that is not streamed is silent meanwhile.
    TIMEOUT=3600
else
    note "llama.cpp llama-server on the CPU"
    UPSTREAM_URL="http://krull-llm:8090/v1"
    TIMEOUT=3600    # CPU prefill: a ~15.5K-token prompt measured 22 min on an i7-10510U (11.6 tok/s)
fi

# Thinking, for the model in use: how many tokens a reply may think before the
# engine ends the thinking and the model answers (sse-proxy and Halogen, and
# llama.cpp on the GPU), the sampling the model's makers give, and whether
# OpenCode is shown the thinking. A model counts as thinking when its chat
# template has a thinking switch, and when no template is found (Strata, the
# starter GGUF), since the starter model thinks.
THINKS=-; SAMPLING=-; SAMPLING_FROM=-; MODEL_SAMPLING=""
if [ -n "$MODEL_FILE" ] && command -v python3 >/dev/null 2>&1; then
    read -r THINKS SAMPLING SAMPLING_FROM <<< "$(python3 -I -B "$SCRIPT_DIR/lib/model_files.py" thinking \
        "$MODELS_DIR/$(dirname "$MODEL_FILE")" "$(basename "$MODEL_FILE")" 2>/dev/null || echo "- - -")"
    # Halogen reads generation_config.json itself; on the other engines this is
    # shown on the Settings page only.
    if [ "$SAMPLING" != - ]; then MODEL_SAMPLING="$SAMPLING"; note "the model's own sampling: ${SAMPLING//,/, } ($SAMPLING_FROM)"
    else MODEL_SAMPLING=engine-defaults; fi
fi
[ "$THINKS" != no ] || note "the model's chat template has no thinking switch: no thinking limit, and OpenCode is not shown thinking"
# A quarter of the window at most: the answer still needs room after it.
THINKING_LIMIT=""
[ "$THINKS" = no ] || THINKING_LIMIT=$(( CONTEXT / 4 < 32768 ? CONTEXT / 4 : 32768 ))
MAX_THINKING="$(krull_env_get "$ENV_FILE" KRULL_MAX_THINKING_TOKENS)"
case "$MAX_THINKING" in
    "") ;;
    0*|*[!0-9]*) why "KRULL_MAX_THINKING_TOKENS is not a whole number above 0; using the suggested ${THINKING_LIMIT:-none}" ;;
    *) THINKING_LIMIT="$MAX_THINKING"; note "thinking limit $THINKING_LIMIT tokens (KRULL_MAX_THINKING_TOKENS)" ;;
esac
OPENCODE_THINKING=1
[ "$THINKS" != no ] || OPENCODE_THINKING=0
SHOW_THINKING="$(krull_env_get "$ENV_FILE" KRULL_SHOW_THINKING)"
case "$SHOW_THINKING" in
    "") ;;
    0|1) OPENCODE_THINKING="$SHOW_THINKING" ;;
    *) why "KRULL_SHOW_THINKING is neither 1 nor 0; OpenCode is $([ "$OPENCODE_THINKING" = 1 ] || echo "not ")shown the thinking" ;;
esac
case "$(krull_env_get "$ENV_FILE" KRULL_THINKING_SAMPLING)" in
    ""|model|krull) ;;
    *) why "KRULL_THINKING_SAMPLING is neither model nor krull; the model's own sampling is used" ;;
esac

# No compaction limit: Claude Code and OpenCode compact on their own, given
# KRULL_CONTEXT, and the proxy only guards against a request past it.
KEYS=(KRULL_BACKEND KRULL_MODEL KRULL_MODEL_VARIANT KRULL_CONTEXT UPSTREAM_API UPSTREAM_URL)
VALUES=("$BACKEND" "$MODEL" "$VARIANT" "$CONTEXT" openai "$UPSTREAM_URL")
for i in "${!KEYS[@]}"; do
    echo "${KEYS[$i]}=${VALUES[$i]}"
done
echo "UPSTREAM_TIMEOUT_SECONDS=$TIMEOUT"
# KRULL_MODEL_FILE: the file the engine loads, relative to data/models; for
# an imported model or the shipped Halogen pack (compose falls back to the
# shipped GGUF without it).
if [ -n "$MODEL_FILE" ]; then echo "KRULL_MODEL_FILE=$MODEL_FILE"; fi
# KRULL_HALOGEN_DIR: the one data/models folder krull-halogen mounts.
if [ -n "$HALOGEN_DIR" ]; then echo "KRULL_HALOGEN_DIR=$HALOGEN_DIR"; fi
# KRULL_CRUCIBLE_DIR / _USER / _ABLATE: the folder krull-crucible mounts, the
# uid:gid it runs as, and the uncensored add-on when the model has one.
if [ -n "$CRUCIBLE_DIR" ]; then
    echo "KRULL_CRUCIBLE_DIR=$CRUCIBLE_DIR"; echo "KRULL_CRUCIBLE_USER=$CRUCIBLE_USER"
    if [ -n "$CRUCIBLE_ABLATE" ]; then echo "KRULL_CRUCIBLE_ABLATE=$CRUCIBLE_ABLATE"; fi
fi
# KRULL_MMPROJ_FILE: an imported GGUF's vision projector (llama.cpp --mmproj).
if [ -n "$MMPROJ_FILE" ]; then echo "KRULL_MMPROJ_FILE=$MMPROJ_FILE"; fi
# KRULL_DRAFT_FILE / KRULL_DRAFT_TYPE: an imported GGUF's draft model and its
# kind (llama.cpp --model-draft and --spec-type), on the GPU only, and how
# many tokens it proposes at a time (--spec-draft-n-max) when Krull sets that.
if [ -n "$DRAFT_FILE" ]; then echo "KRULL_DRAFT_FILE=$DRAFT_FILE"; echo "KRULL_DRAFT_TYPE=$DRAFT_TYPE"; fi
if [ -n "$DRAFT_N_MAX" ]; then echo "KRULL_DRAFT_N_MAX=$DRAFT_N_MAX"; fi
# KRULL_LORA_FILE: the LoRA add-on of the version in use (llama.cpp --lora).
if [ -n "$LORA_FILE" ]; then echo "KRULL_LORA_FILE=$LORA_FILE"; fi
# KRULL_REASONING_EFFORT: the thinking level of requests that name none (llama.cpp --reasoning-effort).
if [ -n "$REASONING_EFFORT" ]; then echo "KRULL_REASONING_EFFORT=$REASONING_EFFORT"; fi
# KRULL_THINKING_LIMIT: thinking tokens a reply may use, none for a model that
# cannot think. KRULL_MODEL_SAMPLING: the model's own sampling, or
# engine-defaults. KRULL_OPENCODE_THINKING: 1 shows OpenCode the thinking.
if [ -n "$THINKING_LIMIT" ]; then echo "KRULL_THINKING_LIMIT=$THINKING_LIMIT"; fi
if [ -n "$MODEL_SAMPLING" ]; then echo "KRULL_MODEL_SAMPLING=$MODEL_SAMPLING"; fi
echo "KRULL_OPENCODE_THINKING=$OPENCODE_THINKING"
# KRULL_LLM_HOST: the container llm-relay forwards to (krull-llm without it).
LLM_HOST=""
if [ "$BACKEND" = vulkan ]; then LLM_HOST=krull-llm-vulkan; echo "KRULL_LLM_HOST=$LLM_HOST"; fi

# COMPOSE_PROFILES: `cpu` starts the krull-llm container (llamacpp only),
# `vulkan` krull-llm-vulkan (vulkan only), `halogen` the krull-halogen
# container (halogen only), `crucible` krull-crucible (crucible only).
# Any other profile already in the list (e.g. legacy-ollama) is kept.
PROFILES=""
IFS=',' read -r -a existing <<< "$(krull_env_get "$ENV_FILE" COMPOSE_PROFILES)"
for p in ${existing[@]+"${existing[@]}"}; do  # bash 3.2-safe empty array
    [ -n "$p" ] && [ "$p" != cpu ] && [ "$p" != vulkan ] && [ "$p" != halogen ] && [ "$p" != crucible ] && PROFILES="${PROFILES:+$PROFILES,}$p"
done
[ "$BACKEND" = llamacpp ] && PROFILES="${PROFILES:+$PROFILES,}cpu"
[ "$BACKEND" = vulkan ] && PROFILES="${PROFILES:+$PROFILES,}vulkan"
[ "$BACKEND" = halogen ] && PROFILES="${PROFILES:+$PROFILES,}halogen"
[ "$BACKEND" = crucible ] && PROFILES="${PROFILES:+$PROFILES,}crucible"
echo "COMPOSE_PROFILES=$PROFILES"

if [ "${KRULL_PLAN:-}" = 1 ]; then
    if [ -n "$PLAN_NEED" ]; then echo "PLAN_NEED_MIB=$PLAN_NEED"; echo "PLAN_HAVE_MIB=$VK_MIB"; fi
    for p in ${WHY_NOTES[@]+"${WHY_NOTES[@]}"}; do echo "PLAN_NOTE=$p"; done
fi

if [ "$WRITE" -eq 1 ]; then
    if [ ! -f "$ENV_FILE" ]; then
        if [ -f "$PROJECT_DIR/.env.sample" ]; then
            cp "$PROJECT_DIR/.env.sample" "$ENV_FILE"
        else
            touch "$ENV_FILE"
        fi
    fi
    for i in "${!KEYS[@]}"; do
        krull_env_set "$ENV_FILE" "${KEYS[$i]}" "${VALUES[$i]}"
    done
    if [ -n "$TIMEOUT" ]; then
        krull_env_set "$ENV_FILE" UPSTREAM_TIMEOUT_SECONDS "$TIMEOUT"
    else
        krull_env_unset "$ENV_FILE" UPSTREAM_TIMEOUT_SECONDS
    fi
    # KRULL_ACTIVE_MODEL is the user's choice and is never touched here.
    if [ -n "$MODEL_FILE" ]; then
        krull_env_set "$ENV_FILE" KRULL_MODEL_FILE "$MODEL_FILE"
    else
        krull_env_unset "$ENV_FILE" KRULL_MODEL_FILE
    fi
    if [ -n "$MMPROJ_FILE" ]; then
        krull_env_set "$ENV_FILE" KRULL_MMPROJ_FILE "$MMPROJ_FILE"
    else
        krull_env_unset "$ENV_FILE" KRULL_MMPROJ_FILE
    fi
    if [ -n "$DRAFT_FILE" ]; then
        krull_env_set "$ENV_FILE" KRULL_DRAFT_FILE "$DRAFT_FILE"
        krull_env_set "$ENV_FILE" KRULL_DRAFT_TYPE "$DRAFT_TYPE"
    else
        krull_env_unset "$ENV_FILE" KRULL_DRAFT_FILE
        krull_env_unset "$ENV_FILE" KRULL_DRAFT_TYPE
    fi
    if [ -n "$DRAFT_N_MAX" ]; then
        krull_env_set "$ENV_FILE" KRULL_DRAFT_N_MAX "$DRAFT_N_MAX"
    else
        krull_env_unset "$ENV_FILE" KRULL_DRAFT_N_MAX
    fi
    if [ -n "$LORA_FILE" ]; then
        krull_env_set "$ENV_FILE" KRULL_LORA_FILE "$LORA_FILE"
    else
        krull_env_unset "$ENV_FILE" KRULL_LORA_FILE
    fi
    if [ -n "$REASONING_EFFORT" ]; then
        krull_env_set "$ENV_FILE" KRULL_REASONING_EFFORT "$REASONING_EFFORT"
    else
        krull_env_unset "$ENV_FILE" KRULL_REASONING_EFFORT
    fi
    if [ -n "$THINKING_LIMIT" ]; then
        krull_env_set "$ENV_FILE" KRULL_THINKING_LIMIT "$THINKING_LIMIT"
    else
        krull_env_unset "$ENV_FILE" KRULL_THINKING_LIMIT
    fi
    if [ -n "$MODEL_SAMPLING" ]; then
        krull_env_set "$ENV_FILE" KRULL_MODEL_SAMPLING "$MODEL_SAMPLING"
    else
        krull_env_unset "$ENV_FILE" KRULL_MODEL_SAMPLING
    fi
    krull_env_set "$ENV_FILE" KRULL_OPENCODE_THINKING "$OPENCODE_THINKING"
    if [ -n "$LLM_HOST" ]; then
        krull_env_set "$ENV_FILE" KRULL_LLM_HOST "$LLM_HOST"
    else
        krull_env_unset "$ENV_FILE" KRULL_LLM_HOST
    fi
    if [ -n "$HALOGEN_DIR" ]; then
        krull_env_set "$ENV_FILE" KRULL_HALOGEN_DIR "$HALOGEN_DIR"
    else
        krull_env_unset "$ENV_FILE" KRULL_HALOGEN_DIR
    fi
    if [ -n "$CRUCIBLE_DIR" ]; then
        krull_env_set "$ENV_FILE" KRULL_CRUCIBLE_DIR "$CRUCIBLE_DIR"
        krull_env_set "$ENV_FILE" KRULL_CRUCIBLE_USER "$CRUCIBLE_USER"
    else
        krull_env_unset "$ENV_FILE" KRULL_CRUCIBLE_DIR
        krull_env_unset "$ENV_FILE" KRULL_CRUCIBLE_USER
    fi
    if [ -n "$CRUCIBLE_ABLATE" ]; then
        krull_env_set "$ENV_FILE" KRULL_CRUCIBLE_ABLATE "$CRUCIBLE_ABLATE"
    else
        krull_env_unset "$ENV_FILE" KRULL_CRUCIBLE_ABLATE
    fi
    # The AMD GPU containers' group_add falls back to the names video/render,
    # which Docker resolves in the image's /etc/group, not the host's; an
    # image with no `render` group refuses to start ("unable to find group
    # render"). Record the host devices' numeric owners so every compose up
    # gets ids: render from the render node (it also owns /dev/kfd here),
    # video from the card node. Compose refuses two equal group_add entries,
    # so a video id equal to render is not written (the name stays). Only
    # where the devices are visible (the host, not krull-home), and never
    # over a value the user set.
    if [ -e /dev/kfd ]; then
        RENDER_NODE="$(ls /dev/dri/renderD* 2>/dev/null | head -1)"
        CARD_NODE="$(ls /dev/dri/card* 2>/dev/null | head -1)"
        RENDER_GID="$(krull_env_get "$ENV_FILE" KRULL_RENDER_GID)"
        if [ -z "$RENDER_GID" ]; then
            RENDER_GID="$(stat -c %g "${RENDER_NODE:-/dev/kfd}")"
            krull_env_set "$ENV_FILE" KRULL_RENDER_GID "$RENDER_GID"
        fi
        if [ -z "$(krull_env_get "$ENV_FILE" KRULL_VIDEO_GID)" ] && [ -n "$CARD_NODE" ]; then
            VIDEO_GID="$(stat -c %g "$CARD_NODE")"
            if [ "$VIDEO_GID" != "$RENDER_GID" ]; then
                krull_env_set "$ENV_FILE" KRULL_VIDEO_GID "$VIDEO_GID"
            fi
        fi
    fi
    if [ -n "$PROFILES" ]; then
        krull_env_set "$ENV_FILE" COMPOSE_PROFILES "$PROFILES"
    else
        krull_env_unset "$ENV_FILE" COMPOSE_PROFILES
    fi
    note "written to $ENV_FILE"
fi
