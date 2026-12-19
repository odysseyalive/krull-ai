#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

echo "Starting Krull AI..."
echo ""

# --- Detect OS/distro for install hints ---
detect_distro() {
    if [ -f /etc/os-release ]; then
        . /etc/os-release
        echo "$ID"
    elif command -v sw_vers &> /dev/null; then
        echo "macos"
    else
        echo "unknown"
    fi
}

DISTRO=$(detect_distro)
IS_MACOS=false
[[ "$OSTYPE" == "darwin"* ]] && IS_MACOS=true

# Cross-platform sed -i (GNU vs BSD)
sedi() {
    if $IS_MACOS; then
        sed -i '' "$@"
    else
        sed -i "$@"
    fi
}

install_hint() {
    local pkg="$1"
    case "$DISTRO" in
        arch|manjaro|endeavouros|garuda)
            case "$pkg" in
                docker)         echo "  sudo pacman -S docker" ;;
                docker-compose) echo "  sudo pacman -S docker-compose" ;;
                curl)           echo "  sudo pacman -S curl" ;;
                nvidia-container-toolkit)
                    echo "  yay -S nvidia-container-toolkit  (AUR)" ;;
            esac
            ;;
        ubuntu|debian|pop|linuxmint)
            case "$pkg" in
                docker)         echo "  sudo apt install docker.io" ;;
                docker-compose) echo "  sudo apt install docker-compose-v2" ;;
                curl)           echo "  sudo apt install curl" ;;
                nvidia-container-toolkit)
                    echo "  See: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html"
                    echo "  sudo apt install nvidia-container-toolkit" ;;
            esac
            ;;
        fedora|rhel|centos|rocky|alma)
            case "$pkg" in
                docker)         echo "  sudo dnf install docker-ce  (or: sudo dnf install podman-docker)" ;;
                docker-compose) echo "  sudo dnf install docker-compose-plugin" ;;
                curl)           echo "  sudo dnf install curl" ;;
                nvidia-container-toolkit)
                    echo "  See: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html"
                    echo "  sudo dnf install nvidia-container-toolkit" ;;
            esac
            ;;
        opensuse*|sles)
            case "$pkg" in
                docker)         echo "  sudo zypper install docker" ;;
                docker-compose) echo "  sudo zypper install docker-compose" ;;
                curl)           echo "  sudo zypper install curl" ;;
                nvidia-container-toolkit)
                    echo "  See: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html" ;;
            esac
            ;;
        macos)
            case "$pkg" in
                docker)         echo "  brew install --cask docker  (or install Docker Desktop)" ;;
                docker-compose) echo "  Docker Compose is included with Docker Desktop" ;;
                curl)           echo "  curl is pre-installed on macOS" ;;
                ollama)         echo "  brew install ollama" ;;
                nvidia-container-toolkit)
                    echo "  Not applicable on macOS. Native Ollama uses Metal for GPU acceleration." ;;
            esac
            ;;
        *)
            echo "  Please install '$pkg' using your system's package manager."
            ;;
    esac
}

# --- Dependency checks ---
MISSING=0

# Check: docker
if ! command -v docker &> /dev/null; then
    echo "[-] MISSING: docker"
    install_hint docker
    MISSING=1
else
    echo "[+] docker found"
fi

# Check: docker compose (v2 plugin)
if ! docker compose version &> /dev/null; then
    echo "[-] MISSING: docker compose (v2 plugin)"
    install_hint docker-compose
    MISSING=1
else
    echo "[+] docker compose found"
fi

# Check: curl (needed by download-wikipedia.sh)
if ! command -v curl &> /dev/null; then
    echo "[-] MISSING: curl"
    install_hint curl
    MISSING=1
else
    echo "[+] curl found"
fi

if [ "$MISSING" -ne 0 ]; then
    echo ""
    echo "ERROR: Install the missing packages above, then re-run this script."
    exit 1
fi

echo ""

# Check: Docker daemon running
if ! docker info &> /dev/null; then
    echo "ERROR: Docker daemon is not running."
    case "$DISTRO" in
        arch|manjaro|endeavouros|garuda|ubuntu|debian|pop|linuxmint|fedora|rhel|centos|rocky|alma|opensuse*)
            echo "  sudo systemctl start docker" ;;
        macos)
            echo "  Open the Docker Desktop application." ;;
    esac
    exit 1
fi

