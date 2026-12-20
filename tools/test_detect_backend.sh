#!/bin/bash
# Checks scripts/detect-backend.sh's engine pick and scripts/install-model.sh's
# download plan against fake hardware, with no network and no Docker. Run
# from anywhere:
#
#     bash tools/test_detect_backend.sh
#
# Each case builds a fake sysfs (KRULL_SYSFS_ROOT), /proc/meminfo
# (KRULL_MEMINFO), nvidia-smi (KRULL_NVIDIA_SMI), .env (KRULL_ENV_FILE),
# data/models (KRULL_MODELS_DIR) and /dev/dri (KRULL_DRI_DIR) in a temp
# folder. Apple silicon is faked with uname and sysctl stubs first on PATH,
# Docker's NVIDIA runtime with a docker stub there. Exits non-zero on the first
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
    mkdir -p "$M/sys/bus/pci/devices" "$M/models" "$M/bin" "$M/dri"
    : > "$M/env"
    meminfo 16
    export KRULL_SYSFS_ROOT="$M/sys" KRULL_MEMINFO="$M/meminfo" KRULL_ENV_FILE="$M/env" \
        KRULL_MODELS_DIR="$M/models" KRULL_NVIDIA_SMI="$M/bin/no-nvidia-smi" KRULL_DRI_DIR="$M/dri"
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

# --- Imported GGUF: the GPU through Vulkan when it fits, else the CPU ---
# render <slot>: the device's DRM render node, in sysfs and in /dev/dri.
render() { mkdir -p "$M/sys/bus/pci/devices/$1/drm/renderD128"; : > "$M/dri/renderD128"; }
# apu <slot> <gtt_gib>: the system RAM amdgpu lets an APU's GPU use.
apu() { echo $(( $2 * 1073741824 )) > "$M/sys/bus/pci/devices/$1/mem_info_gtt_total"; }
docker_stub() {  # docker_stub <runtimes>
    printf '#!/bin/sh\necho "Runtimes: %s"\n' "$1" > "$M/bin/docker"; chmod +x "$M/bin/docker"; PATH_PREFIX="$M/bin:"
}
# gguf <name> <file> <size_gib> <arch> [key=json ...]: a sparse GGUF of that
# size with real metadata. Keys without a dot-less prefix go under <arch>.
gguf() {
    mkdir -p "$M/models/$1"
    python3 -I - "$M/models/$1/$2" "${@:3}" <<'PYEOF'
import json, struct, sys
path, gib, arch, *pairs = sys.argv[1:]
text = lambda s: struct.pack("<Q", len(s.encode())) + s.encode()
def value(v):
    if isinstance(v, bool): return 7, struct.pack("<?", v)
    if isinstance(v, int): return 4, struct.pack("<I", v)
    if isinstance(v, float): return 6, struct.pack("<f", v)
    if isinstance(v, str): return 8, text(v)
    kind = value(v[0])[0]
    return 9, struct.pack("<IQ", kind, len(v)) + b"".join(value(x)[1] for x in v)
kv = {"general.architecture": arch, "tokenizer.ggml.tokens": ["<s>", "a", "b"]}
kv.update((k if k.startswith(("tokenizer.", "general.")) else arch + "." + k, json.loads(v)) for k, v in (p.split("=", 1) for p in pairs))
with open(path, "wb") as f:
    f.write(b"GGUF" + struct.pack("<IQQ", 3, 0, len(kv)))
    for k, v in kv.items():
        kind, raw = value(v)
        f.write(text(k) + struct.pack("<I", kind) + raw)
    f.truncate(max(f.tell(), int(float(gib) * 2**30)))
PYEOF
}
# An 8B llama at 4 bits: 4.6 GiB, 128 KiB of cache per token, 128K at most.
llama8b() {
    import_model "$1" gguf model.gguf
    gguf "$1" model.gguf 4.6 llama context_length="${2:-131072}" block_count=32 embedding_length=4096 \
        attention.head_count=32 attention.head_count_kv=8
}
# A 30B at 1M: 13 of 52 layers with full attention, the rest a sliding window.
# Its cache is 13 GiB at 1M (2 heads of 128, fp16).
big30b() {
    import_model "$1" gguf model.gguf
    gguf "$1" model.gguf 14.6 muse-glimmer context_length=1048576 block_count=52 embedding_length=6144 \
        attention.head_count=24 attention.head_count_kv=2 attention.key_length=128 attention.value_length=128 \
        attention.sliding_window=2048 attention.sliding_window_pattern=4
}
# add_file <name> <key> <file>: names a file in the manifest (draft, or mmproj through files).
add_file() {
    python3 -I -c '
import json, sys
p, key, f = sys.argv[1:]
m = json.load(open(p))
if key == "draft": m["draft"] = f
m["files"].append({"path": f, "bytes": 1})
json.dump(m, open(p, "w"))' "$M/models/$1/krull-model.json" "$2" "$3"
}
on_vulkan() {
    has KRULL_BACKEND=vulkan; has COMPOSE_PROFILES=vulkan; has UPSTREAM_URL=http://krull-llm-vulkan:8090/v1
    has UPSTREAM_TIMEOUT_SECONDS=3600; has KRULL_LLM_HOST=krull-llm-vulkan; has "KRULL_MODEL_FILE=$1/model.gguf"
}
on_cpu() {
    has KRULL_BACKEND=llamacpp; has COMPOSE_PROFILES=cpu; has UPSTREAM_URL=http://krull-llm:8090/v1
    has UPSTREAM_TIMEOUT_SECONDS=3600; lacks KRULL_LLM_HOST; lacks KRULL_DRAFT; has "KRULL_MODEL_FILE=$1/model.gguf"
}
says() { printf '%s\n' "$OUT" | grep -qF -- "$1" || fail "expected a note with: $1"; }

