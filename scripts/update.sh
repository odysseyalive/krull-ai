#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
LOGFILE="$PROJECT_DIR/data/.update-log"
STATUSFILE="$PROJECT_DIR/data/.update-status"
HOOKSDIR="$SCRIPT_DIR/update-hooks.d"

# Ensure data directories exist
mkdir -p "$PROJECT_DIR/data" "$PROJECT_DIR/data/webui" "$PROJECT_DIR/data/logs"
# Engine model dirs: created here as the user, before compose can create the
# llm bind source as root (install-model must be able to write into it).
mkdir -p "$PROJECT_DIR/data/models" "$PROJECT_DIR/data/strata"

# Parse args
FORCE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    -h|--help) echo "Usage: $0 [--force]"; exit 0 ;;
    *) echo "Unknown arg: $1"; exit 1 ;;
  esac
done

# Helper to write status JSON. The message is handed to python via the
# environment (not string-interpolated into the source) so quotes,
# backslashes, and $ in the text can never break the JSON or the shell.
# Phases are the set krull-home reads (krull-home/src/lib/api.ts
# UpdatePhase) and krull-updater/watch.sh writes: running, complete, failed.
STATUS_TERMINAL=0
write_status() {
  local phase="$1"; shift
  local msg="$*"
  case "$phase" in complete|failed) STATUS_TERMINAL=1 ;; esac
  PHASE="$phase" MSG="$msg" python3 - <<'PY' > "$STATUSFILE"
import json, os
from datetime import datetime
print(json.dumps({
    "phase": os.environ.get("PHASE", ""),
    "timestamp": datetime.now().astimezone().isoformat(timespec="seconds"),
    "message": os.environ.get("MSG", ""),
}))
PY
}

# A step failing under set -e must not leave the status at "running":
# krull-home refuses new update requests while it reads "running".
on_exit() {
  local rc=$?
  if [ "$rc" -ne 0 ] && [ "$STATUS_TERMINAL" -eq 0 ]; then
    write_status failed "Update exited with code $rc — inspect $LOGFILE"
  fi
}
trap on_exit EXIT

# Start logging
mkdir -p "$(dirname "$LOGFILE")"
exec > >(tee "$LOGFILE") 2>&1

echo "=== Krull AI updater ==="
echo "Project: $PROJECT_DIR"
write_status running "Updater started"

cd "$PROJECT_DIR"

# Source .env if present. Some compose settings depend on it — notably
# COMPOSE_FILE, which selects the platform/GPU override files. A bad line
# in .env must not abort the whole update under `set -e`, hence `|| ...`.
if [ -f ".env" ]; then
  set -a
  # shellcheck disable=SC1091
  source .env || echo "Warning: .env could not be fully sourced; continuing."
  set +a
fi

echo "Fetching remote..."
git fetch origin main

# Check for local changes
dirty=$(git status --porcelain)
if [ -n "$dirty" ]; then
  echo "Local working tree has uncommitted changes."
  if [ "$FORCE" -eq 1 ]; then
    ts=$(date +%Y%m%dT%H%M%S)
    backup_branch="backup/update-$ts"
    echo "Creating backup branch: $backup_branch"
    git branch "$backup_branch"
    echo "Resetting to remote..."
    git reset --hard FETCH_HEAD
  else
    write_status failed "Local changes detected; aborting update. Run with --force to overwrite (creates backup branch)."
    echo "Aborting. Commit/stash your changes or re-run with --force to overwrite (a backup branch will be created)."
    exit 1
  fi
fi

# Try fast-forward merge
if git merge --ff-only FETCH_HEAD; then
  echo "Fast-forwarded to remote."
else
  if [ "$FORCE" -eq 1 ]; then
    echo "Non-fast-forward; force-reset to remote (after backup)."
    git reset --hard FETCH_HEAD
  else
    write_status failed "Remote update requires manual merge; aborting."
    echo "Remote requires merge. Resolve locally or run with --force to reset."
    exit 1
  fi
fi

# Merge .env.sample keys into .env without clobbering user values
if [ -f "$SCRIPT_DIR/merge-env.sh" ]; then
  echo "Merging environment defaults..."
  "$SCRIPT_DIR/merge-env.sh"
fi

# Pick the inference engine from the hardware and write it to .env, then
# re-read .env: a COMPOSE_PROFILES exported by the source above would
# otherwise outrank the new value in every compose call below.
echo "Detecting inference engine..."
"$SCRIPT_DIR/detect-backend.sh" --write
# The detector may have removed these; a stale export would still win.
unset COMPOSE_PROFILES UPSTREAM_TIMEOUT_SECONDS KRULL_MODEL_FILE KRULL_MMPROJ_FILE KRULL_HALOGEN_DIR \
  KRULL_DRAFT_FILE KRULL_DRAFT_TYPE KRULL_DRAFT_N_MAX KRULL_LORA_FILE KRULL_REASONING_EFFORT KRULL_THINKING_LIMIT KRULL_MODEL_SAMPLING KRULL_LLM_HOST KRULL_CRUCIBLE_DIR KRULL_CRUCIBLE_ABLATE KRULL_CRUCIBLE_USER
set -a
# shellcheck disable=SC1091
source .env || echo "Warning: .env could not be fully sourced; continuing."
set +a
# shellcheck source=lib/krull-backend.sh
source "$SCRIPT_DIR/lib/krull-backend.sh"

