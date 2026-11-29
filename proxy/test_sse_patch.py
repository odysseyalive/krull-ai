"""Regression tests for sse_patch.py — focused on the slash-command
dispatch logic, since misclassification there produces the worst failure
mode (model describes the skill instead of running it → hallucinated
content).

Run: `python proxy/test_sse_patch.py` from the repo root. Exits non-zero
on any failure. Add a case whenever a real-world input misclassifies.
"""
from __future__ import annotations

import os
import sys
import tempfile
import types
from pathlib import Path

# Stub third-party deps so sse_patch.py imports in a bare env (tests only
# exercise pure-Python classifiers — HTTP client + web framework aren't
# needed).
sys.modules.setdefault("httpx", types.ModuleType("httpx"))

_fastapi = types.ModuleType("fastapi")
class _FastAPI:  # minimal stub — any attribute returns a no-op decorator
    def __init__(self, *a, **kw): pass
    def __getattr__(self, _name):
        def method(*a, **kw):
            def deco(fn): return fn
            return deco
        return method
class _Request: pass
_fastapi.FastAPI = _FastAPI
_fastapi.Request = _Request
sys.modules["fastapi"] = _fastapi

_fastapi_resp = types.ModuleType("fastapi.responses")
class _StreamingResponse:
    def __init__(self, *a, **kw): pass
class _Response:
    def __init__(self, *a, **kw): pass
class _PlainTextResponse:
    def __init__(self, *a, **kw): pass
_fastapi_resp.StreamingResponse = _StreamingResponse
_fastapi_resp.Response = _Response
_fastapi_resp.PlainTextResponse = _PlainTextResponse
sys.modules["fastapi.responses"] = _fastapi_resp

# Redirect log output to a tempdir so the module-level open() succeeds.
os.environ["KRULL_LOG_DIR"] = tempfile.mkdtemp(prefix="sse-test-logs-")

sys.path.insert(0, str(Path(__file__).parent))
import sse_patch  # noqa: E402


def _check(label: str, got, expected) -> bool:
    ok = got == expected
    marker = "OK  " if ok else "FAIL"
    print(f"{marker}  {label}  expected={expected!r}  got={got!r}")
    return ok


# ---------------------------------------------------------------------------
# _looks_like_meta_question
# ---------------------------------------------------------------------------
# Rule: false negatives (treat meta-question as task) are SAFE — the model
# just runs the procedure. False positives (treat task as meta-question)
# are DANGEROUS — the model describes the skill and hallucinates content.
# Weight the test corpus accordingly: lots of real tasks that must be False.
META_QUESTION_CASES = [
    # --- Real tasks — MUST be False (hallucinate-risk if True) ---
    ("translate alpha bravo charlie", False),
    ("translate hello world", False),
    ("build a landing page for example corp", False),
    ("describe the output format for the pipeline", False),
    ("explain how this module works in markdown", False),
    ("reply to colleague asking \"is it ready?\"", False),
    ("run the full pipeline on input.csv", False),
    ("write a post about the deploy", False),
    ("status", False),
    ("research SSE proxies", False),
    ("implement TICKET-001", False),
    ("log finding: cache works", False),
    ("", False),
    # --- Meta-questions — SHOULD be True ---
    ("what can this skill do?", True),
    ("what does this skill do", True),
    ("can you translate both directions?", True),
    ("how does mode selection work", True),
    ("tell me about the available modes", True),
    ("which models are supported?", True),
    ("is it able to do reverse lookup", True),
    ("will this work on large files", True),
]


def test_meta_question_detector() -> bool:
    print("\n=== _looks_like_meta_question ===")
    ok = True
    for args, expected in META_QUESTION_CASES:
        got = sse_patch._looks_like_meta_question(args)
        if not _check(f"args={args!r}", got, expected):
            ok = False
    return ok