new_case "GGUF on an AMD RX 7900 XTX 24 GiB -> vulkan, longer than 64K but short of the model's 128K"
pci 0000:03:00.0 0x1002 0x744c $(( 24 * 1073741824 )); render 0000:03:00.0; llama8b m; detect
on_vulkan m; has KRULL_CONTEXT=122880; ok

new_case "GGUF on an AMD RX 6700 XT 12 GiB -> vulkan at a shorter context"
pci 0000:03:00.0 0x1002 0x73df $(( 12 * 1073741824 )); render 0000:03:00.0; llama8b m; detect
on_vulkan m; has KRULL_CONTEXT=32768; ok

new_case "GGUF on an AMD RX 6400 4 GiB -> too little memory, CPU with a context its 16 GiB of RAM holds"
pci 0000:03:00.0 0x1002 0x743f $(( 4 * 1073741824 )); render 0000:03:00.0; llama8b m; detect
on_cpu m; has KRULL_CONTEXT=57344; says "using the CPU"; ok

new_case "GGUF on an older AMD card (mem_busy_percent) -> its own memory counts, not system RAM"
meminfo 128; pci 0000:03:00.0 0x1002 0x67df $(( 8 * 1073741824 )); render 0000:03:00.0; apu 0000:03:00.0 64
echo 0 > "$M/sys/bus/pci/devices/0000:03:00.0/mem_busy_percent"; llama8b m; detect
on_cpu m; ok

new_case "GGUF on an AMD laptop APU with 64 GB -> vulkan, within what amdgpu may use"
meminfo 62; pci 0000:c1:00.0 0x1002 0x15bf 536870912; render 0000:c1:00.0; apu 0000:c1:00.0 31; llama8b m; detect
on_vulkan m; has KRULL_CONTEXT=131072; ok

new_case "GGUF on a 16 GB AMD APU -> the stack needs the memory, CPU"
meminfo 15; pci 0000:c1:00.0 0x1002 0x15bf 536870912; render 0000:c1:00.0; apu 0000:c1:00.0 7; llama8b m; detect
on_cpu m; ok

new_case "GGUF on NVIDIA 24 GiB with the container runtime -> vulkan"
nvidia 8.9 24564; render 0000:01:00.0; docker_stub "io.containerd.runc.v2 nvidia runc"; llama8b m; detect
on_vulkan m; has KRULL_CONTEXT=122880; ok

new_case "GGUF on a Titan Xp 12 GiB with the container runtime -> vulkan (older than Strata takes)"
nvidia 6.1 12288; render 0000:01:00.0; docker_stub "nvidia runc"; llama8b m; detect
on_vulkan m; has KRULL_CONTEXT=32768; ok

new_case "GGUF on NVIDIA without the container runtime -> CPU, with a note"
nvidia 8.9 24564; render 0000:01:00.0; docker_stub "runc"; llama8b m; detect
on_cpu m; says "no NVIDIA container runtime"; ok

new_case "GGUF on NVIDIA with no /dev/dri -> CPU, with a note"
nvidia 8.9 24564; docker_stub "nvidia runc"; llama8b m; detect
on_cpu m; says "render node"; ok

new_case "GGUF on Intel integrated graphics with 32 GB -> vulkan"
meminfo 31; pci 0000:00:02.0 0x8086 0x46a6; render 0000:00:02.0; llama8b m; detect
on_vulkan m; has KRULL_CONTEXT=90112; ok

new_case "GGUF on an Intel Arc B580 -> CPU until KRULL_GPU_MEM_GIB says how much it has"
meminfo 64; pci 0000:00:02.0 0x8086 0x46a6; render 0000:00:02.0
pci 0000:03:00.0 0x8086 0xe20b; render 0000:03:00.0; llama8b m; detect
on_cpu m; says "set KRULL_GPU_MEM_GIB"
echo KRULL_GPU_MEM_GIB=12 >> "$M/env"; detect
on_vulkan m; has KRULL_CONTEXT=32768; ok

