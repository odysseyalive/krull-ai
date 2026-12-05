"""Tests for the stdio e2e-proof-mcp client (mcp_client.E2EProofMcp) against a
fake stdio server (fake_e2e_proof_mcp.py). The SDK cases need the real `mcp`
SDK and skip with a printed reason without it (run them in the broker image:
docker compose run --rm web-broker python tests/run.py). The rest run anywhere."""

import asyncio
import os
import sys
import tempfile
import time

HERE = os.path.dirname(__file__)
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, ".."))
import _mcp_stub  # noqa: E402

import app  # noqa: E402
import markers  # noqa: E402
import mcp_client  # noqa: E402

FAKE = os.path.join(HERE, "fake_e2e_proof_mcp.py")


def _sdk(fn):
    def run():
        if not _mcp_stub.HAVE_SDK:
            print(f"SKIP {fn.__name__}: the `mcp` SDK is not installed on this python")
            return
        with tempfile.TemporaryDirectory() as cache:
            saved = dict(os.environ)
            os.environ["XDG_CACHE_HOME"] = cache
            try:
                asyncio.run(fn(cache))
            finally:
                os.environ.clear()
                os.environ.update(saved)

    run.__name__ = fn.__name__
    return run


def _client(entry=FAKE, **kw):
    kw.setdefault("start_timeout", 15)
    kw.setdefault("call_timeout", 15)
    kw.setdefault("stop_grace", 5)
    return mcp_client.E2EProofMcp(entry, solve_enabled=kw.pop("solve", False), command=sys.executable, **kw)


def _spawned(cache):
    try:
        return [int(x) for x in open(os.path.join(cache, "fake-spawns.log")).read().split()]
    except FileNotFoundError:
        return []


def _alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # A zombie still answers kill(0); read its state.
    try:
        return open(f"/proc/{pid}/stat").read().split(")")[-1].split()[0] != "Z"
    except OSError:
        return False


# ---- offline (any python) -------------------------------------------------

def test_child_env_passthrough_and_display_gate():
    environ = {
        "XDG_CACHE_HOME": "/c", "XDG_CONFIG_HOME": "/g", "PLAYWRIGHT_BROWSERS_PATH": "/ms",
        "E2E_PROOF_MCP_BROWSER_IDLE_MS": "1", "E2E_PROOF_MCP_ENTRY": "/e",
        "WAYLAND_DISPLAY": "wayland-1", "XDG_RUNTIME_DIR": "/run/user/1000",
        "DISPLAY": ":0", "BROKER_API_KEY": "secret", "SEARXNG_URL": "http://x", "E2E_PROOF_MCP_EMPTY": "",
    }
    off = mcp_client.child_env(environ, solve_enabled=False)
    assert off == {
        "XDG_CACHE_HOME": "/c", "XDG_CONFIG_HOME": "/g", "PLAYWRIGHT_BROWSERS_PATH": "/ms",
        "E2E_PROOF_MCP_BROWSER_IDLE_MS": "1", "E2E_PROOF_MCP_ENTRY": "/e",
    }, off
    on = mcp_client.child_env(environ, solve_enabled=True)
    assert on == {**off, "WAYLAND_DISPLAY": "wayland-1", "XDG_RUNTIME_DIR": "/run/user/1000"}, on
    # Display pair only when set; DISPLAY and broker secrets never.
    assert "WAYLAND_DISPLAY" not in mcp_client.child_env({}, solve_enabled=True)


def test_awaiting_human_maps_to_its_own_honest_reason():
    r = app._load_reason("awaiting-human")
    assert r == markers.REASON_AWAITING_HUMAN and r != markers.REASON_ENGINE_ERROR
    assert app._load_reason("awaiting-human", solve_attempted=True) == markers.REASON_AWAITING_HUMAN
    assert "awaiting-human" not in mcp_client._SOLVABLE
    doc = markers.unavailable_document("https://example.com/", r)
    assert "waiting for a person" in doc["page_content"] and "do not fabricate" in doc["page_content"]


def test_cfg_entry_default_and_override():
    saved = dict(os.environ)
    try:
        os.environ.pop("E2E_PROOF_MCP_ENTRY", None)
        os.environ["PLAYWRIGHT_MCP_URL"] = "http://ignored"  # the old name is dead
        assert app._cfg()["mcp_entry"] == "/opt/e2e-proof-mcp/dist/index.js"
        assert "mcp_url" not in app._cfg()
        os.environ["E2E_PROOF_MCP_ENTRY"] = "/x/index.js"
        assert app._cfg()["mcp_entry"] == "/x/index.js"
    finally:
        os.environ.clear()
        os.environ.update(saved)


def test_missing_entry_is_unavailable_without_spawning():
    async def go():
        c = mcp_client.E2EProofMcp("/nonexistent/dist/index.js", command=sys.executable)
        try:
            await c.fetch_page("https://example.com/ok")
        except mcp_client.McpUnavailable as e:
            assert "entry not found" in str(e)
        else:
            raise AssertionError("no McpUnavailable")
        assert c.spawns == 0
        assert (await c.probe())["reachable"] is False
        await c.start()  # never raises
        await c.close()

    asyncio.run(go())


# ---- real SDK + fake stdio server ------------------------------------------

