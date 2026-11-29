"""/search treats a malformed body as an empty request, as /load does: a
non-dict JSON body or a non-string query answers 200 [] without calling
SearXNG, instead of raising (HTTP 500 with no marker). Handbook item 12,
dossier F7. Offline: searxng_search is replaced by a stub that fails the test
if it is reached."""

import asyncio
import json
import os

from test_load_guard import _FakeRequest, app


def _search(body):
    calls = []

    async def no_searxng(*a, **k):
        calls.append((a, k))
        raise AssertionError("an empty request must not reach SearXNG")

    saved = (app.searxng_search, dict(os.environ))
    app.searxng_search = no_searxng
    os.environ.pop("BROKER_API_KEY", None)
    try:
        resp = asyncio.run(app.handle_search(_FakeRequest(body)))
    finally:
        app.searxng_search = saved[0]
        os.environ.clear()
        os.environ.update(saved[1])
    return resp.status, json.loads(resp.body), calls


def test_search_non_dict_body_is_an_empty_request():
    for body in (["x"], "x", 5, None):
        status, payload, calls = _search(body)
        assert (status, payload, calls) == (200, [], []), (body, status, payload)


def test_search_non_string_query_is_an_empty_request():
    for query in (5, ["x"], {"q": "x"}, True):
        status, payload, calls = _search({"query": query})
        assert (status, payload, calls) == (200, [], []), (query, status, payload)


def test_search_empty_dict_still_answers_empty():
    assert _search({})[:2] == (200, [])