new_case "GGUF with no GPU -> CPU; the context follows a short model, not 64K"
llama8b m 8192; detect
on_cpu m; has KRULL_CONTEXT=8192; ok

new_case "30B at 1M on a 128 GB Strix Halo (KFD) -> vulkan at 1M, not Halogen"
strix 121 4 kfd; render 0000:c5:00.0; apu 0000:c5:00.0 113; big30b m; detect
on_vulkan m; has KRULL_CONTEXT=1048576; lacks KRULL_HALOGEN_DIR; ok

new_case "30B on a 64 GB Strix Halo -> vulkan at a shorter context"
strix 60 4 kfd; render 0000:c5:00.0; apu 0000:c5:00.0 30; big30b m; detect
on_vulkan m; has KRULL_CONTEXT=942080; ok

new_case "30B on a 24 GiB card -> vulkan, the model and cache sized together"
pci 0000:03:00.0 0x1002 0x744c $(( 24 * 1073741824 )); render 0000:03:00.0; big30b m; detect
on_vulkan m; has KRULL_CONTEXT=368640; ok

new_case "Split GGUF -> every part counts, not only the first"
pci 0000:03:00.0 0x1002 0x744c $(( 24 * 1073741824 )); render 0000:03:00.0
import_model m gguf w-00001-of-00002.gguf
gguf m w-00001-of-00002.gguf 4 llama context_length=131072 block_count=32 embedding_length=4096 attention.head_count=32 attention.head_count_kv=8
truncate -s 30G "$M/models/m/w-00002-of-00002.gguf"; detect
has KRULL_BACKEND=llamacpp; says "using the CPU"; ok

new_case "KRULL_GGUF_CPU=1 -> CPU on a machine where the model fits the GPU"
pci 0000:03:00.0 0x1002 0x744c $(( 24 * 1073741824 )); render 0000:03:00.0; llama8b m; echo KRULL_GGUF_CPU=1 >> "$M/env"; detect
on_cpu m; says "KRULL_GGUF_CPU=1"; ok

new_case "Draft model and vision file beside the model -> all three on the GPU"
strix 121 4 kfd; render 0000:c5:00.0; apu 0000:c5:00.0 113; big30b m
gguf m d.gguf 1.8 dflash context_length=1048576 block_count=4 embedding_length=6144 attention.head_count=24 attention.head_count_kv=2
gguf m mmproj.gguf 1.6 clip; add_file m draft d.gguf; add_file m files mmproj.gguf; detect
on_vulkan m; has KRULL_CONTEXT=1048576; has KRULL_DRAFT_FILE=m/d.gguf; has KRULL_DRAFT_TYPE=draft-dflash; has KRULL_DRAFT_N_MAX=6; has KRULL_MMPROJ_FILE=m/mmproj.gguf; ok

new_case "Draft kinds: EAGLE-3 and a plain small model; on the CPU no draft"
pci 0000:03:00.0 0x1002 0x744c $(( 24 * 1073741824 )); render 0000:03:00.0; llama8b m
gguf m d.gguf 0.2 eagle3 context_length=131072 block_count=1 embedding_length=4096 attention.head_count=32 attention.head_count_kv=8
add_file m draft d.gguf; detect
on_vulkan m; has KRULL_DRAFT_TYPE=draft-eagle3; lacks KRULL_DRAFT_N_MAX
gguf m d.gguf 0.5 llama context_length=131072 block_count=4 embedding_length=512 attention.head_count=8 attention.head_count_kv=2; detect
on_vulkan m; has KRULL_DRAFT_TYPE=draft-simple
echo KRULL_GGUF_CPU=1 >> "$M/env"; detect
on_cpu m; says "used on the GPU only"; ok

new_case "Draft model that does not fit beside the model -> the GPU without it"
pci 0000:03:00.0 0x1002 0x73df $(( 12 * 1073741824 )); render 0000:03:00.0; llama8b m
gguf m d.gguf 1.5 dflash context_length=131072 block_count=4 embedding_length=4096 attention.head_count=32 attention.head_count_kv=8
add_file m draft d.gguf; detect
on_vulkan m; lacks KRULL_DRAFT; says "only without its draft"; ok

