#!/bin/bash
# Shared helpers for the inference-engine backend (Strata, llama.cpp,
# Halogen or Crucible). Sourced by scripts/detect-backend.sh, scripts/install-model.sh,
# scripts/start.sh, scripts/update.sh, scripts/engine.sh and
# scripts/heretic.sh. No URLs live here: the Kiwix gate
# scans scripts/lib/*.sh, and the engine URLs are in detect-backend.sh.

# The one model Krull ships, and the llama.cpp GGUF shards for the CPU path.
# Shard 1 holds the weights llama-server is pointed at; shard 2 is the
# per-layer lookup table it reads lazily from disk.
KRULL_DEFAULT_MODEL="qwen4-35b-a3b"
KRULL_GGUF_REPO="unsloth/Qwen4-35B-A3B-GGUF"
KRULL_GGUF_VARIANT="UD-IQ3_XXS"

# krull_gguf_shards <variant>: prints the shard file names, one per line.
krull_gguf_shards() {
    local variant="${1:-$KRULL_GGUF_VARIANT}"
    echo "Qwen4-35B-A3B-${variant}-00001-of-00002.gguf"
    echo "Qwen4-35B-A3B-${variant}-00002-of-00002.gguf"
}

# The published Halogen pack of the same model, which Halogen serves on AMD
# Strix Halo (gfx1151) when no model is imported. Pinned to the commit read
# with `hf models info` on 2026-12-13. ./krull install-model downloads it
# into data/models/$KRULL_HGN_DIR/; ./krull heretic keeps its own working
# copy in data/heretic/halogen-models (halogen quant needs it there).
KRULL_HGN_REPO="peonist-ai/halogen-qwen4-35b-a3b-ht4"
KRULL_HGN_REV="42183c63351a841bbe1f9af08f08c58b576cd7de"
KRULL_HGN_DIR="halogen-qwen4-35b-a3b-ht4"
KRULL_HGN_MAIN="qwen4-35b-a3b-ht4.hgn"
# Unified memory (system RAM + VRAM carve-out, GiB) a Strix Halo needs before
# Halogen is picked over Strata. Resident on the GPU: the ht4 checkpoint
# (18.4 GB = 17.1 GiB), the draft head (0.5 GiB) and the KV pool, whose
# default 524,288 positions (4 slots x Krull's 131072) come to about 10 GiB
# at Qwen4's ~20 KB per position (KV in 10 of 40 layers): about 28 GiB.
# The 20.5 GB n-gram table is read through the page cache, not kept
# resident, and the rest of the stack and the OS want ~8 GiB. 48 lets a
# 64 GB box in with ~12 GiB left for the n-gram cache and keeps a 32 GB box
# on Strata. Not measured on the hardware yet.
KRULL_HGN_MIN_GIB=48

# Crucible (krull-crucible) and the one model Krull runs on it, Mistral 5 Nano:
# the id the engine gives it (with -ablit: the uncensored version, from the
# add-on file in the same folder), the context it was measured at, and the
# least unified memory (GiB) detect-backend.sh starts it with. At 64K context
# it held 58.4 GB (54.4 GiB) with vision on a 128 GB Strix Halo; its prompt
# cache (2 GiB), its own 9 GiB reserve and ~8 GiB for the rest of the stack and
# the OS make about 74, and upstream names 96 GB machines as the smallest.
# Only the 128 GB machine was run.
KRULL_CRUCIBLE_MODEL="nemochonk-nano-95b-a7b-preview"
KRULL_CRUCIBLE_CONTEXT=65536
KRULL_CRUCIBLE_MIN_GIB=80

# krull_hgn_files: prints the pack's files (paths inside the repo and inside
# $KRULL_HGN_DIR), one per line: checkpoint, n-gram table, draft head v2
# (speculative decoding; the main model still verifies every token), vision
# tower (off unless HALOGEN_VISION_TOWER=1), tokenizer/ and the license. The
# repo's drafter-v1, README and image are left out.
krull_hgn_files() {
    echo "$KRULL_HGN_MAIN"
    echo "qwen4-35b-a3b-ht4-ngram.hgn"
    echo "qwen4-35b-a3b-drafter-v2.hgn"
    echo "qwen4-35b-a3b-vision.hgn"
    echo "tokenizer/chat_template.jinja"
    echo "tokenizer/generation_config.json"
    echo "tokenizer/merges.txt"
    echo "tokenizer/tokenizer.json"
    echo "tokenizer/tokenizer_config.json"
    echo "tokenizer/vocab.json"
    echo "LICENSE"
}

# krull_env_get <file> <key>: prints the last value set for key, or nothing.
krull_env_get() {
    [ -f "$1" ] || return 0
    { grep -E "^$2=" "$1" || true; } | tail -1 | cut -d= -f2-
}

