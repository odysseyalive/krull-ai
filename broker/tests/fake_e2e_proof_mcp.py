"""A fake e2e-proof-mcp stdio server for tests/test_mcp_stdio.py. Exposes
web_fetch and session_solve_challenge; the URL path picks the behaviour:
/ok, /awaiting, /blocked, /env, /slow (2s), /hang (never answers),
/die-later (exits 0.3s after the request). Each start appends its pid to
$XDG_CACHE_HOME/fake-spawns.log, so tests count spawns and check exits."""

import json
import os
import sys

import anyio
import mcp.types as types
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server

server = Server("fake-e2e-proof-mcp")


def _text(obj):
    return [types.TextContent(type="text", text=json.dumps(obj))]


@server.list_tools()
async def list_tools():
    schema = {"type": "object", "properties": {"url": {"type": "string"}}}
    return [
        types.Tool(name="web_fetch", description="fake", inputSchema=schema),
        types.Tool(name="session_solve_challenge", description="fake", inputSchema=schema),
    ]


@server.call_tool()
async def call_tool(name, arguments):
    url = arguments.get("url", "")
    if name == "session_solve_challenge":
        return _text({"ok": True})
    path = url.split("://", 1)[-1].split("/", 1)[-1]
    if path == "die-later":
        await anyio.sleep(0.3)
        os._exit(3)
    if path == "hang":
        await anyio.sleep(3600)
    if path == "slow":
        await anyio.sleep(2)
    if path == "awaiting":
        return _text({"fetchStatus": "awaiting-human", "text": "", "error": "window open"})
    if path == "blocked":
        return _text({"fetchStatus": "ok" if arguments.get("session") else "blocked", "text": "solved text"})
    if path == "env":
        return _text({"fetchStatus": "ok", "text": json.dumps(sorted(os.environ))})
    return _text({
        "fetchStatus": "ok",
        "text": f'<untrusted-content source="{url}">hello from {url}</untrusted-content>',
        "citation": {"title": "Fake"},
    })


async def main():
    with open(os.path.join(os.environ["XDG_CACHE_HOME"], "fake-spawns.log"), "a") as f:
        f.write(f"{os.getpid()}\n")
    async with stdio_server() as (r, w):
        await server.run(r, w, server.create_initialization_options())


if __name__ == "__main__":
    anyio.run(main)
    sys.exit(0)