# loras <json list>: model m becomes a 4.6 GiB llama with one real tensor
# entry, and its manifest gets that `loras` list.
loras() {
    llama8b m
    python3 -I - "$M/models/m" "$1" <<'PYEOF'
import json, os, struct, sys
folder, listed = sys.argv[1:]
text = lambda s: struct.pack("<Q", len(s)) + s.encode()
def write(name, kv, tensors, size):
    with open(os.path.join(folder, name), "wb") as f:
        f.write(b"GGUF" + struct.pack("<IQQ", 3, len(tensors), len(kv)))
        for k, v in kv.items(): f.write(text(k) + (struct.pack("<I", 8) + text(v) if isinstance(v, str) else struct.pack("<II", 4, v)))
        for k, d in tensors.items(): f.write(text(k) + struct.pack("<I%dQIQ" % len(d), len(d), *d, 0, 0))
        f.truncate(size)
main = {"general.architecture": "llama", "llama.context_length": 131072, "llama.block_count": 32, "llama.embedding_length": 4096,
        "llama.attention.head_count": 32, "llama.attention.head_count_kv": 8}
t = "blk.0.attn_output.weight"
write("model.gguf", main, {t: (4096, 4096)}, int(4.6 * 2**30))
os.mkdir(os.path.join(folder, "extra"))
add = lambda arch, width: ({"general.architecture": arch, "general.type": "adapter", "adapter.type": "lora"}, {t + ".lora_a": (width, 1), t + ".lora_b": (1, 4096)}, 2**20)
write("extra/un.gguf", *add("llama", 4096))
write("style.gguf", *add("llama", 4096))
write("wide.gguf", *add("llama", 5120))
p = os.path.join(folder, "krull-model.json")
m = json.load(open(p)); m["loras"] = json.loads(listed); json.dump(m, open(p, "w"))
PYEOF
}
TWO='[{"path": "style.gguf", "name": "Style", "uncensored": false}, {"path": "extra/un.gguf", "name": "Un", "uncensored": true}, {"path": "wide.gguf", "name": "Wide", "uncensored": false}]'

new_case "LoRA add-ons: none by default, the uncensoring one, another by path, never both"
pci 0000:03:00.0 0x1002 0x744c $(( 24 * 1073741824 )); render 0000:03:00.0; loras "$TWO"; detect
on_vulkan m; lacks KRULL_LORA_FILE
echo KRULL_ADDON=style.gguf >> "$M/env"; detect
on_vulkan m; has KRULL_LORA_FILE=m/style.gguf
echo KRULL_UNCENSORED=1 >> "$M/env"; detect
on_vulkan m; has KRULL_LORA_FILE=m/extra/un.gguf; lacks style; ok

new_case "LoRA add-on on the CPU too"
meminfo 32; loras "$TWO"; echo KRULL_UNCENSORED=1 >> "$M/env"; detect
on_cpu m; has KRULL_LORA_FILE=m/extra/un.gguf; ok

new_case "LoRA add-on that does not fit the model, is missing, or is not listed -> the normal version, with the reason"
meminfo 32; loras "$TWO"; echo KRULL_ADDON=wide.gguf >> "$M/env"; detect
on_cpu m; lacks KRULL_LORA_FILE; says "another size"
echo KRULL_ADDON=style.gguf >> "$M/env"; rm "$M/models/m/style.gguf"; detect
on_cpu m; lacks KRULL_LORA_FILE; says "is missing"
for bad in 'nosuch.gguf' '../m/extra/un.gguf' '$(touch x)'; do
    echo "KRULL_ADDON=$bad" >> "$M/env"; detect
    on_cpu m; lacks KRULL_LORA_FILE; says "not an add-on of m"
done; ok

new_case "LoRA add-on that is a link out of the model's folder -> the normal version"
meminfo 32; loras "$TWO"; cp "$M/models/m/style.gguf" "$M/outside.gguf"; ln -sf "$M/outside.gguf" "$M/models/m/style.gguf"
echo KRULL_ADDON=style.gguf >> "$M/env"; detect
on_cpu m; lacks KRULL_LORA_FILE; says "outside the model's folder"; ok

new_case "Manifest loras that are not a list of plain paths -> ignored; an old manifest works as before"
meminfo 32; echo KRULL_UNCENSORED=1 >> "$M/env"
for bad in '"x"' '{"a": 1}' '[1, null, {"uncensored": true}, {"path": "../x", "uncensored": true}, {"path": "a b", "uncensored": true}, {"path": "model.gguf", "uncensored": true}]'; do
    rm -rf "$M/models/m"; loras "$bad"; detect; on_cpu m; lacks KRULL_LORA_FILE
done
rm -rf "$M/models/m"; llama8b m; detect; on_cpu m; lacks KRULL_LORA_FILE; ok