# --- .env file management ---
# Copy .env.sample as starting point if .env doesn't exist
ENV_FILE="$PROJECT_DIR/.env"
if [ ! -f "$ENV_FILE" ]; then
    if [ -f "$PROJECT_DIR/.env.sample" ]; then
        cp "$PROJECT_DIR/.env.sample" "$ENV_FILE"
        echo "[+] Created .env from .env.sample"
    else
        cat > "$ENV_FILE" << 'ENV_EOF'
KRULL_MODEL=qwen4-35b-a3b
ENV_EOF
    fi
fi

# Ensure all canonical .env defaults are present so the Settings page in
# Krull Home shows every known field pre-populated. Source of truth is
# krull-home/server/lib/envSchema.ts — keep these in sync.
# Idempotent: only appends missing keys; never overwrites user-set values.
ensure_env_default() {
    local key="$1"
    local value="$2"
    grep -q "^${key}=" "$ENV_FILE" || echo "${key}=${value}" >> "$ENV_FILE"
}

ensure_env_default OLLAMA_NUM_CTX          "131072"
ensure_env_default OLLAMA_TEMPERATURE      "0.8"
ensure_env_default OLLAMA_TOP_P            "0.8"
ensure_env_default OLLAMA_TOP_K            "20"
ensure_env_default OLLAMA_PRESENCE_PENALTY "1.5"
ensure_env_default WEBUI_SECRET_KEY        "changeme-generate-a-real-key"
ensure_env_default LITELLM_MASTER_KEY      "sk-local-dev-key"
ensure_env_default FAA_EDITION             "03-19-2026"
# PHOTON_COUNTRY_CODE intentionally not defaulted — empty means worldwide coverage.

# Pick the inference engine from the hardware (Halogen on an AMD Strix Halo
# that can hold its pack, Strata on another supported GPU, llama.cpp on the
# CPU otherwise; an imported GGUF on llama.cpp, GPU or CPU, and an imported
# Mistral 5 Nano on Crucible) and write it to
# .env: KRULL_BACKEND, KRULL_MODEL, KRULL_CONTEXT, UPSTREAM_*, and
# COMPOSE_PROFILES=cpu for the krull-llm container (halogen for krull-halogen, vulkan for krull-llm-vulkan, crucible for krull-crucible).
echo "[+] Detecting inference engine..."
"$SCRIPT_DIR/detect-backend.sh" --write
# shellcheck source=lib/krull-backend.sh
source "$SCRIPT_DIR/lib/krull-backend.sh"

# Source .env so we can use the values in this script
set -a
source "$ENV_FILE"
set +a

# Platform-aware compose file assembly
COMPOSE_FILES="-f $PROJECT_DIR/docker-compose.yml"

if $IS_MACOS; then
    # macOS: Apple silicon runs Strata on the host (Metal); Intel Macs use
    # the krull-llm CPU container. Either way detect-backend.sh decided above.
    COMPOSE_FILES="$COMPOSE_FILES -f $PROJECT_DIR/docker-compose.macos.yml"

    sedi '/^COMPOSE_FILE=/d' "$ENV_FILE"
    echo "COMPOSE_FILE=docker-compose.yml:docker-compose.macos.yml" >> "$ENV_FILE"
