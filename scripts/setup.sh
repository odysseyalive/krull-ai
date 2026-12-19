#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
FUNCTIONS_DIR="$PROJECT_DIR/functions"

# --chat-only: just point Open WebUI at the engine in .env (its connection,
# window and default model). scripts/switch-engine.sh runs it after a switch;
# the filters, the launchers and the rest do not depend on the engine.
CHAT_ONLY=false
[ "${1:-}" != --chat-only ] || CHAT_ONLY=true

# API calls go through the container directly to avoid SPA routing issues
WEBUI_CONTAINER="krull-webui"
WEBUI_INTERNAL="http://localhost:8080"
ENV_FILE="$PROJECT_DIR/.env"

echo "Krull AI — Setup"
echo ""

# --- Ensure the web broker's build input (../e2e-proof-mcp) ---
# docker-compose.yml builds krull-web-broker with the sibling checkout
# ../e2e-proof-mcp as a named build context; the broker runs that server
# inside its own container over stdio. That need is independent of where
# Claude registers the e2e-proof-mcp MCP server, which may be a different
# install, so the folder is ensured here on its own. start.sh and update.sh
# run the same helper before compose builds; here it only reports.
PW_DIR="$(dirname "$PROJECT_DIR")/e2e-proof-mcp"
# shellcheck source=lib/e2e-proof-mcp.sh
source "$SCRIPT_DIR/lib/e2e-proof-mcp.sh"
echo ""
$CHAT_ONLY || ensure_e2e_proof_mcp "$PROJECT_DIR"

# --- Check container is running ---
if ! docker inspect --format='{{.State.Status}}' "$WEBUI_CONTAINER" 2>/dev/null | grep -q "running"; then
    echo "ERROR: $WEBUI_CONTAINER is not running."
    echo "       Start services first: ./scripts/start.sh"
    exit 1
fi

# --- Wait for Open WebUI API to be ready ---
echo "Waiting for Open WebUI to be ready..."
MAX_WAIT=60
WAITED=0
while ! docker exec "$WEBUI_CONTAINER" curl -s -o /dev/null -w "%{http_code}" "$WEBUI_INTERNAL/api/config" 2>/dev/null | grep -q "200"; do
    sleep 2
    WAITED=$((WAITED + 2))
    if [ "$WAITED" -ge "$MAX_WAIT" ]; then
        echo "ERROR: Open WebUI did not become ready within ${MAX_WAIT}s."
        exit 1
    fi
done
echo "[+] Open WebUI is ready"
echo ""

# --- Authenticate ---
# Open WebUI auto-creates a default admin on first launch.
# Try common default credentials, then try creating an account.
ADMIN_PASSWORD="krull-admin-setup"

echo "Setting up admin account for provisioning..."

# Try signing in with default account (created by Open WebUI on first start)
TOKEN=""
for EMAIL in "admin@localhost" "admin@krull.local"; do
    RESP=$(docker exec "$WEBUI_CONTAINER" curl -s -X POST "$WEBUI_INTERNAL/api/v1/auths/signin" \
        -H "Content-Type: application/json" \
        -d "{\"email\": \"$EMAIL\", \"password\": \"$ADMIN_PASSWORD\"}" 2>/dev/null || echo "{}")

    TOKEN=$(echo "$RESP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('token',''))" 2>/dev/null || echo "")
    if [ -n "$TOKEN" ]; then
        break
    fi
done

# If no existing account works, try creating one
if [ -z "$TOKEN" ]; then
    RESP=$(docker exec "$WEBUI_CONTAINER" curl -s -X POST "$WEBUI_INTERNAL/api/v1/auths/signup" \
        -H "Content-Type: application/json" \
        -d "{\"email\": \"admin@krull.local\", \"password\": \"$ADMIN_PASSWORD\", \"name\": \"Krull Admin\"}" 2>/dev/null || echo "{}")

    TOKEN=$(echo "$RESP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('token',''))" 2>/dev/null || echo "")
fi

if [ -z "$TOKEN" ]; then
    echo "ERROR: Could not authenticate with Open WebUI."
    echo "       If you've set up a different admin account, sign in at"
    echo "       http://localhost:3000 and install the functions from"
    echo "       Admin Panel > Functions manually."
    exit 1
fi

echo "[+] Authenticated"
echo ""

