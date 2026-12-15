#!/bin/bash
# Checks scripts/detect-backend.sh's engine pick and scripts/install-model.sh's
# download plan against fake hardware, with no network and no Docker. Run
# from anywhere:
#
#     bash tools/test_detect_backend.sh
#
# Each case builds a fake sysfs (KRULL_SYSFS_ROOT), /proc/meminfo
# (KRULL_MEMINFO), nvidia-smi (KRULL_NVIDIA_SMI), .env (KRULL_ENV_FILE) and
# data/models (KRULL_MODELS_DIR) in a temp folder. Apple silicon is faked
# with uname and sysctl stubs first on PATH. Exits non-zero on the first
# failed check.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DETECT="$REPO/scripts/detect-backend.sh"
INSTALL="$REPO/scripts/install-model.sh"
# shellcheck source=../scripts/lib/krull-backend.sh
source "$REPO/scripts/lib/krull-backend.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
PASS=0

fail() { echo "FAIL [$CASE]: $*" >&2; echo "--- output:" >&2; printf '%s\n' "$OUT" >&2; exit 1; }
has() { printf '%s\n' "$OUT" | grep -qxF -- "$1" || fail "expected line: $1"; }
lacks() { ! printf '%s\n' "$OUT" | grep -q -- "$1" || fail "unexpected: $1"; }
ok() { PASS=$((PASS + 1)); echo "ok   $CASE"; }

# new_case <name>: a fresh fake machine with no GPU and 16 GiB of RAM.
new_case() {
    CASE="$1"
    M="$TMP/$PASS"
    rm -rf "$M"
    mkdir -p "$M/sys/bus/pci/devices" "$M/models" "$M/bin"
    : > "$M/env"
    meminfo 16
    export KRULL_SYSFS_ROOT="$M/sys" KRULL_MEMINFO="$M/meminfo" KRULL_ENV_FILE="$M/env" \
        KRULL_MODELS_DIR="$M/models" KRULL_NVIDIA_SMI="$M/bin/no-nvidia-smi"
    PATH_PREFIX=""
}
meminfo() { echo "MemTotal:       $(( $1 * 1048576 )) kB" > "$M/meminfo"; }
# pci <slot> <vendor> <device> [vram_bytes]: a display-class PCI device.
pci() {
    local d="$M/sys/bus/pci/devices/$1"
    mkdir -p "$d"
    echo "$2" > "$d/vendor"; echo "$3" > "$d/device"; echo 0x030000 > "$d/class"
    [ -z "${4:-}" ] || echo "$4" > "$d/mem_info_vram_total"
}
# strix <ram_gib> <carve_gib> [kfd]: a Strix Halo; kfd adds the gfx1151 KFD node.
strix() {
    meminfo "$1"
    pci 0000:c5:00.0 0x1002 0x1586 $(( $2 * 1073741824 ))
    if [ "${3:-}" = kfd ]; then
        mkdir -p "$M/sys/class/kfd/kfd/topology/nodes/1"
        printf 'cpu_cores_count 0\ngfx_target_version 110501\n' > "$M/sys/class/kfd/kfd/topology/nodes/1/properties"
    fi
}
nvidia() {  # nvidia <cap> <mib>
    pci 0000:01:00.0 0x10de 0x2684
    printf '#!/bin/sh\necho "%s, %s"\n' "$1" "$2" > "$M/bin/nvidia-smi"
    chmod +x "$M/bin/nvidia-smi"
    export KRULL_NVIDIA_SMI="$M/bin/nvidia-smi"
}
apple() {  # apple <ram_gib>
    printf '#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo arm64 ;; *) echo Darwin ;; esac\n' > "$M/bin/uname"
    printf '#!/bin/sh\necho %s\n' "$(( $1 * 1073741824 ))" > "$M/bin/sysctl"
    chmod +x "$M/bin/uname" "$M/bin/sysctl"
    PATH_PREFIX="$M/bin:"
}
# import <name> <format> <main>: an imported model folder with its manifest.
import_model() {
    local engine=llamacpp
    [ "$2" = hgn ] && engine=halogen
    mkdir -p "$M/models/$1"
    : > "$M/models/$1/$3"
    printf '{"format": "%s", "engine": "%s", "main": "%s", "files": []}\n' "$2" "$engine" "$3" > "$M/models/$1/krull-model.json"
    echo "KRULL_ACTIVE_MODEL=$1" >> "$M/env"
}
detect() { OUT="$(PATH="$PATH_PREFIX$PATH" bash "$DETECT" "$@" 2>&1)" || fail "detect-backend.sh exited non-zero"; }

