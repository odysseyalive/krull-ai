#!/usr/bin/env bash
# End-to-end proof for krull-web-relay, on throwaway containers and networks
# named krull-relaytest-* (the live stack is never touched):
#
#   krull-relaytest-out   (normal)    egress proxy's way out
#   krull-relaytest-web   (internal)  egress proxy, broker, relay, "attacker"
#   krull-relaytest-home  (internal)  relay, fake krull-home, "intruder"
#
# The broker runs from the existing krull-ai-web-broker image (override with
# BROKER_IMAGE), the proxy from the pinned smokescreen image with the repo's
# egress-proxy config, the relay from web-relay/, and the fake krull-home
# from krull-home/ (with dev dependencies, to run growChat.ts's webRead
# through tsx). It needs the internet for one page read (example.com).
# Everything is removed on exit, including the images it built.
#
# Usage: web-relay/tests/proof.sh
set -uo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
P=krull-relaytest
BROKER_IMAGE="${BROKER_IMAGE:-krull-ai-web-broker}"
PROXY_IMAGE="$(sed -n 's/^ *image: \(ghcr.io\/stripe\/smokescreen[^ ]*\)$/\1/p' "$REPO/docker-compose.yml")"
FAILS=0

cleanup() {
  docker rm -f "$P-egress" "$P-broker" "$P-relay" "$P-home" "$P-attacker" "$P-intruder" >/dev/null 2>&1
  docker network rm "$P-web" "$P-home" "$P-out" >/dev/null 2>&1
  docker rmi -f "$P-relay" "$P-home" >/dev/null 2>&1
}
trap cleanup EXIT
cleanup

check() { # check <name> <expected substring> <actual>
  if [[ "$3" == *"$2"* ]]; then echo "PASS $1"; else echo "FAIL $1: expected '$2' in: $3"; FAILS=$((FAILS + 1)); fi
}

set -e
docker network create --internal -o com.docker.network.bridge.inhibit_ipv4=true "$P-web" >/dev/null
docker network create --internal -o com.docker.network.bridge.inhibit_ipv4=true "$P-home" >/dev/null
docker network create "$P-out" >/dev/null

docker build -q -t "$P-relay" "$REPO/web-relay" >/dev/null
docker build -q -t "$P-home" -f - "$REPO/krull-home" >/dev/null <<'EOF'
FROM node:lts-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund --ignore-scripts >/dev/null
COPY tsconfig.json tsconfig.server.json ./
COPY server ./server
EOF

docker create --name "$P-egress" --network "$P-web" --network-alias krull-egress-proxy \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$REPO/egress-proxy:/config:ro" "$PROXY_IMAGE" --config-file /config/smokescreen.yaml >/dev/null
docker network connect "$P-out" "$P-egress"
docker start "$P-egress" >/dev/null

PX=http://krull-egress-proxy:4750
docker run -d --name "$P-broker" --init --network "$P-web" --network-alias krull-web-broker \
  -e HTTP_PROXY=$PX -e HTTPS_PROXY=$PX -e http_proxy=$PX -e https_proxy=$PX \
  -e NO_PROXY=krull-searxng,localhost,127.0.0.1 -e no_proxy=krull-searxng,localhost,127.0.0.1 \
  -e BROKER_SOLVE_ENABLED=false -e BROKER_PORT=8130 \
  -e XDG_CACHE_HOME=/home/node/.cache -e XDG_CONFIG_HOME=/home/node/.config \
  "$BROKER_IMAGE" >/dev/null

docker run -d --name "$P-home" --network "$P-home" --network-alias krull-home "$P-home" sleep 3600 >/dev/null
docker run -d --name "$P-intruder" --network "$P-home" "$P-relay" sleep 3600 >/dev/null
docker run -d --name "$P-attacker" --network "$P-web" "$P-relay" sleep 3600 >/dev/null

# As compose runs it: read-only, nobody, no capabilities, on both networks.
docker create --name "$P-relay" --init --network "$P-web" --network-alias krull-web-relay \
  --user 65534:65534 --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  -e RELAY_BROKER_URL=http://krull-web-broker:8130 -e RELAY_CLIENT_HOST=krull-home \
  "$P-relay" >/dev/null
docker network connect --alias krull-web-relay "$P-home" "$P-relay"
docker start "$P-relay" >/dev/null
set +e

echo "--- waiting for the broker's page reader"
for _ in $(seq 1 60); do
  docker exec "$P-broker" python -c "import urllib.request,json;h=json.load(urllib.request.urlopen('http://127.0.0.1:8130/health',timeout=5));exit(0 if h['mcp'].get('reachable') else 1)" >/dev/null 2>&1 && break
  sleep 2
done
docker logs "$P-relay" 2>&1 | tail -2

post() { # post <container> <json body> [path]: status line + body, from inside <container>
  docker exec "$1" node -e '
    const [body, path] = process.argv.slice(1);
    fetch("http://krull-web-relay:8140" + path, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(150000) })
      .then(async (r) => console.log(r.status, (await r.text()).slice(0, 400)))
      .catch((e) => console.log("ERR", e.cause?.code ?? e.message));' "$2" "${3:-/read}" 2>&1
}

echo "--- 0. the offline suite, inside the relay image"
out="$(docker run --rm --network none -w /app "$P-relay" python tests/run.py 2>&1 | tail -1)"; echo "$out"
check "offline suite" "22/22 passed" "$out"

