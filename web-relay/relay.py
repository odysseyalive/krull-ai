"""
krull-web-relay: the one door from krull-home to krull-web-broker.

krull-home runs as root with the Docker socket, so it must never share a
network with the broker's Chromium (web-internal). This relay sits on both
web-internal and home-web, a small internal network shared only with
krull-home, and forwards exactly one operation:

  POST /read  {"url": "https://..."}
      -> 200 {"status": "ok", "url", "title", "text", "chars", "truncated"}
      -> 200 {"status": "unavailable", "url", "reason"}   page not readable
      -> 400 {"status": "refused", "reason"}               bad or private URL

which becomes one broker POST /load {"urls": [url]} (the broker's own URL
guard and krull-egress-proxy still apply behind it). Everything else is
refused: any other path or method, a body over 4 KiB, a non-JSON body, extra
fields.

What keeps web-internal away from krull-home:
- The relay listens only on its home-web address (found at start from the
  route to krull-home), so a container on web-internal has nothing to
  connect to.
- Each request's peer must be the address `krull-home` resolves to right now
  (on home-web, the only network the two share); any other peer gets 403.
- The relay opens one kind of connection: to the broker's fixed URL, with no
  proxy and no redirects followed. It never connects to krull-home, so a
  page or the broker cannot make it call back.
- It answers with JSON it built itself from the broker's reply: the text is
  cut to RELAY_MAX_TEXT_CHARS, the broker's reply is read up to
  RELAY_MAX_RESPONSE_BYTES, the whole read is bounded by RELAY_TIMEOUT_S, and
  at most RELAY_MAX_CONCURRENT reads run at once (busy -> 429).

Standard library only; runs as nobody on a read-only filesystem.
"""

import ipaddress
import json
import logging
import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

