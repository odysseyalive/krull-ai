"""Parity tests for the URL guard inside functions/web_fetch.py.

Open WebUI loads each function as one standalone file, so the filter cannot
import broker/urlguard.py and carries its own copy of the canonicalisation.
These tests feed one table of URLs through both guards and require the same
verdict on every row: refused by urlguard.refusal means `_extract_urls` drops
it, and allowed means it is kept. A refused row must also carry the same
reason in both (private host, bad URL, or a name that did not resolve). The
table covers more than the SSRF table
(.claude/workforce/grounding/chat-pipeline-engineer/ssrf-table.py) on purpose,
so the filter cannot pass by matching only that table's rows.

Offline: urlguard gets a fake resolver, and the filter resolves through
socket.getaddrinfo, which is replaced for the duration of each test and
restored afterwards (run.py runs every test module in one process)."""

import asyncio
import importlib.util
import os
import socket
import sys
import types

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import markers  # noqa: E402
import urlguard  # noqa: E402

_ROOT = os.path.join(os.path.dirname(__file__), "..", "..")

# The broker image has no pydantic (functions/ run inside Open WebUI, which
# does). _extract_urls does not touch it, so a placeholder lets the module load
# here; a real install is used untouched when present.
try:
    import pydantic  # noqa: F401
except ImportError:
    _pyd = types.ModuleType("pydantic")
    _pyd.BaseModel = object
    _pyd.Field = lambda default=None, **_k: default
    sys.modules["pydantic"] = _pyd