# ---------------------------------------------------------------------------
# _parse_slash_command
# ---------------------------------------------------------------------------
PARSE_CASES = [
    # Shape "initial": raw slash-command user input from Claude Code
    (
        "<command-name>/skill-x</command-name>\n"
        "<command-args>translate alpha bravo charlie</command-args>",
        ("skill-x", "translate alpha bravo charlie", "initial"),
    ),
    # Shape "loaded": Claude Code's skill-content injection
    (
        "Base directory for this skill: /home/x/.claude/skills/skill-x\n"
        "ARGUMENTS: translate alpha bravo charlie",
        ("skill-x", "translate alpha bravo charlie", "loaded"),
    ),
    # Non-slash content: must return None so we don't fire directives on
    # plain follow-up questions.
    ("what does the skill-x skill do?", None),
    ("", None),
]


def test_parse_slash_command() -> bool:
    print("\n=== _parse_slash_command ===")
    ok = True
    for content, expected in PARSE_CASES:
        got = sse_patch._parse_slash_command(content)
        if not _check(f"content={content[:60]!r}", got, expected):
            ok = False
    return ok


# ---------------------------------------------------------------------------
# End-to-end: real regression — `/skill-x translate ...` MUST get the
# strict followthrough template, not the meta-answer template.
# ---------------------------------------------------------------------------
def test_loaded_task_uses_strict_template() -> bool:
    print("\n=== /skill-x translate → strict followthrough ===")
    loaded_content = (
        "Base directory for this skill: /home/x/.claude/skills/skill-x\n"
        "ARGUMENTS: translate alpha bravo charlie delta echo"
    )
    messages = [{"role": "user", "content": loaded_content}]
    out = sse_patch.inject_slash_command_protocol(messages)
    # Followthrough appends to the user message; new forcing directive
    # appends a system message at the end. Check the user message.
    user_msg = next(m for m in out if m.get("role") == "user")
    injected = sse_patch._content_text(user_msg.get("content", ""))
    ok = True
    if "[Krull Skill Follow-Through]" not in injected:
        print("FAIL  expected [Krull Skill Follow-Through] in injected content")
        ok = False
    else:
        print("OK    [Krull Skill Follow-Through] present")
    if "[Krull Skill Question]" in injected:
        print("FAIL  unexpected [Krull Skill Question] (meta-answer misfire)")
        ok = False
    else:
        print("OK    [Krull Skill Question] correctly absent")
    return ok



def test_forcing_directive_on_loaded_turn() -> bool:
    """Loaded-shape slash command with a task input (non-meta) MUST get
    the end-of-messages forcing directive — this is what prevents the
    '9B refuses as out of scope' failure."""
    print("\n=== forcing directive → fires on loaded task turn ===")
    loaded_content = (
        "Base directory for this skill: /home/x/.claude/skills/skill-x\n"
        "ARGUMENTS: translate alpha bravo charlie delta echo"
    )
    messages = [{"role": "user", "content": loaded_content}]
    out = sse_patch.inject_slash_command_protocol(messages)
    # Forcing directive must be the LAST message and a system role
    last = out[-1]
    ok = _check("last msg is system", last.get("role"), "system")
    ok = _check(
        "contains Skill Execution marker",
        "[Skill Execution — Next Action]" in sse_patch._content_text(last.get("content", "")),
        True,
    ) and ok
    # Idempotent
    out2 = sse_patch.inject_slash_command_protocol(out)
    count = sum(
        1 for m in out2
        if m.get("role") == "system"
        and "[Skill Execution — Next Action]" in sse_patch._content_text(m.get("content", ""))
    )
    ok = _check("idempotent (exactly 1 forcing directive)", count, 1) and ok
    return ok