else
    # Linux: add linux-specific mounts
    COMPOSE_FILES="$COMPOSE_FILES -f $PROJECT_DIR/docker-compose.linux.yml"

    # Check NVIDIA — first for a card on the PCI bus (vendor 0x10de, display class 0x03xx),
    # then that the container runtime is present AND the driver is actually loaded
    HAS_NVIDIA_GPU=false
    for dev in /sys/bus/pci/devices/*; do
        [ -r "$dev/vendor" ] && [ -r "$dev/class" ] || continue
        vendor=$(cat "$dev/vendor" 2>/dev/null) || continue
        class=$(cat "$dev/class" 2>/dev/null) || continue
        case "$vendor:$class" in
            0x10de:0x03*) HAS_NVIDIA_GPU=true; break ;;
        esac
    done

    if ! $HAS_NVIDIA_GPU; then
        echo "[+] No NVIDIA GPU in this machine."
        sedi '/^COMPOSE_FILE=/d' "$ENV_FILE"
        echo "COMPOSE_FILE=docker-compose.yml:docker-compose.linux.yml" >> "$ENV_FILE"
        if command -v nvidia-smi &>/dev/null; then
            echo "    NVIDIA packages are installed but unused (no NVIDIA card found)."
        fi
    elif docker info 2>/dev/null | grep -qi nvidia && nvidia-smi &>/dev/null; then
        echo "[+] NVIDIA GPU available (driver loaded)"
        COMPOSE_FILES="$COMPOSE_FILES -f $PROJECT_DIR/docker-compose.gpu.yml"
        sedi '/^COMPOSE_FILE=/d' "$ENV_FILE"
        echo "COMPOSE_FILE=docker-compose.yml:docker-compose.linux.yml:docker-compose.gpu.yml" >> "$ENV_FILE"
    else
        echo "[!] NVIDIA GPU not available to containers."
        sedi '/^COMPOSE_FILE=/d' "$ENV_FILE"
        echo "COMPOSE_FILE=docker-compose.yml:docker-compose.linux.yml" >> "$ENV_FILE"
        if ! docker info 2>/dev/null | grep -qi nvidia; then
            install_hint nvidia-container-toolkit
        elif ! nvidia-smi &>/dev/null; then
            echo "    nvidia-container-toolkit is installed but the driver is not loaded."
            echo "    Check: sudo modprobe nvidia  or reboot after a kernel/driver update."
            echo "    Hint: if this is a Pascal card (MX250, GTX 10 series), nvidia-open likely won't drive it (it needs Turing or newer); try NVIDIA's proprietary legacy driver branch."
        fi
    fi
fi

# Check for ZIM files — offer Wikipedia Mini if none exist. Kiwix no
# longer publishes a few-MB Wikipedia; the smallest general edition is
# ~283 MB, so ask instead of pulling it silently, and skip when nobody
# is at the terminal to answer.
ZIM_COUNT=$(find "$PROJECT_DIR/zim" -name "*.zim" 2>/dev/null | wc -l)
if [ "$ZIM_COUNT" -eq 0 ]; then
    echo "[!] No ZIM files found."
    REPLY=""
    if [ -t 0 ]; then
        printf "    Download Wikipedia Mini (most-read articles, ~283 MB) now? (y/n) "
        read -r REPLY
    fi
    if [ "$REPLY" = "y" ]; then
        "$SCRIPT_DIR/download-wikipedia.sh" mini
    else
        echo "    Skipped. Install knowledge from the Library page, or run:"
        echo "      ./scripts/download-wikipedia.sh mini   (~283 MB)"
    fi
    echo ""
    echo "    Upgrade later with: ./scripts/download-wikipedia.sh medicine|nopic|full"
else
    echo "[+] Found $ZIM_COUNT ZIM file(s) in zim/"
fi

echo ""

# start.sh never updates images. It only starts what's already been
# downloaded/built, plus brings up anything missing on first run
# (docker compose up -d builds missing build-services and pulls missing
# images automatically — but never touches existing ones).
# Use ./scripts/update.sh to pull the latest versions explicitly.
echo "[+] start.sh will not pull updates — use ./scripts/update.sh for that"

# Ensure bind-mount directories exist with correct ownership
mkdir -p "$PROJECT_DIR/data/ollama" "$PROJECT_DIR/data/webui" "$PROJECT_DIR/data/tiles" "$PROJECT_DIR/data/photon"
mkdir -p "$PROJECT_DIR/data/searxng"
mkdir -p "$PROJECT_DIR/data/models" "$PROJECT_DIR/data/strata" "$PROJECT_DIR/data/heretic"
mkdir -p "$PROJECT_DIR/zim"

# Write default SearXNG config if it doesn't exist
if [ ! -f "$PROJECT_DIR/data/searxng/settings.yml" ]; then
    cat > "$PROJECT_DIR/data/searxng/settings.yml" << 'SEARXNG_EOF'
use_default_settings: true

server:
  secret_key: "krull-searxng-secret-change-me"
  limiter: false
  image_proxy: false

search:
  safe_search: 0
  autocomplete: ""
  default_lang: "en"
  formats:
    - html
    - json

engines:
  - name: google
    engine: google
    shortcut: g
    disabled: false

  - name: duckduckgo
    engine: duckduckgo
    shortcut: ddg
    disabled: false

  - name: brave
    engine: brave
    shortcut: br
    disabled: false

  - name: wikipedia
    engine: wikipedia
    shortcut: wp
    disabled: false
SEARXNG_EOF
fi

# Update LiteLLM config with current model from .env
KRULL_MODEL="${KRULL_MODEL:-$KRULL_DEFAULT_MODEL}"
echo "[+] Model: $KRULL_MODEL on $KRULL_BACKEND (variant: $KRULL_MODEL_VARIANT, context: $KRULL_CONTEXT)"
# Crucible answers only to its own model id, and the proxy puts that in: here it
# would leave a tracked file changed, which makes ./krull update refuse to run.
ROUTE_MODEL="$KRULL_MODEL"
[ "$KRULL_BACKEND" != crucible ] || ROUTE_MODEL="$KRULL_DEFAULT_MODEL"
sedi "s|model: openai/[^ ]*|model: openai/$ROUTE_MODEL|g" "$PROJECT_DIR/litellm/config.yaml"

# The web broker's image is built from the sibling ../e2e-proof-mcp checkout.
# Ensure it BEFORE compose, so a fresh machine's first build has it (setup.sh
# only runs after the stack is up).
# shellcheck source=lib/e2e-proof-mcp.sh
source "$SCRIPT_DIR/lib/e2e-proof-mcp.sh"
echo ""
ensure_e2e_proof_mcp "$PROJECT_DIR"
ensure_web_broker_state "$PROJECT_DIR"

echo ""
echo "Starting services..."
krull_stop_other_engines "$KRULL_BACKEND"
docker compose $COMPOSE_FILES up -d

echo ""
echo "Waiting for services to be ready..."
sleep 5

# Check the inference engine (the model is installed by ./krull install-model)
if [ "$KRULL_BACKEND" = strata ]; then
    STRATA_BIN="$(krull_strata_bin)"
    krull_strata_launch_args "$PROJECT_DIR" "$KRULL_MODEL_VARIANT" "$KRULL_CONTEXT" "$(krull_strata_port "$ENV_FILE")"
    # --status exits 0 even when nothing runs ("Nothing from `strata launch`
    # is running."), so read what it says rather than its exit code.
    if [ -n "$STRATA_BIN" ] && STRATA_STATUS="$("$STRATA_BIN" launch --status 2>&1)" \
        && ! printf '%s' "$STRATA_STATUS" | grep -q 'Nothing from'; then
        echo "[+] Strata engine: running"
    else
        echo "[!] Strata engine is not running. Start it with: ./krull install-model"
        echo "    which runs: KRULL_STRATA_KEY=<from .env> strata ${KRULL_STRATA_ARGS[*]}"
        [ -n "$STRATA_BIN" ] || echo "    Strata is not installed; install it first (see Strata's INSTALL.md)."
    fi
elif [ "$KRULL_BACKEND" = halogen ] && [ "${KRULL_HALOGEN_DIR:-}" = "$KRULL_HGN_DIR" ]; then
    # The shipped Halogen pack (no imported model): every file
    # ./krull install-model downloads must be there.
    MISSING_HGN=0
    while read -r f; do
        [ -f "$PROJECT_DIR/data/models/$KRULL_HGN_DIR/$f" ] || MISSING_HGN=1
    done < <(krull_hgn_files)
    if [ "$MISSING_HGN" -eq 0 ]; then
        echo "[+] Halogen pack data/models/$KRULL_HGN_DIR found"
        echo "    krull-halogen loads the model for several minutes; its health stays 'starting' until it answers."
    else
        echo "[!] The Halogen pack is missing from data/models/$KRULL_HGN_DIR/ (about 40 GB)."
        echo "    Download it with: ./krull install-model   (krull-halogen cannot start until then)"
    fi
elif [ -n "${KRULL_MODEL_FILE:-}" ]; then
    # An imported model (KRULL_ACTIVE_MODEL), on llama.cpp, Halogen or Crucible.
    if [ -f "$PROJECT_DIR/data/models/$KRULL_MODEL_FILE" ]; then
        echo "[+] Imported model ${KRULL_ACTIVE_MODEL:-}: data/models/$KRULL_MODEL_FILE found"
    else
        echo "[!] Imported model file data/models/$KRULL_MODEL_FILE is missing; re-import it on the Settings page."
    fi
    if [ -n "${KRULL_LORA_FILE:-}" ]; then
        echo "    With the add-on data/models/$KRULL_LORA_FILE. For the normal version, use the Settings page, or set KRULL_UNCENSORED=0 and an empty KRULL_ADDON in .env and run ./krull start."
    fi
    if [ "$KRULL_BACKEND" = halogen ]; then
        echo "    krull-halogen loads the model for several minutes; its health stays 'starting' until it answers."
    elif [ "$KRULL_BACKEND" = crucible ]; then
        case "$KRULL_MODEL" in
            *-ablit) echo "    krull-crucible serves the UNCENSORED version ($KRULL_MODEL). For the normal one, set KRULL_UNCENSORED=0 in .env and run ./krull start." ;;
            *) echo "    krull-crucible serves the normal version ($KRULL_MODEL)." ;;
        esac
        echo "    It loads for about half a minute; ./krull engine status shows when it is healthy."
        krull_strata_warning
    elif [ "$KRULL_BACKEND" = vulkan ]; then
        echo "    krull-llm-vulkan runs it on the GPU with a $KRULL_CONTEXT-token context; a large model loads for several minutes."
        echo "    ./krull engine status shows when it is healthy, and says so if it ended up on the CPU."
        krull_vulkan_warning
        krull_strata_warning
    fi
else
    MISSING_SHARDS=0
    while read -r shard; do
        [ -f "$PROJECT_DIR/data/models/$KRULL_MODEL/$shard" ] || MISSING_SHARDS=1
    done < <(krull_gguf_shards "$KRULL_MODEL_VARIANT")
    if [ "$MISSING_SHARDS" -eq 0 ]; then
        echo "[+] $KRULL_MODEL ($KRULL_MODEL_VARIANT) model files found"
    else
        echo "[!] $KRULL_MODEL model files are missing from data/models/$KRULL_MODEL/."
        echo "    Download them with: ./krull install-model   (krull-llm cannot start until then)"
    fi
fi

echo ""

# Check each service
SERVICES="krull-webui krull-searxng krull-web-broker krull-egress-proxy krull-litellm krull-tileserver krull-photon krull-kiwix"
[ "$KRULL_BACKEND" = llamacpp ] && SERVICES="krull-llm krull-llm-relay $SERVICES"
[ "$KRULL_BACKEND" = vulkan ] && SERVICES="krull-llm-vulkan krull-llm-relay $SERVICES"
[ "$KRULL_BACKEND" = halogen ] && SERVICES="krull-halogen $SERVICES"
[ "$KRULL_BACKEND" = crucible ] && SERVICES="krull-crucible $SERVICES"
for svc in $SERVICES; do
    STATUS=$(docker inspect --format='{{.State.Status}}' "$svc" 2>/dev/null || echo "not found")
    if [ "$STATUS" = "running" ]; then
        echo "[+] $svc: running"
    else
        echo "[-] $svc: $STATUS"
    fi
done

# --- First boot: auto-run setup to provision filters + install krull-claude and krull-opencode ---
# The sentinel data/.setup-complete is written by setup.sh on success.
# To force a re-run, delete it: rm data/.setup-complete && ./krull start
if [ ! -f "$PROJECT_DIR/data/.setup-complete" ]; then
    echo ""
    echo "============================================"
    echo "  First boot detected — running setup..."
    echo "============================================"
    echo ""
    "$SCRIPT_DIR/setup.sh"
elif [ "$(krull_env_get "$PROJECT_DIR/data/.setup-complete" UPSTREAM_URL)" \
        != "$(krull_env_get "$ENV_FILE" UPSTREAM_URL)" ] \
    || [ "$(krull_env_get "$PROJECT_DIR/data/.setup-complete" KRULL_CONTEXT)" \
        != "$(krull_env_get "$ENV_FILE" KRULL_CONTEXT)" ] \
    || { SETUP_MODEL="$(krull_env_get "$PROJECT_DIR/data/.setup-complete" KRULL_MODEL)"; [ -n "$SETUP_MODEL" ] \
        && [ "$SETUP_MODEL" != "$(krull_env_get "$ENV_FILE" KRULL_MODEL)" ]; }; then
    # The engine, its context window or its model id changed since setup last
    # ran (a model import, the uncensored version switched on or off, or the
    # hardware check picked another engine). Open WebUI keeps
    # the connection setup saved and ignores OPENAI_API_BASE_URL, so chat would
    # still ask the old engine, and sum up long chats at the old window's size.
    # setup.sh is idempotent (./krull update runs it every time).
    echo ""
    echo "============================================"
    echo "  Engine changed — re-running setup to point chat at it..."
    echo "============================================"
    echo ""
    "$SCRIPT_DIR/setup.sh"
fi

echo ""
echo "============================================"
echo "  Krull AI is running!"
echo ""
echo "  ➜  Krull Home:  http://localhost:8000  (start here)"
echo ""
echo "  Open WebUI:     http://localhost:3000"
echo "  LiteLLM:        http://localhost:4000"
echo "  Maps:           http://localhost:8070"
echo "  Kiwix:          http://localhost:8090"
echo "============================================"
