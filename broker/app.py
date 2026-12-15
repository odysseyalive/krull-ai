"""
krull-web-broker (C2) — the deterministic web-access broker for the browser/API
chat path (Open WebUI → Ollama gemma4:e2b). Distinct from the Claude Code /
LiteLLM / SSE-proxy path, which this never touches.

It implements the Open WebUI `external` web-search + web-loader HTTP contracts so
the weak local model gets robust, intent-routed web access WITHOUT ever emitting
a tool call, and without bypassing Open WebUI:

  POST /search  {query, count}   -> [{link, title, snippet}]   (external search)
  POST /load    {urls: [...]}    -> [{page_content, metadata}]  (external loader)
  GET  /health                   -> {status, searxng, mcp}

Pipeline for /search:
  1. classify intent on a separate deterministic pass (router.classify)
  2. discover via SearXNG in the intent's category (reliable, in-stack primary)
  3. EXHAUSTIVE additionally deepens: web_fetch the top results and swap thin
     snippets for real page text, clearing walls via the headed CAPTCHA handoff
  4. never return a silent empty list — attach an honest marker naming the reason

Every failure state is distinct and honest (markers.py); the model is never left
to infer "I can't browse" from silence.
"""

import hmac
import logging
import os
import re

from aiohttp import web

import markers
import router
import urlguard
import mcp_client
from mcp_client import E2EProofMcp, McpUnavailable
from searxng import SearxngError, search as searxng_search

