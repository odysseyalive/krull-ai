"""
MCP client to e2e-proof-mcp (C1/C4), run as ONE long-lived stdio child.

e2e-proof-mcp is stdio-only (upstream 0c93b2b removed its HTTP transport), so
the broker image carries it and this module spawns
`node <E2E_PROOF_MCP_ENTRY>` (default /opt/e2e-proof-mcp/dist/index.js) and
keeps a single ClientSession for the life of the broker. No MCP endpoint exists
on any network. Two operations are exposed:

  fetch_page(url)  -> read a page's readable text, optionally clearing a
                      CAPTCHA / consent / bot wall via session_solve_challenge
                      (a headed window on the host screen) and retrying once.
  probe()          -> confirm the child answers and web_fetch is exposed.

Lifecycle. `stdio_client` and `ClientSession` are anyio context managers, so
they must be entered and exited in the same task: opening them in one aiohttp
request task and closing them in another raises a cancel-scope error. Each
child therefore lives in a dedicated OWNER task (`_Child`, `_own`) that spawns
it, initializes the session and then waits for a stop signal. Request tasks
only send requests over that session (the SDK's session is safe to share).

Failure. A request that loses its child (the child exited, its pipe broke, or
it stopped answering within the call budget) restarts it ONCE under an
asyncio.Lock: only the caller holding the child that is still current tears it
down, so N concurrent failures cause one restart, not N. The teardown waits
for the old child to exit (closing stdin makes the server shut down; see
../e2e-proof-mcp/src/lifetime.ts watchOwner, stdin 'end'/'close'; the SDK
allows it 2s before SIGTERM then SIGKILL of the process group), and only then
does the caller answer McpUnavailable, which app.py turns into an honest
marker. The next request spawns a fresh child.

Timeouts. stdio has no transport timeout of its own, so every wait here is
bounded: spawn + initialize (start_timeout), each tool call (call_timeout,
longer than upstream's 90s bot-wall wait so an `awaiting-human` answer can
arrive), and probe() as a whole (probe_timeout, 5s), which never restarts a
child (a slow health check must not kill a fetch in flight).
"""

import asyncio
import hashlib
import json
import logging
import os

from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

log = logging.getLogger("broker.mcp")

DEFAULT_ENTRY = "/opt/e2e-proof-mcp/dist/index.js"

# web_fetch statuses a headed session_solve_challenge can plausibly clear. A
# paywall or login-wall cannot be solved by clicking through a challenge, and
# 404 / parked have nothing to clear — those get an honest marker instead.
# `awaiting-human` is deliberately NOT here: it means web_fetch itself already
# opened a window on the host's screen and waited (../e2e-proof-mcp
# src/tools/web-fetch.ts WALL_WAIT_MS); opening a second one would only wait
# again. app._load_reason maps it to its own honest reason.
_SOLVABLE = {"blocked", "consent-wall"}

# JSON-RPC error codes the SDK raises (as McpError) when the child is gone or
# silent: mcp.types.CONNECTION_CLOSED and httpx.codes.REQUEST_TIMEOUT
# (mcp/shared/session.py send_request / _receive_loop). Any other McpError is
# the child answering with a protocol error: it is alive, so no restart.
_LOST_CODES = {-32000, 408}