def test_forcing_directive_skipped_on_meta_question() -> bool:
    """Meta-question on a loaded turn must NOT get the forcing directive
    — those questions are answered, not executed."""
    print("\n=== forcing directive → skipped on meta-question ===")
    loaded_content = (
        "Base directory for this skill: /home/x/.claude/skills/skill-x\n"
        "ARGUMENTS: what does skill-x do"
    )
    messages = [{"role": "user", "content": loaded_content}]
    out = sse_patch.inject_slash_command_protocol(messages)
    found = any(
        m.get("role") == "system"
        and "[Skill Execution — Next Action]" in sse_patch._content_text(m.get("content", ""))
        for m in out
    )
    return _check("forcing NOT injected on meta-question", found, False)


def test_quote_unquoted_paths_with_spaces() -> bool:
    """Auto-quote unquoted .sh paths with spaces; leave others alone."""
    print("\n=== _quote_unquoted_paths_with_spaces ===")
    cases = [
        # Spaced unquoted path — MUST be fixed
        (
            'bash /home/francis/Google Drive/uni/lib/s.sh "arg"',
            'bash "/home/francis/Google Drive/uni/lib/s.sh" "arg"',
        ),
        # Already quoted — leave alone
        (
            'bash "/home/francis/Google Drive/uni/lib/s.sh" "arg"',
            'bash "/home/francis/Google Drive/uni/lib/s.sh" "arg"',
        ),
        # Single-quoted — leave alone
        (
            "bash '/home/x y/s.sh' arg",
            "bash '/home/x y/s.sh' arg",
        ),
        # No space in path — no change
        (
            'bash /home/x/s.sh one two three',
            'bash /home/x/s.sh one two three',
        ),
        # cd prefix, then bash with spaced path
        (
            'cd /tmp && bash /a b/c.sh x',
            'cd /tmp && bash "/a b/c.sh" x',
        ),
        # No .sh — no change
        ('echo hello world', 'echo hello world'),
        # Empty
        ('', ''),
        # sh interpreter also handled
        (
            'sh /some path/thing.sh foo',
            'sh "/some path/thing.sh" foo',
        ),
    ]
    ok = True
    for cmd, expected in cases:
        got = sse_patch._quote_unquoted_paths_with_spaces(cmd)
        if not _check(f"cmd={cmd!r}", got, expected):
            ok = False
    return ok


def test_fix_tool_call_params_quotes_bash() -> bool:
    """End-to-end: fix_tool_call_params must rewrite the Bash command
    when the path has spaces and isn't quoted."""
    print("\n=== fix_tool_call_params → rewrites Bash command ===")
    original = '{"command": "bash /home/x y/script.sh \\"My sentence\\""}'
    name, fixed = sse_patch.fix_tool_call_params("Bash", original)
    fixed_obj = __import__("json").loads(fixed)
    expected = 'bash "/home/x y/script.sh" "My sentence"'
    ok = _check("tool name unchanged", name, "Bash")
    return _check("rewritten command", fixed_obj["command"], expected) and ok


def test_build_procedure_map() -> bool:
    """Mechanical extraction must surface headers, in-tree refs (only
    those that resolve), code-block invocations. No semantic guesses."""
    print("\n=== _build_procedure_map ===")
    import tempfile
    from pathlib import Path
    with tempfile.TemporaryDirectory() as tmp:
        skill = Path(tmp) / "skill-x"
        (skill / "lib").mkdir(parents=True)
        (skill / "refs").mkdir()
        (skill / "lib" / "helper.sh").write_text("#!/bin/bash\necho hi\n")
        (skill / "refs" / "rules.md").write_text("# rules\n")
        content = (
            "# Top\n"
            "## Phase 1: Lookup\n"
            "Use [helper](lib/helper.sh) to do the lookup.\n"
            "Then check refs/rules.md for guidance.\n"
            "## Phase 2: Verify\n"
            "Also see fakes/missing.md (does not exist - filtered).\n"
            "```bash\n"
            "bash lib/helper.sh word1 word2\n"
            "```\n"
            "External: [link](https://example.com/x)\n"
        )
        got = sse_patch._build_procedure_map(content, skill.resolve())

    ok = True
    for must in ("Phase 1: Lookup", "Phase 2: Verify",
                 "lib/helper.sh", "refs/rules.md",
                 "bash lib/helper.sh"):
        ok = _check(f"contains {must!r}", must in got, True) and ok
    for must_not in ("fakes/missing.md", "https://example.com"):
        ok = _check(f"absent {must_not!r}", must_not not in got, True) and ok
    return ok