# The web broker's image is built from the sibling ../e2e-proof-mcp checkout;
# ensure it before the build below (an existing checkout is left as it is).
# shellcheck source=lib/e2e-proof-mcp.sh
source "$SCRIPT_DIR/lib/e2e-proof-mcp.sh"
ensure_e2e_proof_mcp "$PROJECT_DIR"
ensure_web_broker_state "$PROJECT_DIR"

# Pull images and rebuild services
echo "Pulling latest images..."
docker compose --project-directory "$PROJECT_DIR" pull

echo "Rebuilding locally-built services..."
docker compose --project-directory "$PROJECT_DIR" build

# --remove-orphans removes containers of services no longer in the compose
# files (the retired krull-playwright). Containers only: bind-mounted data
# under data/ and zim/ is never touched.
echo "Recreating containers with new images..."
krull_stop_other_engines "${KRULL_BACKEND:-llamacpp}"
docker compose --project-directory "$PROJECT_DIR" up -d --force-recreate --remove-orphans

# Run any update hooks
if [ -d "$HOOKSDIR" ]; then
  echo "Running update hooks..."
  for hook in "$HOOKSDIR"/*; do
    [ -x "$hook" ] || continue
    echo "Running hook: $hook"
    if ! "$hook" >> "$LOGFILE" 2>&1; then
      echo "Hook $hook failed; continuing with update but check logs."
    fi
  done
fi

# Run setup LAST, as the final provisioning pass, so everything is
# (re)provisioned against the freshly-updated stack: Open WebUI filters,
# the LiteLLM -> Open WebUI API key, the krull-claude and krull-opencode
# CLIs, and the setup sentinel. setup.sh is the single source of truth for
# filter registration — it installs each function with the correct id, name,
# description, and filter type — which is why update.sh no longer runs a
# separate registration pass of its own.
echo "Running setup (final provisioning pass)..."
"$SCRIPT_DIR/setup.sh"

# Health checks. Each probe is retried for a short window: setup.sh
# restarts LiteLLM, and a just-recreated container may still be coming
# up, so a single-shot probe would report a healthy service as failed.
echo "Performing health checks..."
HEALTH_OK=1

# Poll a check command until it succeeds or the timeout (seconds) elapses.
wait_for() {
  local label="$1"; local timeout="$2"; shift 2
  local waited=0
  until "$@" >/dev/null 2>&1; do
    if [ "$waited" -ge "$timeout" ]; then
      echo "$label: FAIL"
      return 1
    fi
    sleep 2
    waited=$((waited + 2))
  done
  echo "$label: OK"
  return 0
}

# Open WebUI ships curl in its image; probe its config endpoint from inside the container.
check_webui()   { docker exec krull-webui curl -sf -o /dev/null http://localhost:8080/api/config; }
# LiteLLM is published on :4000 and returns 200 at the root.
check_litellm() { curl -sf -o /dev/null http://localhost:4000/; }
# The SSE proxy is published on :4001; it has no dedicated health route,
# but its catch-all returns 200 at the root.
check_proxy()   { curl -sf -o /dev/null http://localhost:4001/; }
# The inference engine: krull-llm's /health on its loopback port (llamacpp;
# 503 while the model loads), `strata launch --status` (strata), or
# the container health of krull-halogen (halogen), krull-crucible (crucible) or
# krull-llm-vulkan (vulkan).
check_engine() {
  if [ "${KRULL_BACKEND:-llamacpp}" = strata ]; then
    local bin out; bin="$(krull_strata_bin)"
    [ -n "$bin" ] || return 1
    # --status exits 0 even when nothing runs, so read what it says.
    out="$("$bin" launch --status 2>&1)" || return 1
    ! printf '%s' "$out" | grep -q 'Nothing from'
  elif case "${KRULL_BACKEND:-llamacpp}" in halogen|crucible|vulkan) true ;; *) false ;; esac; then
    # They can load for minutes (healthcheck start_period 20m), so a running
    # container that is still starting counts; unhealthy does not.
    local st name="krull-$KRULL_BACKEND"
    [ "$KRULL_BACKEND" != vulkan ] || name=krull-llm-vulkan
    st="$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$name" 2>/dev/null)" || return 1
    case "$st" in "running starting"|"running healthy") return 0 ;; *) return 1 ;; esac
  else
    curl -sf -o /dev/null "http://127.0.0.1:${KRULL_LLM_HOST_PORT:-8091}/health"
  fi
}

wait_for "Open WebUI" 30 check_webui   || HEALTH_OK=0
wait_for "LiteLLM"    60 check_litellm || HEALTH_OK=0
wait_for "SSE proxy"  30 check_proxy   || HEALTH_OK=0
wait_for "Engine (${KRULL_BACKEND:-llamacpp})" 180 check_engine || HEALTH_OK=0
if [ "${KRULL_BACKEND:-}" = vulkan ]; then krull_vulkan_warning; fi

if [ "$HEALTH_OK" -eq 1 ]; then
  write_status complete "Update completed successfully"
  echo "Update finished successfully."
  exit 0
else
  write_status failed "One or more health checks failed — inspect $LOGFILE"
  echo "Update finished with failures. Check $LOGFILE"
  exit 2
fi
