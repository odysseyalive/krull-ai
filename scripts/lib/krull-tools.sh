# Shared by the on-demand tool scripts (scripts/heretic.sh, scripts/train.sh):
# the symlink check before every host-side read, write or delete, the GPU
# group ids, the refusal while the engine holds the GPU's memory, and the
# power guard for the hours-long steps.
# Needs PROJECT_DIR (physical path), ENV_FILE and die() from the caller, and
# krull_env_get from lib/krull-backend.sh.

# Third-party code in the tool containers runs as the repo owner and can
# write symlinks into the folders they mount (data/heretic/, data/train/).
# The scripts run as the same owner on the host, so they never follow one: before it reads, copies, writes or
# deletes anything there it calls
#   no_links BASE TARGET [path|tree]
# which dies unless TARGET is BASE or below it (by realpath too), no part of
# its path from the repo root down is a symlink, and, for `tree` (the
# default) when TARGET is a folder, nothing below it is a symlink
# (find -P). `path` is for deletes and plain writes: rm -rf and mv never
# follow a symlink inside a tree. Copies use -P. The containers are never
# running while the host does this (each step is a finished `run --rm`).
no_links() {
    local base="$1" target="$2" mode="${3:-tree}" rel part p rb rt
    case "$target/" in "$base"/*) ;; *) die "$target is outside $base; refusing" ;; esac
    case "$base/" in "$PROJECT_DIR"/*) ;; *) die "$base is outside the repo; refusing" ;; esac
    rel="${target#"$PROJECT_DIR"/}"
    p="$PROJECT_DIR"
    local IFS=/
    for part in $rel; do
        case "$part" in ""|.|..) die "$target is not a plain path; refusing" ;; esac
        p="$p/$part"
        [ ! -L "$p" ] || die "${p#"$PROJECT_DIR"/} is a symlink; refusing to follow it (remove it by hand after checking where it points)"
    done
    unset IFS
    rb="$(realpath -m -- "$base")"; rt="$(realpath -m -- "$target")"
    case "$rt/" in "$rb"/*) ;; *) die "$target resolves outside $base; refusing" ;; esac
    if [ "$mode" = tree ] && [ -d "$target" ]; then
        local hit
        hit="$(find -P "$target" -type l -print -quit)"
        [ -z "$hit" ] || die "${hit#"$PROJECT_DIR"/} is a symlink; refusing to follow it (remove it by hand after checking where it points)"
    fi
    return 0
}

# The GPU tools run as the repo owner, not root, so they reach /dev/kfd and
# /dev/dri only through supplementary groups. Group names would resolve
# inside the image, whose numbers need not match the host's (and an image
# may have no `render` group at all), so pass the host devices' own group
# ids unless KRULL_VIDEO_GID / KRULL_RENDER_GID are set in the shell or .env.
gpu_groups() {
    local v r dri
    v="${KRULL_VIDEO_GID:-$(krull_env_get "$ENV_FILE" KRULL_VIDEO_GID)}"
    r="${KRULL_RENDER_GID:-$(krull_env_get "$ENV_FILE" KRULL_RENDER_GID)}"
    dri="$(ls /dev/dri/renderD* 2>/dev/null | head -1)"
    [ -n "$v" ] || v="$(stat -c %g /dev/kfd)"
    [ -n "$r" ] || r="$(stat -c %g "${dri:-/dev/kfd}")"
    export KRULL_VIDEO_GID="$v" KRULL_RENDER_GID="$r"
}

# krull-halogen and krull-crucible hold the model in the same shared memory the
# GPU tools need (a BF16 Heretic run alone is about 70 GB); never stopped from here.
refuse_if_engine_running() {
    local name
    if name="$(docker ps --format '{{.Names}}' 2>/dev/null | grep -xE -m1 'krull-(halogen|crucible)')"; then
        die "$name is running and holds the GPU's shared memory, which $1 needs too. Stop it first with: docker stop $name, or the Engine switch in Krull Home's top bar (./krull start brings it back)"
    fi
}

# The ROG Flow Z13 GZ302EA can lose power under a long steady load. Call this
# right before such a step (after the questions and downloads): it holds 45 W
# and steady fans until this script ends (lib/power_guard.py). Other machines
# are left alone. The step's containers carry the label krull.guard=$$.
power_guard() {
    grep -qs GZ302EA /sys/class/dmi/id/product_name || return 0
    if [ "${KRULL_POWER_GUARD:-on}" = off ]; then
        echo "    WARNING: KRULL_POWER_GUARD=off; this laptop can lose power under a long load."
        return 0
    fi
    # 9 is the caller's lock, which must not outlive it in the watcher.
    python3 -I "$SCRIPT_DIR/lib/power_guard.py" start $$ 9>&- \
        || die "the power guard is not on, so the step was not started (KRULL_POWER_GUARD=off runs it unprotected)"
}