logging.basicConfig(
    level=os.environ.get("RELAY_LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s relay %(message)s",
)
log = logging.getLogger("relay")

BROKER_URL = os.environ.get("RELAY_BROKER_URL", "http://krull-web-broker:8130").rstrip("/")
BROKER_API_KEY = os.environ.get("BROKER_API_KEY", "")
CLIENT_HOST = os.environ.get("RELAY_CLIENT_HOST", "krull-home")
PORT = int(os.environ.get("RELAY_PORT", "8140"))
# "auto": the local address on the route to CLIENT_HOST (its home-web address).
BIND = os.environ.get("RELAY_BIND", "auto")
TIMEOUT_S = float(os.environ.get("RELAY_TIMEOUT_S", "120"))
MAX_TEXT_CHARS = int(os.environ.get("RELAY_MAX_TEXT_CHARS", "100000"))
MAX_RESPONSE_BYTES = int(os.environ.get("RELAY_MAX_RESPONSE_BYTES", str(8 * 1024 * 1024)))
MAX_CONCURRENT = int(os.environ.get("RELAY_MAX_CONCURRENT", "2"))
MAX_BODY_BYTES = 4096
MAX_URL_CHARS = 2048

_BLOCKED_SUFFIXES = (".localhost", ".internal", ".local", ".lan", ".home.arpa")
_slots = threading.BoundedSemaphore(MAX_CONCURRENT)


# ---------- The URL check (static: the relay resolves no outside names) ----------

def _numeric_ip(host: str):
    """The address a browser would use for an all-numeric host (127.1, 0x7f.1,
    2130706433, ...), or None for a name. Raises ValueError when it is
    numeric but not a valid address."""
    labels = host.split(".")
    if all(label and (label.isdigit() or label.lower().startswith("0x")) for label in labels):
        try:
            return ipaddress.ip_address(socket.inet_aton(host))
        except OSError as e:
            raise ValueError(host) from e
    return None


def _ip_private(ip) -> bool:
    if ip.version == 6:
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif ip.packed[:12] == b"\0" * 12 or ip in ipaddress.ip_network("64:ff9b::/96"):
            ip = ipaddress.IPv4Address(ip.packed[12:])
    return (not ip.is_global) or ip.is_multicast


def url_refusal(url) -> str | None:
    """Why `url` is not forwarded, or None. Only plain http(s) URLs to a
    dotted public name or a public address pass. The broker checks again,
    with DNS, and the egress proxy checks the address it actually dials."""
    if not isinstance(url, str) or not url:
        return "is not a URL"
    if len(url) > MAX_URL_CHARS:
        return f"is longer than {MAX_URL_CHARS} characters"
    if any(c in url for c in "\\ \t\r\n") or any(ord(c) < 0x20 or ord(c) == 0x7F for c in url):
        return "is not a URL"
    try:
        parts = urllib.parse.urlsplit(url)
        host = parts.hostname or ""
        parts.port  # noqa: B018  (raises on a bad port)
    except ValueError:
        return "is not a URL"
    if parts.scheme.lower() not in ("http", "https"):
        return "is not an http or https URL"
    if "@" in parts.netloc:
        return "carries a user name or password"
    if not host or "%" in host:
        return "is not a URL"
    if not host.isascii():
        try:
            host = host.encode("idna").decode("ascii")
        except UnicodeError:
            return "is not a URL"
    host = host.lower().rstrip(".")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        try:
            ip = _numeric_ip(host)
        except ValueError:
            return "is not a URL"
    if ip is not None:
        return "points at a private or local address" if _ip_private(ip) else None
    if host == "localhost" or host.endswith(_BLOCKED_SUFFIXES) or "." not in host:
        # A name with no dot (krull-home, krull-kiwix, ...) is a container.
        return "points at a private or local address"
    return None


# ---------- The one call the relay makes ----------

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


# No proxy from the environment, no redirects: the broker's URL and nothing else.
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def broker_read(url: str) -> dict:
    """One broker /load for one URL, turned into the relay's own answer."""
    headers = {"Content-Type": "application/json"}
    if BROKER_API_KEY:
        headers["Authorization"] = f"Bearer {BROKER_API_KEY}"
    req = urllib.request.Request(
        f"{BROKER_URL}/load",
        data=json.dumps({"urls": [url]}).encode(),
        headers=headers,
        method="POST",
    )
    deadline = time.monotonic() + TIMEOUT_S
    try:
        with _opener.open(req, timeout=TIMEOUT_S) as res:
            raw = b""
            while len(raw) <= MAX_RESPONSE_BYTES:
                if time.monotonic() > deadline:
                    return {"status": "unavailable", "url": url, "reason": "took too long to read"}
                chunk = res.read(65536)
                if not chunk:
                    break
                raw += chunk
    except urllib.error.HTTPError as e:
        return {"status": "unavailable", "url": url, "reason": f"the page reader answered HTTP {e.code}"}
    except (urllib.error.URLError, OSError) as e:
        reason = getattr(e, "reason", e)
        if isinstance(reason, (TimeoutError, socket.timeout)):
            return {"status": "unavailable", "url": url, "reason": "took too long to read"}
        return {"status": "unavailable", "url": url, "reason": "the page reader is not running"}
    if len(raw) > MAX_RESPONSE_BYTES:
        return {"status": "unavailable", "url": url, "reason": "is too large to read"}
    try:
        docs = json.loads(raw)
        doc = docs[0]
        meta = doc.get("metadata") or {}
        text = doc.get("page_content") or ""
        if not isinstance(text, str) or not isinstance(meta, dict):
            raise TypeError
    except (ValueError, TypeError, IndexError, KeyError, AttributeError):
        return {"status": "unavailable", "url": url, "reason": "the page reader sent an answer that could not be read"}
    if meta.get("krull_fetch_status") != "ok":
        reason = meta.get("reason")
        return {
            "status": "unavailable",
            "url": url,
            "reason": reason[:300] if isinstance(reason, str) and reason else "could not be read",
        }
    title = meta.get("title")
    return {
        "status": "ok",
        "url": url,
        "title": title[:500] if isinstance(title, str) else "",
        "text": text[:MAX_TEXT_CHARS],
        "chars": len(text),
        "truncated": len(text) > MAX_TEXT_CHARS,
    }


# ---------- Who may ask ----------

def client_addresses() -> set:
    try:
        return {info[4][0] for info in socket.getaddrinfo(CLIENT_HOST, None, type=socket.SOCK_STREAM)}
    except OSError:
        return set()


def bind_address() -> str:
    """The local address on the route to CLIENT_HOST: on the compose stack,
    the relay's home-web address. Waits for CLIENT_HOST to resolve."""
    if BIND != "auto":
        return BIND
    waited = 0
    while True:
        for addr in sorted(client_addresses()):
            with socket.socket(socket.AF_INET6 if ":" in addr else socket.AF_INET, socket.SOCK_DGRAM) as s:
                try:
                    s.connect((addr, 9))
                    return s.getsockname()[0]
                except OSError:
                    continue
        if waited % 60 == 0:
            log.info("waiting for %s to resolve before listening", CLIENT_HOST)
        time.sleep(2)
        waited += 2


class Handler(BaseHTTPRequestHandler):
    server_version = "krull-web-relay"
    sys_version = ""
    protocol_version = "HTTP/1.0"

    def log_message(self, fmt, *args):  # quiet default access log
        pass

    def _send(self, status: int, body: dict):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _refuse_method(self):
        self._send(405, {"status": "refused", "reason": "only POST /read"})

    do_GET = do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = _refuse_method

    def do_POST(self):
        peer = self.client_address[0]
        if peer not in client_addresses():
            log.warning("refused a request from %s (not %s)", peer, CLIENT_HOST)
            return self._send(403, {"status": "refused", "reason": "not allowed"})
        if self.path != "/read":
            return self._send(404, {"status": "refused", "reason": "only POST /read"})
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self._send(411, {"status": "refused", "reason": "a Content-Length is required"})
        if length < 0 or length > MAX_BODY_BYTES:
            return self._send(413, {"status": "refused", "reason": f"the body is over {MAX_BODY_BYTES} bytes"})
        try:
            body = json.loads(self.rfile.read(length))
        except ValueError:
            return self._send(400, {"status": "refused", "reason": "the body is not JSON"})
        if not isinstance(body, dict) or set(body) != {"url"}:
            return self._send(400, {"status": "refused", "reason": 'the body must be {"url": "..."}'})
        url = body["url"]
        refused = url_refusal(url)
        if refused:
            log.info("refused %r: %s", str(url)[:200], refused)
            return self._send(400, {"status": "refused", "reason": f"the URL {refused}"})
        if not _slots.acquire(blocking=False):
            return self._send(429, {"status": "refused", "reason": "busy: another page is being read"})
        try:
            started = time.monotonic()
            out = broker_read(url)
        finally:
            _slots.release()
        log.info("read %s -> %s in %.1fs", url[:200], out["status"], time.monotonic() - started)
        self._send(200, out)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr):
        self.address_family = socket.AF_INET6 if ":" in addr[0] else socket.AF_INET
        super().__init__(addr, Handler)


def main():
    host = bind_address()
    server = Server((host, PORT))
    log.info("listening on %s:%d for %s, forwarding to %s/load", host, PORT, CLIENT_HOST, BROKER_URL)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