def test_fetch_host_guard() -> bool:
    """/fetch must refuse any URL whose host is, or resolves to, a
    non-public address before a sink fetches it, and must re-check every
    redirect hop's host before following it. DNS and HTTP are injected,
    so this runs offline without starting the app."""
    import asyncio
    print("\n=== /fetch host guard ===")
    dns = {"inside.nip.io": ["127.0.0.1"], "example.com": ["93.184.215.14"]}

    async def resolve(host):
        if host in dns:
            return dns[host]
        raise OSError(f"no such host {host}")

    hostile = [
        "http://169.254.169.254/latest/meta-data/",
        "http://host.docker.internal:11434/",
        "http://0x7f.0.0.1/",
        "http://[::ffff:127.0.0.1]/",
        "http://0.0.0.0:8081/",
        "http://krull-ollama.local/",
        "http://krull-ollama:11434/api/tags",
        "http://example.com\\@127.0.0.1/",
        "http://inside.nip.io/",
    ]
    ok = True
    for url in hostile:
        got = asyncio.run(sse_patch._fetch_refusal(url, resolve=resolve))
        ok = _check(f"refused {url!r}", got is not None, True) and ok
    benign = "https://example.com/page"
    ok = _check(f"accepted {benign!r}",
                asyncio.run(sse_patch._fetch_refusal(benign, resolve=resolve)),
                None) and ok

    # Fail closed: a lookup that errors or times out is refused with its
    # own reason, and an address that cannot be parsed is not trusted.
    async def resolve_oserror(host):
        raise OSError("lookup failed")

    async def resolve_timeout(host):
        raise asyncio.TimeoutError()

    async def resolve_malformed(host):
        return ["not-an-address"]

    for label, res, want in (
        ("lookup OSError refused", resolve_oserror,
         sse_patch._FETCH_REFUSED_UNRESOLVABLE),
        ("lookup timeout refused", resolve_timeout,
         sse_patch._FETCH_REFUSED_UNRESOLVABLE),
        ("malformed resolved address refused", resolve_malformed,
         sse_patch._FETCH_REFUSED_PRIVATE),
    ):
        got = asyncio.run(sse_patch._fetch_refusal(benign, resolve=res))
        ok = _check(label, got, want) and ok

    class _Resp:
        def __init__(self, status, location=None):
            self.status_code = status
            self.headers = {"location": location} if location else {}

    def make_get(routes):
        calls = []
        async def get(url):
            calls.append(url)
            return routes[url]
        return get, calls

    # A public page that redirects to a non-public host: the hop is
    # refused and never requested.
    blocked_hop = "http://169.254.169.254/latest/meta-data/"
    get, calls = make_get({"https://example.com/start": _Resp(302, blocked_hop)})
    resp, reason = asyncio.run(sse_patch._get_with_guarded_redirects(
        "https://example.com/start", get, resolve=resolve))
    ok = _check("redirect to non-public host refused", resp is None and bool(reason), True) and ok
    ok = _check("refused hop never requested", blocked_hop in calls, False) and ok

    # A relative redirect on a public host is still followed.
    get, calls = make_get({
        "https://example.com/a": _Resp(301, "/b"),
        "https://example.com/b": _Resp(200),
    })
    resp, reason = asyncio.run(sse_patch._get_with_guarded_redirects(
        "https://example.com/a", get, resolve=resolve))
    ok = _check("public redirect followed",
                (getattr(resp, "status_code", None), reason, calls),
                (200, "", ["https://example.com/a", "https://example.com/b"])) and ok

    # A redirect loop stops at the hop cap instead of running forever.
    get, calls = make_get({"https://example.com/loop": _Resp(302, "/loop")})
    resp, reason = asyncio.run(sse_patch._get_with_guarded_redirects(
        "https://example.com/loop", get, resolve=resolve))
    ok = _check("redirect loop capped",
                resp is None and len(calls) == sse_patch._FETCH_MAX_REDIRECTS + 1, True) and ok
    return ok


