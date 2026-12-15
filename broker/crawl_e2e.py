"""
The Library's e2e crawler: build a text-only ZIM from a website zimit cannot
get through (CAPTCHA, bot walls, logins).

krull-home (lib/crawler.ts) runs this in a one-shot container of the
web-broker image, as the repo owner's uid, on the broker's internal network
only (no route out), with one bind mount: /output (data/crawl/<key>/). Every
page comes from the running broker's POST /crawl/page, which reads it with
e2e-proof-mcp (so through the broker's URL guard and egress proxy, with its
saved bot-wall clearances, and a headed solve window when solving is on).

Breadth-first from the seed, never leaving the scope (same scheme, host and
path prefix; fragments and query strings dropped), up to --limit pages. Then
one ZIM: every page as plain HTML (title, source link, the readable text, a
list of the crawled pages it links to), and an index page as the main page.
Progress goes to --progress as JSON for krull-home to show.

Exit codes: 0 built; 2 no page could be read; 3 the broker refused or failed.
"""

import argparse
import datetime
import html
import json
import os
import posixpath
import re
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib

# Links to files that are not pages: not queued.
_ASSET = re.compile(
    r"\.(png|jpe?g|gif|svg|webp|ico|css|js|mjs|json|xml|txt|pdf|zip|gz|tgz|xz|bz2|7z|tar|"
    r"mp4|webm|mp3|ogg|wav|woff2?|ttf|otf|eot|exe|dmg|deb|rpm|apk|iso|whl)$",
    re.IGNORECASE,
)
_SAFE = re.compile(r"[^A-Za-z0-9._~/-]")
# Seconds between page reads: one browser render each, so be gentle.
_PAUSE_S = 0.5


def normalize(url: str) -> str | None:
    """Scheme and host lowercased, fragment and query dropped, no trailing
    slash except the root. None for anything not http(s)."""
    try:
        p = urllib.parse.urlsplit(url)
    except ValueError:
        return None
    if p.scheme.lower() not in ("http", "https") or not p.hostname:
        return None
    path = p.path or "/"
    if len(path) > 1 and path.endswith("/"):
        path = path.rstrip("/") or "/"
    netloc = p.hostname.lower() + (f":{p.port}" if p.port else "")
    return urllib.parse.urlunsplit((p.scheme.lower(), netloc, path, "", ""))


def in_scope(url: str, scope: str) -> bool:
    """`url` (normalized) is the scope itself or below it."""
    s = scope.rstrip("/")
    return url == s or url.startswith(s + "/") or (scope.endswith("/") and url + "/" == scope)


class Broker:
    def __init__(self, base: str, api_key: str, session: str | None):
        self.url = base.rstrip("/") + "/crawl/page"
        self.api_key = api_key
        self.session = session
        # No proxies: the broker is on this network; nothing else is reachable.
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def page(self, url: str) -> dict:
        body = {"url": url}
        if self.session:
            body["session"] = self.session
        req = urllib.request.Request(
            self.url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}
        )
        if self.api_key:
            req.add_header("Authorization", f"Bearer {self.api_key}")
        # A page can take a render plus a 90 s solve window.
        with self.opener.open(req, timeout=420) as r:
            return json.loads(r.read().decode("utf-8"))


class Progress:
    def __init__(self, path: str):
        self.path = path

    def write(self, **doc) -> None:
        if not self.path:
            return
        tmp = f"{self.path}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(doc, f)
        os.replace(tmp, self.path)


