#!/bin/bash
# Switch Krull to another imported model, or start the engine for the one in
# .env, with nothing left to run by hand:
#
#   scripts/switch-engine.sh [--model <name> [--uncensored] [--addon <path>] | --starter]
#
# --starter goes back to the starter model, if it is on this machine.
#
# Krull Home runs it in a short-lived container (server/lib/engineSwitch.ts)
# for the Settings page's "Use this model" and the top bar's Engine switch. It
# works from a shell too: ./krull switch-engine --model <name>.
#
#   1. Ask detect-backend.sh, on a copy of .env, whether this machine can run
#      the model. If not, stop: nothing has changed.
#   2. Write .env and fetch the engine's image if it is missing.
#   3. Stop the engine used before, start the new one and wait until the model
#      is loaded.
#   4. Point Open WebUI at it (setup.sh --chat-only). The proxy is recreated
#      with the engine; krull-claude and krull-opencode read .env themselves.
#
# When 2 or 3 fails, .env and the engine go back to what they were.
#
# Progress goes to data/.engine-status as {phase, message, timestamp}, phase
# running, complete or failed.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$PROJECT_DIR/.env"
STATUS="$PROJECT_DIR/data/.engine-status"
# Halogen may take 20 minutes to load (its health check's start period).
LOAD_TIMEOUT=1500
# shellcheck source=lib/krull-backend.sh
source "$SCRIPT_DIR/lib/krull-backend.sh"

NAME=""; UNCENSORED=0; ADDON=""; SWITCH=false
while [ $# -gt 0 ]; do
    case "$1" in
        --model) NAME="${2:?--model needs a name}"; SWITCH=true; shift 2 ;;
        --starter) NAME=""; SWITCH=true; shift ;;
        --uncensored) UNCENSORED=1; shift ;;
        --addon) ADDON="${2:?--addon needs a path}"; shift 2 ;;
        *) echo "Usage: switch-engine.sh [--model <name> [--uncensored] [--addon <path>] | --starter]" >&2; exit 1 ;;
    esac
done

cd "$PROJECT_DIR"
compose() { docker compose --project-directory "$PROJECT_DIR" "$@"; }

report() {  # report <phase> <message>
    local text
    text="$(printf '%s' "$2" | tr '\n\t' '  ' | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g')"
    printf '{"phase":"%s","message":"%s","timestamp":"%s"}\n' "$1" "$text" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$STATUS"
    echo "[$1] $2"
}

WORK="$(mktemp -d)"
ENV_WRITTEN=false
OLD_RUNNING=false  # the engine used before was up when the switch began
STARTED=false      # the switch has begun to touch the engines
DONE=false

# The compose services and the container of a backend.
services() {
    case "$1" in
        llamacpp) echo "llm llm-relay" ;;
        vulkan) echo "llm-vulkan llm-relay" ;;
        halogen|crucible) echo "$1" ;;
    esac
}
container() {
    case "$1" in
        llamacpp) echo krull-llm ;;
        vulkan) echo krull-llm-vulkan ;;
        halogen|crucible) echo "krull-$1" ;;
    esac
}
running() { [ "$(docker inspect --format '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }

# fail <message>: go back to the state before, then report it.
fail() {
    local message="$1"
    set +e
    DONE=true
    if $ENV_WRITTEN; then
        cat "$WORK/before.env" > "$ENV_FILE"
        ! $STARTED || docker stop "$(container "$BACKEND")" >/dev/null 2>&1
        if ! $OLD_RUNNING; then
            message="$message The model chosen before is still the one in use."
        elif ! $STARTED; then
            message="$message Krull still runs the model used before."
        else
            report running "That didn't work. Going back to the model used before."
            # shellcheck disable=SC2046
            if compose up -d --no-build --no-deps $(services "$BEFORE") sse-proxy; then
                message="$message Krull went back to the model used before."
            else
                message="$message The model used before could not be started again either; use the Engine switch to try."
            fi
        fi
    fi
    report failed "$message"
    exit 1
}
# Anything that ends the script early is a failure too, and is undone.
finish() {
    local code=$?
    $DONE || ( fail "The switch stopped before it was done (exit $code)." )
    rm -rf "$WORK"
}
trap finish EXIT

report running "Checking that this machine can run the model"
[ -f "$ENV_FILE" ] || fail "There is no .env yet."
cp "$ENV_FILE" "$WORK/before.env"
BEFORE="$(krull_env_get "$ENV_FILE" KRULL_BACKEND)"
BACKEND="$BEFORE"
if [ -n "$(container "$BEFORE")" ] && running "$(container "$BEFORE")"; then OLD_RUNNING=true; fi

# Training and the Heretic tool need the whole GPU.
BUSY="$(docker ps --format '{{.Label "com.docker.compose.service"}} {{.Label "krull.train"}}' \
    | awk '$2 != "" || $1 ~ /^(train|train-gpu|heretic-gpu|halogen-quant)$/ { print "yes"; exit }')"
[ -z "$BUSY" ] || fail "A training or Heretic job is using the GPU. Switch when it is done."

# Inside a container the NVIDIA driver is asked through Docker. start.sh lists
# the gpu file only when Docker can hand out the card.
if ! command -v nvidia-smi >/dev/null 2>&1; then
    case "$(krull_env_get "$ENV_FILE" COMPOSE_FILE)" in
        *docker-compose.gpu.yml*)
            KRULL_SMI_IMAGE="$(compose --profile vulkan config --format json | python3 -I -c 'import json, sys; print(json.load(sys.stdin)["services"]["llm-vulkan"]["image"])')"
            export KRULL_SMI_IMAGE KRULL_NVIDIA_SMI="$SCRIPT_DIR/lib/nvidia-smi-docker.sh" ;;
    esac
fi

choose() {  # choose <env file>: save which model and version to use
    $SWITCH || return 0
    krull_env_set "$1" KRULL_ACTIVE_MODEL "$NAME"
    krull_env_set "$1" KRULL_UNCENSORED "$UNCENSORED"
    krull_env_set "$1" KRULL_ADDON "$ADDON"
}
cp "$ENV_FILE" "$WORK/try.env"
choose "$WORK/try.env"
KRULL_PLAN=1 KRULL_ENV_FILE="$WORK/try.env" "$SCRIPT_DIR/detect-backend.sh" > "$WORK/plan"
ACTIVE="$(krull_env_get "$WORK/try.env" KRULL_ACTIVE_MODEL)"
NOTES="$(sed -n 's/^PLAN_NOTE=//p' "$WORK/plan" | paste -sd ';' - | sed 's/;/; /g')"

# starter_ready: the starter model this machine's check picked is on the disk.
starter_ready() {
    local f
    case "$(krull_env_get "$WORK/plan" KRULL_BACKEND)" in
        halogen) krull_hgn_files | while read -r f; do [ -f "data/models/$KRULL_HGN_DIR/$f" ] || exit 1; done ;;
        llamacpp) krull_gguf_shards | while read -r f; do [ -f "data/models/$KRULL_DEFAULT_MODEL/$f" ] || exit 1; done ;;
        *) return 1 ;;
    esac
}

