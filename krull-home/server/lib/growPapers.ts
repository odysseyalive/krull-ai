/**
 * The Autopoiesis research shelf: papers from arXiv, saved with one line on
 * why, downloaded, turned into text and searchable offline by the chat.
 *
 *   data/grow/docs/papers/<id>.md     the record, in git (grow.ts savePaper)
 *   data/grow-papers/<id>/paper.pdf   the PDF, outside git (PDFs are big)
 *   data/grow-papers/<id>/paper.txt   its text, page by page ("[page N]")
 *   data/grow-papers/<id>/paper.json  what was fetched and converted, and any error
 *
 * Network. krull-home never reaches arXiv itself. The search and the PDF
 * both go through krull-web-relay's two arXiv requests (POST /arxiv/query,
 * POST /arxiv/pdf), which build the arXiv URL themselves and send it through
 * krull-egress-proxy (web-relay/relay.py). The PDF is fetched by a child
 * process running as the repo owner, which streams the relay's answer into
 * data/grow-papers/<id>/ (size-capped, must start with %PDF-), so root never
 * holds or writes the bytes.
 *
 * PDF to text. pypdf (BSD-3-Clause, pure Python, pinned with its wheel's
 * hash) in a throwaway container: built from the Dockerfile text below,
 * never from a file in the repo; network "none", read-only root filesystem,
 * no capabilities, run as the repo owner, with only this paper's folder
 * mounted, after the same link checks as the crawler's bind mount. The
 * converter script is also text in this file, passed with python -I -c.
 * GROBID (Apache-2.0) would give better structure (sections, references)
 * but is a Java service with a multi-gigabyte image that would have to keep
 * running; pypdf is enough for plain searchable text.
 *
 * Search. The shelf is searched by a child running as the repo owner that
 * reads each paper.txt and ranks passages by the query's words (a small
 * tf-idf), so the chat can cite a page of a saved paper with no network at
 * all. Building the shelf into a ZIM for Kiwix would need a crawl and a
 * Kiwix restart for every paper; this needs neither.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { Readable } from "node:stream";
import { docker } from "./docker.js";
import { dockerfileTar, hostRepo, imageExists } from "./crawler.js";
import { type Owner, OwnerError, dropTo, repoOwner } from "./repoOwner.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";
const DATA = path.join(REPO, "data");
export const PAPERS_REL = "grow-papers";
/* krull-web-relay, on home-web (shared with nothing else); see web-relay/relay.py. */
const WEB_RELAY_URL = (process.env.WEB_RELAY_URL ?? "http://krull-web-relay:8140").replace(/\/+$/, "");

/** The relay's own cap is 40 MiB (RELAY_MAX_PDF_BYTES); the child stops at the same. */
const MAX_PDF_BYTES = 40 * 1024 * 1024;
const MAX_PAGES = 400;
const MAX_TEXT_CHARS = 3_000_000;
const QUERY_MS = 60_000;
const FETCH_MS = 150_000;
const CONVERT_MS = 5 * 60_000;
const WORKER_MS = 30_000;

/* ---------- Ids ---------- */

/** arXiv's two id formats, with an optional version (web-relay/relay.py ARXIV_ID_RE). */
export const ARXIV_ID_RE = /^(?:\d{4}\.\d{4,5}|[a-z][a-z-]{0,19}(?:\.[A-Z]{2})?\/\d{7})(?:v\d{1,3})?$/;

/** An arXiv id, URL or "arXiv:" reference as the bare id (with its version, if given), or null. */
export function arxivIdOf(value: string): string | null {
  const s = value.trim().replace(/^arxiv:\s*/i, "");
  const m = /^https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf)\/(.+?)(?:\.pdf)?\/?$/i.exec(s);
  const id = m ? m[1] : s;
  return ARXIV_ID_RE.test(id) ? id : null;
}

