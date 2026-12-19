#!/bin/bash
# Checks scripts/switch-engine.sh: what a switch writes, starts and stops, and
# that a failed one leaves everything as it was. Runs a copy of the scripts in
# a temp folder, with fake hardware and a fake docker. Run from anywhere:
#
#     bash tools/test_switch_engine.sh
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
R="$TMP/repo"
mkdir -p "$R/data/models" "$TMP/bin" "$TMP/up" "$TMP/sys/bus/pci/devices/0" "$TMP/sys/class/kfd/kfd/topology/nodes/1"
cp -r "$REPO/scripts" "$R/"
printf '#!/bin/bash\necho "setup $*" >> "%s/log"\n' "$TMP" > "$R/scripts/setup.sh"

# A 128 GB Strix Halo.
echo "MemTotal: $((125 * 1048576)) kB" > "$TMP/meminfo"
(cd "$TMP/sys/bus/pci/devices/0" && echo 0x1002 > vendor && echo 0x1586 > device && echo 0x030000 > class)
echo 'gfx_target_version 110501' > "$TMP/sys/class/kfd/kfd/topology/nodes/1/properties"
export KRULL_SYSFS_ROOT="$TMP/sys" KRULL_MEMINFO="$TMP/meminfo"

# docker: logs what changes something; $TMP/up/<container> is one that runs.
cat > "$TMP/bin/docker" <<'STUB'
#!/bin/bash
T="$(dirname "$(dirname "$0")")"
case "$1" in
    ps) [ ! -e "$T/ps" ] || cat "$T/ps" ;;
    logs) echo "out of memory" ;;
    stop) echo "$*" >> "$T/log"; rm -f "$T/up/$2" ;;
    pull) echo "$*" >> "$T/log"; [ ! -e "$T/no-network" ] ;;
    image) [ ! -e "$T/no-image" ] ;;
    inspect)
        c="${@: -1}"
        case "$*" in
            *Running*) [ -e "$T/up/$c" ] && echo true || echo false ;;
            *) [ -e "$T/up/$c" ] && echo "running healthy" || echo "exited " ;;
        esac ;;
    compose)
        case "$*" in
            *" config "*) echo '{"services": {"halogen": {"image": "h"}, "crucible": {"image": "c"}}}' ;;
            *" up "*)
                all="$*"; echo "up ${all#*--no-deps }" >> "$T/log"
                for s in halogen crucible; do
                    case " $* " in *" $s "*) [ -e "$T/broken-$s" ] || touch "$T/up/krull-$s" ;; esac
                done ;;
        esac ;;
esac
STUB
chmod +x "$TMP/bin/docker"
export PATH="$TMP/bin:$PATH"

model() {  # model <name> <format> <engine> <main>
    mkdir -p "$R/data/models/$1"; : > "$R/data/models/$1/$4"
    echo "{\"format\": \"$2\", \"engine\": \"$3\", \"main\": \"$4\", \"files\": []}" > "$R/data/models/$1/krull-model.json"
}
model hal hgn halogen a.hgn
model nano crucible crucible consolidated.safetensors.index.json

PASS=0
# begin <case>: hal is the model in use, and running.
begin() {
    CASE="$1"
    rm -f "$TMP"/up/* "$TMP"/broken-* "$TMP/no-image" "$TMP/no-network" "$TMP/ps" "$TMP/log"
    touch "$TMP/up/krull-halogen" "$TMP/log"
    printf 'MINE=kept\nKRULL_ACTIVE_MODEL=hal\n' > "$R/.env"
    "$R/scripts/detect-backend.sh" --write >/dev/null 2>&1
    cp "$R/.env" "$TMP/env.before"
}
fail() { echo "FAIL [$CASE]: $*" >&2; cat "$TMP/log" "$R/data/.engine-status" >&2; exit 1; }
switch() { "$R/scripts/switch-engine.sh" "$@" >/dev/null 2>&1; }
status() { grep -q "\"phase\":\"$1\".*$2" "$R/data/.engine-status" || fail "expected status $1: $2"; python3 -m json.tool "$R/data/.engine-status" >/dev/null || fail "status is not JSON"; }
env_has() { grep -qx "$1" "$R/.env" || fail "expected in .env: $1"; }
untouched() { cmp -s "$TMP/env.before" "$R/.env" || fail ".env changed"; }
log_is() { [ "$(cat "$TMP/log")" = "$1" ] || fail "expected: $1"; }
ok() { PASS=$((PASS + 1)); echo "ok   $CASE"; }

begin "another engine: the old one stops first, then the new one and the proxy start, then chat"
switch --model nano || fail "exit $?"
env_has KRULL_ACTIVE_MODEL=nano; env_has KRULL_BACKEND=crucible; env_has COMPOSE_PROFILES=crucible; env_has MINE=kept
log_is $'stop krull-halogen\nup crucible sse-proxy\nsetup --chat-only'
status complete "nano is running"; ok

begin "a model this machine can't run changes nothing"
echo "MemTotal: $((62 * 1048576)) kB" > "$TMP/meminfo"
! switch --model nano || fail "it went through"
echo "MemTotal: $((125 * 1048576)) kB" > "$TMP/meminfo"
untouched; log_is ""; status failed "can't run nano.*needs 80 GiB"; ok

begin "an engine that cannot load the model: back to the one before"
touch "$TMP/broken-crucible"
! switch --model nano || fail "it went through"
untouched; log_is $'stop krull-halogen\nup crucible sse-proxy\nstop krull-crucible\nup halogen sse-proxy'
[ -e "$TMP/up/krull-halogen" ] || fail "the old engine is down"
status failed "out of memory.*went back to the model used before"; ok

begin "an engine that cannot be downloaded: the old one was never stopped"
touch "$TMP/no-image" "$TMP/no-network"
! switch --model nano || fail "it went through"
untouched; log_is "pull --quiet c"; [ -e "$TMP/up/krull-halogen" ] || fail "the old engine is down"
status failed "could not be downloaded.*still runs the model used before"; ok

begin "no switch while a training run has the GPU"
echo "train-gpu x" > "$TMP/ps"
! switch --model nano || fail "it went through"
untouched; log_is ""; status failed "training"; ok

begin "no model named: the one in .env starts, with its container created if need be"
rm "$TMP/up/krull-halogen"
switch || fail "exit $?"
env_has KRULL_ACTIVE_MODEL=hal; log_is $'up halogen sse-proxy\nsetup --chat-only'; status complete "hal is running"; ok

begin "back to the starter model: only when it is on the disk"
! switch --starter || fail "it went through"
untouched; log_is ""; status failed "isn't on this machine"
# shellcheck source=../scripts/lib/krull-backend.sh
source "$REPO/scripts/lib/krull-backend.sh"
mkdir -p "$R/data/models/$KRULL_HGN_DIR/tokenizer"
krull_hgn_files | while read -r f; do : > "$R/data/models/$KRULL_HGN_DIR/$f"; done
switch --starter || fail "exit $?"
env_has KRULL_ACTIVE_MODEL=; env_has "KRULL_HALOGEN_DIR=$KRULL_HGN_DIR"; status complete "starter model is running"; ok

echo "All $PASS checks passed."
