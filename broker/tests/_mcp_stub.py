"""Shared helper, not a test module (run.py only imports test_*.py).

The host running the offline suite may not have the `mcp` SDK (it is a
container dependency). mcp_client.py needs only the three names it imports
from it at import time, and every test that does not use the real SDK replaces
the client with a stub, so placeholder modules are enough to import app.py.
A real install is used untouched when present.

HAVE_SDK says whether the REAL SDK is importable. It is decided before any
placeholder goes in, and it checks that stdio_client is callable, because a
placeholder module already in sys.modules would make a bare import succeed."""

import sys
import types


def _real_sdk() -> bool:
    try:
        from mcp.client.stdio import stdio_client
    except ImportError:
        return False
    return callable(stdio_client)


HAVE_SDK = _real_sdk()

if not HAVE_SDK and "mcp.client.stdio" not in sys.modules:
    _mcp = types.ModuleType("mcp")
    _mcp.ClientSession = object
    _client = types.ModuleType("mcp.client")
    _stdio = types.ModuleType("mcp.client.stdio")
    _stdio.stdio_client = None
    _stdio.StdioServerParameters = None
    sys.modules.update({"mcp": _mcp, "mcp.client": _client, "mcp.client.stdio": _stdio})
