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
#   gguf -> llama.cpp (krull-llm), KRULL_MODEL_FILE=<name>/<main>
#   hgn  -> Halogen (krull-halogen, profile halogen) on AMD Strix Halo
#           (gfx1151, PCI ID or KFD node, any memory) only; elsewhere a
#           warning and the pick above.
# A missing or invalid manifest is a warning and the pick above. This script
# never writes KRULL_ACTIVE_MODEL; it removes KRULL_MODEL_FILE (and
# KRULL_MMPROJ_FILE) when neither an imported model nor the shipped Halogen
# pack is in use. KRULL_HALOGEN_DIR names the one data/models folder
# krull-halogen mounts (the imported model's, or the shipped pack's).
#
# Test overrides (env): KRULL_SYSFS_ROOT (default /sys; the PCI scan and the
# KFD topology under class/kfd both read below it), KRULL_MEMINFO
# (default /proc/meminfo), KRULL_STRATA_PORT (default .env, then 8080),
# KRULL_NVIDIA_SMI (default nvidia-smi), KRULL_ENV_FILE
# (default .env next to the repo root), KRULL_MODELS_DIR
# (default data/models next to the repo root).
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
    -h|--help) sed -n '2,47p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
esac

STRATA_PORT="$(krull_strata_port "$ENV_FILE")"
SYSFS_ROOT="${KRULL_SYSFS_ROOT:-/sys}"
MEMINFO="${KRULL_MEMINFO:-/proc/meminfo}"
NVIDIA_SMI="${KRULL_NVIDIA_SMI:-nvidia-smi}"
MODELS_DIR="${KRULL_MODELS_DIR:-$PROJECT_DIR/data/models}"

