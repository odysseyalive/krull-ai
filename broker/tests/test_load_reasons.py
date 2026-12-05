"""/load names what actually happened to a page that could not be read. An
unreachable host, a 404, an error page, a parked domain, a fault in the page
reader and a page reader that is down each get their own reason; none of them
says the search engine could not be reached. That wording stays for a real
SearXNG failure on /search. Offline: DNS, e2e-proof-mcp and SearXNG are
replaced by stubs, so nothing leaves the host."""

import asyncio
import json
import os

from test_load_guard import PUBLIC, _FakeRequest, app, markers, urlguard
from mcp_client import McpUnavailable
from searxng import SearxngError

# Every web_fetch fetchStatus (../e2e-proof-mcp src/extract.ts FetchStatus)
# that is not a readable page, with the reason /load must report for it.
EXPECTED = {
    "unreachable": markers.REASON_PAGE_UNREACHABLE,
    "404": markers.REASON_PAGE_NOT_FOUND,
    "error-page": markers.REASON_PAGE_ERROR,
    "parked": markers.REASON_PAGE_PARKED,
    "internal-error": markers.REASON_FETCHER_ERROR,
    "paywall": markers.REASON_PAYWALL,
    "login-wall": markers.REASON_LOGIN_WALL,
    "blocked": markers.REASON_BLOCKED,
    "consent-wall": markers.REASON_BLOCKED,
    "awaiting-human": markers.REASON_AWAITING_HUMAN,
    "ok": markers.REASON_NO_CONTENT,  # status ok, but no readable text
}


class _StatusMcp:
    """Answers every fetch with one fixed fetchStatus and no text, or raises."""

    def __init__(self, status=None, raises=None):
        self.status, self.raises, self.fetched = status, raises, []

    async def fetch_page(self, url, allow_solve=True):
        self.fetched.append(url)
        if self.raises:
            raise self.raises
        return {
            "fetch_status": self.status,
            "text": "",
            "citation": {},
            "solved": False,
            "solve_attempted": False,
        }


def _load(urls, mcp):
    saved = (app._mcp, urlguard._resolve, dict(os.environ))
    app._mcp = lambda request: mcp
    urlguard._resolve = PUBLIC
    os.environ.pop("BROKER_API_KEY", None)
    try:
        resp = asyncio.run(app.handle_load(_FakeRequest({"urls": urls})))
    finally:
        app._mcp, urlguard._resolve = saved[0], saved[1]
        os.environ.clear()
        os.environ.update(saved[2])
    return resp.status, json.loads(resp.body)


def _assert_not_search_engine(doc):
    assert doc["metadata"]["krull_fetch_status"] == "unavailable", doc
    assert doc["metadata"]["reason"] != markers.REASON_ENGINE_ERROR, doc
    assert "search engine" not in doc["page_content"], doc["page_content"]
    assert "do not fabricate" in doc["page_content"].lower()


def test_each_failed_page_status_reports_what_happened():
    url = "https://example.com/a"
    for status, reason in EXPECTED.items():
        code, docs = _load([url], _StatusMcp(status))
        assert code == 200 and len(docs) == 1, (status, docs)
        assert docs[0]["metadata"]["reason"] == reason, (status, docs[0])
        assert reason in docs[0]["page_content"], (status, docs[0])
        _assert_not_search_engine(docs[0])


def test_failed_page_reasons_are_distinct():
    # unreachable host, HTTP 404, error page, parked domain and the two
    # page-reader faults must not collapse into one another or into the
    # search-engine wording.
    page = [
        markers.REASON_PAGE_UNREACHABLE,
        markers.REASON_PAGE_NOT_FOUND,
        markers.REASON_PAGE_ERROR,
        markers.REASON_PAGE_PARKED,
        markers.REASON_FETCHER_ERROR,
        markers.REASON_FETCHER_UNAVAILABLE,
        markers.REASON_PAGE_UNREADABLE,
    ]
    assert len(set(page + [markers.REASON_ENGINE_ERROR])) == len(page) + 1
    assert "404" in markers.REASON_PAGE_NOT_FOUND
    assert "HTTP error status" in markers.REASON_PAGE_ERROR
    assert "could not be reached" in markers.REASON_PAGE_UNREACHABLE


def test_unknown_status_gets_a_fixed_reason_not_the_raw_status():
    raw = "brand-new-status <script>"
    code, docs = _load(["https://example.com/a"], _StatusMcp(raw))
    assert code == 200 and docs[0]["metadata"]["reason"] == markers.REASON_PAGE_UNREADABLE
    assert raw not in docs[0]["page_content"]
    _assert_not_search_engine(docs[0])


def test_page_reader_down_is_not_a_search_engine_failure():
    mcp = _StatusMcp(raises=McpUnavailable("child lost"))
    urls = ["https://example.com/a", "https://example.com/b"]
    code, docs = _load(urls, mcp)
    assert code == 200 and len(docs) == 2
    # Tried once, then every remaining URL short-circuits with the same reason.
    assert mcp.fetched == urls[:1]
    for doc, url in zip(docs, urls):
        assert doc["metadata"]["source"] == url
        assert doc["metadata"]["reason"] == markers.REASON_FETCHER_UNAVAILABLE
        _assert_not_search_engine(doc)


def test_searxng_failure_keeps_the_search_engine_wording():
    async def failing_searxng(*a, **k):
        raise SearxngError("connection refused")

    saved = (app.searxng_search, dict(os.environ))
    app.searxng_search = failing_searxng
    os.environ.pop("BROKER_API_KEY", None)
    try:
        resp = asyncio.run(app.handle_search(_FakeRequest({"query": "hawaii volcanoes"})))
    finally:
        app.searxng_search = saved[0]
        os.environ.clear()
        os.environ.update(saved[1])
    payload = json.loads(resp.body)
    assert resp.status == 200 and len(payload) == 1
    assert markers.REASON_ENGINE_ERROR in payload[0]["snippet"]
    assert "search engine could not be reached" in payload[0]["snippet"]