def crawl(args, broker: Broker, progress: Progress) -> tuple[list[dict], int]:
    seed = normalize(args.seed)
    queue, seen, pages, failed = [seed], {seed}, [], 0
    first = True
    while queue and len(pages) < args.limit:
        url = queue.pop(0)
        try:
            r = broker.page(url)
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:300]
            if first:
                print(f"broker refused the seed: HTTP {e.code} {detail}", flush=True)
                sys.exit(3)
            print(f"FAIL {url}: HTTP {e.code} {detail}", flush=True)
            failed += 1
            continue
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            if first:
                print(f"cannot reach the broker at {broker.url}: {e}", flush=True)
                sys.exit(3)
            print(f"FAIL {url}: {e}", flush=True)
            failed += 1
            continue
        first = False
        status = r.get("fetch_status")
        text = (r.get("text") or "").strip()
        if status == "ok" and text:
            links = []
            for raw in r.get("links") or []:
                n = normalize(raw) if isinstance(raw, str) else None
                if not n or not in_scope(n, args.scope) or _ASSET.search(n):
                    continue
                links.append(n)
                if n not in seen:
                    seen.add(n)
                    queue.append(n)
            pages.append({"url": url, "title": (r.get("title") or "").strip() or url, "text": text, "links": links})
            print(f"OK   {url} ({len(text)} chars, {len(links)} in-scope links)", flush=True)
        else:
            failed += 1
            print(f"FAIL {url}: {status} {r.get('reason', '')}", flush=True)
        progress.write(stage="crawling", pages=len(pages), total=min(args.limit, len(seen)), failed=failed)
        time.sleep(_PAUSE_S)
    return pages, failed


def page_paths(pages: list[dict], scope: str) -> dict:
    """URL -> ZIM path under p/, from the URL's path below the scope."""
    base = urllib.parse.urlsplit(scope).path.rstrip("/")
    out, used = {}, set()
    for p in pages:
        rel = urllib.parse.urlsplit(p["url"]).path[len(base):].strip("/")
        slug = _SAFE.sub("_", urllib.parse.unquote(rel)) or "_home"
        slug = "/".join(part if part not in ("", ".", "..") else "_" for part in slug.split("/"))
        path, n = f"p/{slug}", 2
        while path in used:
            path, n = f"p/{slug}-{n}", n + 1
        used.add(path)
        out[p["url"]] = path
    return out


_STYLE = (
    "body{max-width:48rem;margin:0 auto;padding:1rem 1.25rem 3rem;font:16px/1.55 system-ui,sans-serif;"
    "color:#1d1d1f;background:#fff}a{color:#0a58ca}pre,code{white-space:pre-wrap}"
    ".src{font-size:.85rem;color:#555;overflow-wrap:anywhere}"
    "@media (prefers-color-scheme:dark){body{color:#e8e8e8;background:#161618}a{color:#7ab0ff}.src{color:#aaa}}"
)


def _doc(title: str, body: str) -> str:
    return (
        f"<!doctype html><html><head><meta charset=\"utf-8\">"
        f"<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
        f"<title>{html.escape(title)}</title><style>{_STYLE}</style></head><body>{body}</body></html>"
    )


def _paragraphs(text: str) -> str:
    out = []
    for block in re.split(r"\n\s*\n", text):
        block = block.strip()
        if block:
            out.append("<p>" + html.escape(block).replace("\n", "<br>") + "</p>")
    return "\n".join(out)


def render_page(p: dict, path: str, paths: dict, titles: dict) -> str:
    here = posixpath.dirname(path)
    rel = lambda target: posixpath.relpath(target, here or ".")  # noqa: E731
    linked = []
    for u in dict.fromkeys(p["links"]):
        if u in paths and u != p["url"]:
            linked.append(f"<li><a href=\"{html.escape(rel(paths[u]))}\">{html.escape(titles[u])}</a></li>")
    body = (
        f"<p class=\"src\"><a href=\"{html.escape(rel('index'))}\">Index</a> · "
        f"Source: <a href=\"{html.escape(p['url'])}\">{html.escape(p['url'])}</a></p>"
        f"<h1>{html.escape(p['title'])}</h1>\n{_paragraphs(p['text'])}"
    )
    if linked:
        body += "<h2>Linked pages</h2><ul>" + "".join(linked) + "</ul>"
    return _doc(p["title"], body)