logging.basicConfig(
    level=os.environ.get("BROKER_LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
log = logging.getLogger("broker")


def _cfg():
    return {
        "searxng_url": os.environ.get("SEARXNG_URL", "http://krull-searxng:8080"),
        # The e2e-proof-mcp server the broker runs as its stdio child
        # (mcp_client.py). Replaces the old HTTP URL setting: upstream is
        # stdio-only since 0c93b2b.
        "mcp_entry": os.environ.get("E2E_PROOF_MCP_ENTRY", mcp_client.DEFAULT_ENTRY),
        "default_count": int(os.environ.get("BROKER_RESULT_COUNT", "5")),
        "solve_enabled": os.environ.get("BROKER_SOLVE_ENABLED", "true").lower() == "true",
        "solve_timeout_ms": int(os.environ.get("BROKER_SOLVE_TIMEOUT_MS", "90000")),
        "exhaustive_fetch": int(os.environ.get("BROKER_EXHAUSTIVE_FETCH", "3")),
        "exhaustive_multiplier": int(os.environ.get("BROKER_EXHAUSTIVE_MULTIPLIER", "2")),
        "page_text_cap": int(os.environ.get("BROKER_PAGE_TEXT_CAP", "4000")),
        "api_key": os.environ.get("BROKER_API_KEY", ""),
        # Per-request cap on /load URLs. Each read is a full headless page
        # render (and possibly a 90s headed solve), done sequentially, so an
        # unbounded list holds the request open indefinitely. 10 covers a chat
        # turn's needs (the search side requests 5 by default); the URLs beyond
        # it are named in one honest REASON_OVER_LIMIT marker, never dropped
        # silently.
        "max_load_urls": int(os.environ.get("BROKER_MAX_LOAD_URLS", "10")),
    }


def _authorized(request: web.Request, cfg: dict) -> bool:
    """Bearer check is opt-in: enforced only when BROKER_API_KEY is set. Traffic
    is loopback within the docker network otherwise."""
    if not cfg["api_key"]:
        return True
    auth = request.headers.get("Authorization", "")
    # Constant-time compare so the key cannot be recovered byte-by-byte from
    # response timing. compare_digest needs bytes for non-ASCII input; a
    # header aiohttp could not decode carries surrogates, hence surrogateescape.
    return hmac.compare_digest(
        auth.encode("utf-8", "surrogateescape"),
        f"Bearer {cfg['api_key']}".encode("utf-8", "surrogateescape"),
    )


# The one stdio client, created in make_app() and kept on the Application.
MCP_KEY = web.AppKey("mcp", E2EProofMcp)


def _mcp(request) -> E2EProofMcp:
    """The app-level e2e-proof-mcp client for this request. Every call site
    goes through here with one positional argument (the tests replace it)."""
    return request.app[MCP_KEY]


async def _deepen(cfg: dict, results: list, request=None) -> list:
    """EXHAUSTIVE: replace the top results' thin SearXNG snippets with real
    fetched page text. Per-URL failures are non-fatal — the original snippet is
    kept, with an honest note when a page could not be read.

    Bulk enrichment never opens headed CAPTCHA-solve windows (allow_solve=False):
    a chat turn must not block on N sequential 90s human-solve prompts. Inline
    solving is reserved for explicit /load. A walled page here just keeps its
    snippet. Caveat: with BROKER_SOLVE_ENABLED=true the child is given the
    host display, and upstream web_fetch then opens its own window and waits
    up to 90s on a walled page whatever allow_solve says (mcp_client
    _DISPLAY_PASSTHROUGH); with solving off (the compose default) it cannot.

    `request` carries the app-level MCP client (`_mcp(request)`); handle_search
    always passes it."""
    mcp = _mcp(request)
    for r in results[: cfg["exhaustive_fetch"]]:
        url = r.get("link")
        if not url:
            continue
        refused = await urlguard.refusal(url)
        if refused:
            # A search engine returned a link into a private/internal address
            # (or an unreadable URL). Never fetch it; keep the snippet, say why.
            r["snippet"] = (
                f'{r.get("snippet", "")} [full page not read: it {refused}; snippet only]'
            ).strip()
            log.warning("deepen: refused %s (%s)", url, refused)
            continue
        try:
            page = await mcp.fetch_page(url, allow_solve=False)
        except McpUnavailable as e:
            log.warning("deepen: mcp unavailable for %s: %s", url, e)
            break  # host is down; stop trying, keep remaining snippets as-is
        status = page["fetch_status"]
        if status == "ok" and page["text"]:
            r["snippet"] = page["text"][: cfg["page_text_cap"]].strip()
            log.info("deepen: fetched full text for %s (solved=%s)", url, page["solved"])
        else:
            r["snippet"] = (
                f'{r.get("snippet", "")} '
                f"[full page could not be read: {status}; snippet only]"
            ).strip()
            log.info("deepen: %s not readable (status=%s)", url, status)
    return results


async def handle_search(request: web.Request) -> web.Response:
    cfg = _cfg()
    if not _authorized(request, cfg):
        return web.json_response({"error": "unauthorized"}, status=401)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    query = body.get("query")
    query = query.strip() if isinstance(query, str) else ""
    try:
        count = int(body.get("count") or cfg["default_count"])
    except (TypeError, ValueError):
        count = cfg["default_count"]
    if not query:
        return web.json_response([])

    intent = router.classify(query)
    category = router.searxng_category(intent)
    discover_count = count * cfg["exhaustive_multiplier"] if intent == router.EXHAUSTIVE else count
    log.info("search: intent=%s category=%s count=%s query=%r", intent, category, discover_count, query)

    try:
        results = await searxng_search(
            cfg["searxng_url"], query, discover_count, category=category, intent=intent
        )
    except SearxngError as e:
        reason = markers.REASON_RATE_LIMITED if "rate-limited" in str(e) else (
            markers.REASON_TIMED_OUT if "timeout" in str(e) else markers.REASON_ENGINE_ERROR
        )
        log.warning("search: searxng failed (%s) -> honest marker %r", e, reason)
        return web.json_response(markers.unavailable_search(query, reason))

    if not results:
        log.info("search: zero results -> honest no-results marker")
        return web.json_response(markers.unavailable_search(query, markers.REASON_NO_RESULTS))

    if intent == router.EXHAUSTIVE:
        results = await _deepen(cfg, results, request)

    return web.json_response(results[:count])


async def handle_load(request: web.Request) -> web.Response:
    cfg = _cfg()
    if not _authorized(request, cfg):
        return web.json_response({"error": "unauthorized"}, status=401)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    urls = body.get("urls") or []
    if not isinstance(urls, list):
        # A bare string is one URL; anything else becomes one entry that the
        # guard below answers with an honest bad-URL marker.
        urls = [urls]
    cap = cfg["max_load_urls"]
    log.info("load: %d url(s) (cap %d)", len(urls), cap)

    mcp = _mcp(request)
    docs = []
    host_down = False
    overflow = urls[cap:]
    urls = urls[:cap]
    for url in urls:
        refused = await urlguard.refusal(url)
        if refused:
            # SSRF denial (CWE-918): private/loopback/link-local/internal or
            # malformed URLs never reach e2e-proof-mcp.
            log.warning("load: refused %r (%s)", _shown(url), refused)
            docs.append(markers.unavailable_document(_shown(url), refused))
            continue
        if host_down:
            # The stdio child could not be started or was lost (and restarted
            # once); don't retry it per remaining URL — one honest marker
            # each, no wasted attempts. The page reader is down, not SearXNG.
            docs.append(markers.unavailable_document(url, markers.REASON_FETCHER_UNAVAILABLE))
            continue
        try:
            page = await mcp.fetch_page(url)
        except McpUnavailable as e:
            log.warning("load: mcp unavailable for %s: %s (short-circuiting remaining)", url, e)
            host_down = True
            docs.append(markers.unavailable_document(url, markers.REASON_FETCHER_UNAVAILABLE))
            continue
        status = page["fetch_status"]
        if status == "ok" and page["text"]:
            docs.append(
                {
                    "page_content": page["text"],
                    "metadata": {
                        "source": url,
                        "title": (page["citation"] or {}).get("title", ""),
                        "krull_fetch_status": "ok",
                    },
                }
            )
        else:
            reason = _load_reason(status, page.get("solve_attempted", False))
            log.info("load: %s not readable (status=%s) -> honest doc marker", url, status)
            docs.append(markers.unavailable_document(url, reason))
    if overflow:
        # One honest marker for the whole overflow, not one per URL: a 1 MiB
        # body of junk entries must not turn into a 100 MB marker response.
        # Appended last so docs[i] still answers urls[i] for every read URL.
        docs.append(markers.skipped_documents([_shown(u) for u in overflow], cap))
    return web.json_response(docs)


def _shown(url) -> str:
    """A request-supplied entry as it may appear in a marker: always a str,
    and bounded so a junk entry cannot bloat the injected context."""
    return (url if isinstance(url, str) else repr(url))[:300]


def _load_reason(status: str, solve_attempted: bool = False) -> str:
    reason = _page_reason(status, solve_attempted)
    # Behind the egress proxy a 'blocked' may be the proxy refusing the
    # connection, which the status alone cannot tell from the site.
    if reason == markers.REASON_BLOCKED and urlguard.egress_proxy_configured():
        return markers.REASON_BLOCKED_OR_EGRESS
    return reason


def _page_reason(status: str, solve_attempted: bool) -> str:
    # A wall that survived a real headed solve attempt is honestly "CAPTCHA not
    # solved in time", distinct from one that was never offered a solve.
    if solve_attempted and status in ("blocked", "consent-wall"):
        return markers.REASON_CAPTCHA_UNSOLVED
    return {
        "ok": markers.REASON_NO_CONTENT,  # fetched fine, but no readable text
        "login-wall": markers.REASON_LOGIN_WALL,
        "paywall": markers.REASON_PAYWALL,
        "blocked": markers.REASON_BLOCKED,
        "consent-wall": markers.REASON_BLOCKED,
        # web_fetch opened a window on the host's screen for a person to clear
        # the wall and stopped waiting; the page is readable once they do.
        "awaiting-human": markers.REASON_AWAITING_HUMAN,
        # The page load failed; the search engine had no part in it.
        "unreachable": markers.REASON_PAGE_UNREACHABLE,
        "404": markers.REASON_PAGE_NOT_FOUND,
        "error-page": markers.REASON_PAGE_ERROR,
        "parked": markers.REASON_PAGE_PARKED,
        "internal-error": markers.REASON_FETCHER_ERROR,
    }.get(status, markers.REASON_PAGE_UNREADABLE)


# Login sessions a crawl may read through. Only names made for crawling, so
# the user's other saved sessions are never reachable from this endpoint.
_CRAWL_SESSION = re.compile(r"^crawl-[A-Za-z0-9_-]{1,60}$")
# A docs page can carry a long nav; the crawler needs no more than this.
_CRAWL_MAX_LINKS = 500


async def handle_crawl_page(request: web.Request) -> web.Response:
    """One page for the Library's e2e crawler (broker/crawl_e2e.py, run by
    krull-home's lib/crawler.ts in a one-shot container on this network):
    the page's readable text, title and same-origin links, read through
    e2e-proof-mcp. Same URL guard as /load. A solvable wall opens the headed
    solve window when solving is enabled. Body {url, session?}; answers
    {fetch_status, reason?, title, text, links}. The crawler keeps to its
    scope; this endpoint only reads the one URL it is given."""
    cfg = _cfg()
    if not _authorized(request, cfg):
        return web.json_response({"error": "unauthorized"}, status=401)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    url = body.get("url")
    session = body.get("session") or None
    if session is not None and (not isinstance(session, str) or not _CRAWL_SESSION.match(session)):
        return web.json_response({"error": "session must be named crawl-<letters, digits, _ ->"}, status=400)
    refused = await urlguard.refusal(url)
    if refused:
        log.warning("crawl: refused %r (%s)", _shown(url), refused)
        return web.json_response({"fetch_status": "refused", "reason": refused, "title": "", "text": "", "links": []})
    try:
        page = await _mcp(request).fetch_page(url, links=True, login_session=session)
    except McpUnavailable as e:
        log.warning("crawl: mcp unavailable for %s: %s", url, e)
        return web.json_response({"error": f"page reader unavailable: {e}"[:300]}, status=503)
    status = page["fetch_status"]
    links = [u for u in page.get("links", []) if u.startswith(("http://", "https://"))][:_CRAWL_MAX_LINKS]
    out = {
        "fetch_status": status,
        "title": (page["citation"] or {}).get("title", "") or "",
        "text": page["text"] or "",
        "links": links,
    }
    if status != "ok":
        out["reason"] = _load_reason(status, page.get("solve_attempted", False))
    log.info("crawl: %s -> %s (%d chars, %d links)", url, status, len(out["text"]), len(links))
    return web.json_response(out)


async def handle_health(request: web.Request) -> web.Response:
    cfg = _cfg()
    mcp_status = await _mcp(request).probe()
    return web.json_response(
        {
            "status": "ok",
            "searxng_url": cfg["searxng_url"],
            "mcp": mcp_status,
            "solve_enabled": cfg["solve_enabled"],
        }
    )


async def _mcp_lifecycle(app: web.Application):
    """Spawn the stdio child at startup (never raises, never waits for it) and
    stop it, waiting for it to exit, at shutdown."""
    client = app[MCP_KEY]
    await client.start()
    yield
    await client.close()


def make_app() -> web.Application:
    cfg = _cfg()
    app = web.Application()
    app[MCP_KEY] = E2EProofMcp(
        cfg["mcp_entry"],
        solve_enabled=cfg["solve_enabled"],
        solve_timeout_ms=cfg["solve_timeout_ms"],
    )
    app.cleanup_ctx.append(_mcp_lifecycle)
    app.router.add_post("/search", handle_search)
    app.router.add_post("/load", handle_load)
    app.router.add_post("/crawl/page", handle_crawl_page)
    app.router.add_get("/health", handle_health)
    return app


if __name__ == "__main__":
    port = int(os.environ.get("BROKER_PORT", "8130"))
    log.info("krull-web-broker starting on :%d", port)
    web.run_app(make_app(), host="0.0.0.0", port=port, access_log=None)