note() { echo "# $*" >&2; }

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
kfd_gfx1151() {
    local p
    for p in "$SYSFS_ROOT"/class/kfd/kfd/topology/nodes/*/properties; do
        [ -r "$p" ] && grep -qx 'gfx_target_version 110501' "$p" && return 0
    done
    return 1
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
HALOGEN_DIR=""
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

# read_manifest <name>: prints "<format> <main> [<mmproj>]" for a valid
# $MODELS_DIR/<name>/krull-model.json, or the reason it is not and fails.
# <mmproj> is the first files[] entry named mmproj*.gguf (GGUF only), kept
# only if it is a plain relative path that exists.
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
    ok = (fmt, engine) in (("gguf", "llamacpp"), ("hgn", "halogen"))
except (OSError, ValueError, KeyError, TypeError):
    print("krull-model.json needs format, engine and main"); sys.exit(1)
if not ok:
    print("format/engine must be gguf/llamacpp or hgn/halogen"); sys.exit(1)
def plain(p):
    return isinstance(p, str) and re.fullmatch(r"[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*", p) \
        and not any(s in (".", "..") for s in p.split("/"))
if not plain(main):
    print("main must be a plain relative path inside the model folder"); sys.exit(1)
mmproj = ""
if fmt == "gguf" and isinstance(m.get("files"), list):
    for f in m["files"]:
        p = f.get("path") if isinstance(f, dict) else None
        name = p.rsplit("/", 1)[-1].lower() if isinstance(p, str) else ""
        if plain(p) and p != main and name.startswith("mmproj") and name.endswith(".gguf"):
            mmproj = p
            break
print(fmt, main, mmproj)
' "$dir/krull-model.json")" || { echo "$out"; return 1; }
    local fmt main mmproj
    read -r fmt main mmproj <<< "$out"
    [ -f "$dir/$main" ] || { echo "its main file $main is missing"; return 1; }
    if [ -n "$mmproj" ] && [ ! -f "$dir/$mmproj" ]; then
        note "imported model $1: listed vision projector $mmproj is missing; starting without it"
        mmproj=""
    fi
    echo "$fmt $main${mmproj:+ $mmproj}"
}

ACTIVE_MODEL="$(krull_env_get "$ENV_FILE" KRULL_ACTIVE_MODEL)"
if [ -n "$ACTIVE_MODEL" ]; then
    if MANIFEST="$(read_manifest "$ACTIVE_MODEL")"; then
        read -r FORMAT MAIN MMPROJ <<< "$MANIFEST"
        if [ "$FORMAT" = gguf ]; then
            # llama.cpp loads it on the CPU, as the shipped GGUF; Strata serves
            # only its own packs. KRULL_MODEL_VARIANT keeps naming the shipped
            # GGUF, which ./krull install-model and the Settings page read.
            BACKEND=llamacpp; VARIANT="$KRULL_GGUF_VARIANT"; CONTEXT=65536
            MODEL_FILE="$ACTIVE_MODEL/$MAIN"
            HALOGEN_DIR=""
            [ -n "$MMPROJ" ] && MMPROJ_FILE="$ACTIVE_MODEL/$MMPROJ"
            note "imported GGUF model $ACTIVE_MODEL ($MAIN${MMPROJ:+, vision $MMPROJ}) on llama.cpp"
        elif has_gfx1151; then
            # 128K, as Strata's ultra pack on the same box. Halogen's KV pool
            # (HALOGEN_KV_SLOTS x context) must hold it: checked on the Z13.
            BACKEND=halogen; VARIANT=hgn; CONTEXT=131072
            MODEL_FILE="$ACTIVE_MODEL/$MAIN"
            HALOGEN_DIR="$ACTIVE_MODEL"
            note "imported Halogen model $ACTIVE_MODEL ($MAIN) on Halogen (gfx1151)"
        else
            note "imported Halogen model $ACTIVE_MODEL needs an AMD Strix Halo GPU (gfx1151), which this machine lacks; using the engine picked above"
        fi
    else
        note "KRULL_ACTIVE_MODEL=$ACTIVE_MODEL ignored: $MANIFEST; using the engine picked above"
    fi
fi

if [ "$BACKEND" = halogen ]; then
    # Sized from the model and the machine, not fixed (see halogen_context).
    CONTEXT="$(halogen_context "$MODELS_DIR/$HALOGEN_DIR" "$MODELS_DIR/$MODEL_FILE" "$STRIX_GIB")"
    note "Halogen context $CONTEXT (model limit, KV per token and ${STRIX_GIB} GiB unified memory)"
    UPSTREAM_URL="http://krull-halogen:8731/v1"
    TIMEOUT=""      # GPU engine: the proxy keeps its own 180/300 s defaults
elif [ "$BACKEND" = strata ]; then
    note "Strata on $BEST_WHAT (${BEST_GIB} GiB ${BEST_KIND} memory)"
    UPSTREAM_URL="http://host.docker.internal:${STRATA_PORT}/v1"
    TIMEOUT=""      # unset: the proxy keeps its own 180/300 s defaults
else
    note "llama.cpp llama-server on the CPU"
    UPSTREAM_URL="http://krull-llm:8090/v1"
    TIMEOUT=3600    # CPU prefill: a ~15.5K-token prompt measured 22 min on an i7-10510U (11.6 tok/s)
fi

# No compaction limit: Claude Code and OpenCode compact on their own, given
# KRULL_CONTEXT, and the proxy only guards against a request past it.
KEYS=(KRULL_BACKEND KRULL_MODEL KRULL_MODEL_VARIANT KRULL_CONTEXT UPSTREAM_API UPSTREAM_URL)
VALUES=("$BACKEND" "$KRULL_DEFAULT_MODEL" "$VARIANT" "$CONTEXT" openai "$UPSTREAM_URL")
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
# KRULL_MMPROJ_FILE: an imported GGUF's vision projector (llama.cpp --mmproj).
if [ -n "$MMPROJ_FILE" ]; then echo "KRULL_MMPROJ_FILE=$MMPROJ_FILE"; fi

# COMPOSE_PROFILES: `cpu` starts the krull-llm container (llamacpp only),
# `halogen` the krull-halogen container (halogen only).
# Any other profile already in the list (e.g. legacy-ollama) is kept.
PROFILES=""
IFS=',' read -r -a existing <<< "$(krull_env_get "$ENV_FILE" COMPOSE_PROFILES)"
for p in ${existing[@]+"${existing[@]}"}; do  # bash 3.2-safe empty array
    [ -n "$p" ] && [ "$p" != cpu ] && [ "$p" != halogen ] && PROFILES="${PROFILES:+$PROFILES,}$p"
done
[ "$BACKEND" = llamacpp ] && PROFILES="${PROFILES:+$PROFILES,}cpu"
[ "$BACKEND" = halogen ] && PROFILES="${PROFILES:+$PROFILES,}halogen"
echo "COMPOSE_PROFILES=$PROFILES"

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
    if [ -n "$HALOGEN_DIR" ]; then
        krull_env_set "$ENV_FILE" KRULL_HALOGEN_DIR "$HALOGEN_DIR"
    else
        krull_env_unset "$ENV_FILE" KRULL_HALOGEN_DIR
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
