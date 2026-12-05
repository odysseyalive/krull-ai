# Ensure ../e2e-proof-mcp, the krull-web-broker image's build input.
#
# docker-compose.yml builds krull-web-broker with the sibling checkout
# ../e2e-proof-mcp as a named build context (`additional_contexts`, a fixed
# path; compose honours no override). The broker runs that server inside its
# own container over stdio. start.sh and update.sh call this BEFORE compose
# builds, so a fresh machine has the checkout before the first build; setup.sh
# calls it too, so `./krull setup` still reports it.
#
# An existing folder is never touched (no pull, no reset); only an absent one
# is cloned. Inside a container (the krull-updater runs setup.sh at /workspace)
# the parent is not the host's folder, so nothing is cloned there.
#
# Usage (source, then call):
#     source "$SCRIPT_DIR/lib/e2e-proof-mcp.sh"
#     ensure_e2e_proof_mcp "$PROJECT_DIR"
# Always returns 0: a missing build input is reported, and the compose build
# that needs it fails with its own error.

ensure_e2e_proof_mcp() {
    local dir
    dir="$(dirname "$1")/e2e-proof-mcp"
    echo "Checking the web broker's build input ($dir)..."
    if [ -f /.dockerenv ]; then
        echo "    Running inside a container — the build input lives on the host; not checked here."
        return 0
    fi
    if [ ! -e "$dir" ]; then
        if command -v git >/dev/null 2>&1; then
            echo "    Cloning odysseyalive/e2e-proof-mcp -> $dir ..."
            git clone https://github.com/odysseyalive/e2e-proof-mcp.git "$dir" \
                || echo "[!] clone failed (retry: git clone https://github.com/odysseyalive/e2e-proof-mcp \"$dir\")"
        else
            echo "[!] git not found — cannot clone the web broker's build input."
            echo "    Install git, then run: git clone https://github.com/odysseyalive/e2e-proof-mcp \"$dir\""
        fi
    fi
    if [ -f "$dir/package.json" ]; then
        echo "[+] Build input ready ($dir/package.json)"
    elif [ -e "$dir" ]; then
        echo "[!] $dir has no package.json — docker compose cannot build krull-web-broker from it"
        echo "    (the broker's full-page reads run e2e-proof-mcp built from it). Left untouched."
    fi
    return 0
}

# Ensure data/web-broker/cache and data/web-broker/config, the bind mounts that
# keep e2e-proof-mcp's state (browser profiles, saved bot-wall clearances)
# across rebuilds (docker-compose.yml web-broker volumes). Call BEFORE compose
# up: a missing bind source is created by the daemon as root, and the
# container's `node` user (uid 1000) could not write it.
#
# Only an absent directory is created; an existing one is never touched. The
# folders hold saved bot-wall clearances, so they are never world-writable. On a
# Linux host whose uid is not 1000, a directory created here is made 0700 and
# uid 1000 alone is granted access through an ACL (setfacl); without setfacl,
# or on a filesystem that refuses ACLs, it prints the command that fixes it and
# changes nothing more (no sudo here).
#
# Usage: ensure_web_broker_state "$PROJECT_DIR"   (always returns 0)
ensure_web_broker_state() {
    local d
    for d in "$1/data/web-broker/cache" "$1/data/web-broker/config"; do
        if [ -d "$d" ]; then
            continue
        fi
        if ! mkdir -p "$d"; then
            echo "[!] Could not create $d — the web broker's browser state will not persist."
            continue
        fi
        if [ "$(uname -s)" != "Darwin" ]; then
            chmod 700 "$d" || echo "[!] Could not make $d owner-only."
        fi
        if [ "$(id -u)" != "1000" ] && [ "$(uname -s)" != "Darwin" ]; then
            if ! command -v setfacl >/dev/null 2>&1 \
                || ! setfacl -m u:1000:rwx,d:u:1000:rwx "$d"; then
                echo "[!] The web broker's uid 1000 user cannot write $d, so its browser state will not persist."
                echo "    Fix it with: sudo chown 1000:1000 \"$d\""
            fi
        fi
    done
    return 0
}
