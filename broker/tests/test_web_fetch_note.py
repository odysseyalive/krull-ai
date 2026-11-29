"""The honest fetch note in functions/web_fetch.py's inlet.

Gate closed (no link in the message): the message is returned unchanged.
Gate opened: every pasted URL either has its content injected or is named in
a "[Web Fetch Unavailable]" note with the reason, so the model is never left
to answer about a link it did not see.

Offline: DNS is the fake from test_web_fetch_guard, and aiohttp is replaced in
sys.modules by a stub that answers from a table (or by None, which makes the
filter's `import aiohttp` fail). Both are restored after each test."""

import asyncio
import sys

from test_web_fetch_guard import _NXDOMAIN, _SLOW_DNS, _StubbedDNS, _load_web_fetch

_MISSING = object()


class _Resp:
    def __init__(self, status, text):
        self.status, self._text = status, text

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def text(self):
        return self._text


class _Session:
    """Answers /fetch?url=<url> from `table`: (status, text) or an exception."""

    def __init__(self, table, calls):
        self.table, self.calls = table, calls

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def get(self, endpoint, timeout=None):
        assert timeout is not None, "every fetch passes a timeout"
        self.calls.append(endpoint)
        for url, answer in self.table.items():
            if endpoint.endswith("url=" + _quoted(url) + "&max_chars=40000"):
                if isinstance(answer, BaseException):
                    raise answer
                return _Resp(*answer)
        raise AssertionError(f"unexpected fetch {endpoint}")


def _quoted(url):
    import urllib.parse

    return urllib.parse.quote(url, safe="")


def _stub_aiohttp(table, calls):
    import types

    return types.SimpleNamespace(
        ClientSession=lambda: _Session(table, calls),
        ClientTimeout=lambda total=None: ("timeout", total),
    )


def _inlet(text, aiohttp_module):
    """Run the filter's inlet on one user message with `aiohttp_module` in
    sys.modules (None makes the import fail). Returns the new content."""
    wf = _load_web_fetch()
    saved = sys.modules.get("aiohttp", _MISSING)
    sys.modules["aiohttp"] = aiohttp_module
    try:
        with _StubbedDNS():
            body = {"messages": [{"role": "user", "content": text}]}
            out = asyncio.run(wf.Filter().inlet(body))
    finally:
        if saved is _MISSING:
            sys.modules.pop("aiohttp", None)
        else:
            sys.modules["aiohttp"] = saved
    return out["messages"][-1]["content"]


def test_gate_closed_leaves_the_message_unchanged():
    calls = []
    text = "Please make this sentence friendlier."
    assert _inlet(text, _stub_aiohttp({}, calls)) == text
    assert calls == []


def test_all_refused_urls_get_an_honest_note_without_any_fetch():
    calls = []
    text = (
        "What is at http://169.254.169.254/latest/meta-data/ and "
        f"http://{_NXDOMAIN}/x and http://{_SLOW_DNS}/y?"
    )
    out = _inlet(text, _stub_aiohttp({}, calls))
    assert calls == [], "a refused URL is never sent to /fetch"
    assert out != text and out.endswith(text)
    assert "[Web Fetch Unavailable]" in out
    assert (
        "fetch refused: http://169.254.169.254/latest/meta-data/ — it points at a "
        "private, loopback or internal network address"
    ) in out
    for host in (_NXDOMAIN, _SLOW_DNS):
        assert f"fetch refused: http://{host}/" in out
    assert out.count("did not resolve to an address") == 2
    assert "do not guess or invent" in out
    assert "[Fetched Web Content]" not in out


def test_every_failed_fetch_is_named_with_its_reason():
    calls = []
    table = {
        "https://example.com/a": (502, "bad gateway"),
        "https://example.com/b": asyncio.TimeoutError(),
        "https://example.com/c": (200, "   "),
    }
    text = "Summarise https://example.com/a https://example.com/b https://example.com/c"
    out = _inlet(text, _stub_aiohttp(table, calls))
    assert len(calls) == 3
    assert out.endswith(text)
    assert "fetch unavailable: https://example.com/a — it could not be fetched (HTTP 502)" in out
    assert "fetch unavailable: https://example.com/b — it could not be fetched (timed out)" in out
    assert "fetch unavailable: https://example.com/c — it was fetched but had no readable content" in out
    assert "bad gateway" not in out, "a failed response body is never injected"


