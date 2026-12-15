#!/bin/bash
# Install Qwen4-35B-A3B for the engine this machine uses.
#
# Usage: ./krull install-model [--dry-run]
#
# Runs scripts/detect-backend.sh --write, then:
#   llamacpp  downloads the GGUF shards into data/models/<model>/, resuming a
#             partial file and skipping any whose size already matches the
#             Hugging Face listing
#   strata    starts `strata launch` for the detected pack, with its API key
#             in .env (KRULL_STRATA_KEY, generated if missing)
#   halogen   downloads the published Halogen pack (pinned revision) into
#             data/models/halogen-qwen4-35b-a3b-ht4/, resuming and skipping
#             the same way, and checks each new .hgn against its sha256
# --dry-run prints the downloads or the launch command without running them.
# With an imported model active (KRULL_ACTIVE_MODEL set) there is nothing to
# download: it says so and exits 0.
#
# Test overrides (env): KRULL_MODELS_DIR (default data/models),
# KRULL_HF_TREE_FILE (a saved copy of the Hugging Face tree listing; for
# halogen, the recursive listing of the pack at its revision).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="${KRULL_ENV_FILE:-$PROJECT_DIR/.env}"
# shellcheck source=lib/krull-backend.sh
source "$SCRIPT_DIR/lib/krull-backend.sh"

DRY_RUN=0
case "${1:-}" in
    --dry-run) DRY_RUN=1 ;;
    "") ;;
    -h|--help) sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
esac

"$SCRIPT_DIR/detect-backend.sh" --write
BACKEND="$(krull_env_get "$ENV_FILE" KRULL_BACKEND)"
MODEL="$(krull_env_get "$ENV_FILE" KRULL_MODEL)"
VARIANT="$(krull_env_get "$ENV_FILE" KRULL_MODEL_VARIANT)"
CONTEXT="$(krull_env_get "$ENV_FILE" KRULL_CONTEXT)"
ACTIVE_MODEL="$(krull_env_get "$ENV_FILE" KRULL_ACTIVE_MODEL)"
echo ""

# An imported model was copied in by the Settings page import; never fetch
# the shipped Qwen4 shards for it, or into its folder.
if [ -n "$ACTIVE_MODEL" ]; then
    echo "[=] The imported model ${ACTIVE_MODEL:-(KRULL_ACTIVE_MODEL)} is already installed in data/models/; nothing to download."
    echo "    To install the shipped Qwen4 model instead, clear KRULL_ACTIVE_MODEL in .env and re-run ./krull install-model."
    exit 0
fi

if [ "$BACKEND" = strata ]; then
    STRATA_BIN="$(krull_strata_bin)"
    if [ -z "$STRATA_BIN" ]; then
        echo "ERROR: this machine runs Qwen4 on Strata, but strata is not installed."
        echo "       Install Strata (see its INSTALL.md), then re-run ./krull install-model."
        exit 1
    fi
    if [ -z "$(krull_env_get "$ENV_FILE" KRULL_STRATA_KEY)" ]; then
        krull_env_set "$ENV_FILE" KRULL_STRATA_KEY \
            "$(python3 -I -c 'import secrets; print(secrets.token_hex(32))')"
        echo "[+] Generated KRULL_STRATA_KEY in .env"
    fi
    KRULL_STRATA_KEY="$(krull_env_get "$ENV_FILE" KRULL_STRATA_KEY)"
    export KRULL_STRATA_KEY
    krull_strata_launch_args "$PROJECT_DIR" "$VARIANT" "$CONTEXT" "$(krull_strata_port "$ENV_FILE")"
    echo "[+] Starting Strata: $STRATA_BIN ${KRULL_STRATA_ARGS[*]}"
    [ "$DRY_RUN" -eq 1 ] && exit 0
    mkdir -p "$PROJECT_DIR/data/strata"
    exec "$STRATA_BIN" "${KRULL_STRATA_ARGS[@]}"
fi

MODELS_DIR="${KRULL_MODELS_DIR:-$PROJECT_DIR/data/models}"
if [ "$BACKEND" = halogen ]; then
    # --- halogen: the published pack, at its pinned revision ---
    DEST="$MODELS_DIR/$KRULL_HGN_DIR"
    # recursive: tokenizer/ is a folder in the repo.
    HF_TREE_URL="https://huggingface.co/api/models/$KRULL_HGN_REPO/tree/$KRULL_HGN_REV?recursive=true"
    HF_FILE_URL="https://huggingface.co/$KRULL_HGN_REPO/resolve/$KRULL_HGN_REV"
    # A folder with a krull-model.json is an import, never the shipped pack.
    if [ -f "$DEST/krull-model.json" ]; then
        echo "ERROR: $DEST holds an imported model (krull-model.json); it is left as it is."
        echo "       Move or rename it, then re-run ./krull install-model."
        exit 1
    fi