SHIPPED="KRULL_MODEL_FILE=$KRULL_HGN_DIR/$KRULL_HGN_MAIN"

# --- Strix Halo: Halogen when gfx1151 and enough unified memory ---
new_case "Strix Halo 128 GB (31 GiB RAM + 96 GiB carve-out), KFD -> halogen, shipped pack"
strix 31 96 kfd; detect
has KRULL_BACKEND=halogen; has KRULL_MODEL_VARIANT=hgn; has KRULL_CONTEXT=131072
has UPSTREAM_URL=http://krull-halogen:8731/v1; has "$SHIPPED"; has "KRULL_HALOGEN_DIR=$KRULL_HGN_DIR"
has COMPOSE_PROFILES=halogen; ok

new_case "Strix Halo 64 GB, minimum carve-out, KFD -> halogen"
strix 62 1 kfd; detect
has KRULL_BACKEND=halogen; has "$SHIPPED"; ok

new_case "Strix Halo at exactly ${KRULL_HGN_MIN_GIB} GiB, KFD -> halogen"
strix $((KRULL_HGN_MIN_GIB - 1)) 1 kfd; detect
has KRULL_BACKEND=halogen; ok

new_case "Strix Halo one GiB below the threshold, KFD -> strata balanced"
strix $((KRULL_HGN_MIN_GIB - 2)) 1 kfd; detect
has KRULL_BACKEND=strata; has KRULL_MODEL_VARIANT=balanced; lacks KRULL_MODEL_FILE; lacks KRULL_HALOGEN_DIR
has "# AMD Strix Halo has $((KRULL_HGN_MIN_GIB - 1)) GiB unified memory, below the ${KRULL_HGN_MIN_GIB} GiB Halogen's pack needs; keeping the pick for its memory"
ok

new_case "Strix Halo 32 GB, KFD -> strata balanced (as before)"
strix 30 1 kfd; detect
has KRULL_BACKEND=strata; has KRULL_MODEL_VARIANT=balanced; has KRULL_CONTEXT=65536; ok

new_case "Strix Halo 128 GB, PCI match but no KFD node -> strata ultra, with a note"
strix 31 96; detect
has KRULL_BACKEND=strata; has KRULL_MODEL_VARIANT=ultra; lacks KRULL_HALOGEN_DIR
printf '%s\n' "$OUT" | grep -q "no KFD topology node reports gfx1151" || fail "expected the no-KFD note"
ok

# --- Every other GPU: unchanged ---
new_case "NVIDIA RTX 4090 24 GiB -> strata balanced"
nvidia 8.9 24564; detect
has KRULL_BACKEND=strata; has KRULL_MODEL_VARIANT=balanced; has COMPOSE_PROFILES=; lacks KRULL_MODEL_FILE; ok

new_case "NVIDIA GTX 1080 (6.1) -> llama.cpp"
nvidia 6.1 8192; detect
has KRULL_BACKEND=llamacpp; has COMPOSE_PROFILES=cpu; ok

new_case "AMD Radeon RX 7900 XTX 24 GiB, big RAM -> strata balanced (card memory, never Halogen)"
meminfo 128; pci 0000:03:00.0 0x1002 0x744c $(( 24 * 1073741824 )); detect
has KRULL_BACKEND=strata; has KRULL_MODEL_VARIANT=balanced; ok

new_case "AMD RX 7900 XTX beside a KFD gfx1151 node but no Strix Halo PCI -> strata"
meminfo 128; pci 0000:03:00.0 0x1002 0x744c $(( 24 * 1073741824 ))
mkdir -p "$M/sys/class/kfd/kfd/topology/nodes/1"
echo "gfx_target_version 110501" > "$M/sys/class/kfd/kfd/topology/nodes/1/properties"
detect
has KRULL_BACKEND=strata; ok