# --- Helper: run API calls inside the container ---
webui_api() {
    local method="$1"
    local path="$2"
    local data="$3"

    if [ -n "$data" ]; then
        docker exec "$WEBUI_CONTAINER" curl -s -X "$method" \
            "$WEBUI_INTERNAL$path" \
            -H "Authorization: Bearer $TOKEN" \
            -H "Content-Type: application/json" \
            -d "$data" 2>/dev/null
    else
        docker exec "$WEBUI_CONTAINER" curl -s -X "$method" \
            "$WEBUI_INTERNAL$path" \
            -H "Authorization: Bearer $TOKEN" \
            -H "Content-Type: application/json" 2>/dev/null
    fi
}

if ! $CHAT_ONLY; then  # up to "Point Open WebUI's saved connections"
# --- Install Functions ---
install_function() {
    local id="$1"
    local name="$2"
    local description="$3"
    local file="$4"
    local func_type="$5"

    echo "Installing function: $name"

    # Read the Python code and JSON-encode it
    CODE=$(python3 -c "
import json
with open('$file') as f:
    print(json.dumps(f.read()))
")

    PAYLOAD="{
        \"id\": \"$id\",
        \"name\": \"$name\",
        \"description\": \"$description\",
        \"content\": $CODE,
        \"type\": \"$func_type\",
        \"meta\": {}
    }"

    # Check if function already exists
    EXISTS_RESP=$(webui_api GET "/api/v1/functions/id/$id")
    HAS_ID=$(echo "$EXISTS_RESP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('id',''))" 2>/dev/null || echo "")

    if [ "$HAS_ID" = "$id" ]; then
        webui_api POST "/api/v1/functions/id/$id/update" "$PAYLOAD" > /dev/null
        echo "  [+] Updated"
    else
        RESP=$(webui_api POST "/api/v1/functions/create" "$PAYLOAD")
        CREATED_ID=$(echo "$RESP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('id',''))" 2>/dev/null || echo "")
        if [ "$CREATED_ID" = "$id" ]; then
            echo "  [+] Created"
        else
            echo "  [-] FAILED: $(echo "$RESP" | head -c 200)"
            return 1
        fi
    fi

    # Enable globally and activate — toggles flip state, so check after each
    for toggle in "toggle/global" "toggle"; do
        CURRENT=$(webui_api GET "/api/v1/functions/id/$id" | python3 -c "
import sys,json
d = json.load(sys.stdin)
field = 'is_global' if 'global' in '$toggle' else 'is_active'
print(d.get(field, False))
" 2>/dev/null || echo "")
        if [ "$CURRENT" != "True" ]; then
            webui_api POST "/api/v1/functions/id/$id/$toggle" > /dev/null
        fi
    done

    echo "  [+] Enabled globally + activated"
}

install_function \
    "truth_guard" \
    "Truth Guard" \
    "Injects honesty rules: no fabrication, ask when unsure, flag uncertainty, push back when wrong" \
    "$FUNCTIONS_DIR/truth_guard.py" \
    "filter"

install_function \
    "current_date" \
    "Current Date & Time" \
    "Injects today's date and current time into every request" \
    "$FUNCTIONS_DIR/current_date.py" \
    "filter"

install_function \
    "context_manager" \
    "Context Manager" \
    "Automatically compacts conversation history when approaching context limits" \
    "$FUNCTIONS_DIR/context_manager.py" \
    "filter"

install_function \
    "web_search" \
    "Auto Web Search" \
    "Automatically searches SearXNG and injects results into context" \
    "$FUNCTIONS_DIR/web_search.py" \
    "filter"

install_function \
    "web_fetch" \
    "Auto Web Fetch" \
    "Fetches URLs pasted in the message through the SSE proxy and injects the rendered page content" \
    "$FUNCTIONS_DIR/web_fetch.py" \
    "filter"

install_function \
    "kiwix_lookup" \
    "Kiwix Knowledge Lookup" \
    "Searches offline Kiwix knowledge base and injects relevant articles" \
    "$FUNCTIONS_DIR/kiwix_lookup.py" \
    "filter"

install_function \
    "map_search" \
    "Offline Map Search" \
    "Searches Photon geocoding for location queries and injects results with coordinates" \
    "$FUNCTIONS_DIR/map_search.py" \
    "filter"

install_function \
    "prompt_examples" \
    "Examples in the Prompt" \
    "Shows approved Autopoiesis training examples as worked examples when the Autopoiesis page's switch is on (asks the SSE proxy)" \
    "$FUNCTIONS_DIR/prompt_examples.py" \
    "filter"

install_function \
    "voice_guard" \
    "Voice Guard" \
    "Shapes output toward natural conversational voice; strips em-dashes, stock openers/closers, and AI tells" \
    "$FUNCTIONS_DIR/voice_guard.py" \
    "filter"

install_function \
    "single_system" \
    "Single System Message" \
    "Joins the system messages for Crucible, which takes only one; does nothing on the other engines" \
    "$FUNCTIONS_DIR/single_system.py" \
    "filter"

# --- Disable auxiliary task generation ---
# Open WebUI fires a separate /api/chat call for each of: chat title,
# chat tags, follow-up question suggestions, and chat autocomplete.
# On a single-GPU stack with a thinking-mode model loaded, each of those
# triggers a full thinking trace — turning a 1-turn answer into 4-5
# minutes of GPU work even when the answer itself was fast.
# Title generation is kept on (one call per new chat, not per turn);
# the rest stay off. Users who want any of the others can re-enable
# them in Admin Panel > Settings > Interface.
echo ""
echo "Disabling auxiliary task generation (title/tags/follow-up/autocomplete)..."
# Open WebUI moved this from /api/v1/tasks to /api/v1/system_model; an
# unknown path answers with the HTML app shell, so the JSON check here
# tells the two apart. Newest first.
TASK_PATH=""
for p in /api/v1/system_model /api/v1/tasks; do
    TASK_CONFIG=$(webui_api GET "$p/config")
    if echo "$TASK_CONFIG" | python3 -c "import sys,json; json.load(sys.stdin)" 2>/dev/null; then
        TASK_PATH="$p"; break
    fi
done
if [ -n "$TASK_PATH" ]; then
    PATCHED=$(echo "$TASK_CONFIG" | python3 -c "
import sys, json
cfg = json.load(sys.stdin)
cfg['ENABLE_TITLE_GENERATION'] = True
cfg['ENABLE_TAGS_GENERATION'] = False
cfg['ENABLE_FOLLOW_UP_GENERATION'] = False
cfg['ENABLE_AUTOCOMPLETE_GENERATION'] = False
cfg['ENABLE_RETRIEVAL_QUERY_GENERATION'] = False
print(json.dumps(cfg))
")
    RESP=$(webui_api POST "$TASK_PATH/config/update" "$PATCHED")
    if echo "$RESP" | python3 -c "import sys,json; json.load(sys.stdin)" 2>/dev/null >/dev/null; then
        echo "[+] Task generation disabled"
    else
        echo "[!] Task config update returned unexpected response — disable manually in"
        echo "    Admin Panel > Settings > Interface if needed."
    fi
else
    echo "[!] Could not fetch task config — disable manually in"
    echo "    Admin Panel > Settings > Interface if needed."
fi

# --- Inject default system prompt from sample_prompts/voice-profile.md ---
# First-run-only: we seed the admin user's System Prompt (ui.system) with
# the voice profile, but we never overwrite an existing prompt. Once the
# user has anything in that field — the seed we provided, a hand-written
# prompt, or a customized version of ours — setup leaves it alone. This
# keeps setup idempotent without destroying user edits.
VOICE_PROFILE="$PROJECT_DIR/sample_prompts/voice-profile.md"
if [ -f "$VOICE_PROFILE" ]; then
    echo ""
    echo "Checking default system prompt..."
    CURRENT_SETTINGS=$(webui_api GET "/api/v1/users/user/settings")
    ACTION=$(VOICE_FILE="$VOICE_PROFILE" CURRENT="$CURRENT_SETTINGS" python3 << 'PYEOF'
import json, os, sys
with open(os.environ['VOICE_FILE']) as f:
    voice = f.read().strip()
current = os.environ.get('CURRENT') or ''
try:
    settings = json.loads(current) if current.strip() else {}
except json.JSONDecodeError:
    settings = {}
if not isinstance(settings, dict):
    settings = {}
ui = settings.get('ui') if isinstance(settings.get('ui'), dict) else {}
existing = ui.get('system')
if isinstance(existing, str) and existing.strip():
    # User already has a prompt set — preserve it.
    print('SKIP')
else:
    ui['system'] = voice
    settings['ui'] = ui
    print('SET')
    print(json.dumps(settings))
PYEOF
)
    STATUS=$(echo "$ACTION" | head -n 1)
    if [ "$STATUS" = "SET" ]; then
        PATCHED_SETTINGS=$(echo "$ACTION" | tail -n +2)
        RESP=$(webui_api POST "/api/v1/users/user/settings/update" "$PATCHED_SETTINGS")
        if echo "$RESP" | python3 -c "import sys,json; json.load(sys.stdin)" 2>/dev/null >/dev/null; then
            echo "[+] Seeded default system prompt from sample_prompts/voice-profile.md"
        else
            echo "[!] System prompt update returned unexpected response — set manually in"
            echo "    Settings > General > System Prompt if needed."
        fi
    elif [ "$STATUS" = "SKIP" ]; then
        echo "[=] System prompt already set — leaving existing content untouched"
    else
        echo "[!] Could not check system prompt state — skipping injection"
    fi
else
    echo ""
    echo "[!] sample_prompts/voice-profile.md not found — skipping system prompt injection"
fi

# --- Provision the LiteLLM → Open WebUI API key ---
# The key lives in .env (gitignored) as KRULL_WEBUI_API_KEY, and
# litellm/config.yaml references it via `api_key: os.environ/...`. Keeping
# the secret out of the tracked config means setup never dirties a
# versioned file, so `./krull update` isn't blocked by config drift.
# The key is persisted in Open WebUI's database (a bind mount), so a
# stored key stays valid across container recreation — we mint a new one
# only when none is stored yet. To force rotation, delete the
# KRULL_WEBUI_API_KEY line from .env and re-run setup.
echo ""
echo "Configuring LiteLLM → Open WebUI API key..."

touch "$ENV_FILE"

EXISTING_KEY=$(grep -E '^KRULL_WEBUI_API_KEY=' "$ENV_FILE" | head -n1 | cut -d= -f2-)

if [ -n "$EXISTING_KEY" ]; then
    echo "[=] Reusing existing Open WebUI API key from .env"
else
    NEW_KEY=$(webui_api POST "/api/v1/auths/api_key" | python3 -c "import sys,json; print(json.load(sys.stdin).get('api_key',''))" 2>/dev/null || echo "")
    if [ -n "$NEW_KEY" ]; then
        # Upsert into .env (replace any empty placeholder line, else append).
        if grep -qE '^KRULL_WEBUI_API_KEY=' "$ENV_FILE"; then
            TMP=$(mktemp)
            grep -vE '^KRULL_WEBUI_API_KEY=' "$ENV_FILE" > "$TMP"
            printf 'KRULL_WEBUI_API_KEY=%s\n' "$NEW_KEY" >> "$TMP"
            mv "$TMP" "$ENV_FILE"
        else
            printf 'KRULL_WEBUI_API_KEY=%s\n' "$NEW_KEY" >> "$ENV_FILE"
        fi
        echo "[+] Minted Open WebUI API key and stored it in .env"
        # A plain restart reuses the environment set at container creation,
        # so recreate LiteLLM to inject the new KRULL_WEBUI_API_KEY value.
        echo "    Recreating LiteLLM to apply the key..."
        if docker compose --project-directory "$PROJECT_DIR" up -d --force-recreate litellm > /dev/null 2>&1; then
            echo "[+] LiteLLM recreated"
        else
            echo "[!] Could not recreate LiteLLM automatically — run ./krull start to apply."
        fi
    else
        echo "[!] Could not generate an API key. LiteLLM may need manual configuration."
        echo "    Generate a key in Open WebUI: Settings > Account > API Keys, then add"
        echo "    KRULL_WEBUI_API_KEY=<key> to .env and run ./krull start."
    fi
fi

fi  # not --chat-only

# --- Point Open WebUI's saved connections at the inference engine ---
# Open WebUI copies OPENAI_API_BASE_URL and ENABLE_OLLAMA_API from compose
# into its database on first boot and reads only the database after that, so
# an install that predates the engine switch keeps its old connections and
# shows no models. Every run re-asserts them: the engine's OpenAI connection
# at UPSTREAM_URL (as scripts/detect-backend.sh wrote it, seen from inside
# the webui container), and the Ollama connection off unless the
# legacy-ollama profile is on. Only the stock api.openai.com entry with no
# key, an entry at one of Krull's engine containers, or one at host.docker.internal on the Strata
# port is replaced; every other OpenAI connection the user added (a host-side
# LM Studio on another port, say) is kept. Keys are never printed and
# go to curl on stdin, never on a command line.
echo ""
echo "Pointing Open WebUI at the inference engine..."
# shellcheck source=lib/krull-backend.sh
source "$SCRIPT_DIR/lib/krull-backend.sh"

# webui_post_stdin <path>: POST the JSON body read from stdin.
webui_post_stdin() {
    docker exec -i "$WEBUI_CONTAINER" curl -s -X POST "$WEBUI_INTERNAL$1" \
        -H "Authorization: Bearer $TOKEN" \
        -H "Content-Type: application/json" \
        --data-binary @- 2>/dev/null
}

# --- Keep long chats going: compaction at the engine's window ---
# One setting, KRULL_CONTEXT, sizes both. Open WebUI's own compaction has the
# model sum up the older messages once a chat fills 3/4 of the window (off by
# default, and 80,000 tokens whatever the engine holds); the last quarter is
# room for the reply. The Context Manager filter is the last resort behind it.
CHAT_WINDOW="$(krull_env_get "$ENV_FILE" KRULL_CONTEXT | tr -cd '0-9')"
CHAT_WINDOW="${CHAT_WINDOW:-65536}"
echo ""
echo "Setting chat compaction for a $CHAT_WINDOW-token window..."
# merge_json <json>: the JSON object on stdin with these keys set; fails on anything else.
merge_json() {
    python3 -c "
import sys, json
cfg = json.load(sys.stdin) or {}
cfg.update(json.loads(sys.argv[1]))
print(json.dumps(cfg))" "$1" 2>/dev/null
}
COMPACT_AT=$(( CHAT_WINDOW * 3 / 4 ))
CHAT_CONFIG=$(webui_api GET "/api/v1/chats/config" | merge_json \
    "{\"ENABLE_CONTEXT_COMPACTION\": true, \"CONTEXT_COMPACTION_TOKEN_THRESHOLD\": $COMPACT_AT, \"CONTEXT_COMPACTION_TOKEN_CAP\": $COMPACT_AT}") || CHAT_CONFIG=""
if [ -n "$CHAT_CONFIG" ] && echo "$CHAT_CONFIG" | webui_post_stdin "/api/v1/chats/config" \
        | grep -q "\"CONTEXT_COMPACTION_TOKEN_THRESHOLD\": *$COMPACT_AT"; then
    echo "[+] Long chats are summed up at $COMPACT_AT tokens"
else
    echo "[!] Could not turn on chat compaction. Turn it on in Open WebUI's"
    echo "    Admin Panel > Settings, with a threshold of $COMPACT_AT tokens."
fi
VALVES=$(webui_api GET "/api/v1/functions/id/context_manager/valves" | merge_json \
    "{\"max_context_tokens\": $CHAT_WINDOW}") || VALVES=""
if [ -n "$VALVES" ] && echo "$VALVES" | webui_post_stdin "/api/v1/functions/id/context_manager/valves/update" \
        | grep -q "\"max_context_tokens\": *$CHAT_WINDOW"; then
    echo "[+] Context Manager filter set to the same window"
else
    echo "[!] Could not size the Context Manager filter: set max_context_tokens to $CHAT_WINDOW"
    echo "    in Admin Panel > Functions > Context Manager."
fi

# Same defaults as the webui service in docker-compose.yml.
ENGINE_URL="$(krull_env_get "$ENV_FILE" UPSTREAM_URL)"
ENGINE_URL="${ENGINE_URL:-http://krull-llm:8090/v1}"
ENGINE_KEY="krull-local"
if [ "$(krull_env_get "$ENV_FILE" KRULL_BACKEND)" = strata ]; then
    ENGINE_KEY="$(krull_env_get "$ENV_FILE" KRULL_STRATA_KEY)"
    ENGINE_KEY="${ENGINE_KEY:-krull-local}"
fi

OPENAI_ACTION=$(CURRENT="$(webui_api GET "/openai/config" || true)" \
    ENGINE_URL="$ENGINE_URL" ENGINE_KEY="$ENGINE_KEY" \
    STRATA_PORT="$(krull_strata_port "$ENV_FILE")" python3 << 'PYEOF'
import json, os
from urllib.parse import urlsplit
try:
    cfg = json.loads(os.environ.get('CURRENT') or '')
    urls = list(cfg.get('OPENAI_API_BASE_URLS') or [])
    keys = list(cfg.get('OPENAI_API_KEYS') or [])
    configs = cfg.get('OPENAI_API_CONFIGS') or {}
except (ValueError, AttributeError, TypeError):
    print('ERR')
    raise SystemExit(0)
url, key = os.environ['ENGINE_URL'], os.environ['ENGINE_KEY']
keys += [''] * (len(urls) - len(keys))

strata_port = int(os.environ['STRATA_PORT'])

def krull_managed(u, k):
    parts = urlsplit(u)
    host = (parts.hostname or '').lower()
    try:
        port = parts.port or (443 if parts.scheme == 'https' else 80)
    except ValueError:
        return False
    return (host in ('krull-llm', 'krull-llm-vulkan', 'krull-halogen', 'krull-crucible')
            or (host == 'host.docker.internal' and port == strata_port)
            or (host == 'api.openai.com' and not k))

new_urls, new_keys, new_configs, placed = [], [], {}, False
for i, (u, k) in enumerate(zip(urls, keys)):
    c = configs.get(str(i), configs.get(u))
    if krull_managed(u, k):
        if placed:
            continue  # a second engine entry: drop the duplicate
        placed = True
        if u.rstrip('/') != url.rstrip('/'):
            c = None  # per-connection settings belonged to the old target
        u, k = url, key
    if c is not None:
        new_configs[str(len(new_urls))] = c
    new_urls.append(u)
    new_keys.append(k)
if not placed:
    new_urls.append(url)
    new_keys.append(key)
out = dict(cfg, ENABLE_OPENAI_API=True, OPENAI_API_BASE_URLS=new_urls,
           OPENAI_API_KEYS=new_keys, OPENAI_API_CONFIGS=new_configs)
if out == cfg:
    print('SAME')
else:
    print('SET')
    print(json.dumps(out))
PYEOF
) || OPENAI_ACTION="ERR"
case "$(echo "$OPENAI_ACTION" | head -n 1)" in
    SAME) echo "[=] Chat connection already points at $ENGINE_URL" ;;
    SET)
        RESP=$(echo "$OPENAI_ACTION" | tail -n +2 | webui_post_stdin "/openai/config/update" || true)
        if echo "$RESP" | ENGINE_URL="$ENGINE_URL" python3 -c "import os,sys,json; sys.exit(0 if os.environ['ENGINE_URL'] in json.load(sys.stdin).get('OPENAI_API_BASE_URLS', []) else 1)" 2>/dev/null; then
            echo "[+] Chat connection now points at $ENGINE_URL"
        else
            echo "[!] Open WebUI did not accept the chat connection — set it in"
            echo "    Admin Panel > Settings > Connections: $ENGINE_URL"
        fi
        ;;
    *) echo "[!] Could not read Open WebUI's connections — set the chat connection in"
       echo "    Admin Panel > Settings > Connections: $ENGINE_URL" ;;