def _load_web_fetch():
    spec = importlib.util.spec_from_file_location(
        "web_fetch_under_test", os.path.join(_ROOT, "functions", "web_fetch.py")
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# Fake DNS shared by both guards. A name not listed resolves to a public
# address; NXDOMAIN does not resolve at all, and SLOW_DNS times out. Both are
# refused: a lookup that fails at the guard can succeed at the fetcher.
_PUBLIC_V4 = "93.184.216.34"
_DNS = {
    "inside.nip.io": ["127.0.0.1"],
    "inside6.example.org": ["::1"],
    "mixed.example.org": [_PUBLIC_V4, "10.0.0.7"],
    "scoped.example.org": ["fe80::1%eth0"],
    "garbled.example.org": ["not-an-address"],  # unreadable: refused, never raised
}
_NXDOMAIN = "nxdomain.example.org"
_SLOW_DNS = "slow-dns.example.org"


async def _urlguard_resolve(host):
    if host == _NXDOMAIN:
        raise OSError(f"no such host {host}")
    if host == _SLOW_DNS:
        raise asyncio.TimeoutError()
    return _DNS.get(host, [_PUBLIC_V4])


def _fake_getaddrinfo(host, port, *args, **kwargs):
    if host == _NXDOMAIN:
        raise socket.gaierror(socket.EAI_NONAME, "Name or service not known")
    if host == _SLOW_DNS:
        raise asyncio.TimeoutError()
    out = []
    for addr in _DNS.get(host, [_PUBLIC_V4]):
        if ":" in addr:
            out.append((socket.AF_INET6, socket.SOCK_STREAM, 6, "", (addr, 0, 0, 0)))
        else:
            out.append((socket.AF_INET, socket.SOCK_STREAM, 6, "", (addr, 0)))
    return out


class _StubbedDNS:
    def __enter__(self):
        self._saved = socket.getaddrinfo
        socket.getaddrinfo = _fake_getaddrinfo
        return self

    def __exit__(self, *exc):
        socket.getaddrinfo = self._saved
        return False


HOSTILE = [
    # The SSRF table's nine rows.
    "http://169.254.169.254/latest/meta-data/",
    "http://host.docker.internal:11434/",
    "http://0x7f.0.0.1/",
    "http://[::ffff:127.0.0.1]/",
    "http://0.0.0.0/",
    "http://krull-ollama.local/",
    "http://krull-ollama/",
    "http://example.com\\@127.0.0.1/",
    "http://inside.nip.io/",
    # Held-out forms the SSRF table does not list.
    "http://127.1/",
    "http://2130706433/",
    "http://0177.0.0.1/",
    "http://0x7f000001/",
    "http://127.0.0.1:11434/api/tags",
    "http://localhost:8080/",
    "http://localhost./",
    "http://LOCALHOST/",
    "http://foo.localhost/",
    "http://metadata.google.internal/",
    "http://printer.local/",
    "http://10.0.0.5/",
    "http://172.16.0.1/",
    "http://192.168.1.1/admin",
    "http://100.64.0.1/",
    "http://224.0.0.1/",
    "http://[::1]/",
    "http://[::1]:8765/mcp",
    "http://[::]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[::127.0.0.1]/",
    "http://[::a9fe:a9fe]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[64:ff9b::10.0.0.5]/",
    "http://127.0.0.%31/",
    "http://１２７.０.０.１/",
    "http://256.256.256.256/",
    "http://inside6.example.org/",
    "http://mixed.example.org/",
    "http://scoped.example.org/",
    "http://garbled.example.org/",
    "http://krull-webui:8080/",
    "http://" + _NXDOMAIN + "/",  # lookup fails (OSError)
    "http://" + _SLOW_DNS + "/",  # lookup times out (asyncio.TimeoutError)
]

BENIGN = [
    "https://example.com/page",
    "https://en.wikipedia.org/wiki/Server-side_request_forgery?x=1#History",
    "http://93.184.216.34/",
    "http://1572395042/",  # integer spelling of the public 93.184.216.34
    "http://[2606:2800:220:1::1]/",
    "http://[2606:2800:220:1::1]",  # bracketed literal with no path
]


def _urlguard_reason(url):
    return asyncio.run(urlguard.refusal(url, resolve=_urlguard_resolve))


def _urlguard_refuses(url):
    return _urlguard_reason(url) is not None


def test_web_fetch_guard_agrees_with_urlguard():
    wf = _load_web_fetch()
    # The filter cannot import markers, so it carries its own reason clauses;
    # each maps to exactly one broker reason.
    same_state = {
        wf._REFUSED_BAD_URL: markers.REASON_BAD_URL,
        wf._REFUSED_PRIVATE: markers.REASON_PRIVATE_HOST,
        wf._REFUSED_UNRESOLVABLE: markers.REASON_UNRESOLVABLE,
        None: None,
    }
    disagree = []
    with _StubbedDNS():
        for url in HOSTILE + BENIGN:
            kept, refused, _ = wf._scan_urls(url, 10)
            filter_reason = refused[0][1] if refused else None
            if bool(kept) == bool(refused):
                disagree.append(f"{url!r}: filter neither kept nor refused it once")
            elif same_state[filter_reason] != _urlguard_reason(url):
                disagree.append(
                    f"{url!r}: filter {filter_reason!r}, urlguard {_urlguard_reason(url)!r}"
                )
    assert not disagree, "guards disagree:\n  " + "\n  ".join(disagree)


def test_failed_lookup_is_refused_in_both_guards():
    # The resolver raising (OSError, asyncio.TimeoutError) refuses the URL in
    # urlguard and drops it in the filter, each naming the lookup as the reason.
    wf = _load_web_fetch()
    with _StubbedDNS():
        for host in (_NXDOMAIN, _SLOW_DNS):
            url = f"http://{host}/page"
            assert _urlguard_reason(url) == markers.REASON_UNRESOLVABLE, url
            assert wf._scan_urls(url, 10) == ([], [(url, wf._REFUSED_UNRESOLVABLE)], 0), url


def test_web_fetch_guard_refuses_hostile_and_keeps_benign():
    # Absolute expectations, so a change that broke both guards the same way
    # would still fail here.
    wf = _load_web_fetch()
    with _StubbedDNS():
        leaked = [u for u in HOSTILE if wf._extract_urls(u, 10)]
        dropped = [u for u in BENIGN if wf._extract_urls(u, 10) != [u]]
    assert not leaked, f"hostile URLs kept: {leaked}"
    assert not dropped, f"benign URLs dropped: {dropped}"


def test_web_fetch_extracts_public_urls_from_chat_text():
    wf = _load_web_fetch()
    text = (
        "Compare http://169.254.169.254/latest/meta-data/ with "
        "https://example.com/page, and (see https://example.org/a.) also "
        "https://example.com/page again."
    )
    with _StubbedDNS():
        assert wf._extract_urls(text, 10) == ["https://example.com/page", "https://example.org/a"]
        assert wf._extract_urls(text, 1) == ["https://example.com/page"]
        assert wf._extract_urls("", 3) == []
        assert wf._extract_urls(None, 3) == []


def test_unreadable_resolved_address_is_refused_not_raised():
    # A resolver answer that is not an IP address: urlguard must refuse it
    # (it never raises), exactly as the filter does.
    wf = _load_web_fetch()
    url = "http://garbled.example.org/page"
    with _StubbedDNS():
        assert _urlguard_reason(url) == markers.REASON_PRIVATE_HOST
        assert wf._scan_urls(url, 10) == ([], [(url, wf._REFUSED_PRIVATE)], 0)