new_case "Apple silicon 128 GB -> strata ultra"
apple 128; detect
has KRULL_BACKEND=strata; has KRULL_MODEL_VARIANT=ultra; ok

new_case "Apple silicon 64 GB -> strata balanced"
apple 64; detect
has KRULL_BACKEND=strata; has KRULL_MODEL_VARIANT=balanced; ok

new_case "No GPU -> llama.cpp"
detect
has KRULL_BACKEND=llamacpp; has KRULL_CONTEXT=65536; has COMPOSE_PROFILES=cpu; lacks KRULL_MODEL_FILE; ok

# --- Imported models still override the pick ---
new_case "Imported GGUF on a 128 GB Strix Halo -> llama.cpp with the import"
strix 31 96 kfd; import_model mygguf gguf model.gguf; detect
has KRULL_BACKEND=llamacpp; has KRULL_MODEL_FILE=mygguf/model.gguf; lacks KRULL_HALOGEN_DIR
has COMPOSE_PROFILES=cpu; ok

new_case "Imported HGN on a 128 GB Strix Halo -> halogen with the import, not the shipped pack"
strix 31 96 kfd; import_model myhgn hgn main.hgn; detect
has KRULL_BACKEND=halogen; has KRULL_MODEL_FILE=myhgn/main.hgn; has KRULL_HALOGEN_DIR=myhgn; ok

new_case "Imported HGN on a 32 GB Strix Halo -> halogen (an import needs no memory threshold)"
strix 30 1 kfd; import_model myhgn hgn main.hgn; detect
has KRULL_BACKEND=halogen; has KRULL_MODEL_FILE=myhgn/main.hgn; has KRULL_HALOGEN_DIR=myhgn; ok

# qwen_config <name> <max_pos>: Qwen4 35B-A3B's attention layout (10 of 40
# layers full attention, 2 KV heads of 256) with the given position limit,
# and a sparse 17 GiB main file for the weights.
qwen_config() {
    python3 -I -c 'import json, sys; print(json.dumps({"text_config": {"max_position_embeddings": int(sys.argv[1]),
        "num_hidden_layers": 40, "full_attention_interval": 4, "num_key_value_heads": 2, "head_dim": 256}}))' "$2" \
        > "$M/models/$1/config.json"
    truncate -s 17G "$M/models/$1/main.hgn"
}

new_case "Halogen context on a 128 GB Strix Halo with a 1M model -> 1M"
strix 31 96 kfd; import_model myhgn hgn main.hgn; qwen_config myhgn 1048576; detect
has KRULL_CONTEXT=1048576; lacks KRULL_COMPACT_LIMIT; ok

new_case "Halogen context on an 80 GB Strix Halo -> 256K (memory is the limit)"
strix 16 64 kfd; import_model myhgn hgn main.hgn; qwen_config myhgn 1048576; detect
has KRULL_CONTEXT=262144; ok

new_case "Halogen context with a 256K model on 128 GB -> 256K (the model is the limit)"
strix 31 96 kfd; import_model myhgn hgn main.hgn; qwen_config myhgn 262144; detect
has KRULL_CONTEXT=262144; ok

new_case "Halogen context on a 48 GB Strix Halo -> 128K floor"
strix 16 32 kfd; import_model myhgn hgn main.hgn; qwen_config myhgn 1048576; detect
has KRULL_CONTEXT=131072; ok

new_case "Imported HGN on NVIDIA -> strata, with a note"
nvidia 8.9 24564; import_model myhgn hgn main.hgn; detect
has KRULL_BACKEND=strata; lacks KRULL_MODEL_FILE; lacks KRULL_HALOGEN_DIR; ok

new_case "Invalid KRULL_ACTIVE_MODEL on a 128 GB Strix Halo -> shipped Halogen pack"
strix 31 96 kfd; echo "KRULL_ACTIVE_MODEL=../.." >> "$M/env"; detect
has KRULL_BACKEND=halogen; has "$SHIPPED"; has "KRULL_HALOGEN_DIR=$KRULL_HGN_DIR"; ok