/** The shelf id for an arXiv paper (version left off, so one paper is one shelf entry). */
export function paperIdFor(arxivId: string): string {
  return `arxiv-${arxivId.replace(/v\d{1,3}$/, "").toLowerCase().replace(/[./]/g, "-")}`;
}

export const PAPER_ID_RE = /^arxiv-[a-z0-9-]{4,57}$/;

/* ---------- arXiv, through the relay ---------- */

export interface ArxivEntry {
  id: string;
  version: string;
  title: string;
  authors: string[];
  published: string;
  updated: string;
  summary: string;
  categories: string[];
  primary: string;
  abs: string;
  pdf: string;
}

export type ArxivResult = { ok: true; entries: ArxivEntry[] } | { ok: false; reason: string };

/** One arXiv search ({search, max}) or lookup ({ids}) through krull-web-relay. Never throws but on abort. */
export async function arxivQuery(
  body: { search: string; max?: number } | { ids: string[] },
  signal?: AbortSignal,
): Promise<ArxivResult> {
  let res: Response;
  let raw: string;
  try {
    res = await fetch(`${WEB_RELAY_URL}/arxiv/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(QUERY_MS)]) : AbortSignal.timeout(QUERY_MS),
    });
    raw = (await res.text()).slice(0, 4_000_000);
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, reason: `arXiv can't be searched right now (${(err as Error).message})` };
  }
  let data: Record<string, unknown> | null = null;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    /* below */
  }
  const reason = typeof data?.reason === "string" ? data.reason.slice(0, 300) : "";
  if (!data || data.status !== "ok" || !Array.isArray(data.entries)) {
    return { ok: false, reason: reason || `the relay answered HTTP ${res.status}` };
  }
  const s = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
  const entries = (data.entries as Array<Record<string, unknown>>)
    .map((e) => ({
      id: s(e.id, 60),
      version: s(e.version, 6),
      title: s(e.title, 500),
      authors: Array.isArray(e.authors) ? e.authors.map((a) => s(a, 200)).filter(Boolean).slice(0, 50) : [],
      published: s(e.published, 40),
      updated: s(e.updated, 40),
      summary: s(e.summary, 4000),
      categories: Array.isArray(e.categories) ? e.categories.map((c) => s(c, 40)).slice(0, 20) : [],
      primary: s(e.primary, 40),
      abs: "",
      pdf: "",
    }))
    .filter((e) => ARXIV_ID_RE.test(e.id) && /^(v\d{1,3})?$/.test(e.version))
    // Built here from the checked id, as the relay does.
    .map((e) => ({ ...e, abs: `https://arxiv.org/abs/${e.id}${e.version}`, pdf: `https://arxiv.org/pdf/${e.id}${e.version}` }));
  return { ok: true, entries };
}

/* ---------- The owner child: fetch, status, search, read ---------- */

/**
 * Reads {op, data, ...} on stdin and writes one JSON object; exit 3 is a
 * refusal. Every folder from data/ down must be a real folder (never a
 * symlink); files are opened O_NOFOLLOW|O_NONBLOCK and must be regular;
 * new files are written to an O_EXCL temp file and renamed into place.
 *
 * op "fetch" {id, arxiv, relay, max}: POST relay/arxiv/pdf, stream the
 * answer into paper.pdf (refusing past max bytes or without %PDF-), and
 * write paper.json. op "status" {ids}: each paper's file sizes and
 * paper.json. op "search" {ids, query, max}: the best passages across the
 * papers' text. op "read" {id, offset, chars}: a slice of one paper's text.
 */
