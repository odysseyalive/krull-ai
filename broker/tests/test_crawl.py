"""The Library's e2e crawler: POST /crawl/page (app.handle_crawl_page) and the
scope rules of crawl_e2e.py. Offline: DNS and e2e-proof-mcp are stubs."""

import asyncio
import json
import os

import crawl_e2e
from test_load_guard import PUBLIC, _FakeRequest, app, urlguard


class _Mcp:
    def __init__(self, page=None):
        self.page, self.calls = page, []

    async def fetch_page(self, url, allow_solve=True, *, links=False, login_session=None):
        self.calls.append((url, links, login_session))
        return self.page


def _post(body, mcp):
    saved = (app._mcp, urlguard._resolve, dict(os.environ))
    app._mcp = lambda request: mcp
    urlguard._resolve = PUBLIC
    os.environ.pop("BROKER_API_KEY", None)
    try:
        resp = asyncio.run(app.handle_crawl_page(_FakeRequest(body)))
    finally:
        app._mcp, urlguard._resolve = saved[0], saved[1]
        os.environ.clear()
        os.environ.update(saved[2])
    return resp.status, json.loads(resp.body)


def test_crawl_page_returns_text_title_and_http_links():
    mcp = _Mcp({
        "fetch_status": "ok", "text": "hello", "citation": {"title": "T"},
        "solved": False, "solve_attempted": False,
        "links": ["https://example.com/b", "javascript:alert(1)", "mailto:x@example.com"],
    })
    code, out = _post({"url": "https://example.com/a"}, mcp)
    assert code == 200, out
    assert out == {"fetch_status": "ok", "title": "T", "text": "hello", "links": ["https://example.com/b"]}, out
    assert mcp.calls == [("https://example.com/a", True, None)]


def test_crawl_page_refuses_internal_urls_without_reading():
    mcp = _Mcp()
    for url in ("http://krull-webui:8080/", "http://169.254.169.254/latest", "http://127.0.0.1:8000/api"):
        code, out = _post({"url": url}, mcp)
        assert code == 200 and out["fetch_status"] == "refused", (url, out)
    assert mcp.calls == []


def test_crawl_page_only_takes_crawl_sessions():
    mcp = _Mcp({"fetch_status": "ok", "text": "x", "citation": {}, "solved": False, "solve_attempted": False, "links": []})
    for bad in ("nyt", "wall-example.com", "crawl-", "crawl-a/b", 5):
        code, _ = _post({"url": "https://example.com/", "session": bad}, mcp)
        assert code == 400, bad
    assert mcp.calls == []
    code, _ = _post({"url": "https://example.com/", "session": "crawl-docs"}, mcp)
    assert code == 200 and mcp.calls == [("https://example.com/", True, "crawl-docs")]


def test_scope_keeps_scheme_host_and_path_prefix():
    n, s = crawl_e2e.normalize, "https://example.com/docs/"
    assert n("HTTPS://Example.com/docs/a/?q=1#x") == "https://example.com/docs/a"
    for inside in ("https://example.com/docs/", "https://example.com/docs", "https://example.com/docs/a/b"):
        assert crawl_e2e.in_scope(n(inside), s), inside
    for outside in ("https://example.com/docsx", "http://example.com/docs/a", "https://example.com.evil/docs/a",
                    "https://example.com/", "https://other.com/docs/a"):
        assert not crawl_e2e.in_scope(n(outside), s), outside
    assert n("ftp://example.com/docs/a") is None


def test_page_paths_are_unique_and_plain():
    pages = [{"url": u} for u in ("https://e.com/d", "https://e.com/d/a b", "https://e.com/d/a_b", "https://e.com/d/x/..")]
    paths = crawl_e2e.page_paths(pages, "https://e.com/d/")
    assert len(set(paths.values())) == len(pages), paths
    for p in paths.values():
        assert p.startswith("p/") and ".." not in p.split("/"), p