esac

case ",$(krull_env_get "$ENV_FILE" COMPOSE_PROFILES)," in
    *,legacy-ollama,*)
        echo "[=] legacy-ollama profile is on — leaving the Ollama connection as it is" ;;
    *)
        OLLAMA_ACTION=$(CURRENT="$(webui_api GET "/ollama/config" || true)" python3 -c "
import json, os
try:
    cfg = json.loads(os.environ.get('CURRENT') or '')
    off = cfg.get('ENABLE_OLLAMA_API') is False
except (ValueError, AttributeError):
    print('ERR'); raise SystemExit(0)
print('SAME' if off else 'SET')
if not off:
    print(json.dumps(dict(cfg, ENABLE_OLLAMA_API=False)))
" 2>/dev/null) || OLLAMA_ACTION="ERR"
        case "$(echo "$OLLAMA_ACTION" | head -n 1)" in
            SAME) echo "[=] Ollama connection already off" ;;
            SET)
                RESP=$(echo "$OLLAMA_ACTION" | tail -n +2 | webui_post_stdin "/ollama/config/update" || true)
                if echo "$RESP" | python3 -c "import sys,json; sys.exit(0 if json.load(sys.stdin).get('ENABLE_OLLAMA_API') is False else 1)" 2>/dev/null; then
                    echo "[+] Ollama connection turned off"
                else
                    echo "[!] Could not turn off the Ollama connection — do it in"
                    echo "    Admin Panel > Settings > Connections."
                fi
                ;;
            *) echo "[!] Could not read Open WebUI's Ollama connection — skipping" ;;
        esac
        ;;