new_case "Thinking level: medium unless set, only when the model's template takes it"
strix 121 4 kfd; render 0000:c5:00.0; apu 0000:c5:00.0 113
levels() {  # levels <template>
    import_model m gguf model.gguf
    gguf m model.gguf 4.6 llama context_length=131072 block_count=32 embedding_length=4096 attention.head_count=32 \
        attention.head_count_kv=8 tokenizer.chat_template="\"$1\""
    detect
}
levels "{{ messages }}"; on_vulkan m; lacks KRULL_REASONING_EFFORT
levels "{% set m = {'low': 8, 'medium': 32, 'xhigh': 512} %}{{ reasoning_effort }}"; has KRULL_REASONING_EFFORT=medium
levels "{% if reasoning_effort in ['low', 'high', 'xhigh'] %}"; lacks KRULL_REASONING_EFFORT; lacks "no thinking level"
levels "{% set m = {'low': 8, 'medium': 32, 'xhigh': 512} %}{{ reasoning_effort }}"
echo KRULL_THINKING_LEVEL=high >> "$M/env"; detect; lacks KRULL_REASONING_EFFORT; says "no thinking level high (it has low, medium, xhigh)"
levels "{{ reasoning_effort | default('medium') }}"; has KRULL_REASONING_EFFORT=high
printf 'KRULL_GGUF_CPU=1\n' >> "$M/env"; detect --write; OUT="$(cat "$M/env")"; has KRULL_REASONING_EFFORT=high
echo KRULL_THINKING_LEVEL=default >> "$M/env"; detect --write; OUT="$(cat "$M/env")"; lacks KRULL_REASONING_EFFORT
echo 'KRULL_THINKING_LEVEL=$(id)' >> "$M/env"; detect; lacks KRULL_REASONING_EFFORT=; says "is not a thinking level"; ok

new_case "Thinking limit and sampling of an imported GGUF, from its own metadata"
strix 121 4 kfd; render 0000:c5:00.0; apu 0000:c5:00.0 113
levels "{% if enable_thinking %}<think>{% endif %}"; on_vulkan m
has KRULL_THINKING_LIMIT=32768; lacks KRULL_MODEL_SAMPLING=t; has KRULL_MODEL_SAMPLING=engine-defaults; has KRULL_OPENCODE_THINKING=1
gguf m model.gguf 4.6 llama context_length=131072 block_count=32 embedding_length=4096 attention.head_count=32 \
    attention.head_count_kv=8 general.sampling.temp=0.6 general.sampling.top_k=40 tokenizer.chat_template='"<think>"'
detect; has KRULL_MODEL_SAMPLING=temperature=0.6,top_k=40; says "(the GGUF's general.sampling metadata)"
echo '{"temperature": 0.7, "top_p": 0.8, "do_sample": true}' > "$M/models/m/generation_config.json"
detect; has KRULL_MODEL_SAMPLING=temperature=0.7,top_p=0.8; ok

new_case "--write sets the add-on and the draft's block size, and removes both again"
strix 121 4 kfd; render 0000:c5:00.0; apu 0000:c5:00.0 113; loras "$TWO"
gguf m d.gguf 0.2 dflash context_length=131072 block_count=1 embedding_length=4096 attention.head_count=32 attention.head_count_kv=8
add_file m draft d.gguf; echo KRULL_UNCENSORED=1 >> "$M/env"; detect --write; OUT="$(cat "$M/env")"
has KRULL_LORA_FILE=m/extra/un.gguf; has KRULL_DRAFT_N_MAX=6
printf 'KRULL_UNCENSORED=0\nKRULL_GGUF_CPU=1\n' >> "$M/env"; detect --write; OUT="$(cat "$M/env")"
lacks KRULL_LORA_FILE; lacks KRULL_DRAFT_N_MAX; ok

new_case "KRULL_PLAN=1: what the import preview shows, and nothing without it"
strix 121 4 kfd; render 0000:c5:00.0; apu 0000:c5:00.0 113; big30b m; detect; lacks PLAN_
export KRULL_PLAN=1; detect; says PLAN_NEED_MIB=; says PLAN_HAVE_MIB=; lacks PLAN_NOTE; ok
new_case "A machine too small for the model -> CPU, and the plan says it will be slow"
big30b m; detect
on_cpu m; says "PLAN_NOTE=no $M/dri render node"; says "this machine has 16 GiB, so it would be read from disk all the time"
unset KRULL_PLAN; ok

new_case "A manifest's own mmproj wins, and may sit in a subfolder"
strix 121 4 kfd; render 0000:c5:00.0; apu 0000:c5:00.0 113; big30b m
mkdir "$M/models/m/vision"; gguf m vision/eyes.gguf 1 clip; gguf m mmproj-b.gguf 1 clip; add_file m files mmproj-b.gguf; detect
has KRULL_MMPROJ_FILE=m/mmproj-b.gguf
sed -i 's|"files"|"mmproj": "vision/eyes.gguf", "files"|' "$M/models/m/krull-model.json"; detect
has KRULL_MMPROJ_FILE=m/vision/eyes.gguf; ok

new_case "Manifest naming the draft as main -> refused, the normal pick"
import_model m gguf d.gguf; gguf m d.gguf 1 dflash context_length=4096; add_file m draft d.gguf; detect
lacks KRULL_MODEL_FILE; says "main names the draft model"; ok