def test_mixed_turn_injects_content_and_names_the_rest():
    calls = []
    table = {"https://example.com/ok": (200, "# Page\nreal text")}
    text = "Compare https://example.com/ok with http://127.0.0.1:11434/api/tags"
    out = _inlet(text, _stub_aiohttp(table, calls))
    assert len(calls) == 1
    assert "[Fetched Web Content]" in out and "real text" in out
    assert "fetch refused: http://127.0.0.1:11434/api/tags — it points at a private" in out
    assert out.endswith(text)


def test_missing_fetch_client_or_unreachable_proxy_is_not_silent():
    text = "Read https://example.com/a"
    out = _inlet(text, None)
    assert "fetch unavailable: https://example.com/a — it could not be fetched" in out

    import types

    def broken_session():
        raise RuntimeError("cannot open a session")

    broken = types.SimpleNamespace(ClientSession=broken_session, ClientTimeout=lambda total=None: None)
    out = _inlet(text, broken)
    assert (
        "fetch unavailable: https://example.com/a — it could not be fetched "
        "(the fetch service could not be reached)"
    ) in out
    assert out.endswith(text)


def test_note_is_bounded_and_counts_the_rest():
    text = " ".join(f"http://10.0.0.{i}/" for i in range(200))
    out = _inlet(text, _stub_aiohttp({}, []))
    # max_urls (3) refused links are named, not 200; the rest are counted.
    assert out.count("fetch refused:") == 3
    assert "fetch skipped: 197 more link(s) in the message" in out
    assert len(out) - len(text) < 1000


def test_links_over_the_cap_are_counted_even_when_all_fetch():
    calls = []
    urls = [f"https://example.com/{i}" for i in range(5)]
    table = {u: (200, f"text {u}") for u in urls[:3]}
    text = "Read " + " ".join(urls)
    out = _inlet(text, _stub_aiohttp(table, calls))
    assert len(calls) == 3
    assert "fetch skipped: 2 more link(s) in the message" in out
    assert "fetch refused" not in out and "fetch unavailable" not in out


def test_proxy_failure_bodies_on_200_become_the_note_not_content():
    # The proxy's /fetch answers 200 even when it read nothing. These bodies
    # are the exact shapes proxy/sse_patch.py fetch_url returns.
    rejected = "https://example.com/rejected"
    failed = "https://example.com/slow"
    degraded = "https://example.com/degraded"
    table = {
        rejected: (200, f"# Fetch rejected\n\nRefused: host is or resolves to a non-public address. Got: {rejected}\n"),
        failed: (200, f"# Fetch failed\n\nURL: {failed}\n\nReason: timeout after 20s\n"),
        degraded: (200, f"# Fetched: {degraded}\n\n# Fetch degraded: HTTP 403\n\nURL: {degraded}\n\nreal page words"),
    }
    calls = []
    text = f"Read {rejected} {failed} {degraded}"
    out = _inlet(text, _stub_aiohttp(table, calls))
    assert len(calls) == 3
    assert (
        f"fetch refused: {rejected} — it was refused by the fetch proxy "
        "(host is or resolves to a non-public address)"
    ) in out
    assert f"fetch unavailable: {failed} — it could not be fetched (timeout after 20s)" in out
    content = out.split("[End Fetched Web Content]", 1)[0]
    assert "# Fetch rejected" not in content and "# Fetch failed" not in content
    assert f"--- {degraded} ---" in content and "real page words" in content
    assert out.endswith(text)


def test_proxy_bad_scheme_rejection_is_refused():
    url = "https://example.com/x"
    table = {url: (200, f"# Fetch rejected\n\nOnly http/https URLs are supported. Got: {url}\n")}
    out = _inlet(f"see {url}", _stub_aiohttp(table, []))
    assert "[Fetched Web Content]" not in out
    assert f"fetch refused: {url} — it was refused by the fetch proxy (Only http/https URLs are supported)" in out