const WORKER = `
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const C = fs.constants;
class Refusal extends Error {}
const refuse = (m) => { throw new Refusal(m); };
const ID = /^arxiv-[a-z0-9-]{4,57}$/;
const lst = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") return null; throw e; } };

// data/grow-papers/<id>, walked from data/ one part at a time; created when make is set.
function paperDir(data, id, make) {
  if (!ID.test(id)) refuse("not a paper id");
  const dataReal = fs.realpathSync(data);
  let p = dataReal;
  for (const part of ["grow-papers", id]) {
    p = path.join(p, part);
    let st = lst(p);
    if (!st) {
      if (!make) return null;
      fs.mkdirSync(p, 0o755);
      st = lst(p);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) refuse("data/" + path.relative(dataReal, p) + " is a symlink or not a folder");
  }
  if (fs.realpathSync(p) !== path.join(dataReal, "grow-papers", id)) refuse("data/grow-papers/" + id + " resolves somewhere else");
  return p;
}

function readFile(file, max) {
  let fd;
  try { fd = fs.openSync(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK); } catch (e) { return null; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}

function sizeOf(file) {
  const st = lst(file);
  return st && st.isFile() ? st.size : null;
}

function writeAtomic(dir, name, data) {
  const tmp = path.join(dir, "." + name + "." + crypto.randomBytes(8).toString("hex") + ".tmp");
  const fd = fs.openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o644);
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, path.join(dir, name));
}

async function fetchPdf(op) {
  const dir = paperDir(op.data, op.id, true);
  const res = await fetch(op.relay + "/arxiv/pdf", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: op.arxiv }), redirect: "error",
  });
  const type = res.headers.get("content-type") || "";
  if (!res.ok || !type.startsWith("application/pdf")) {
    let reason = "";
    try { reason = String(JSON.parse((await res.text()).slice(0, 4000)).reason || ""); } catch (_) {}
    return { error: reason ? reason.slice(0, 300) : "the relay answered HTTP " + res.status };
  }
  const tmp = path.join(dir, ".paper.pdf." + crypto.randomBytes(8).toString("hex") + ".tmp");
  const fd = fs.openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o644);
  const hash = crypto.createHash("sha256");
  let n = 0, head = Buffer.alloc(0), ok = false;
  try {
    for await (const chunk of res.body) {
      const b = Buffer.from(chunk);
      n += b.length;
      if (n > op.max) return { error: "the PDF is larger than " + Math.round(op.max / 1048576) + " MB" };
      if (head.length < 5) head = Buffer.concat([head, b]).subarray(0, 5);
      hash.update(b);
      fs.writeSync(fd, b);
    }
    if (head.toString("latin1") !== "%PDF-") return { error: "the download is not a PDF" };
    fs.fsyncSync(fd);
    ok = true;
  } finally {
    fs.closeSync(fd);
    if (!ok) { try { fs.unlinkSync(tmp); } catch (_) {} }
  }
  fs.renameSync(tmp, path.join(dir, "paper.pdf"));
  const sha256 = hash.digest("hex");
  writeAtomic(dir, "paper.json", JSON.stringify({ arxiv: op.arxiv, pdfBytes: n, sha256, fetched: new Date().toISOString() }, null, 2) + "\\n");
  return { bytes: n, sha256 };
}

function status(op) {
  const out = {};
  for (const id of op.ids) {
    const dir = paperDir(op.data, id, false);
    if (!dir) { out[id] = { exists: false, pdf: null, text: null, meta: null }; continue; }
    let meta = null;
    try { meta = JSON.parse(readFile(path.join(dir, "paper.json"), 64 << 10) || "null"); } catch (_) {}
    out[id] = { exists: true, pdf: sizeOf(path.join(dir, "paper.pdf")), text: sizeOf(path.join(dir, "paper.txt")), meta };
  }
  return out;
}

const STOP = new Set("the and for with that this from are was were has have had not but its into than then them they their what which when where who how why can could would should will about over also more most such only other some these those been being our your you use used using via per each both between under while".split(" "));
const words = (s) => (s.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) || []).filter((w) => !STOP.has(w));

function search(op) {
  const terms = [...new Set(words(op.query))].slice(0, 12);
  if (!terms.length) return { hits: [], searched: 0 };
  const passages = [];
  let searched = 0, total = 0;
  for (const id of op.ids) {
    const dir = paperDir(op.data, id, false);
    if (!dir) continue;
    const text = readFile(path.join(dir, "paper.txt"), 8 << 20);
    if (text === null) continue;
    total += text.length;
    if (total > 96 << 20) break;
    searched++;
    // Passages of about 1,200 characters, cut at line ends; a new page starts a new one.
    let at = 0, page = 1, cur = null;
    for (const ln of text.split("\\n")) {
      const pm = /^\\[page (\\d+)\\]$/.exec(ln);
      if (pm) page = Number(pm[1]);
      if (!cur || pm || cur.text.length >= 1200) {
        cur = { id, offset: at, page, text: ln };
        passages.push(cur);
      } else cur.text += "\\n" + ln;
      at += ln.length + 1;
    }
  }
  const df = new Map();
  const lows = passages.map((p) => p.text.toLowerCase());
  for (const t of terms) df.set(t, lows.filter((l) => l.includes(t)).length);
  const scored = [];
  passages.forEach((p, k) => {
    let score = 0, matched = 0;
    for (const t of terms) {
      const d = df.get(t);
      if (!d) continue;
      let tf = 0, i = -1;
      while ((i = lows[k].indexOf(t, i + 1)) >= 0 && tf < 50) tf++;
      if (!tf) continue;
      matched++;
      score += (1 + Math.log(tf)) * Math.log(1 + passages.length / d);
    }
    if (score > 0) scored.push({ score: score * matched, p });
  });
  scored.sort((a, b) => b.score - a.score);
  const hits = [];
  const perPaper = new Map();
  for (const { p } of scored) {
    if ((perPaper.get(p.id) || 0) >= 2) continue;
    perPaper.set(p.id, (perPaper.get(p.id) || 0) + 1);
    hits.push({ id: p.id, offset: p.offset, page: p.page, text: p.text.slice(0, 1200) });
    if (hits.length >= op.max) break;
  }
  return { hits, searched };
}

function read(op) {
  const dir = paperDir(op.data, op.id, false);
  const text = dir ? readFile(path.join(dir, "paper.txt"), 8 << 20) : null;
  if (text === null) return { missing: true };
  const offset = Math.max(0, Math.min(op.offset | 0, text.length));
  return { total: text.length, offset, text: text.slice(offset, offset + op.chars) };
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", async () => {
  let out;
  try {
    const op = JSON.parse(input);
    out = op.op === "fetch" ? await fetchPdf(op) : op.op === "status" ? status(op) : op.op === "search" ? search(op) : op.op === "read" ? read(op) : refuse("unknown op");
  } catch (e) {
    process.stderr.write(String((e && e.message) || e));
    process.exitCode = e instanceof Refusal ? 3 : 1;
    return;
  }
  process.stdout.write(JSON.stringify(out));
});
`;

