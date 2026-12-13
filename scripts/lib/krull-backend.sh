#!/bin/bash
# Shared helpers for the inference-engine backend (Strata or llama.cpp).
# Sourced by scripts/detect-backend.sh, scripts/install-model.sh,
# scripts/start.sh and scripts/update.sh. No URLs live here: the Kiwix gate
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