new_case "Main file that is a draft by its metadata -> refused, the normal pick"
pci 0000:03:00.0 0x1002 0x744c $(( 24 * 1073741824 )); render 0000:03:00.0; meminfo 64
import_model m gguf model.gguf; gguf m model.gguf 1 dflash context_length=4096 block_count=4; detect
has KRULL_BACKEND=strata; lacks KRULL_MODEL_FILE; says "it is a draft model"; ok

new_case "GGUF whose metadata cannot be read -> CPU at 64K, as before"
pci 0000:03:00.0 0x1002 0x744c $(( 24 * 1073741824 )); render 0000:03:00.0; import_model m gguf model.gguf
head -c 4096 /dev/urandom > "$M/models/m/model.gguf"; detect
on_cpu m; has KRULL_CONTEXT=65536; says "metadata cannot be read"; ok

new_case "GGUF on Apple silicon -> CPU at 64K, as before"
apple 64; llama8b m; detect
on_cpu m; has KRULL_CONTEXT=65536; ok

new_case "--write: vulkan keys set, then removed when the CPU is forced"
strix 121 4 kfd; render 0000:c5:00.0; apu 0000:c5:00.0 113; big30b m; echo "COMPOSE_PROFILES=legacy-ollama,halogen" >> "$M/env"
gguf m d.gguf 1.8 dflash context_length=1048576 block_count=4 embedding_length=6144 attention.head_count=24 attention.head_count_kv=2
add_file m draft d.gguf; detect --write; OUT="$(cat "$M/env")"
has KRULL_BACKEND=vulkan; has KRULL_DRAFT_FILE=m/d.gguf; has KRULL_LLM_HOST=krull-llm-vulkan; has COMPOSE_PROFILES=legacy-ollama,vulkan
echo KRULL_GGUF_CPU=1 >> "$M/env"; detect --write; OUT="$(cat "$M/env")"
has KRULL_BACKEND=llamacpp; lacks KRULL_DRAFT; lacks KRULL_LLM_HOST; has COMPOSE_PROFILES=legacy-ollama,cpu; ok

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

new_case "Thinking on Halogen: a quarter of the window up to 32K, the model's sampling, none for a model that cannot think"
strix 31 96 kfd; import_model myhgn hgn main.hgn; qwen_config myhgn 1048576
mkdir -p "$M/models/myhgn/tokenizer"
echo '{"temperature": 1.0, "top_p": 0.95, "top_k": 20}' > "$M/models/myhgn/tokenizer/generation_config.json"
echo '{"chat_template": "{% if enable_thinking %}<think>{% endif %}"}' > "$M/models/myhgn/tokenizer/tokenizer_config.json"
detect; has KRULL_THINKING_LIMIT=32768; has KRULL_MODEL_SAMPLING=temperature=1.0,top_p=0.95,top_k=20; has KRULL_OPENCODE_THINKING=1
says "(tokenizer/generation_config.json)"
echo '{{ messages }}' > "$M/models/myhgn/tokenizer/chat_template.jinja"; rm "$M/models/myhgn/tokenizer/generation_config.json"
detect --write; OUT="$(cat "$M/env")"
lacks KRULL_THINKING_LIMIT; has KRULL_MODEL_SAMPLING=engine-defaults; has KRULL_OPENCODE_THINKING=0
printf 'KRULL_MAX_THINKING_TOKENS=5000\nKRULL_SHOW_THINKING=1\n' >> "$M/env"; detect --write; OUT="$(cat "$M/env")"
has KRULL_THINKING_LIMIT=5000; has KRULL_OPENCODE_THINKING=1
printf 'KRULL_MAX_THINKING_TOKENS=$(id)\nKRULL_SHOW_THINKING=yes\n' >> "$M/env"; detect
lacks KRULL_THINKING_LIMIT; has KRULL_OPENCODE_THINKING=0; says "KRULL_MAX_THINKING_TOKENS is not a whole number above 0"
says "KRULL_SHOW_THINKING is neither 1 nor 0"; ok

new_case "Thinking with no model files to read (starter on the CPU): a quarter of 64K"
detect; has KRULL_BACKEND=llamacpp; has KRULL_THINKING_LIMIT=16384; lacks KRULL_MODEL_SAMPLING; has KRULL_OPENCODE_THINKING=1; ok

new_case "Imported HGN on NVIDIA -> strata, with a note"
nvidia 8.9 24564; import_model myhgn hgn main.hgn; detect
has KRULL_BACKEND=strata; lacks KRULL_MODEL_FILE; lacks KRULL_HALOGEN_DIR; ok

new_case "Invalid KRULL_ACTIVE_MODEL on a 128 GB Strix Halo -> shipped Halogen pack"
strix 31 96 kfd; echo "KRULL_ACTIVE_MODEL=../.." >> "$M/env"; detect
has KRULL_BACKEND=halogen; has "$SHIPPED"; has "KRULL_HALOGEN_DIR=$KRULL_HGN_DIR"; ok