export class ShelfError extends Error {}

async function owner(): Promise<Owner> {
  try {
    return await repoOwner();
  } catch (err) {
    if (err instanceof OwnerError) throw new ShelfError(`nothing can run as the repo owner: ${err.message}`);
    throw err;
  }
}

function runWorker<T>(op: Record<string, unknown>, timeoutMs = WORKER_MS): Promise<T> {
  return owner().then(
    (who) =>
      new Promise<T>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          ["-e", WORKER],
          {
            env: { PATH: process.env.PATH ?? "" },
            cwd: "/",
            timeout: timeoutMs,
            killSignal: "SIGTERM",
            maxBuffer: 8 * 1024 * 1024,
            // uid and gid only, never the socket's group (see repoOwner.ts).
            ...dropTo(who),
          },
          (err, stdout, stderr) => {
            const e = err as { code?: unknown; killed?: boolean } | null;
            if (!e) {
              try {
                return resolve(JSON.parse(stdout) as T);
              } catch {
                return reject(new ShelfError("the shelf helper answered with something unreadable"));
              }
            }
            const why = stderr.trim().slice(0, 500);
            if (e.killed) reject(new ShelfError(`the shelf helper did not finish within ${timeoutMs / 1000} s`));
            else reject(new ShelfError(why || `the shelf helper failed (${String(e.code ?? "signal")})`));
          },
        );
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(JSON.stringify({ ...op, data: DATA }));
      }),
  );
}