else
    # --- llamacpp: the GGUF shards from Hugging Face ---
    DEST="$MODELS_DIR/$MODEL"
    HF_TREE_URL="https://huggingface.co/api/models/$KRULL_GGUF_REPO/tree/main/$VARIANT"
    HF_FILE_URL="https://huggingface.co/$KRULL_GGUF_REPO/resolve/main/$VARIANT"
fi

if [ -n "${KRULL_HF_TREE_FILE:-}" ]; then
    TREE="$(cat "$KRULL_HF_TREE_FILE")"
else
    TREE="$(curl -fsSL --max-time 60 "$HF_TREE_URL")" || {
        echo "ERROR: could not read the file list from $HF_TREE_URL"
        exit 1
    }
fi

# listed <file> size|sha256: the size Hugging Face lists for it (lfs.size
# for LFS files), or the sha256 of an LFS file (lfs.oid; empty otherwise).
# The GGUF listing is of the variant folder, so a bare name matches the last
# path part; a path with a / (the Halogen tokenizer/) must match whole.
listed() {
    printf '%s' "$TREE" | python3 -I -c '
import json, sys
name, what = sys.argv[1], sys.argv[2]
for e in json.load(sys.stdin):
    p = e.get("path", "")
    if e.get("type", "file") == "file" and (p == name or ("/" not in name and p.rsplit("/", 1)[-1] == name)):
        lfs = e.get("lfs") or {}
        print(lfs.get("size") or e.get("size") or "" if what == "size" else lfs.get("oid") or "")
        break
' "$1" "$2"
}

file_size() { wc -c < "$1" | tr -d ' '; }

if [ "$BACKEND" = halogen ]; then
    LISTING="$KRULL_HGN_REPO@$KRULL_HGN_REV"
    FILES="$(krull_hgn_files)"
    echo "[=] Halogen pack $LISTING -> $DEST (about 40 GB)"
else
    LISTING="$KRULL_GGUF_REPO/$VARIANT"
    FILES="$(krull_gguf_shards "$VARIANT")"
fi

[ "$DRY_RUN" -eq 1 ] || mkdir -p "$DEST"
while read -r shard; do
    want="$(listed "$shard" size)"
    if [ -z "$want" ]; then
        echo "ERROR: $shard is not in the Hugging Face listing for $LISTING"
        exit 1
    fi
    target="$DEST/$shard"
    have=0
    [ -f "$target" ] && have="$(file_size "$target")"
    if [ "$have" -eq "$want" ]; then
        echo "[+] $shard complete ($have bytes), skipping"
        continue
    fi
    if [ "$have" -gt "$want" ]; then
        echo "ERROR: $target is $have bytes, larger than the $want listed. It is left as it is;"
        echo "       move it aside and re-run ./krull install-model to download it again."
        exit 1
    fi
    echo "[+] Downloading $shard ($have of $want bytes present)"
    if [ "$DRY_RUN" -eq 1 ]; then
        echo "    curl -fL --continue-at - -o $target $HF_FILE_URL/$shard"
        continue
    fi
    case "$shard" in */*) mkdir -p "$DEST/${shard%/*}" ;; esac
    curl -fL --continue-at - -o "$target" "$HF_FILE_URL/$shard"
    have="$(file_size "$target")"
    if [ "$have" -ne "$want" ]; then
        echo "ERROR: $shard is $have bytes after download, expected $want. Re-run to resume."
        exit 1
    fi
    # The Halogen pack is pinned to a revision, so its LFS hashes are known
    # and each newly downloaded .hgn is checked whole (a size match says
    # nothing about a corrupt resume). The GGUF repo is read at main and
    # keeps the size check only.
    sha="$( [ "$BACKEND" = halogen ] && listed "$shard" sha256 || true)"
    if [ -n "$sha" ] && command -v sha256sum >/dev/null 2>&1; then
        echo "    checking sha256 ..."
        if [ "$(sha256sum "$target" | cut -d' ' -f1)" != "$sha" ]; then
            echo "ERROR: $shard does not match its sha256 ($sha). It is left as it is;"
            echo "       delete $target and re-run ./krull install-model."
            exit 1
        fi
    fi
    echo "[+] $shard complete"
done <<< "$FILES"

echo ""
echo "Model ready in $DEST. Start or restart the stack with ./krull start."