# krull_env_set <file> <key> <value>: delete-then-append, the way start.sh's
# sedi '/^KEY=/d' + echo does it. Rewrites the file in place (cat >) rather
# than replacing it, so .env keeps its inode, owner and mode. Every other
# line is left exactly as it was.
krull_env_set() {
    local file="$1" key="$2" value="$3" tmp
    tmp="$(mktemp)"
    grep -v -E "^${key}=" "$file" > "$tmp" || true
    cat "$tmp" > "$file"
    rm -f "$tmp"
    printf '%s=%s\n' "$key" "$value" >> "$file"
}

# krull_env_unset <file> <key>: removes every line setting key.
krull_env_unset() {
    local file="$1" key="$2" tmp
    tmp="$(mktemp)"
    grep -v -E "^${key}=" "$file" > "$tmp" || true
    cat "$tmp" > "$file"
    rm -f "$tmp"
}

# krull_stop_other_engines <backend>: stops the engine containers of the other
# backends. `compose up` leaves a container whose profile went off running, so
# after a switch two engines would share the GPU or the RAM.
krull_stop_other_engines() {
    local pair
    for pair in llamacpp:krull-llm vulkan:krull-llm-vulkan halogen:krull-halogen crucible:krull-crucible; do
        [ "${pair%%:*}" != "$1" ] || continue
        [ "$(docker inspect --format '{{.State.Running}}' "${pair#*:}" 2>/dev/null)" = true ] || continue
        echo "[+] Stopping ${pair#*:}, the engine used before"
        docker stop "${pair#*:}" >/dev/null || true
    done
}

# krull_strata_warning: says so when Strata still runs on the host and holds
# GPU memory another engine needs; nothing stops it from here.
krull_strata_warning() {
    local bin out
    bin="$(krull_strata_bin)" && [ -n "$bin" ] || return 0
    out="$("$bin" launch --status 2>&1)" || return 0
    printf '%s' "$out" | grep -q 'Nothing from' \
        || echo "[!] Strata is still running on the host and holds GPU memory this model needs; stop it with Strata's own command."
}

# krull_vulkan_warning: on the vulkan backend, says so when llama-server is
# running the model on the CPU, in whole or in part. It does that without an
# error (llama.cpp issue 33713), so this reads its log since the container's
# last start: the line it prints when it finds no GPU, and the layer count of
# the model and of a draft model. Prints nothing when all is well, or when
# the model has not got that far yet.
krull_vulkan_warning() {
    local since log
    since="$(docker inspect --format '{{.State.StartedAt}}' krull-llm-vulkan 2>/dev/null)" || return 0
    log="$(docker logs --since "$since" krull-llm-vulkan 2>&1 | grep -E 'no usable GPU found|offloaded [0-9]+/[0-9]+ layers to GPU' || true)"
    if printf '%s\n' "$log" | grep -q 'no usable GPU found'; then
        echo "[!] WARNING: llama.cpp found no usable GPU, so the model is running on the CPU, which is much slower."
        echo "    Check the GPU driver (on NVIDIA also nvidia-container-toolkit), then run ./krull start."
        echo "    To use the CPU on purpose, set KRULL_GGUF_CPU=1 in .env and run ./krull start."
    elif printf '%s\n' "$log" | sed -n 's/.*offloaded \([0-9]*\)\/\([0-9]*\) layers.*/\1 \2/p' | awk '$1 < $2 { f = 1 } END { exit !f }'; then
        echo "[!] WARNING: part of the model is running on the CPU, because the GPU had too little free memory:"
        printf '%s\n' "$log" | sed -n 's/.*\(offloaded [0-9]*\/[0-9]* layers to GPU\).*/    \1/p'
        echo "    Close other programs that use the GPU, then run ./krull engine stop and ./krull engine start."
    fi
}

# krull_strata_port <env_file>: the host port Strata serves on. The
# environment wins, then .env's KRULL_STRATA_PORT, then 8080.
krull_strata_port() {
    local port="${KRULL_STRATA_PORT:-}"
    [ -n "$port" ] || port="$(krull_env_get "$1" KRULL_STRATA_PORT)"
    echo "${port:-8080}"
}

# krull_strata_bin: prints the strata binary path, or nothing if not installed.
krull_strata_bin() {
    if command -v strata >/dev/null 2>&1; then
        command -v strata
    elif [ -x "$HOME/.local/bin/strata" ]; then
        echo "$HOME/.local/bin/strata"
    fi
}

# krull_strata_launch_args <project_dir> <pack> <context> <port>: fills the global
# array KRULL_STRATA_ARGS with the `strata launch` arguments. The API key is
# passed by env-var name, never on the command line.
krull_strata_launch_args() {
    KRULL_STRATA_ARGS=(launch
        --family "$KRULL_DEFAULT_MODEL"
        --model "$2"
        --context "$3"
        --vision off
        --data-dir "$1/data/strata"
        --access lan
        --port "$4"
        --api-key-env KRULL_STRATA_KEY
        --no-tui --yes)
}
