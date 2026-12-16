"""The relay's two arXiv requests in-process, with the one outbound GET
(relay.arxiv_get) replaced: the URL is built from fixed parts and checked
words or ids only, a feed becomes the relay's own JSON, a DOCTYPE or entity
feed is refused, a PDF must say it is one and start with %PDF-, and bad
bodies never reach arXiv. The relay server itself comes from test_relay."""

import json
import urllib.error
import urllib.parse
import urllib.request

import test_relay as _server  # first: it sets the relay's env, then starts it on loopback
import relay  # noqa: E402
BASE = _server.BASE

GETS = []

FEED = b"""<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2106.09685v2</id>
    <title>LoRA: Low-Rank Adaptation
      of Large Language Models</title>
    <updated>2021-10-16T00:00:00Z</updated>
    <published>2021-06-17T00:00:00Z</published>
    <summary>  We propose Low-Rank Adaptation, or LoRA.  </summary>
    <category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
    <arxiv:primary_category term="cs.CL"/>
    <link href="http://evil.example/steal" rel="related" type="application/pdf" title="pdf"/>
    <author><name>Edward J. Hu</name></author>
    <author><name>Yelong Shen</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/api/errors#incorrect_id_format_for_bad</id>
    <title>Error</title>
  </entry>
</feed>"""


def _fake_get(answer):
    def get(url, limit, accept):
        GETS.append((url, limit, accept))
        return answer
    return get


def _post(path, body):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            return res.status, res.headers.get("Content-Type"), res.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Content-Type"), e.read()


def _with_get(answer, fn):
    saved = relay.arxiv_get
    relay.arxiv_get = _fake_get(answer)
    GETS.clear()
    try:
        return fn()
    finally:
        relay.arxiv_get = saved


def test_query_url_is_built_from_words_only():
    url = relay.arxiv_query_url({"search": 'LoRA "rank" (adapters) ti:x AND all:y http://h/', "max": 3})
    assert url.startswith("https://export.arxiv.org/api/query?search_query="), url
    q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert q["search_query"] == ["all:LoRA AND all:rank AND all:adapters AND all:ti AND all:x AND all:all AND all:y AND all:http AND all:h"], q
    assert q["max_results"] == ["3"] and q["start"] == ["0"]
    url = relay.arxiv_query_url({"ids": ["2106.09685v2", "hep-th/9901001"]})
    q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert q["id_list"] == ["2106.09685v2,hep-th/9901001"], q


def test_query_bodies_refused():
    for body in [
        {}, {"search": ""}, {"search": "x" * 301}, {"search": "a\x00b"}, {"search": "!!! ()"},
        {"search": "lora", "max": 0}, {"search": "lora", "max": 21}, {"search": "lora", "max": True},
        {"search": "lora", "ids": ["2106.09685"]}, {"ids": []}, {"ids": ["../../etc"]},
        {"ids": ["2106.09685?x=1"]}, {"ids": ["https://arxiv.org/abs/2106.09685"]}, {"ids": "2106.09685"},
        {"search": "lora", "url": "https://evil.example/"}, ["lora"],
    ]:
        assert relay.arxiv_query_url(body) is None, body


def test_id_formats():
    for good in ["2106.09685", "2106.09685v12", "0704.0001", "hep-th/9901001", "math.GT/0309136v1"]:
        assert relay.ARXIV_ID_RE.match(good), good
    for bad in ["2106.09685v", "2106.09685/../x", "HEP-TH/9901001", "a/1", "2106.09685 ", "x" * 30 + "/1234567"]:
        assert not relay.ARXIV_ID_RE.match(bad), bad


def test_feed_parsed_into_relay_json():
    entries = relay.parse_arxiv_feed(FEED)
    assert len(entries) == 1, entries
    e = entries[0]
    assert e["id"] == "2106.09685" and e["version"] == "v2"
    assert e["title"] == "LoRA: Low-Rank Adaptation of Large Language Models"
    assert e["authors"] == ["Edward J. Hu", "Yelong Shen"] and e["published"].startswith("2021-06-17")
    assert e["summary"] == "We propose Low-Rank Adaptation, or LoRA." and e["primary"] == "cs.CL"
    # Links are built from the checked id, never copied from the feed.
    assert e["pdf"] == "https://arxiv.org/pdf/2106.09685v2" and e["abs"] == "https://arxiv.org/abs/2106.09685v2"


def test_doctype_entity_and_non_feed_refused():
    assert relay.parse_arxiv_feed(b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><feed xmlns="http://www.w3.org/2005/Atom"/>') is None
    assert relay.parse_arxiv_feed(b"<html><body>hi</body></html>") is None
    assert relay.parse_arxiv_feed(b"not xml") is None


def test_query_through_the_relay():
    status, ctype, raw = _with_get((FEED, "application/atom+xml"), lambda: _post("/arxiv/query", {"search": "lora", "max": 2}))
    out = json.loads(raw)
    assert status == 200 and out["status"] == "ok" and out["entries"][0]["id"] == "2106.09685", out
    assert len(GETS) == 1 and GETS[0][0].startswith(relay.ARXIV_QUERY_URL + "?")


def test_bad_query_never_reaches_arxiv():
    status, _, raw = _with_get((FEED, "application/atom+xml"), lambda: _post("/arxiv/query", {"search": "lora", "host": "evil.example"}))
    assert status == 400 and json.loads(raw)["status"] == "refused" and GETS == []


def test_pdf_through_the_relay():
    status, ctype, raw = _with_get((b"%PDF-1.5\n...", "application/pdf"), lambda: _post("/arxiv/pdf", {"id": "2106.09685v2"}))
    assert status == 200 and ctype == "application/pdf" and raw.startswith(b"%PDF-")
    assert GETS == [("https://arxiv.org/pdf/2106.09685v2", relay.MAX_PDF_BYTES, "application/pdf")]


def test_pdf_that_is_not_a_pdf_is_unavailable():
    for answer in [(b"<html>not yet</html>", "text/html"), (b"<html>", "application/pdf"), (b"%PDF-1.5", "text/html")]:
        status, _, raw = _with_get(answer, lambda: _post("/arxiv/pdf", {"id": "2106.09685"}))
        out = json.loads(raw)
        assert status == 200 and out["status"] == "unavailable" and "PDF" in out["reason"], out


def test_pdf_bad_ids_refused():
    for body in [{"id": "../read"}, {"id": "2106.09685", "url": "x"}, {"url": "https://arxiv.org/pdf/2106.09685"}, {"id": 5}]:
        status, _, raw = _with_get((b"%PDF-", "application/pdf"), lambda: _post("/arxiv/pdf", body))
        assert status == 400 and json.loads(raw)["status"] == "refused" and GETS == [], body


def test_no_egress_proxy_means_unavailable():
    saved = relay.EGRESS_URL
    relay.EGRESS_URL = ""
    try:
        raw, reason = relay.arxiv_get("https://arxiv.org/pdf/2106.09685", 10, "application/pdf")
    finally:
        relay.EGRESS_URL = saved
    assert raw is None and "egress proxy" in reason


def test_egress_proxy_is_the_only_route():
    saved = relay.EGRESS_URL, relay.ARXIV_SPACING_S
    relay.EGRESS_URL, relay.ARXIV_SPACING_S = "http://127.0.0.1:1", 0
    try:
        raw, reason = relay.arxiv_get("https://arxiv.org/pdf/2106.09685", 10, "application/pdf")
    finally:
        relay.EGRESS_URL, relay.ARXIV_SPACING_S = saved
    # The proxy is down, so nothing is fetched: there is no direct route.
    assert raw is None and reason == "arXiv could not be reached", reason