# Variables passed to the child on top of the SDK's minimal default set
# (HOME, LOGNAME, PATH, SHELL, TERM, USER; mcp.client.stdio
# get_default_environment). The server keeps state under XDG_CACHE_HOME and
# XDG_CONFIG_HOME (../e2e-proof-mcp src/state-path.ts cacheBase/configBase) and
# finds its browser through PLAYWRIGHT_BROWSERS_PATH.
_PASSTHROUGH = ("XDG_CACHE_HOME", "XDG_CONFIG_HOME", "PLAYWRIGHT_BROWSERS_PATH")
_PASSTHROUGH_PREFIX = "E2E_PROOF_MCP_"
# Only when headed solving is ON. web_fetch opens a headed window and blocks up
# to 90s on a walled page whenever it sees a display
# (../e2e-proof-mcp src/tools/web-fetch.ts canShowWindow), whatever the broker's
# allow_solve says. Withholding the display keeps bulk deepening fast.
_DISPLAY_PASSTHROUGH = ("WAYLAND_DISPLAY", "XDG_RUNTIME_DIR")
# The egress proxy (compose sets these on web-broker). Every browser launch in
# the child inherits the server's env (../e2e-proof-mcp src/stealth.ts
# browserGlibcEnv returns undefined or a copy of process.env; browser.ts
# launchStealthProfile/openRungContext/openSessionContext, upstream.ts
# upstreamLaunch) and Playwright adds no --no-proxy-server, so Chromium reads
# them. NO_PROXY is deliberately NOT passed: the browser needs no direct route
# to any container (SearXNG is the broker's Python client's job, not the
# page's), so everything but loopback, which Chromium always bypasses, goes
# through the filter.
_PROXY_PASSTHROUGH = (
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
)


class McpUnavailable(RuntimeError):
    """e2e-proof-mcp could not be started or reached, or spoke an unexpected shape."""


class _ChildLost(Exception):
    """The child exited, its pipe broke, or it stopped answering: restart it."""


def child_env(environ, solve_enabled: bool) -> dict:
    """The env the stdio child gets on top of the SDK defaults. Empty values
    are dropped: the server reads `XDG_CACHE_HOME ?? ~/.cache`, so an empty
    string would become a relative state path."""
    env = {
        k: v
        for k, v in environ.items()
        if v and (k in _PASSTHROUGH or k in _PROXY_PASSTHROUGH or k.startswith(_PASSTHROUGH_PREFIX))
    }
    if solve_enabled:
        env.update({k: environ[k] for k in _DISPLAY_PASSTHROUGH if environ.get(k)})
    return env


def _session_name(url: str) -> str:
    return "broker-" + hashlib.sha1(url.encode("utf-8")).hexdigest()[:12]


_FENCE_OPEN = "<untrusted-content"
_FENCE_CLOSE = "</untrusted-content>"


def _parse_web_fetch(result) -> dict:
    """web_fetch returns one text block that is NOT one JSON document
    (../e2e-proof-mcp src/tools/web-fetch.ts frameFetchResult): the server's
    envelope as JSON (url, fetchStatus, error, ...), a newline, then the
    page-derived fields (text, citation, errorDetail, ...) as JSON inside one
    <untrusted-content ...> fence. Both halves are merged into one dict; the
    envelope wins on a clash, since a page can influence only the fenced half.
    A single JSON object (older servers, the test fake) is accepted as is.
    Raises McpUnavailable if the shape is neither."""
    if getattr(result, "isError", False):
        text = _first_text(result)
        raise McpUnavailable(f"web_fetch error: {text[:200]}")
    text = (_first_text(result) or "").strip()
    try:
        envelope, end = json.JSONDecoder().raw_decode(text)
        rest = text[end:].strip()
        if not isinstance(envelope, dict):
            raise ValueError("envelope is not an object")
        if not rest:
            return envelope
        if not rest.startswith(_FENCE_OPEN) or not rest.endswith(_FENCE_CLOSE):
            raise ValueError("unexpected text after the envelope")
        body = json.loads(rest[rest.index(">") + 1 : -len(_FENCE_CLOSE)])
        if not isinstance(body, dict):
            raise ValueError("fenced body is not an object")
        return {**body, **envelope}
    except (ValueError, TypeError) as e:  # JSONDecodeError is a ValueError
        raise McpUnavailable(f"web_fetch returned an unexpected shape: {text[:120]!r}") from e


def _first_text(result) -> str:
    for block in getattr(result, "content", []) or []:
        if getattr(block, "type", None) == "text":
            return getattr(block, "text", "") or ""
    return ""


