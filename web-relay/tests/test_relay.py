"""The relay in-process, against a fake broker on loopback: one page read
works and is capped, private and container URLs never reach the broker, any
other path, method or body shape is refused, a peer that is not the client
host gets 403, and the broker's redirects are not followed."""

import json
import os
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# The tests' client is this process, on loopback.
os.environ["RELAY_CLIENT_HOST"] = "127.0.0.1"
os.environ["RELAY_MAX_TEXT_CHARS"] = "50"
os.environ["RELAY_MAX_RESPONSE_BYTES"] = "4000"

import relay  # noqa: E402

CALLS = []


class FakeBroker(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        CALLS.append((self.path, body))
        url = body["urls"][0]
        if "redirect" in url:
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:1/secret")
            self.end_headers()
            return
        if "huge" in url:
            docs = [{"page_content": "x" * 10000, "metadata": {"source": url, "title": "Huge", "krull_fetch_status": "ok"}}]
        elif "wall" in url:
            docs = [{"page_content": "[could not]", "metadata": {"source": url, "krull_fetch_status": "unavailable", "reason": "is behind a login wall"}}]
        else:
            docs = [{"page_content": "Readable text of the page. " * 3, "metadata": {"source": url, "title": "A page", "krull_fetch_status": "ok"}}]
        data = json.dumps(docs).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def _serve(handler_cls):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


_broker = _serve(FakeBroker)
relay.BROKER_URL = f"http://127.0.0.1:{_broker.server_address[1]}"
_relay = relay.Server(("127.0.0.1", 0))
threading.Thread(target=_relay.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{_relay.server_address[1]}"


def _call(path="/read", body=None, method="POST", raw=None):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(BASE + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            return res.status, json.loads(res.read() or b"null")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"null")


def test_reads_a_page_with_citation_and_cap():
    CALLS.clear()
    status, out = _call(body={"url": "https://example.org/article"})
    assert status == 200, (status, out)
    assert out["status"] == "ok" and out["title"] == "A page" and out["url"] == "https://example.org/article"
    assert len(out["text"]) == 50 and out["truncated"] is True and out["chars"] == 81
    assert CALLS == [("/load", {"urls": ["https://example.org/article"]})]


def test_unreadable_page_is_unavailable_with_reason():
    status, out = _call(body={"url": "https://example.org/wall"})
    assert status == 200 and out == {"status": "unavailable", "url": "https://example.org/wall", "reason": "is behind a login wall"}


def test_oversized_broker_answer_is_refused():
    status, out = _call(body={"url": "https://example.org/huge"})
    assert status == 200 and out["status"] == "unavailable" and "too large" in out["reason"]


def test_broker_redirect_not_followed():
    status, out = _call(body={"url": "https://example.org/redirect"})
    assert status == 200 and out["status"] == "unavailable" and "HTTP 302" in out["reason"]


def test_private_and_container_urls_never_reach_broker():
    CALLS.clear()
    for url in [
        "http://krull-home:8000/api/grow",
        "http://krull-home.:8000/",
        "http://127.0.0.1/",
        "http://127.1/",
        "http://2130706433/",
        "http://0x7f.0.0.1/",
        "http://10.0.0.5/",
        "http://172.17.0.1/",
        "http://192.168.1.1/",
        "http://169.254.169.254/latest/meta-data/",
        "http://100.64.0.1/",
        "http://[::1]/",
        "http://[::ffff:10.0.0.1]/",
        "http://[fd00::1]/",
        "http://0.0.0.0/",
        "http://localhost/",
        "http://host.docker.internal/",
        "http://printer.local/",
        "http://user:pw@example.org/",
        "http://example.org@10.0.0.1/",
        "file:///etc/passwd",
        "ftp://example.org/",
        "gopher://example.org/",
        "javascript:alert(1)",
        "http://exa mple.org/",
        "http:\\\\example.org\\",
        "https://example.org/" + "a" * 3000,
        "",
        42,
    ]:
        status, out = _call(body={"url": url})
        assert status == 400 and out["status"] == "refused", (url, status, out)
    assert CALLS == [], CALLS


def test_public_literal_and_idn_pass_the_check():
    assert relay.url_refusal("http://93.184.215.14/") is None
    assert relay.url_refusal("https://bücher.example/") is None
    assert relay.url_refusal("https://en.wikipedia.org/wiki/Autopoiesis") is None


def test_other_paths_methods_and_bodies_refused():
    CALLS.clear()
    assert _call(path="/load", body={"urls": ["https://example.org/"]})[0] == 404
    assert _call(path="/crawl/page", body={"url": "https://example.org/"})[0] == 404
    assert _call(path="/read/../load", body={"url": "https://example.org/"})[0] == 404
    assert _call(path="/read", method="GET")[0] == 405
    assert _call(path="/health", method="GET")[0] == 405
    assert _call(body={"url": "https://example.org/", "session": "crawl-x"})[0] == 400
    assert _call(body=["https://example.org/"])[0] == 400
    assert _call(raw=b"not json")[0] == 400
    assert _call(raw=json.dumps({"url": "https://example.org/" + "a" * 2000}).encode() + b" " * 3000)[0] == 413
    assert CALLS == [], CALLS


def test_peer_that_is_not_the_client_is_refused():
    CALLS.clear()
    saved = relay.CLIENT_HOST
    relay.CLIENT_HOST = "192.0.2.1"  # TEST-NET: never this process
    try:
        status, out = _call(body={"url": "https://example.org/article"})
    finally:
        relay.CLIENT_HOST = saved
    assert status == 403 and out["status"] == "refused"
    assert CALLS == []


def test_broker_down_is_unavailable():
    saved = relay.BROKER_URL
    relay.BROKER_URL = "http://127.0.0.1:1"
    try:
        status, out = _call(body={"url": "https://example.org/article"})
    finally:
        relay.BROKER_URL = saved
    assert status == 200 and out["status"] == "unavailable" and "not running" in out["reason"]


def test_ignores_proxy_env():
    os.environ["HTTP_PROXY"] = "http://127.0.0.1:1"
    try:
        status, out = _call(body={"url": "https://example.org/article"})
    finally:
        os.environ.pop("HTTP_PROXY")
    assert status == 200 and out["status"] == "ok"