# --- Imported Mistral 5 Nano: Crucible, on a Strix Halo with the memory only ---
# crucible_model [ablate]: the model folder, with its uncensored add-on or not.
crucible_model() {
    local d="$M/models/m5n" add=""
    mkdir -p "$d/ablation"; : > "$d/consolidated.safetensors.index.json"
    if [ "${1:-}" = ablate ]; then
        : > "$d/ablation/abliteration_edit.safetensors"
        add=', "ablate": "ablation/abliteration_edit.safetensors"'
    fi
    echo "{\"format\": \"crucible\", \"engine\": \"crucible\", \"main\": \"consolidated.safetensors.index.json\"$add, \"files\": []}" > "$d/krull-model.json"
    echo "KRULL_ACTIVE_MODEL=m5n" >> "$M/env"
}
CRUCIBLE_FILE=KRULL_MODEL_FILE=m5n/consolidated.safetensors.index.json

new_case "Mistral 5 Nano on a 128 GB Strix Halo -> crucible, the normal version"
strix 31 96 kfd; crucible_model ablate; detect
has KRULL_BACKEND=crucible; has "KRULL_MODEL=$KRULL_CRUCIBLE_MODEL"; has KRULL_CONTEXT=65536; has "$CRUCIBLE_FILE"
has UPSTREAM_URL=http://krull-crucible:8790/v1; has UPSTREAM_TIMEOUT_SECONDS=; has COMPOSE_PROFILES=crucible
has KRULL_CRUCIBLE_DIR=m5n; has "KRULL_CRUCIBLE_USER=$(stat -c %u:%g "$M/models/m5n")"
has KRULL_CRUCIBLE_ABLATE=m5n/ablation/abliteration_edit.safetensors; lacks KRULL_HALOGEN_DIR; lacks KRULL_DRAFT_FILE; ok

# A container without the GPU is refused the KFD node (EPERM), which krull-home is.
new_case "The KFD node is there but may not be read -> amdgpu's own table decides"
strix 31 96 kfd; crucible_model; KFD="$M/sys/class/kfd/kfd/topology/nodes/1/properties"
rm "$KFD"; mkdir "$KFD"  # cat fails on it, for root too
detect; has KRULL_BACKEND=strata
GC="$M/sys/bus/pci/devices/0000:c5:00.0/ip_discovery/die/0/GC/0"; mkdir -p "$GC"
echo 11 > "$GC/major"; echo 5 > "$GC/minor"; echo 1 > "$GC/revision"; detect; has KRULL_BACKEND=crucible
rm -r "$KFD"; detect; has KRULL_BACKEND=strata  # no node at all: /dev/kfd is not up
ok

new_case "KRULL_UNCENSORED=1 -> the uncensored version; 0 -> the normal one"
strix 31 96 kfd; crucible_model ablate; echo KRULL_UNCENSORED=1 >> "$M/env"; detect
has KRULL_BACKEND=crucible; has "KRULL_MODEL=$KRULL_CRUCIBLE_MODEL-ablit"
echo KRULL_UNCENSORED=0 >> "$M/env"; detect; has "KRULL_MODEL=$KRULL_CRUCIBLE_MODEL"; ok

new_case "KRULL_UNCENSORED=1 without the add-on, or with its file gone -> normal, with a note"
strix 31 96 kfd; crucible_model; echo KRULL_UNCENSORED=1 >> "$M/env"; detect
has "KRULL_MODEL=$KRULL_CRUCIBLE_MODEL"; lacks KRULL_CRUCIBLE_ABLATE; says "has no uncensored add-on"
crucible_model ablate; rm "$M/models/m5n/ablation/abliteration_edit.safetensors"; detect
has "KRULL_MODEL=$KRULL_CRUCIBLE_MODEL"; lacks KRULL_CRUCIBLE_ABLATE; says "listed uncensored add-on"; ok

new_case "KRULL_UNCENSORED=1 with no Mistral 5 Nano active changes nothing"
strix 31 96 kfd; echo KRULL_UNCENSORED=1 >> "$M/env"; detect
has KRULL_BACKEND=halogen; has KRULL_MODEL=qwen4-35b-a3b; has "$SHIPPED"; lacks KRULL_CRUCIBLE; ok

new_case "Mistral 5 Nano at exactly $KRULL_CRUCIBLE_MIN_GIB GiB -> crucible; one less -> the usual pick, with the reason"
strix $((KRULL_CRUCIBLE_MIN_GIB - 1)) 1 kfd; crucible_model; detect; has KRULL_BACKEND=crucible
strix $((KRULL_CRUCIBLE_MIN_GIB - 2)) 1 kfd; detect
has KRULL_BACKEND=halogen; has KRULL_MODEL=qwen4-35b-a3b; has "$SHIPPED"; lacks KRULL_CRUCIBLE
says "needs $KRULL_CRUCIBLE_MIN_GIB GiB of unified memory on Crucible and this machine has $((KRULL_CRUCIBLE_MIN_GIB - 1))"; ok