@_sdk
async def test_stdio_spawns_once_and_parses(cache):
    c = _client()
    try:
        a = await c.fetch_page("https://example.com/ok")
        b = await c.fetch_page("https://example.com/ok2")
        assert a["fetch_status"] == "ok" and a["text"] == "hello from https://example.com/ok", a
        assert a["citation"] == {"title": "Fake"} and b["fetch_status"] == "ok"
        assert len(_spawned(cache)) == 1 and c.spawns == 1
        p = await c.probe()
        assert p["reachable"] and p["web_fetch"] and p["solve_challenge"], p
    finally:
        await c.close()
    assert not _alive(_spawned(cache)[0])


@_sdk
async def test_stdio_restarts_after_child_dies(cache):
    c = _client()
    try:
        await c.fetch_page("https://example.com/ok")
        first = _spawned(cache)[0]
        try:
            await c.fetch_page("https://example.com/die-later")
            raise AssertionError("no McpUnavailable")
        except mcp_client.McpUnavailable:
            pass
        assert not _alive(first) and c.restarts == 1
        ok = await c.fetch_page("https://example.com/ok")
        assert ok["fetch_status"] == "ok" and len(_spawned(cache)) == 2
    finally:
        await c.close()


@_sdk
async def test_stdio_two_concurrent_failures_restart_once(cache):
    c = _client()
    try:
        await c.fetch_page("https://example.com/ok")
        res = await asyncio.gather(
            c.fetch_page("https://example.com/die-later"),
            c.fetch_page("https://example.com/slow"),
            return_exceptions=True,
        )
        assert all(isinstance(r, mcp_client.McpUnavailable) for r in res), res
        assert c.restarts == 1, c.restarts
        await c.fetch_page("https://example.com/ok")
        assert len(_spawned(cache)) == 2 and c.spawns == 2
    finally:
        await c.close()


@_sdk
async def test_stdio_child_dead_while_idle_fails_fast_then_recovers(cache):
    # A request sent to a child that died while idle must not wait out the
    # 60s call budget: it answers McpUnavailable at once, restarts once, and
    # the next request reads with a fresh child.
    c = _client(call_timeout=60)
    try:
        await c.fetch_page("https://example.com/ok")
        os.kill(_spawned(cache)[0], 9)
        await asyncio.sleep(0.5)
        t = time.monotonic()
        try:
            await c.fetch_page("https://example.com/ok")
        except mcp_client.McpUnavailable:
            pass
        else:
            raise AssertionError("a fetch to a SIGKILLed child returned instead of McpUnavailable")
        assert time.monotonic() - t < 10 and c.restarts == 1
        ok = await c.fetch_page("https://example.com/ok")
        assert ok["fetch_status"] == "ok" and len(_spawned(cache)) == 2
    finally:
        await c.close()


@_sdk
async def test_stdio_hung_child_is_bounded_and_stopped(cache):
    c = _client(call_timeout=1.5)
    try:
        await c.fetch_page("https://example.com/ok")
        pid = _spawned(cache)[0]
        t = time.monotonic()
        try:
            await c.fetch_page("https://example.com/hang")
            raise AssertionError("no McpUnavailable")
        except mcp_client.McpUnavailable as e:
            assert "no answer" in str(e), e
        assert time.monotonic() - t < 12 and not _alive(pid)
    finally:
        await c.close()


@_sdk
async def test_stdio_hang_at_start_is_bounded(cache):
    hang = os.path.join(cache, "hang.py")
    open(hang, "w").write("import time\ntime.sleep(3600)\n")
    c = _client(entry=hang, start_timeout=1.5, probe_timeout=1.0)
    try:
        t = time.monotonic()
        p = await c.probe()
        assert p["reachable"] is False and time.monotonic() - t < 3, p
        try:
            await c.fetch_page("https://example.com/ok")
            raise AssertionError("no McpUnavailable")
        except mcp_client.McpUnavailable:
            pass
        assert time.monotonic() - t < 15
    finally:
        await c.close()


@_sdk
async def test_stdio_probe_bounded_with_fetch_in_flight(cache):
    c = _client(probe_timeout=5)
    try:
        await c.fetch_page("https://example.com/ok")
        slow = asyncio.ensure_future(c.fetch_page("https://example.com/slow"))
        await asyncio.sleep(0.2)
        t = time.monotonic()
        p = await c.probe()
        assert p["reachable"] and time.monotonic() - t < 1.5 and not slow.done(), p
        assert (await slow)["fetch_status"] == "ok"
    finally:
        await c.close()


@_sdk
async def test_stdio_awaiting_human_is_mapped_not_solved(cache):
    c = _client(solve=True)
    try:
        page = await c.fetch_page("https://example.com/awaiting")
        assert page["fetch_status"] == "awaiting-human" and page["solve_attempted"] is False
        assert app._load_reason(page["fetch_status"], page["solve_attempted"]) == markers.REASON_AWAITING_HUMAN
        solved = await c.fetch_page("https://example.com/blocked")
        assert solved["solve_attempted"] and solved["solved"] and solved["fetch_status"] == "ok"
    finally:
        await c.close()


@_sdk
async def test_stdio_env_reaches_child(cache):
    os.environ.update({"E2E_PROOF_MCP_X": "1", "PLAYWRIGHT_BROWSERS_PATH": "/ms", "BROKER_API_KEY": "k",
                       "WAYLAND_DISPLAY": "wayland-9"})
    c = _client()
    try:
        import json
        keys = json.loads((await c.fetch_page("https://example.com/env"))["text"])
        assert {"E2E_PROOF_MCP_X", "PLAYWRIGHT_BROWSERS_PATH", "XDG_CACHE_HOME", "PATH"} <= set(keys), keys
        assert "BROKER_API_KEY" not in keys and "WAYLAND_DISPLAY" not in keys, keys
    finally:
        await c.close()