def render_index(args, pages: list[dict], paths: dict) -> str:
    items = "".join(
        f"<li><a href=\"{html.escape(paths[p['url']])}\">{html.escape(p['title'])}</a> "
        f"<span class=\"src\">{html.escape(p['url'])}</span></li>"
        for p in sorted(pages, key=lambda p: p["url"])
    )
    body = (
        f"<h1>{html.escape(args.title)}</h1><p>{html.escape(args.description)}</p>"
        f"<p class=\"src\">Text-only copy of {html.escape(args.scope)}: {len(pages)} pages, "
        f"read with e2e-proof-mcp on {datetime.date.today().isoformat()}.</p><ul>{items}</ul>"
    )
    return _doc(args.title, body)


def png(size: int, rgb=(0x3a, 0x5a, 0x8c)) -> bytes:
    """A plain square PNG (the ZIM's required 48x48 illustration)."""
    row = b"\x00" + bytes(rgb) * size
    raw = row * size

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )


def write_zim(args, pages: list[dict], progress: Progress, failed: int) -> None:
    from libzim.writer import Creator, Hint, Item, StringProvider

    class Html(Item):
        def __init__(self, path, title, content):
            super().__init__()
            self._path, self._title, self._content = path, title, content

        def get_path(self):
            return self._path

        def get_title(self):
            return self._title

        def get_mimetype(self):
            return "text/html"

        def get_contentprovider(self):
            return StringProvider(self._content)

        def get_hints(self):
            return {Hint.FRONT_ARTICLE: True}

    paths = page_paths(pages, args.scope)
    titles = {p["url"]: p["title"] for p in pages}
    tmp = args.out + ".partial"
    if os.path.lexists(tmp):
        os.unlink(tmp)
    host = urllib.parse.urlsplit(args.seed).hostname or ""
    with Creator(tmp).config_indexing(True, "eng") as c:
        c.set_mainpath("index")
        c.add_metadata("Name", args.name)
        c.add_metadata("Title", args.title)
        c.add_metadata("Description", args.description)
        c.add_metadata("Language", "eng")
        c.add_metadata("Creator", host)
        c.add_metadata("Publisher", "Krull")
        c.add_metadata("Date", datetime.date.today().isoformat())
        c.add_metadata("Tags", "_category:other;_pictures:no;_videos:no;crawl")
        c.add_metadata("Source", args.seed)
        c.add_metadata("Scraper", "krull crawl_e2e (e2e-proof-mcp)")
        c.add_illustration(48, png(48))
        c.add_item(Html("index", args.title, render_index(args, pages, paths)))
        for i, p in enumerate(pages, 1):
            c.add_item(Html(paths[p["url"]], p["title"], render_page(p, paths[p["url"]], paths, titles)))
            if i % 25 == 0 or i == len(pages):
                progress.write(stage="writing", pages=len(pages), total=len(pages), failed=failed,
                               written=i, writeTotal=len(pages))
    os.replace(tmp, args.out)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[1])
    ap.add_argument("--broker", required=True)
    ap.add_argument("--seed", required=True)
    ap.add_argument("--scope", required=True)
    ap.add_argument("--limit", type=int, default=200)
    ap.add_argument("--name", required=True)
    ap.add_argument("--title", required=True)
    ap.add_argument("--description", default="")
    ap.add_argument("--out", required=True)
    ap.add_argument("--progress", default="")
    ap.add_argument("--session", default=None)
    args = ap.parse_args(argv)
    seed = normalize(args.seed)
    if not seed or not in_scope(seed, args.scope):
        print(f"the seed {args.seed} is not inside the scope {args.scope}", flush=True)
        return 2
    progress = Progress(args.progress)
    progress.write(stage="crawling", pages=0, total=1, failed=0)
    broker = Broker(args.broker, os.environ.get("BROKER_API_KEY", ""), args.session)
    started = time.time()
    pages, failed = crawl(args, broker, progress)
    print(f"crawl done: {len(pages)} pages read, {failed} failed, {time.time() - started:.0f}s", flush=True)
    if not pages:
        print("no page could be read; nothing to write", flush=True)
        return 2
    progress.write(stage="writing", pages=len(pages), total=len(pages), failed=failed, written=0, writeTotal=len(pages))
    write_zim(args, pages, progress, failed)
    print(f"wrote {args.out} ({os.path.getsize(args.out)} bytes)", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