new_case "Mistral 5 Nano on a Strix Halo without /dev/kfd, an NVIDIA card and a CPU -> the usual pick, with the reason"
strix 31 96; crucible_model; detect; has KRULL_BACKEND=strata; lacks KRULL_CRUCIBLE; says "(/dev/kfd) is not up"
rm -rf "$M/sys/bus/pci/devices/"*; meminfo 64; nvidia 8.9 24564; detect
has KRULL_BACKEND=strata; lacks KRULL_CRUCIBLE; says "this machine has no AMD Strix Halo GPU"
rm -rf "$M/sys/bus/pci/devices/"*; detect
has KRULL_BACKEND=llamacpp; has KRULL_MODEL=qwen4-35b-a3b; lacks KRULL_CRUCIBLE; says "this machine has no AMD Strix Halo GPU"; ok

new_case "A crucible manifest for another engine is refused"
strix 31 96 kfd; crucible_model; sed -i 's/"engine": "crucible"/"engine": "llamacpp"/' "$M/models/m5n/krull-model.json"; detect
has KRULL_BACKEND=halogen; says "format/engine must be"; ok

# --- --write: keys set and removed ---
new_case "--write to crucible and back to the starter model: its keys removed, the user's kept"
strix 31 96 kfd; crucible_model ablate; echo KRULL_UNCENSORED=1 >> "$M/env"; echo "COMPOSE_PROFILES=legacy-ollama,halogen" >> "$M/env"; detect --write
OUT="$(cat "$M/env")"
has KRULL_BACKEND=crucible; has COMPOSE_PROFILES=legacy-ollama,crucible; has "KRULL_MODEL=$KRULL_CRUCIBLE_MODEL-ablit"
has KRULL_CRUCIBLE_DIR=m5n; has KRULL_CRUCIBLE_ABLATE=m5n/ablation/abliteration_edit.safetensors
echo KRULL_ACTIVE_MODEL= >> "$M/env"; detect --write
OUT="$(cat "$M/env")"
has KRULL_BACKEND=halogen; has COMPOSE_PROFILES=legacy-ollama,halogen; has KRULL_MODEL=qwen4-35b-a3b
lacks KRULL_CRUCIBLE; has KRULL_UNCENSORED=1; ok

new_case "--write on Strix Halo, then on a CPU machine: Halogen keys removed, other profiles kept"
strix 31 96 kfd; echo "COMPOSE_PROFILES=legacy-ollama,halogen" >> "$M/env"; detect --write
OUT="$(cat "$M/env")"
has KRULL_BACKEND=halogen; has "$SHIPPED"; has "KRULL_HALOGEN_DIR=$KRULL_HGN_DIR"
has COMPOSE_PROFILES=legacy-ollama,halogen
rm -rf "$M/sys/bus/pci/devices/"* "$M/sys/class"; meminfo 16; detect --write
OUT="$(cat "$M/env")"
has KRULL_BACKEND=llamacpp; lacks KRULL_MODEL_FILE; lacks KRULL_HALOGEN_DIR
has COMPOSE_PROFILES=legacy-ollama,cpu; ok

# --- krull-backend.sh helpers, against a docker stub ---
# engine_stub <log line ...>: krull-llm-vulkan started, with this log.
engine_stub() {
    printf '%s\n' "$@" > "$M/log"
    cat > "$M/bin/docker" <<STUB
#!/bin/sh
case "\$1" in
    logs) cat "$M/log" ;;
    stop) echo "\$2" >> "$M/stopped" ;;
    inspect) case "\$3" in *Running*) echo true ;; *) echo 2026-12-19T00:00:00Z ;; esac ;;
esac
STUB
    chmod +x "$M/bin/docker"
}
warning() { OUT="$(PATH="$M/bin:$PATH"; krull_vulkan_warning)"; }

new_case "Vulkan engine warning: no GPU, part on the CPU, all on the GPU, still loading"
engine_stub "warning: no usable GPU found, --gpu-layers option will be ignored"; warning; says "found no usable GPU"
engine_stub "load_tensors: offloaded 20/53 layers to GPU"; warning; says "part of the model"; says "offloaded 20/53 layers to GPU"
engine_stub "load_tensors: offloaded 53/53 layers to GPU" "load_tensors: offloaded 5/5 layers to GPU"; warning
[ -z "$OUT" ] || fail "expected no warning"
engine_stub "main: loading model"; warning; [ -z "$OUT" ] || fail "expected no warning"; ok

new_case "Switching engines stops the other engines only"
engine_stub ""; OUT="$(PATH="$M/bin:$PATH"; krull_stop_other_engines vulkan; cat "$M/stopped")"
has krull-llm; has krull-halogen; has krull-crucible; ! grep -qx krull-llm-vulkan "$M/stopped" || fail "stopped the engine in use"; ok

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