/* ---------- PDF to text: pypdf in a container with no network ---------- */

/** python:3.12-alpine pinned by digest (as web-relay), plus pypdf pinned by its wheel's sha256. */
export const PAPER_TEXT_IMAGE = "krull-paper-text:pypdf-7.2.0";
const PAPER_TEXT_DOCKERFILE = `FROM python:3.12-alpine@sha256:bc21b0346f531d55bcf3759f1f03df668fa0f0ba6bb1f5fa50f395f9dd680ea7
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
RUN printf 'pypdf==7.2.0 --hash=sha256:5edb9b033dd55cecead9303370e6854c1a3b979669bde1c46024cde0228405b1\\n' > /tmp/req.txt \\
 && pip install --no-cache-dir --no-deps --require-hashes -r /tmp/req.txt \\
 && rm /tmp/req.txt
USER 65534:65534
`;

/**
 * Run in the container, as python -I -c, with this paper's folder at
 * /paper: paper.pdf in, paper.txt and paper.json out (temp file, then
 * rename; a symlink is never opened). argv: max pages, max characters.
 */
const CONVERTER = `
import json, os, re, secrets, stat, sys
D = "/paper"
MAX_PAGES, MAX_CHARS = int(sys.argv[1]), int(sys.argv[2])

def read_meta():
    try:
        fd = os.open(os.path.join(D, "paper.json"), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return {}
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            return {}
        try:
            m = json.loads(f.read(65536))
            return m if isinstance(m, dict) else {}
        except ValueError:
            return {}

def write(name, data):
    tmp = os.path.join(D, "." + name + "." + secrets.token_hex(8) + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    os.replace(tmp, os.path.join(D, name))

def done(meta, out, code):
    meta.update(out)
    write("paper.json", (json.dumps(meta, indent=2) + "\\n").encode())
    print(json.dumps(out))
    sys.exit(code)

meta = read_meta()
for k in ("error", "pages", "pagesRead", "textChars", "converted", "converter"):
    meta.pop(k, None)
try:
    from pypdf import PdfReader, __version__ as pypdf_version
    fd = os.open(os.path.join(D, "paper.pdf"), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    f = os.fdopen(fd, "rb")
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        done(meta, {"error": "paper.pdf is not a regular file"}, 2)
    reader = PdfReader(f)
    if reader.is_encrypted:
        reader.decrypt("")
    pages = len(reader.pages)
    parts, total = [], 0
    for i in range(min(pages, MAX_PAGES)):
        try:
            t = reader.pages[i].extract_text() or ""
        except Exception:
            t = ""
        t = re.sub(r"[\\x00-\\x08\\x0b-\\x1f\\x7f]", "", t)
        t = re.sub(r"(\\w)-\\n(\\w)", r"\\1\\2", t)
        t = re.sub(r"[ \\t]+", " ", t)
        t = re.sub(r"\\n{3,}", "\\n\\n", t).strip()
        parts.append("[page %d]\\n%s" % (i + 1, t))
        total += len(t)
        if total > MAX_CHARS:
            break
    text = "\\n\\n".join(parts)[:MAX_CHARS]
    if total < 200:
        done(meta, {"error": "no text layer was found (a scanned paper?), so there is nothing to search", "pages": pages}, 2)
    write("paper.txt", text.encode("utf-8", "replace"))
    done(meta, {"pages": pages, "pagesRead": len(parts), "textChars": len(text), "converter": "pypdf " + pypdf_version,
                "converted": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat()}, 0)
except SystemExit:
    raise
except Exception as e:
    done(meta, {"error": ("%s: %s" % (type(e).__name__, e))[:300]}, 2)
`;