echo "--- 1. krull-home reads a public page through the relay"
out="$(post "$P-home" '{"url":"https://example.com/"}')"; echo "$out"
check "page read works" '"status": "ok"' "$out"
check "citation title" '"title": "Example Domain"' "$out"

echo "--- 2. growChat.ts webRead through the relay: citation, then refusals and the per-reply cap"
out="$(docker exec -w /app "$P-home" node_modules/.bin/tsx -e '
  import("./server/lib/growChat.ts").then(async ({ webRead }) => {
    const events = [];
    const turn = { grow: null, books: [], nextSource: 1, cited: new Map(), emit: (e) => events.push(e),
                   signal: new AbortController().signal, readCap: 24000, webReads: 0 };
    const show = (s) => console.log("> " + s.slice(0, 160).replace(/\n/g, " | "));
    show(await webRead(turn, { url: "https://example.com/" }));
    console.log("source event:", JSON.stringify(events.find((e) => e.type === "source")));
    show(await webRead(turn, { url: "http://krull-home:8000/api/grow" }));
    show(await webRead(turn, { url: "http://169.254.169.254/latest/meta-data/" }));
    show(await webRead(turn, { url: "https://example.com/again" }));
    try { await webRead(turn, { url: "file:///etc/passwd" }); } catch (e) { show("ToolInputError: " + e.message); }
  });' 2>&1)"; echo "$out"
check "webRead cites [1]" '> [1] Example Domain' "$out"
check "source event" '"kind":"web","title":"Example Domain","url":"https://example.com/"' "$out"
check "webRead refuses krull-home" 'not read: the URL points at a private or local address' "$out"
check "webRead caps reads per reply" 'No more pages this reply (at most 3)' "$out"
check "webRead refuses file:" 'ToolInputError: url must be a full http' "$out"

echo "--- 3. private, container and metadata URLs are refused by the relay"
for u in http://krull-home:8000/ http://krull-web-broker:8130/health http://10.0.0.1/ http://172.17.0.1/ \
         http://169.254.169.254/ "http://[::1]/" http://host.docker.internal/ file:///etc/passwd; do
  out="$(post "$P-home" "{\"url\":\"$u\"}")"; echo "$u -> $out"
  check "refused $u" '400 {"status": "refused"' "$out"
done

echo "--- 4. a public name that resolves to loopback passes the relay, and the broker/egress proxy refuse it"
out="$(post "$P-home" '{"url":"http://localtest.me/"}')"; echo "$out"
check "localtest.me not read" '"status": "unavailable"' "$out"
out="$(docker logs "$P-egress" 2>&1 | grep -i 'localtest.me' | tail -1)"; echo "egress proxy: ${out:0:300}"
check "egress proxy denied localtest.me" 'deny' "${out,,}"

echo "--- 5. only POST /read: other paths, methods and body shapes are refused"
check "POST /load" '404' "$(post "$P-home" '{"urls":["https://example.com/"]}' /load)"
check "POST /crawl/page" '404' "$(post "$P-home" '{"url":"https://example.com/"}' /crawl/page)"
check "extra field" '400' "$(post "$P-home" '{"url":"https://example.com/","session":"crawl-x"}')"
out="$(docker exec "$P-home" node -e 'fetch("http://krull-web-relay:8140/read").then(r=>console.log(r.status))' 2>&1)"
check "GET /read" '405' "$out"

echo "--- 6. another container on home-web is not krull-home: 403"
out="$(docker exec "$P-intruder" python -c '
import urllib.request, urllib.error
try:
    urllib.request.urlopen(urllib.request.Request("http://krull-web-relay:8140/read", data=b"{\"url\":\"https://example.com/\"}", method="POST"), timeout=10)
except urllib.error.HTTPError as e:
    print(e.code, e.read().decode())' 2>&1)"; echo "$out"
check "intruder gets 403" '403' "$out"

echo "--- 7. from web-internal: the relay does not listen there, and krull-home does not exist"
out="$(docker exec "$P-attacker" python -c '
import socket
for target in [("krull-web-relay", 8140), ("krull-home", 8000)]:
    try:
        socket.create_connection(target, timeout=5); print(target, "CONNECTED")
    except OSError as e:
        print(target, "refused:", type(e).__name__, e)' 2>&1)"; echo "$out"
check "relay closed to web-internal" "('krull-web-relay', 8140) refused: ConnectionRefusedError" "$out"
check "krull-home unknown on web-internal" "('krull-home', 8000) refused: gaierror" "$out"
HOME_IP="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$P-home\").IPAddress}}" "$P-home")"
out="$(docker exec "$P-attacker" python -c "
import socket
try:
    socket.create_connection(('$HOME_IP', 8000), timeout=5); print('CONNECTED')
except OSError as e:
    print('refused:', type(e).__name__, e)" 2>&1)"; echo "krull-home's home-web address $HOME_IP from web-internal: $out"
check "krull-home address unreachable from web-internal" "refused:" "$out"

echo "--- 8. the relay's container: nobody, read-only"
out="$(docker exec "$P-relay" sh -c 'id -u; touch /app/x 2>&1; touch /tmp/x 2>&1' 2>&1)"; echo "$out"
check "runs as 65534" "65534" "$out"
check "read-only filesystem" "Read-only file system" "$out"

echo "--- relay log"
docker logs "$P-relay" 2>&1 | tail -25
echo "--- $FAILS failure(s)"
exit $((FAILS > 0))