PICKED=false
if [ -n "$ACTIVE" ]; then
    case "$(krull_env_get "$WORK/plan" KRULL_MODEL_FILE)" in "$ACTIVE"/*) PICKED=true ;; esac
    $PICKED || fail "This machine can't run $ACTIVE: ${NOTES:-the hardware check did not pick it}."
fi
if $SWITCH && [ -z "$ACTIVE" ]; then
    starter_ready || fail "The starter model isn't on this machine, or runs outside Docker here."
    PICKED=true
fi
# Starting the starter model again, .env keeps what the host's own check wrote: a
# container cannot judge every machine's starter engine.
if $PICKED; then
    ! $SWITCH || ENV_WRITTEN=true
    choose "$ENV_FILE"
    "$SCRIPT_DIR/detect-backend.sh" --write > /dev/null
fi
BACKEND="$(krull_env_get "$ENV_FILE" KRULL_BACKEND)"
CONTAINER="$(container "$BACKEND")"
[ -n "$CONTAINER" ] || fail "The engine for this machine (${BACKEND:-none}) does not run in Docker, so it can't be started from here."

IMAGE="$(compose config --format json | SERVICE="$(services "$BACKEND" | cut -d' ' -f1)" python3 -I -c 'import json, os, sys; print(json.load(sys.stdin)["services"][os.environ["SERVICE"]]["image"])')"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    report running "Downloading the engine (once, a few minutes)"
    docker pull --quiet "$IMAGE" || fail "The engine could not be downloaded. Is this machine online?"
fi

report running "Starting the engine"
STARTED=true
krull_stop_other_engines "$BACKEND"
# --no-deps: the rest of Krull stays as it is.
# shellcheck disable=SC2046
compose up -d --no-build --no-deps $(services "$BACKEND") sse-proxy || fail "The engine did not start."

report running "Loading the model into memory"
WAITED=0
while :; do
    STATE="$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CONTAINER" 2>/dev/null || true)"
    case "$STATE" in
        "running healthy") break ;;
        "running starting"|"created "*) ;;
        *)
            LAST="$(docker logs --tail 20 "$CONTAINER" 2>&1 | grep -v '^[[:space:]]*$' | tail -1 | cut -c1-300 || true)"
            fail "The engine could not load the model${LAST:+: $LAST}." ;;
    esac
    [ "$WAITED" -lt "$LOAD_TIMEOUT" ] || fail "The model was still not loaded after $((LOAD_TIMEOUT / 60)) minutes."
    sleep 2
    WAITED=$((WAITED + 2))
done

# The model answers from here on, so a failure below does not undo the switch.
ENV_WRITTEN=false
report running "Pointing chat at the model"
"$SCRIPT_DIR/setup.sh" --chat-only || fail "The model is running, but Open WebUI could not be pointed at it."

if [ -n "$ACTIVE" ]; then
    MESSAGE="$ACTIVE is running"
    if [ "$(krull_env_get "$ENV_FILE" KRULL_UNCENSORED)" = 1 ] && [ -n "$(krull_env_get "$ENV_FILE" KRULL_LORA_FILE)$(krull_env_get "$ENV_FILE" KRULL_CRUCIBLE_ABLATE)" ]; then
        MESSAGE="$MESSAGE (the uncensored version)"
    fi
else
    MESSAGE="The starter model is running"
fi
MESSAGE="$MESSAGE. Chat, krull-claude and krull-opencode use it now.${NOTES:+ Note: $NOTES.}"
[ "$BEFORE" != strata ] || MESSAGE="$MESSAGE Strata may still be running on this computer and holding memory; stop it with Strata's own command."
DONE=true
report complete "$MESSAGE"