async function ensureConverterImage(): Promise<void> {
  if (await imageExists(PAPER_TEXT_IMAGE)) return;
  const stream = await docker.buildImage(Readable.from([dockerfileTar(PAPER_TEXT_DOCKERFILE)]), {
    t: PAPER_TEXT_IMAGE,
    pull: true,
    rm: true,
    forcerm: true,
  });
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(stream, (err: Error | null, out: Array<{ error?: string }>) => {
      if (err) return reject(err);
      const bad = out.find((o) => o.error);
      if (bad) return reject(new Error(bad.error));
      resolve();
    });
  });
  if (!(await imageExists(PAPER_TEXT_IMAGE))) throw new Error(`building ${PAPER_TEXT_IMAGE} finished without the image`);
}

/**
 * data/grow-papers/<id> as a bind source: every part a real folder (no
 * symlink) owned by the repo owner, and its realpath the expected one.
 */
async function checkBindSource(who: Owner, id: string): Promise<string> {
  let p = REPO;
  for (const part of ["data", PAPERS_REL, id]) {
    p = path.join(p, part);
    const st = await fs.lstat(p);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${path.relative(REPO, p)} is a symlink or not a folder; refusing to mount it`);
    if (st.uid !== who.uid) throw new Error(`${path.relative(REPO, p)} is not owned by the repo owner; refusing to mount it`);
  }
  const real = await fs.realpath(p);
  if (real !== path.join(await fs.realpath(REPO), "data", PAPERS_REL, id)) {
    throw new Error(`data/${PAPERS_REL}/${id} resolves to ${real}; refusing to mount it`);
  }
  return p;
}

/** Docker's multiplexed log stream (8-byte frame headers) as plain stdout text. */
function demuxStdout(buf: Buffer): string {
  let out = "";
  let at = 0;
  while (at + 8 <= buf.length) {
    const size = buf.readUInt32BE(at + 4);
    if (buf[at] === 1) out += buf.subarray(at + 8, at + 8 + size).toString("utf8");
    at += 8 + size;
  }
  return out;
}

async function convert(id: string): Promise<void> {
  const who = await owner();
  await ensureConverterImage();
  const source = await checkBindSource(who, id);
  const bind = `${path.join(await hostRepo(), path.relative(REPO, source))}:/paper`;
  const name = `krull-paper-text-${id}`.slice(0, 63);
  await docker.getContainer(name).remove({ force: true }).catch(() => undefined);
  const container = await docker.createContainer({
    name,
    Image: PAPER_TEXT_IMAGE,
    Cmd: ["python", "-I", "-c", CONVERTER, String(MAX_PAGES), String(MAX_TEXT_CHARS)],
    Env: ["HOME=/tmp"],
    User: `${who.uid}:${who.gid}`,
    WorkingDir: "/paper",
    Labels: { "krull.paper": id },
    NetworkDisabled: true,
    HostConfig: {
      NetworkMode: "none",
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      PidsLimit: 64,
      Memory: 2 * 1024 * 1024 * 1024,
      Tmpfs: { "/tmp": "rw,noexec,nosuid,size=64m" },
      Binds: [bind],
      AutoRemove: false,
    },
  });
  try {
    await container.start();
    const timer = setTimeout(() => void container.kill().catch(() => undefined), CONVERT_MS);
    let code: number;
    try {
      code = ((await container.wait()) as { StatusCode: number }).StatusCode;
    } finally {
      clearTimeout(timer);
    }
    const logs = (await container.logs({ stdout: true, stderr: false })) as unknown as Buffer;
    const last = demuxStdout(Buffer.isBuffer(logs) ? logs : Buffer.from(String(logs))).trim().split("\n").pop() ?? "";
    let out: { error?: string } = {};
    try {
      out = JSON.parse(last) as { error?: string };
    } catch {
      /* below */
    }
    if (code !== 0) throw new Error(out.error ?? (code === 137 ? `the conversion took over ${CONVERT_MS / 60_000} minutes and was stopped` : `the converter stopped (exit ${code})`));
  } finally {
    await container.remove({ force: true }).catch(() => undefined);
  }
}

/* ---------- Jobs: download, then convert, one paper at a time ---------- */

export type PaperStage = "queued" | "fetching" | "converting";

const jobs = new Map<string, PaperStage>();
/** The last failure per paper since krull-home started (paper.json keeps the converter's). */
const failures = new Map<string, string>();
let queue: Promise<unknown> = Promise.resolve();

export function isPaperBusy(id: string): boolean {
  return jobs.has(id);
}

/**
 * Download a shelf paper's PDF (by its versioned arXiv id) and turn it into
 * text, in the background. A paper already queued is left as it is.
 */
export function startPaperJob(id: string, arxiv: string): boolean {
  if (!PAPER_ID_RE.test(id) || !ARXIV_ID_RE.test(arxiv) || jobs.has(id)) return false;
  jobs.set(id, "queued");
  failures.delete(id);
  queue = queue.then(async () => {
    try {
      jobs.set(id, "fetching");
      const got = await runWorker<{ error?: string; bytes?: number }>(
        { op: "fetch", id, arxiv, relay: WEB_RELAY_URL, max: MAX_PDF_BYTES },
        FETCH_MS,
      );
      if (got.error) throw new Error(got.error);
      jobs.set(id, "converting");
      await convert(id);
    } catch (err) {
      failures.set(id, (err as Error).message.slice(0, 300));
      console.error(`[grow-papers] ${id}:`, (err as Error).message);
    } finally {
      jobs.delete(id);
    }
  });
  return true;
}

/* ---------- What the shelf shows ---------- */

export interface PaperFiles {
  /** Bytes, or null when the file is not there. */
  pdf: number | null;
  text: number | null;
  pages?: number;
  textChars?: number;
  converter?: string;
  /** Why the last download or conversion failed. */
  error?: string;
  /** Running now. */
  stage?: PaperStage;
}

interface StatusRow {
  exists: boolean;
  pdf: number | null;
  text: number | null;
  meta: Record<string, unknown> | null;
}

/** Each paper's files on disk, with any job running and the last failure. */
export async function paperFiles(ids: string[]): Promise<Record<string, PaperFiles>> {
  const good = ids.filter((id) => PAPER_ID_RE.test(id));
  const rows = good.length ? await runWorker<Record<string, StatusRow>>({ op: "status", ids: good }) : {};
  const out: Record<string, PaperFiles> = {};
  for (const id of good) {
    const r = rows[id];
    const m = r?.meta ?? {};
    const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const f: PaperFiles = { pdf: r?.pdf ?? null, text: r?.text ?? null };
    if (num(m.pages) !== undefined) f.pages = num(m.pages);
    if (num(m.textChars) !== undefined) f.textChars = num(m.textChars);
    if (typeof m.converter === "string") f.converter = m.converter.slice(0, 60);
    const err = failures.get(id) ?? (typeof m.error === "string" ? m.error.slice(0, 300) : undefined);
    if (err) f.error = err;
    const stage = jobs.get(id);
    if (stage) f.stage = stage;
    out[id] = f;
  }
  return out;
}

export interface ShelfHit {
  id: string;
  offset: number;
  page: number;
  text: string;
}

/** The best passages for a query across these papers' text. Read-only. */
export async function searchShelf(ids: string[], query: string, max = 5): Promise<{ hits: ShelfHit[]; searched: number }> {
  const good = ids.filter((id) => PAPER_ID_RE.test(id));
  if (!good.length) return { hits: [], searched: 0 };
  return runWorker({ op: "search", ids: good, query: query.slice(0, 400), max });
}

/** A slice of one paper's text. Read-only. */
export async function readShelf(
  id: string,
  offset: number,
  chars: number,
): Promise<{ missing?: boolean; total?: number; offset?: number; text?: string }> {
  if (!PAPER_ID_RE.test(id)) return { missing: true };
  return runWorker({ op: "read", id, offset: Math.max(0, Math.floor(offset)), chars: Math.max(1, Math.floor(chars)) });
}
