"""
Honest empty/blocked markers (C5) — the direct fix for the "I can't browse"
hallucination.

Mirrors Claude Code's isToolResultContentEmpty + injected-marker pattern
(utils/toolResultStorage.ts): a tool that produced nothing must not hand back a
silent empty result, because a weak model reads silence as "browsing is
impossible" and fabricates an apology. Instead the broker always returns at
least one synthetic result the RAG pipeline will inject, naming the real reason
so the model reports it honestly.

Every reason is a distinct state — never absent, never a synthesized answer.
The search-result shape is the external-engine contract: {link, title, snippet}.
"""

# Distinct, machine-set reasons. The value is the human-readable clause spliced
# into the snippet; the key is what the broker's control flow selects.
REASON_NO_RESULTS = "returned no results"
REASON_NO_CONTENT = "loaded but had no readable content"
REASON_RATE_LIMITED = "was rate-limited by the search backend"
# SearXNG itself failed. Search-side only: a page that could not be loaded
# says what happened to the page (the REASON_PAGE_* / fetcher reasons below).
REASON_ENGINE_ERROR = "failed because the search engine could not be reached"
REASON_TIMED_OUT = "timed out before any results came back"
REASON_CAPTCHA_UNSOLVED = "hit a CAPTCHA / bot wall that was not solved in time"
REASON_BLOCKED = "was blocked by the target site"
# fetchStatus 'blocked' while the broker's browser goes out through the egress
# proxy (krull-egress-proxy). A proxy refusal reaches web_fetch either as an
# HTTP 403 (plain http; extract.ts maps 403 to 'blocked') or as
# net::ERR_TUNNEL_CONNECTION_FAILED (https CONNECT refused; not in
# web-fetch.ts UNREACHABLE_NET_ERRORS, so 'blocked'). The status cannot tell
# that from a site's own refusal, so the marker names both.
REASON_BLOCKED_OR_EGRESS = (
    "was refused, either by the target site or by this stack's outbound network "
    "filter, which refuses private, loopback and internal addresses"
)
REASON_LOGIN_WALL = "requires a login the stack does not have"
REASON_PAYWALL = "is behind a paywall"
# web_fetch met a bot wall, opened a window on the host's screen for a person
# to clear it, and stopped waiting (../e2e-proof-mcp fetchStatus
# 'awaiting-human'). Not a refusal: the page is readable once someone clears it.
REASON_AWAITING_HUMAN = (
    "hit a bot check that is waiting for a person to clear it in a window on the "
    "host's screen; it was not cleared in time for this request, and it can be "
    "read on a later try once it is"
)
# Refused before any fetch (urlguard.py / handle_load). Document-only states.
REASON_PRIVATE_HOST = (
    "points at a private, loopback or internal network address the broker will not fetch"
)
REASON_BAD_URL = "is not a valid public http(s) URL"
# The host name could not be looked up (no such name, resolver error or
# timeout). Refused rather than left to the fetch: a lookup that fails at the
# guard can succeed at the fetcher and land inside.
REASON_UNRESOLVABLE = "did not resolve to an address (the name lookup failed or timed out)"
# Page-load outcomes, one per web_fetch fetchStatus (../e2e-proof-mcp
# src/extract.ts FetchStatus). Each names what happened to the page; the
# search engine had no part in it. Mapped from the status alone, never from
# page text or errorDetail, which a page can influence.
REASON_PAGE_UNREACHABLE = (
    "could not be reached (the host did not answer, or the network or DNS failed)"
)
REASON_PAGE_NOT_FOUND = "returned HTTP 404 Not Found (no page exists at that address)"
# fetchStatus 'error-page' is either an HTTP 4xx other than 404 or a page with
# next to no readable text; the status alone cannot tell which, so say both.
REASON_PAGE_ERROR = (
    "returned an error page instead of the content (an HTTP error status, or a page "
    "with next to no readable text)"
)
REASON_PAGE_PARKED = "is a parked domain with no real content"
# The broker's own page reader failed, not the site and not the search engine.
REASON_FETCHER_ERROR = (
    "failed inside the broker's page reader (a fault in the reader; the site refused nothing)"
)
REASON_FETCHER_UNAVAILABLE = (
    "could not be read because the broker's page reader is not running or stopped answering"
)
# A fetchStatus this broker does not know. Fixed wording: the raw status is
# logged, never spliced into the injected marker.
REASON_PAGE_UNREADABLE = "could not be read (the page reader gave an unrecognised result)"
REASON_OVER_LIMIT = (
    "was skipped because the request asked for more pages than the broker reads at once"
)


def unavailable_result(query: str, reason: str) -> dict:
    """One search result, in the {link,title,snippet} external-engine shape,
    telling the model the search did not complete and why."""
    return {
        "link": "",
        "title": "Web search unavailable",
        "snippet": (
            f'The web search for "{query}" {reason}. '
            "No live results were retrieved. Say so honestly to the user; "
            "do not claim you are unable to browse the web, and do not invent "
            "an answer as if you had searched."
        ),
    }


def unavailable_search(query: str, reason: str) -> list:
    """Search endpoint failure payload: a single-element result list. Never []."""
    return [unavailable_result(query, reason)]


def unavailable_document(url: str, reason: str) -> dict:
    """One document, in the external-loader shape {page_content, metadata},
    telling the model the page could not be read and why."""
    return {
        "page_content": (
            f"[The page at {url} could not be retrieved: it {reason}.] "
            "No content was loaded. Report this honestly; do not fabricate the "
            "page's contents."
        ),
        "metadata": {"source": url, "krull_fetch_status": "unavailable", "reason": reason},
    }


def skipped_documents(urls: list, limit: int) -> dict:
    """One document for the URLs a /load request asked for beyond the
    broker's per-request cap. Bounded: at most `limit` of them are listed by
    name, the rest are counted, so an oversized request cannot inflate the
    injected context."""
    shown = ", ".join(urls[:limit])
    more = len(urls) - limit
    if more > 0:
        shown += f" and {more} more"
    return {
        "page_content": (
            f"[{len(urls)} requested page(s) were not retrieved: {shown}. Each "
            f"{REASON_OVER_LIMIT} ({limit}).] No content was loaded for them. "
            "Report this honestly; do not fabricate their contents."
        ),
        "metadata": {
            "source": "",
            "krull_fetch_status": "unavailable",
            "reason": REASON_OVER_LIMIT,
            "skipped": len(urls),
        },
    }
