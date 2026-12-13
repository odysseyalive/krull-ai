#!/bin/bash
# Krull updater loop. Watches /workspace/data/.update-requested for a
# trigger file. When found, fetches the latest main from GitHub over
# HTTPS, fast-forwards the working tree, rebuilds every service except
# itself, and re-runs setup.sh.
#
# State files written under /workspace/data/:
#   .update-requested  — sentinel written by krull-home, deleted here
#   .update-status     — JSON {phase, timestamp, message} read by krull-home
#   .update-log        — full stdout/stderr of the most recent attempt
#
# This script is the only place that should call `git pull` against the
# repo at runtime. krull-home itself never writes to /workspace/.git.

set -u

REPO=/workspace
DATA="$REPO/data"
SENTINEL="$DATA/.update-requested"
STATUS="$DATA/.update-status"
LOG="$DATA/.update-log"
REMOTE_URL="https://github.com/odysseyalive/krull-ai.git"
BRANCH=main

mkdir -p "$DATA"

write_status() {
    local phase="$1"
    local message="${2:-}"
    # Escape double quotes in message for the JSON literal.
    local escaped="${message//\"/\\\"}"
    printf '{"phase":"%s","timestamp":"%s","message":"%s"}\n' \
        "$phase" "$(date -Iseconds)" "$escaped" > "$STATUS"
}

# Compose resolves every relative path in the compose files (the ./data
# binds, the build contexts) against its project directory and hands the
# result to the HOST's docker daemon. Run from /workspace, the daemon would
# bind /workspace/data/... on the host (empty folders, not the user's data)
# under a project named "workspace". So compose must run from the host's own
# path to the repo, with the host's project name. Both are in the labels
# compose put on this container at the host's `up`; watch.sh never recreates
# itself, so they always come from the host. The host path does not exist in
# this container, so link it to /workspace. Sets HOST_DIR and exports
# COMPOSE_PROJECT_NAME (setup.sh's own compose call inherits it). Returns 1,
# and compose must not run, if a label is missing or the path is not the repo.
use_host_project() {
    local label='{{ index .Config.Labels "com.docker.compose.project.working_dir" }}'
    HOST_DIR=$(docker inspect --format "$label" krull-updater 2>/dev/null) || return 1
    label='{{ index .Config.Labels "com.docker.compose.project" }}'
    COMPOSE_PROJECT_NAME=$(docker inspect --format "$label" krull-updater 2>/dev/null) || return 1
    [ -n "$HOST_DIR" ] && [ -n "$COMPOSE_PROJECT_NAME" ] || return 1
    export COMPOSE_PROJECT_NAME
    if [ ! -e "$HOST_DIR" ]; then
        mkdir -p "$(dirname "$HOST_DIR")" && ln -s "$REPO" "$HOST_DIR" || return 1
    fi
    [ "$(cd "$HOST_DIR" && pwd -P)" = "$(cd "$REPO" && pwd -P)" ]
}

