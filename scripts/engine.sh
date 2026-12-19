#!/bin/bash
# ./krull engine stop|start|status: stop or start only the model engine, so
# its memory (about 52 GiB for Halogen at a 1M context) is free for other
# work while the rest of Krull (Open WebUI, the Library, maps, search) keeps
# running. ./krull stop still stops everything.
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$PROJECT_DIR/.env"
if [ -f "$ENV_FILE" ]; then
    set -a; source "$ENV_FILE"; set +a
fi
# shellcheck source=lib/krull-backend.sh
source "$SCRIPT_DIR/lib/krull-backend.sh"
compose() { docker compose --project-directory "$PROJECT_DIR" "$@"; }

# The compose services that are the engine for this backend.
case "${KRULL_BACKEND:-llamacpp}" in
    halogen)  SERVICES=(halogen);        CONTAINERS=(krull-halogen) ;;
    crucible) SERVICES=(crucible);       CONTAINERS=(krull-crucible) ;;
    llamacpp) SERVICES=(llm llm-relay);  CONTAINERS=(krull-llm krull-llm-relay) ;;
    vulkan)   SERVICES=(llm-vulkan llm-relay); CONTAINERS=(krull-llm-vulkan krull-llm-relay) ;;
    strata)
        echo "The Strata engine runs on the host, outside Docker; stop or start it with Strata's own command."
        exit 0 ;;
    *) echo "Unknown KRULL_BACKEND '${KRULL_BACKEND}'"; exit 1 ;;
esac

status() {
    local c st
    for c in "${CONTAINERS[@]}"; do
        # A stopped container keeps its last health result; show only "stopped".
        st="$(docker inspect --format '{{if .State.Running}}running{{if .State.Health}} ({{.State.Health.Status}}){{end}}{{else}}stopped{{end}}' "$c" 2>/dev/null)" || st="not created"
        echo "$c: $st"
    done
}

case "${1:-status}" in
    stop)
        echo "Stopping the model engine (${KRULL_BACKEND}); the rest of Krull keeps running..."
        compose stop "${SERVICES[@]}"
        echo "Stopped. Chat and coding clients will fail until ./krull engine start."
        ;;
    start)
        echo "Starting the model engine (${KRULL_BACKEND})..."
        krull_stop_other_engines "${KRULL_BACKEND:-llamacpp}"
        compose up -d --no-build "${SERVICES[@]}"
        case "${KRULL_BACKEND}" in halogen|vulkan|crucible) echo "${CONTAINERS[0]} loads the model for a minute or more; ./krull engine status shows when it is healthy." ;; esac
        ;;
    status)
        status
        if [ "${KRULL_BACKEND:-}" = vulkan ]; then krull_vulkan_warning; fi
        ;;
    *) echo "Usage: ./krull engine stop|start|status"; exit 1 ;;
esac