# --- --write: keys set and removed ---
new_case "--write on Strix Halo, then on a CPU machine: Halogen keys removed, other profiles kept"
strix 31 96 kfd; echo "COMPOSE_PROFILES=legacy-ollama,halogen" >> "$M/env"; detect --write
OUT="$(cat "$M/env")"
has KRULL_BACKEND=halogen; has "$SHIPPED"; has "KRULL_HALOGEN_DIR=$KRULL_HGN_DIR"
has COMPOSE_PROFILES=legacy-ollama,halogen
rm -rf "$M/sys/bus/pci/devices/"* "$M/sys/class"; meminfo 16; detect --write
OUT="$(cat "$M/env")"
has KRULL_BACKEND=llamacpp; lacks KRULL_MODEL_FILE; lacks KRULL_HALOGEN_DIR
has COMPOSE_PROFILES=legacy-ollama,cpu; ok

# --- install-model.sh --dry-run ---
# A Hugging Face tree listing of the pack at its revision, with each file's
# real path, fake sizes and an LFS entry for the .hgn files.
hgn_tree() {
    krull_hgn_files | python3 -I -c '
import json, sys
out = [{"type": "directory", "path": "tokenizer"}]
for i, p in enumerate(sys.stdin.read().split()):
    e = {"type": "file", "path": p, "size": 100 + i}
    if p.endswith(".hgn"):
        e["lfs"] = {"size": 1000 + i, "oid": "0" * 64}
    out.append(e)
print(json.dumps(out))'
}

new_case "install-model --dry-run on a 128 GB Strix Halo -> the Halogen pack plan"
strix 31 96 kfd; hgn_tree > "$M/tree.json"
mkdir -p "$M/models/$KRULL_HGN_DIR"; head -c 1000 /dev/zero > "$M/models/$KRULL_HGN_DIR/$KRULL_HGN_MAIN"
OUT="$(KRULL_HF_TREE_FILE="$M/tree.json" bash "$INSTALL" --dry-run 2>&1)" || fail "install-model.sh exited non-zero"
has "[=] Halogen pack $KRULL_HGN_REPO@$KRULL_HGN_REV -> $M/models/$KRULL_HGN_DIR (about 40 GB)"
has "[+] $KRULL_HGN_MAIN complete (1000 bytes), skipping"
has "[+] Downloading tokenizer/tokenizer.json (0 of 107 bytes present)"
has "    curl -fL --continue-at - -o $M/models/$KRULL_HGN_DIR/LICENSE https://huggingface.co/$KRULL_HGN_REPO/resolve/$KRULL_HGN_REV/LICENSE"
[ "$(printf '%s\n' "$OUT" | grep -c '^\[+\] Downloading')" -eq "$(( $(krull_hgn_files | wc -l) - 1 ))" ] || fail "expected every other pack file planned"
[ ! -e "$M/models/$KRULL_HGN_DIR/tokenizer" ] || fail "--dry-run created tokenizer/"
ok

new_case "install-model --dry-run refuses a pack folder that holds an import"
strix 31 96 kfd; hgn_tree > "$M/tree.json"
mkdir -p "$M/models/$KRULL_HGN_DIR"; echo '{}' > "$M/models/$KRULL_HGN_DIR/krull-model.json"
if OUT="$(KRULL_HF_TREE_FILE="$M/tree.json" bash "$INSTALL" --dry-run 2>&1)"; then fail "expected a refusal"; fi
printf '%s\n' "$OUT" | grep -q "holds an imported model" || fail "expected the import message"
ok

new_case "install-model with an imported HGN active -> nothing to download (as before)"
strix 31 96 kfd; import_model myhgn hgn main.hgn
OUT="$(bash "$INSTALL" --dry-run 2>&1)" || fail "install-model.sh exited non-zero"
printf '%s\n' "$OUT" | grep -q "nothing to download" || fail "expected nothing to download"
ok

echo "All $PASS checks passed."
