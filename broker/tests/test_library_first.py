"""Library first, web fallback in Open WebUI's inlet filters.

kiwix_lookup (priority 1) searches the offline Library and records its
outcome on the body; web_search (priority 2) reads it and searches the web
only on recency/explicit-web intent, image/video intent, or a thin Library
result. Both filters run here on ONE body dict in priority order, the way
Open WebUI's process_filter_functions chains them, with aiohttp replaced
by a stub that answers Kiwix GETs with canned XML and counts broker POSTs.

Offline: aiohttp is replaced in sys.modules for each run and restored."""

import asyncio
import importlib.util
import json
import os
import sys
import types

from test_web_fetch_guard import _ROOT

_MISSING = object()


def _load(name):
    spec = importlib.util.spec_from_file_location(
        f"{name}_library_first_under_test", os.path.join(_ROOT, "functions", f"{name}.py")
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _xml(*items):
    body = "".join(
        f"<item><title>{t}</title><link>/content/wiki/A/{t.replace(' ', '_')}</link>"
        f"<description>{d}</description><book><title>Wikipedia</title></book></item>"
        for t, d in items
    )
    return f"<rss><channel>{body}</channel></rss>"


STRONG = _xml(
    ("Bread", "Bread is baked from a dough of flour and water."),
    ("Sourdough", "Sourdough bread is baked with a fermented starter."),
    ("Baking", "Baking bread needs an oven."),
)
THIN = _xml(("Toaster", "A small kitchen appliance."))
WEB = [{"link": "https://example.com/a", "title": "A", "snippet": "web words"}]


class _Resp:
    def __init__(self, payload):
        self.status, self._payload = 200, payload

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def text(self):
        return self._payload

    async def json(self):
        return json.loads(self._payload)


def _stub(kiwix_xml, calls):
    class _Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        def get(self, url, timeout=None):
            calls.append("kiwix")
            return _Resp(kiwix_xml)

        def post(self, url, json=None, timeout=None):
            calls.append("web")
            return _Resp(globals()["json"].dumps(WEB))

    return types.SimpleNamespace(
        ClientSession=_Session,
        ClientTimeout=lambda total=None: ("timeout", total),
    )


def _run(text, kiwix_xml=STRONG, kiwix_enabled=True):
    """Run kiwix_lookup then web_search on one body. Returns (content the
    model sees, calls made, the body)."""
    kiwix = _load("kiwix_lookup").Filter()
    kiwix._eng_books = ["wiki"]  # skip the catalog call
    kiwix.valves.enabled = kiwix_enabled
    web = _load("web_search").Filter()
    calls = []
    saved = sys.modules.get("aiohttp", _MISSING)
    sys.modules["aiohttp"] = _stub(kiwix_xml, calls)
    try:
        body = {"messages": [{"role": "user", "content": text}]}
        for filt in sorted((kiwix, web), key=lambda f: f.valves.priority):
            body = asyncio.run(filt.inlet(body))
    finally:
        if saved is _MISSING:
            sys.modules.pop("aiohttp", None)
        else:
            sys.modules["aiohttp"] = saved
    return body["messages"][-1]["content"], calls, body


NOTE = "The web wasn't searched."


def test_library_strong_skips_web():
    out, calls, body = _run("how do I bake bread?")
    assert calls == ["kiwix"], calls
    assert body["_krull_library"] == {"hits": 3, "strong": 3, "thin": False}, body
    assert "[Offline Knowledge Base (Kiwix)" in out and "[Web Search Results" not in out, out
    assert NOTE in out and "the user can ask to search the web" in out, out
    # The note sits inside the Library block, before its end marker.
    assert out.index(NOTE) < out.index("[End Offline Knowledge Base]"), out


def test_library_substantive_statement_consulted():
    # No question words, but substantive: the Library is still searched.
    out, calls, _ = _run("sourdough bread baking with a starter")
    assert calls == ["kiwix"], calls


def test_library_thin_falls_back_to_web():
    out, calls, body = _run("how do I bake bread?", kiwix_xml=THIN)
    assert calls == ["kiwix", "web"], calls
    assert body["_krull_library"]["thin"] is True
    assert "[Web Search Results" in out and "web words" in out, out
    assert NOTE not in out, out


def test_library_empty_falls_back_to_web():
    out, calls, _ = _run("how do I bake bread?", kiwix_xml="<rss><channel></channel></rss>")
    assert calls == ["kiwix", "web"], calls


def test_recency_always_searches_web():
    out, calls, _ = _run("what is the latest bread news today?")
    assert calls == ["kiwix", "web"], calls
    assert "[Web Search Results" in out and NOTE not in out, out


def test_recent_year_searches_web():
    from datetime import datetime
    _, calls, _ = _run(f"who won the bread baking cup in {datetime.now().year}?")
    assert calls == ["kiwix", "web"], calls
    _, calls, _ = _run("how was bread baked in 1850?")
    assert calls == ["kiwix"], calls


def test_explicit_web_request_searches_web():
    _, calls, _ = _run("search the web for bread baking tips")
    assert calls == ["kiwix", "web"], calls


def test_image_intent_searches_web():
    _, calls, _ = _run("show me pictures of baked bread")
    assert calls == ["kiwix", "web"], calls


def test_chitchat_triggers_neither():
    for text in ("thanks!", "ok?", "continue", "why?", "tell me more"):
        out, calls, body = _run(text)
        assert calls == [], (text, calls)
        assert out == text, out
        assert body["_krull_library"] == {"skipped": True}, body


def test_kiwix_disabled_web_behaves_as_before():
    # Old gate: "how many" fires, a plain code request does not.
    out, calls, body = _run("how many loaves does one bag of flour make?", kiwix_enabled=False)
    assert calls == ["web"], calls
    assert "_krull_library" not in body
    _, calls, _ = _run("fix the indentation in my script", kiwix_enabled=False)
    assert calls == [], calls


def test_multimodal_turn_library_first():
    # A turn with an image part: the text part drives both filters, and the
    # Library block (with its note) is prepended as a text part.
    parts = [{"type": "text", "text": "how do I bake bread?"},
             {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA"}}]
    out, calls, _ = _run(parts)
    assert calls == ["kiwix"], calls
    assert isinstance(out, list) and out[1:] == parts, out
    assert "[Offline Knowledge Base (Kiwix)" in out[0]["text"] and NOTE in out[0]["text"], out