run_update() {
    : > "$LOG"
    write_status "running" "Starting update"

    {
        echo "[$(date -Iseconds)] Update requested"
        cd "$REPO" || {
            write_status "failed" "Cannot cd to $REPO"
            return 1
        }

        # Sanity-check git can talk to the repo at all. If this fails the
        # most likely cause is the safe.directory whitelist not being set
        # in the container image — see Dockerfile.
        if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
            write_status "failed" "Cannot read git repository at /workspace (try rebuilding krull-updater)"
            return 1
        fi

        echo "[$(date -Iseconds)] Fetching $BRANCH from $REMOTE_URL"
        if ! git fetch "$REMOTE_URL" "$BRANCH"; then
            write_status "failed" "git fetch failed (no network or repo unreachable)"
            return 1
        fi

        # "Is there even anything new?" — check this BEFORE the dirty
        # check. If FETCH_HEAD is an ancestor of HEAD (or equal to it),
        # we already have everything the remote has, so there's nothing
        # to apply and the user's local working-tree state doesn't
        # matter at all. This avoids reporting "uncommitted changes"
        # as a failure when in reality nothing needs to update.
        if git merge-base --is-ancestor FETCH_HEAD HEAD; then
            write_status "complete" "Already up to date — no changes to apply"
            echo "[$(date -Iseconds)] Local HEAD already contains FETCH_HEAD. Nothing to do."
            return 0
        fi

        # Resolve the host project before touching the tree, so a failure
        # here changes nothing.
        if ! use_host_project; then
            write_status "failed" "Cannot find the host path or project name of the Krull stack in krull-updater's labels. Run ./krull update on the host."
            return 1
        fi
        echo "[$(date -Iseconds)] Compose project: $COMPOSE_PROJECT_NAME at $HOST_DIR"

        # There ARE new commits to apply. Now the dirty check matters
        # because a fast-forward merge would have to touch the working
        # tree, which we refuse to do over uncommitted edits.
        if ! git diff --quiet || ! git diff --cached --quiet; then
            write_status "failed" "New commits are available, but the local repo has uncommitted changes. Stash or commit them, then try again."
            return 1
        fi

        local before
        before=$(git rev-parse HEAD)

        echo "[$(date -Iseconds)] Fast-forward merging FETCH_HEAD"
        if ! git merge --ff-only FETCH_HEAD; then
            write_status "failed" "git merge --ff-only failed (local branch has diverged from origin/$BRANCH)"
            return 1
        fi

        local after
        after=$(git rev-parse HEAD)
        echo "[$(date -Iseconds)] HEAD: $before -> $after"

        # Merge new .env.sample keys into .env without clobbering user
        # values — the same step scripts/update.sh runs after its merge.
        if [ -f "$REPO/scripts/merge-env.sh" ]; then
            write_status "running" "Merging environment defaults"
            echo "[$(date -Iseconds)] Running merge-env.sh"
            if ! bash "$REPO/scripts/merge-env.sh"; then
                write_status "failed" "merge-env.sh failed"
                return 1
            fi
        fi

        # Pick the inference engine and write it to .env, as scripts/update.sh
        # does. Only when .env has none yet (the first update onto this
        # version): this container sees the host's PCI bus but has no
        # nvidia-smi, so it would read every NVIDIA card as unsupported.
        # ./krull start re-detects on the host.
        # The llm bind source, made here and handed to the repo's owner so
        # compose does not create it as root (./krull install-model writes it).
        for d in "$REPO/data/models" "$REPO/data/strata"; do
            [ -d "$d" ] || { mkdir -p "$d" && chown "$(stat -c %u:%g "$REPO/data")" "$d"; } \
                || echo "[$(date -Iseconds)] Could not create $d"
        done
        if ! grep -q '^KRULL_BACKEND=' "$REPO/.env" 2>/dev/null; then
            echo "[$(date -Iseconds)] Running detect-backend.sh --write"
            if ! bash "$REPO/scripts/detect-backend.sh" --write; then
                write_status "failed" "detect-backend.sh failed"
                return 1
            fi
        fi

        write_status "running" "Rebuilding services"

        # Rebuild every service EXCEPT this one. If the updater rebuilds
        # itself it'll kill the process running this script and the
        # update will hang. Listing services explicitly is safer than
        # excluding by name in case future compose files reorder things.
        # krull-web-broker's image is built with ../e2e-proof-mcp as a named
        # build context. The docker CLI reads build contexts from THIS
        # container's filesystem, where that path sits beside the $HOST_DIR
        # link and is not mounted, so building it would fail the whole run.
        # Skip it, and say so: `./krull update` on the host rebuilds it.
        local skip='krull-updater'
        if [ ! -f "$HOST_DIR/../e2e-proof-mcp/package.json" ]; then
            skip='krull-updater|web-broker'
            echo "[$(date -Iseconds)] Skipping web-broker: its build input ../e2e-proof-mcp is not visible inside the updater container. Rebuild it on the host with ./krull update."
        fi
        cd "$HOST_DIR" || {
            write_status "failed" "Cannot cd to $HOST_DIR"
            return 1
        }
        local services
        services=$(docker compose --project-directory "$HOST_DIR" config --services | grep -vxE "$skip" | tr '\n' ' ')
        if [ -z "$services" ]; then
            write_status "failed" "docker compose returned no services"
            return 1
        fi

        echo "[$(date -Iseconds)] Rebuilding: $services"
        # shellcheck disable=SC2086
        if ! docker compose --project-directory "$HOST_DIR" up -d --build $services; then
            write_status "failed" "docker compose up failed"
            return 1
        fi

        # A skipped web-broker keeps its old container, which may still sit on
        # a network with a route out. Recreate it from its existing image so it
        # picks up the current networks and proxy env (no build, no pull). Not
        # fatal: with no image yet, the host's ./krull update builds it.
        if [ "$skip" != 'krull-updater' ]; then
            echo "[$(date -Iseconds)] Re-attaching web-broker to its current networks from its existing image"
            docker compose --project-directory "$HOST_DIR" up -d --no-build --pull never web-broker \
                || echo "[$(date -Iseconds)] web-broker not recreated; run ./krull update on the host."
        fi

        write_status "running" "Running setup"
        echo "[$(date -Iseconds)] Running setup.sh"
        # From $HOST_DIR, so setup.sh's PROJECT_DIR (and its compose call)
        # is the host path too.
        if ! bash "$HOST_DIR/scripts/setup.sh"; then
            write_status "failed" "setup.sh failed"
            return 1
        fi

        write_status "complete" "Update complete (HEAD: $after)"
        echo "[$(date -Iseconds)] Done"
        return 0
    } >> "$LOG" 2>&1
}

echo "[krull-updater] watching $SENTINEL"

while true; do
    if [ -f "$SENTINEL" ]; then
        rm -f "$SENTINEL"
        run_update || true
    fi
    sleep 3
done