def _is_lost(exc: BaseException) -> bool:
    code = getattr(getattr(exc, "error", None), "code", None)
    return code is None or code in _LOST_CODES


class _Child:
    """One spawned server and the owner task that holds its context managers."""

    def __init__(self):
        loop = asyncio.get_running_loop()
        self.ready = loop.create_future()  # -> ClientSession, or McpUnavailable
        # Nobody may be waiting when a spawn fails; mark the result retrieved
        # so asyncio does not log "exception was never retrieved".
        self.ready.add_done_callback(lambda f: f.cancelled() or f.exception())
        self.stop = asyncio.Event()
        self.ended = asyncio.Event()
        self.task = None


class E2EProofMcp:
    def __init__(
        self,
        entry: str = DEFAULT_ENTRY,
        solve_enabled: bool = True,
        solve_timeout_ms: int = 90_000,
        *,
        command: str = "node",
        start_timeout: float = 30.0,
        call_timeout: float = 150.0,
        probe_timeout: float = 5.0,
        stop_grace: float = 8.0,
    ):
        self._entry = entry
        self._command = command
        self._solve_enabled = solve_enabled
        self._solve_timeout_ms = solve_timeout_ms
        self._start_timeout = start_timeout
        # Upstream web_fetch waits up to 90s on a bot wall before answering
        # `awaiting-human`, plus the render itself; 150s leaves room for both.
        self._call_timeout = call_timeout
        # The headed solve waits solve_timeout_ms for the human, plus margin.
        self._solve_call_timeout = solve_timeout_ms / 1000 + 30
        # /health must answer fast whatever the child is doing.
        self._probe_timeout = probe_timeout
        # SDK: 2s after stdin closes, then SIGTERM, 2s more, then SIGKILL.
        self._stop_grace = stop_grace
        self._lock = None  # created on the serving loop (asyncio.Lock binds to one)
        self._child = None
        self._closed = False
        self.spawns = 0
        self.restarts = 0

    # ---- lifecycle ------------------------------------------------------

    def _the_lock(self) -> asyncio.Lock:
        if self._lock is None:
            self._lock = asyncio.Lock()
        return self._lock

    async def start(self) -> None:
        """Spawn the child at broker startup without waiting for it. Never
        raises: a missing entry is logged, and /search keeps serving (its
        page reads answer honest markers until the entry exists)."""
        try:
            await self._acquire()
        except McpUnavailable as e:
            log.warning("e2e-proof-mcp not started: %s", e)

    async def close(self) -> None:
        async with self._the_lock():
            self._closed = True
            child, self._child = self._child, None
            if child is not None:
                await self._teardown(child)

    async def _acquire(self) -> _Child:
        """The current child, spawning one if there is none or the last one
        ended on its own. `ended` is set only when the owner task leaves its
        contexts, which in practice means a START-TIME failure (spawn error,
        initialize failing). A process that dies after it is ready (kill -9,
        crash) does NOT set it: the owner stays parked in stop.wait(), and the
        death is caught by the next request instead, when the SDK raises
        McpError(-32000) or ClosedResourceError (_is_lost -> _reset). Does not
        wait for the child to be ready."""
        async with self._the_lock():
            if self._closed:
                raise McpUnavailable("the broker is shutting down")
            child = self._child
            if child is not None and child.ended.is_set():
                log.warning("e2e-proof-mcp child had ended (start failed); starting a new one")
                self.restarts += 1
                await self._teardown(child)
                child = self._child = None
            if child is None:
                if not os.path.isfile(self._entry):
                    raise McpUnavailable(f"e2e-proof-mcp entry not found: {self._entry}")
                child = self._child = _Child()
                child.task = asyncio.get_running_loop().create_task(self._own(child))
                self.spawns += 1
            return child

    async def _own(self, child: _Child) -> None:
        """Owner task: enters and exits both anyio context managers itself."""
        params = StdioServerParameters(
            command=self._command,
            args=[self._entry],
            env=child_env(os.environ, self._solve_enabled),
        )
        try:
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    child.ready.set_result(session)
                    await child.stop.wait()
        except asyncio.CancelledError:
            raise
        except BaseException as e:  # noqa: BLE001 — reported through ready/ended
            log.warning("e2e-proof-mcp child ended: %r", e)
            if not child.ready.done():
                child.ready.set_exception(McpUnavailable(f"e2e-proof-mcp did not start: {e!r}"[:200]))
        finally:
            if not child.ready.done():
                child.ready.set_exception(McpUnavailable("e2e-proof-mcp stopped before it was ready"))
            child.ended.set()

    async def _teardown(self, child: _Child) -> None:
        """Stop one child and wait, bounded, for its process to be gone.
        Caller holds the lock."""
        task = child.task
        if task is None or task.done():
            return
        ready_ok = child.ready.done() and not child.ready.cancelled() and child.ready.exception() is None
        if ready_ok:
            child.stop.set()  # leave the contexts: SDK closes stdin, waits, kills
        else:
            task.cancel()  # stuck in spawn/initialize: nothing to stop politely
        done, _ = await asyncio.wait({task}, timeout=self._stop_grace)
        if not done:
            task.cancel()
            done, _ = await asyncio.wait({task}, timeout=self._stop_grace)
        if not done:
            log.error("e2e-proof-mcp child did not exit within %.0fs of being stopped", 2 * self._stop_grace)

    async def _reset(self, child: _Child, why: str) -> None:
        """Restart once: only if `child` is still the current one."""
        async with self._the_lock():
            if self._child is not child:
                return  # another caller already restarted it
            log.warning("e2e-proof-mcp child lost (%s); restarting", why)
            self._child = None
            self.restarts += 1
            await self._teardown(child)

    # ---- requests -------------------------------------------------------

    async def _ready(self, child: _Child, timeout: float):
        try:
            return await asyncio.wait_for(asyncio.shield(child.ready), timeout)
        except asyncio.TimeoutError as e:
            raise _ChildLost(f"no answer to initialize within {timeout:.0f}s") from e

    async def _call(self, child: _Child, session, method: str, *args, timeout: float):
        """One request over `session`, bounded by `timeout`. A child that dies
        mid-call or before the call is detected by the SDK itself: it raises
        McpError(-32000, "Connection closed") for a pending request, or
        ClosedResourceError when writing to a dead child's pipe; both reach
        _is_lost as a lost child. The race against `child.ended` is a backstop
        for a child whose owner task already left its contexts (a start-time
        failure); a post-start process death does not set `ended`."""
        op = asyncio.ensure_future(getattr(session, method)(*args))
        ended = asyncio.ensure_future(child.ended.wait())
        try:
            done, _ = await asyncio.wait({op, ended}, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
        finally:
            ended.cancel()
            if not op.done():
                op.cancel()
                await asyncio.wait({op}, timeout=1.0)
        if op in done:
            try:
                return op.result()
            except Exception as e:
                if _is_lost(e):
                    raise _ChildLost(f"{method}: {e!r}"[:200]) from e
                raise McpUnavailable(f"{method}: {e!r}"[:200]) from e
        if ended in done:
            raise _ChildLost(f"{method}: the child exited")
        raise _ChildLost(f"{method}: no answer within {timeout:.0f}s")

    async def probe(self) -> dict:
        """Health check: the child answers and exposes web_fetch. Bounded by
        probe_timeout as a whole; never raises and never restarts the child."""
        try:
            return await asyncio.wait_for(self._probe(), self._probe_timeout)
        except asyncio.TimeoutError:
            return {"reachable": False, "error": f"no answer within {self._probe_timeout:.0f}s"}
        except Exception as e:  # noqa: BLE001 — health must never raise
            return {"reachable": False, "error": repr(e)[:200]}

    async def _probe(self) -> dict:
        child = await self._acquire()
        session = await asyncio.shield(child.ready)
        tools = await self._call(child, session, "list_tools", timeout=self._probe_timeout)
        names = {t.name for t in tools.tools}
        return {
            "reachable": True,
            "web_fetch": "web_fetch" in names,
            "solve_challenge": "session_solve_challenge" in names,
            "tool_count": len(names),
        }

    async def fetch_page(
        self, url: str, allow_solve: bool = True, *, links: bool = False, login_session: str | None = None
    ) -> dict:
        """Return {fetch_status, text, citation, solved, solve_attempted}. On a
        solvable wall, when `allow_solve` (and instance solving) is on, opens a
        headed solve window and retries once. `solve_attempted` lets the caller
        distinguish a still-walled page after a real solve attempt (→ honest
        "CAPTCHA not solved" marker) from one never offered a solve. Raises
        McpUnavailable if the child cannot be started or is lost — the caller
        turns that into an honest marker.

        `allow_solve=False` is used by bulk enrichment (exhaustive deepening),
        which must not block on headed human interaction — a chat turn cannot
        wait on N sequential 90s solve windows.
        `links=True` (the Library's e2e crawler, app.handle_crawl_page) also
        asks for the page's same-origin links, returned as `links`.
        `login_session` reads through a saved session_login artifact; no solve
        window is opened then (the solve would save under another name)."""
        child = await self._acquire()
        args = {"url": url}
        if links:
            args.update({"links": True, "linkScope": "same-origin"})
        if login_session:
            args["session"] = login_session
            allow_solve = False
        try:
            session = await self._ready(child, self._start_timeout)
            data = _parse_web_fetch(
                await self._call(child, session, "call_tool", "web_fetch", args, timeout=self._call_timeout)
            )
            status = data.get("fetchStatus", "ok")
            solved = False
            solve_attempted = False

            if status in _SOLVABLE and self._solve_enabled and allow_solve:
                name = _session_name(url)
                solve_attempted = True
                log.info("fetch_page: %s wall on %s — opening headed solve window", status, url)
                try:
                    await self._call(
                        child, session, "call_tool", "session_solve_challenge",
                        {"name": name, "url": url, "timeoutMs": self._solve_timeout_ms},
                        timeout=self._solve_call_timeout,
                    )
                    data = _parse_web_fetch(
                        await self._call(
                            child, session, "call_tool", "web_fetch", {**args, "session": name},
                            timeout=self._call_timeout,
                        )
                    )
                    status = data.get("fetchStatus", "ok")
                    solved = status == "ok"
                except McpUnavailable as e:  # solve is best-effort; a lost child is not
                    log.warning("fetch_page: solve_challenge failed for %s: %r", url, e)

            out = {
                "fetch_status": status,
                "text": _clean_text(data.get("text", "")),
                "citation": data.get("citation") or {},
                "solved": solved,
                "solve_attempted": solve_attempted,
            }
            if links:
                raw = data.get("links")
                out["links"] = [u for u in raw if isinstance(u, str)] if isinstance(raw, list) else []
            return out
        except _ChildLost as e:
            await self._reset(child, str(e))
            raise McpUnavailable(f"e2e-proof-mcp child lost and restarted: {e}"[:200]) from e


def _clean_text(text: str) -> str:
    """web_fetch wraps page text in <untrusted-content ...>…</untrusted-content>.
    Strip only the outer wrapper tags — the untrusted framing is re-applied by
    OWUI when it injects the document, and the wrapper markup is noise to the
    model otherwise. Content between the tags is preserved verbatim."""
    if not text:
        return ""
    open_end = text.find(">")
    if text.lstrip().startswith("<untrusted-content") and open_end != -1:
        inner = text[open_end + 1 :]
        close = inner.rfind("</untrusted-content>")
        if close != -1:
            inner = inner[:close]
        return inner.strip()
    return text