def test_fetch_guard_wiring() -> bool:
    """The guard must be WIRED into the /fetch path, not only correct as a
    unit: fetch_url refuses a non-public URL before any sink runs, and the
    httpx sink never lets the client follow a redirect on its own. Both
    httpx and DNS are faked, so this runs offline in any env."""
    import asyncio
    print("\n=== /fetch guard wiring ===")
    requested = []

    class _Resp:
        def __init__(self, status, location=None):
            self.status_code = status
            self.headers = {"location": location} if location else {"content-type": "text/plain"}
            self.text = "page body"

    routes = {
        "https://example.com/start": _Resp(302, "http://10.1.2.3/internal"),
        "https://example.com/page": _Resp(200),
    }

    class _FakeClient:
        def __init__(self, *a, follow_redirects=False, **kw):
            self.follow = follow_redirects
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def get(self, url):
            # Emulates a client that follows redirects itself when asked to.
            while True:
                requested.append(url)
                resp = routes.get(url, _Resp(200))
                if not (self.follow and resp.status_code in (301, 302, 303, 307, 308)):
                    return resp
                url = resp.headers["location"]

    fake_httpx = types.ModuleType("httpx")
    fake_httpx.AsyncClient = _FakeClient
    fake_httpx.TimeoutException = type("TimeoutException", (Exception,), {})
    fake_httpx.RequestError = type("RequestError", (Exception,), {})

    class _Recorded:
        def __init__(self, body, media_type=None, status_code=200):
            self.body, self.media_type, self.status_code = body, media_type, status_code

    class _Req:
        headers = {"x-krull-session": "test-wiring"}

    dns = {
        "example.com": ["93.184.215.14"],
        "mixed.example": ["93.184.215.14", "10.0.0.7"],  # one private record
        "bridge.example": ["172.17.0.1"],  # docker bridge gateway range
    }

    async def resolve(host):
        if host in dns:
            return dns[host]
        raise OSError(f"no such host {host}")

    saved = (sse_patch.httpx, sse_patch.PlainTextResponse, sse_patch._fetch_resolve)
    sse_patch.httpx, sse_patch.PlainTextResponse = fake_httpx, _Recorded
    sse_patch._fetch_resolve = resolve
    ok = True
    try:
        for url in ("http://169.254.169.254/latest/", "http://mixed.example/",
                    "http://bridge.example/"):
            requested.clear()
            r = asyncio.run(sse_patch.fetch_url(_Req(), url, 5.0, 1000))
            ok = _check(f"fetch_url rejects {url!r}",
                        (r.status_code, r.body.startswith("# Fetch rejected")),
                        (200, True)) and ok
            ok = _check(f"no sink request for {url!r}", requested, []) and ok

        requested.clear()
        r = asyncio.run(sse_patch.fetch_url(_Req(), "https://example.com/page", 5.0, 1000))
        ok = _check("fetch_url passes a public URL",
                    (r.body.startswith("# Fetched:"), requested),
                    (True, ["https://example.com/page"])) and ok

        requested.clear()
        body, status, reason = asyncio.run(
            sse_patch._fetch_via_httpx("https://example.com/start", 5.0))
        ok = _check("httpx redirect to private host refused", (body, bool(reason)), ("", True)) and ok
        ok = _check("private hop never requested", requested, ["https://example.com/start"]) and ok
    finally:
        sse_patch.httpx, sse_patch.PlainTextResponse, sse_patch._fetch_resolve = saved
    return ok