esac

# Default chat model: krull-home's chat-default endpoint asks the engine which
# model it serves and saves that id as Open WebUI's default. A default the
# user picked is left alone while Open WebUI still lists it, except the one
# this script set before a change of KRULL_MODEL: Crucible lists the normal and
# the uncensored version at the same time, and chat must follow the switch.
# The model list goes in on stdin: with many connections it outgrows an env var.
MODEL_NOW="$(krull_env_get "$ENV_FILE" KRULL_MODEL)"
MODEL_BEFORE="$(krull_env_get "$PROJECT_DIR/data/.setup-complete" KRULL_MODEL)"
if [ "$(krull_env_get "$ENV_FILE" KRULL_BACKEND)" = crucible ]; then
    # It loads in about half a minute, and only then can the default be set.
    echo "Waiting for krull-crucible to load (3 minutes at most)..."
    for _ in $(seq 60); do
        [ "$(docker inspect --format '{{.State.Health.Status}}' krull-crucible 2>/dev/null)" = starting ] || break
        sleep 3
    done
fi
DEFAULT_STATE=$( { webui_api GET "/api/models" || true; } | \
    MODEL_NOW="$MODEL_NOW" MODEL_BEFORE="$MODEL_BEFORE" \
    CONFIG="$(webui_api GET "/api/v1/configs/models" || true)" python3 -c "
import json, os, sys
try:
    ids = {m.get('id') for m in json.load(sys.stdin).get('data', [])}
    chosen = [d for d in (json.loads(os.environ.get('CONFIG') or '').get('DEFAULT_MODELS') or '').split(',') if d]
except (ValueError, AttributeError):
    chosen, ids = [], set()
before, now = os.environ['MODEL_BEFORE'], os.environ['MODEL_NOW']
switched = before != now and chosen == [before]
print('KEEP' if chosen and all(d in ids for d in chosen) and not switched else 'SET')
" 2>/dev/null) || DEFAULT_STATE="SET"
if [ "$DEFAULT_STATE" = KEEP ]; then
    echo "[=] Default chat model already set and available"
else
    RESP=$(docker exec krull-home curl -s --max-time 15 -X POST \
        "http://localhost:8000/api/models/chat-default" 2>/dev/null || true)
    MODEL_ID=$(echo "$RESP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('modelId',''))" 2>/dev/null || echo "")
    if [ -n "$MODEL_ID" ]; then
        echo "[+] Default chat model set to $MODEL_ID"
    else
        echo "[=] Engine not serving a model yet — default chat model left for the Settings page"
    fi
fi

if ! $CHAT_ONLY; then  # up to the sentinel
# --- Install krull-claude and krull-opencode to ~/.local/bin ---
echo ""
echo "Installing krull-claude and krull-opencode CLIs..."

LOCAL_BIN="$HOME/.local/bin"
KRULL_LAUNCHERS="krull-claude krull-opencode"
if [ -d "$LOCAL_BIN" ]; then
    for launcher in $KRULL_LAUNCHERS; do
        # The installed copy sits in ~/.local/bin, where its ../.env
        # fallback finds nothing, so without this it ran on built-in
        # defaults: 600 s where the CPU engine's .env sets 3600 (in
        # krull-claude the request and stream-idle timeouts, in
        # krull-opencode the header and between-chunk waits), which cuts
        # off a CPU first turn, and a guessed 64K context window with its
        # compaction point. Name this checkout as the default
        # KRULL_REPO, right under the shebang; an exported KRULL_REPO or
        # KRULL_ENV_FILE still wins.
        sed "1a : \"\${KRULL_REPO:=$PROJECT_DIR}\"" \
            "$SCRIPT_DIR/$launcher" > "$LOCAL_BIN/$launcher"
        chmod +x "$LOCAL_BIN/$launcher"
        echo "[+] Installed $launcher to $LOCAL_BIN/$launcher"
    done
    if ! echo "$PATH" | tr ':' '\n' | grep -qx "$LOCAL_BIN"; then
        echo "    Note: $LOCAL_BIN is not in your PATH. Add it to your shell profile."
    fi
else
    echo "[!] $LOCAL_BIN does not exist. To install manually:"
    echo "    mkdir -p $LOCAL_BIN"
    for launcher in $KRULL_LAUNCHERS; do
        echo "    cp scripts/$launcher $LOCAL_BIN/$launcher"
        echo "    chmod +x $LOCAL_BIN/$launcher"
    done
fi

# --- Ensure e2e-proof-mcp MCP server (user-scope, one-time; never touch an existing install) ---
# Krull uses browser automation (web_fetch with citations, browser_* debugging,
# session_login) via odysseyalive/e2e-proof-mcp (formerly playwright-mcp).
# Bootstrap it here ONLY when it is not already present. "Present" = Claude has
# an e2e-proof-mcp registration whose target file actually exists on disk — the
# committed .mcp.json points at a machine-specific path, so a bare registration
# is not proof of a working install. A machine still registered under the old
# playwright-mcp name is not "present": e2e-proof-mcp's install.sh moves that
# registration over to the new name.
# Every fallible step below is guarded (|| echo) because setup.sh runs under
# `set -e`; a partial failure here must not abort setup before the sentinel.
echo ""
echo "Checking e2e-proof-mcp MCP server..."
PW_TARGET="$(claude mcp get e2e-proof-mcp 2>/dev/null | grep -oE '/[^[:space:]]+/dist/index\.js' | head -1)"
if [ -n "$PW_TARGET" ] && [ -f "$PW_TARGET" ]; then
    echo "[+] e2e-proof-mcp already installed ($PW_TARGET) — leaving it untouched"
else
    PW_MISSING=""
    for c in git node npm claude; do
        command -v "$c" >/dev/null 2>&1 || PW_MISSING="$PW_MISSING $c"
    done
    if [ -n "$PW_MISSING" ]; then
        echo "[!] Skipping e2e-proof-mcp bootstrap — missing prerequisites:$PW_MISSING"
        echo "    Install them, then run:"
        if [ -e "$PW_DIR/.git" ]; then
            echo "      ( cd \"$PW_DIR\" && ./install.sh )"
        else
            echo "      git clone https://github.com/odysseyalive/e2e-proof-mcp \"$PW_DIR\" && ( cd \"$PW_DIR\" && ./install.sh )"
        fi
    else
        if [ ! -e "$PW_DIR/.git" ]; then
            echo "    Cloning odysseyalive/e2e-proof-mcp -> $PW_DIR ..."
            git clone https://github.com/odysseyalive/e2e-proof-mcp.git "$PW_DIR" \
                || echo "[!] clone failed — skipping e2e-proof-mcp bootstrap (retry: git clone https://github.com/odysseyalive/e2e-proof-mcp \"$PW_DIR\")"
        fi
        if [ -x "$PW_DIR/install.sh" ]; then
            echo "    Installing e2e-proof-mcp (builds, downloads Chromium ~170MB; may prompt for sudo for system libraries)..."
            ( cd "$PW_DIR" && ./install.sh ) \
                || echo "[!] e2e-proof-mcp install did not complete — finish later: ( cd \"$PW_DIR\" && ./install.sh )"
        else
            echo "[!] $PW_DIR/install.sh not found — skipping e2e-proof-mcp bootstrap"
        fi
    fi
fi

# --- Web-access broker backend ---
# The krull-web-broker runs e2e-proof-mcp inside its own container as a stdio
# child (built from ../e2e-proof-mcp into the broker image by `docker compose`),
# so there is no MCP endpoint on any network, no host instance and no ufw rule.
# Headed CAPTCHA solving is off by default; docker-compose.yml's web-broker
# comment shows the Wayland mount that enables it.

fi  # not --chat-only

# --- Sentinel: mark setup complete so start.sh won't re-run it on every boot ---
# It records the engine Open WebUI was pointed at, its window and the model id; start.sh
# re-runs setup when .env no longer matches one of them (an engine switch), because Open WebUI keeps its saved connection over the env var.
mkdir -p "$PROJECT_DIR/data"
{ date -Iseconds; echo "UPSTREAM_URL=$ENGINE_URL"; echo "KRULL_CONTEXT=$(krull_env_get "$ENV_FILE" KRULL_CONTEXT)"; echo "KRULL_MODEL=$MODEL_NOW"; } > "$PROJECT_DIR/data/.setup-complete"
$CHAT_ONLY && exit 0

echo ""
echo "============================================"
echo "  Setup complete!"
echo ""
echo "  Installed filters:"
echo "    - Truth Guard (honesty rules)"
echo "    - Current Date & Time"
echo "    - Context Manager (auto-compaction)"
echo "    - Auto Web Search (SearXNG)"
echo "    - Auto Web Fetch (pasted links)"
echo "    - Kiwix Knowledge Lookup"
echo "    - Offline Map Search (Photon geocoding)"
echo "    - Single System Message (Crucible only)"
echo ""
echo "  All filters are enabled globally."
echo "  Adjust settings in Open WebUI:"
echo "    Admin Panel > Functions > [filter name] > Valves"
echo ""
echo "  Auxiliary task generation:"
echo "    - ALL DISABLED (titles, tags, follow-ups, autocomplete, retrieval-query)"
echo "    - Each would fire a separate full chat call against your loaded"
echo "      model. On a single-GPU stack with a thinking-mode model, that"
echo "      can multiply per-turn GPU time by 3-5x. Re-enable individually"
echo "      in Admin Panel > Settings > Interface if you want any back."
echo ""
echo "  Long chats:"
echo "    - Summed up by the model at $COMPACT_AT tokens (3/4 of KRULL_CONTEXT)"
echo "    - Context Manager is the last resort behind that"
echo ""
echo "  Claude Code and OpenCode integration:"
echo "    Run 'krull-claude' to launch Claude Code, or"
echo "    'krull-opencode' to launch OpenCode, connected"
echo "    to your local stack."
echo "============================================"