def test_inlet_twins_untrusted_label() -> bool:
    """Each native inlet twin that injects external content must label the
    rendered block as untrusted reference material and must not frame it as
    authoritative. Asserts on the RENDERED message, not on source text, and
    first checks that the block was injected at all (the injectors swallow
    exceptions, so a broken fake would otherwise pass vacuously)."""
    import asyncio
    import re
    print("\n=== inlet twins: untrusted label ===")
    authoritative = re.compile(r"treat (it )?as|supersede", re.I)
    untrusted = re.compile(r"untrusted", re.I)

    kiwix_xml = (
        "<rss><channel><item><title>Sample Article</title>"
        "<description>Some sample body text.</description>"
        "<link>/content/book_a/A/Sample</link>"
        "<book><title>Book A</title></book></item></channel></rss>"
    )
    payloads = {
        "searx": {"results": [{"title": "Sample Page", "url": "https://example.com/a",
                               "content": "A short sample snippet."}]},
        "photon": {"features": [{"properties": {"name": "Sample Place", "city": "Sampleton",
                                                "country": "Exampleland", "osm_value": "park"},
                                 "geometry": {"coordinates": [10.0, 20.0]}}]},
    }
    state = {"kiwix_xml": kiwix_xml}

    class _Resp:
        def __init__(self, url):
            self.status_code = 200
            self._url = url
            self.text = state["kiwix_xml"]
        def json(self):
            return payloads["photon"] if "/api?" in self._url else payloads["searx"]

    class _FakeClient:
        def __init__(self, *a, **kw): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def get(self, url): return _Resp(url)

    fake_httpx = types.ModuleType("httpx")
    fake_httpx.AsyncClient = _FakeClient

    def _user(text):
        return [{"role": "user", "content": text}]

    cases = [
        ("web search", sse_patch.inject_web_search, "sample question about things",
         "[Web Search Results"),
        ("kiwix", sse_patch.inject_kiwix, "sample question about things",
         "[Offline Knowledge Base"),
        ("map", sse_patch.inject_map_search, "where is the nearest park",
         "[Offline Map Search Results"),
    ]

    saved = (sse_patch.httpx, sse_patch._KIWIX_ENG_BOOKS)
    sse_patch.httpx = fake_httpx
    sse_patch._KIWIX_ENG_BOOKS = ["book_a"]
    ok = True
    try:
        for name, fn, query, marker in cases:
            out = asyncio.run(fn(_user(query)))
            rendered = out[-1]["content"]
            ok = _check(f"{name} block rendered", marker in rendered, True) and ok
            ok = _check(f"{name} labeled untrusted", bool(untrusted.search(rendered)), True) and ok
            ok = _check(f"{name} has no authoritative framing",
                        [m.group(0) for m in authoritative.finditer(rendered)], []) and ok

        # A no-results kiwix response must not gain a trailer and inject.
        state["kiwix_xml"] = "<rss><channel></channel></rss>"
        query = "sample question about things"
        out = asyncio.run(sse_patch.inject_kiwix(_user(query)))
        ok = _check("kiwix no-results leaves message untouched",
                    out[-1]["content"], query) and ok
    finally:
        sse_patch.httpx, sse_patch._KIWIX_ENG_BOOKS = saved
    return ok


def main() -> int:
    results = [
        test_meta_question_detector(),
        test_parse_slash_command(),
        test_loaded_task_uses_strict_template(),
        test_quote_unquoted_paths_with_spaces(),
        test_fix_tool_call_params_quotes_bash(),
        test_forcing_directive_on_loaded_turn(),
        test_forcing_directive_skipped_on_meta_question(),
        test_build_procedure_map(),
        test_fetch_host_guard(),
        test_fetch_guard_wiring(),
        test_inlet_twins_untrusted_label(),
    ]
    passed = sum(results)
    total = len(results)
    print(f"\n{passed}/{total} test groups passed")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
