/**
 * Export and restore of data/grow, the Grow page's documents (grow.ts).
 *
 * An export is one zip:
 *   manifest.json   what it is: format, the commit it was taken at, counts
 *   grow.bundle     `git bundle` of data/grow's history (HEAD and its branch)
 *   files/...       the documents at that commit, for reading without git
 *   README.txt      how to restore it, by the page or by hand
 *
 * Why a git bundle and not a zip of the folder with its .git: a restore
 * from a bundle builds a new .git with `git init` and takes only objects
 * and one ref from the upload. A zipped .git would hand the upload git's
 * config, hooks, info/alternates, packed refs and index, each of which can
 * point git at other files or run a program, and every one would need its
 * own check. Bundle objects are checked by `git fsck --strict`, and the
 * tree is checked (regular files only, plain paths, grow.json present)
 * before git writes a single file of it. The bundle is also one stored
 * file, so the zip holds no paths the restore has to trust.
 *
 * Root never opens anything under data/: the upload is parsed in memory
 * (growArchive.ts), and the bundle is written, unpacked, checked and moved
 * into place by children running as the repo owner, like every other Grow
 * write. The steps:
 *   1. a staging folder, data/.grow-restore-<random>/, with the bundle and
 *      a fresh repo beside it;
 *   2. git checks the bundle, unbundles it, fscks it, and the tree is
 *      checked; only then is it checked out in the staging repo;
 *   3. under the write lock: the current data/grow (uncommitted files and
 *      all) is renamed to data/grow.bak-<stamp>, and the staging repo is
 *      renamed to data/grow. Both are renames inside data/, so each one is
 *      all or nothing, and a failed second rename puts the first one back.
 * A preview runs steps 1 and 2 and removes the staging folder.
 */
import path from "node:path";
import {
  GROW_DIR,
  GROW_JSON,
  GrowConflictError,
  GrowInputError,
  GrowUnsafeRepoError,
  RESTORE_PREFIX,
  git,
  gitRaw,
  hasRepo,
  normalizeGrowFile,
  readTexts,
  repoOwner,
  withLock,
} from "./grow.js";
import { runNodeAsOwner } from "./repoOwner.js";
import { ArchiveError, readZip, safeEntryName, writeZip, type ZipInput } from "./growArchive.js";

const DATA_DIR = path.dirname(GROW_DIR);
export const EXPORT_FORMAT = "krull-grow-export";
const EXPORT_VERSION = 1;
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** Bundles and fsck on a large history can take longer than a commit. */
const BUNDLE_TIMEOUT_MS = 120_000;

/* ---------- Shapes ---------- */

export interface ExportManifest {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  /** ISO time the export was made. */
  created: string;
  /** The commit the bundle's HEAD names. */
  head: string;
  branch: string;
  commits: number;
  files: number;
  /** Paths with uncommitted changes when it was made: not in the export. */
  uncommitted: string[];
}

/** What a set of Grow documents holds, shown on both sides of the restore question. */
export interface GrowSummary {
  exists: boolean;
  /** HEAD's commit, or null when there is no repo or no commit yet. */
  head: string | null;
  commits: number;
  lastChange: { date: string; subject: string } | null;
  theories: number;
  proofs: number;
  stages: number;
  files: number;
  /** Uncommitted paths (current side only). */
  uncommitted: number;
  /** When the export was made (incoming side only). */
  exported?: string;
}

/* ---------- Export ---------- */

function countDocs(raw: string | null): { theories: number; proofs: number; stages: number } {
  if (raw === null) return { theories: 0, proofs: 0, stages: 0 };
  let g;
  try {
    g = normalizeGrowFile(JSON.parse(raw));
  } catch {
    throw new GrowInputError(`${GROW_JSON} is not valid JSON`);
  }
  return {
    theories: g.theories.length,
    proofs: g.theories.reduce((n, t) => n + t.proofs.length, 0),
    stages: g.stages.length,
  };
}

/** Paths `git status` reports, renames as two paths. */
function statusPaths(out: string): string[] {
  return out.split("\0").filter(Boolean).map((rec) => rec.slice(3));
}

/** HEAD's commit in data/grow, or null when there is no repo or no commit. */
async function currentHead(): Promise<string | null> {
  if (!(await hasRepo())) return null;
  try {
    return (await git(["rev-parse", "--verify", "-q", "HEAD^{commit}"])).trim() || null;
  } catch (err) {
    if (err instanceof GrowUnsafeRepoError) throw err;
    return null;
  }
}

interface TreeFile {
  mode: string;
  sha: string;
  path: string;
}

/** `git ls-tree -r -z` output as records. */
function parseTree(out: string): TreeFile[] {
  return out
    .split("\0")
    .filter(Boolean)
    .map((rec) => {
      const tab = rec.indexOf("\t");
      const [mode, type, sha] = rec.slice(0, tab).split(" ");
      return { mode: type === "blob" ? mode : `${mode} ${type}`, sha, path: rec.slice(tab + 1) };
    });
}

/** Contents of each blob, by `git cat-file --batch` in one run. */
async function readBlobs(dir: string, shas: string[]): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  if (!shas.length) return out;
  const buf = await gitRaw(dir, ["cat-file", "--batch"], { input: Buffer.from(shas.join("\n") + "\n") });
  let p = 0;
  while (p < buf.length) {
    const nl = buf.indexOf(0x0a, p);
    if (nl < 0) break;
    const [sha, type, size] = buf.toString("utf8", p, nl).split(" ");
    if (type !== "blob") throw new Error(`git cat-file: ${sha} is not a blob`);
    const n = Number(size);
    out.set(sha, buf.subarray(nl + 1, nl + 1 + n));
    p = nl + 1 + n + 1;
  }
  return out;
}

function readme(m: ExportManifest): string {
  return `Krull Grow export
=================

A copy of data/grow, the documents behind the Autopoiesis page, made ${m.created}.
It holds ${m.commits} commit${m.commits === 1 ? "" : "s"} of history, up to ${m.head.slice(0, 12)}.

To restore it, open the Autopoiesis page in Krull Home, go to "Save and restore"
and choose this file. The page shows what will be replaced and asks first.
Whatever is in data/grow then is moved to data/grow.bak-<date>, not deleted.

What's inside:
  grow.bundle    the whole git history (a restore uses only this)
  files/         the documents as of the last commit, to read without git
  manifest.json  what this export is

To restore by hand instead:
  git clone -b ${m.branch} grow.bundle grow
${m.uncommitted.length ? `\nNot included (uncommitted when this was made):\n${m.uncommitted.map((p) => `  ${p}`).join("\n")}\n` : ""}`;
}

/**
 * The whole of data/grow's history as one zip, taken under the write lock
 * so no page save lands halfway through. Uncommitted changes are not in it;
 * the manifest lists them.
 */
export function exportGrow(): Promise<{ zip: Buffer; manifest: ExportManifest }> {
  return withLock(async () => {
    const head = await currentHead();
    if (!head) throw new GrowInputError("there is nothing to export yet: data/grow has no commits");
    let branch = "";
    try {
      branch = (await git(["symbolic-ref", "--short", "-q", "HEAD"])).trim();
    } catch {
      /* detached HEAD: the bundle carries HEAD alone */
    }
    const commits = Number((await git(["rev-list", "--count", head])).trim());
    const uncommitted = statusPaths(
      await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]),
    );
    const bundle = await gitRaw(
      GROW_DIR,
      ["bundle", "create", "-q", "-", "HEAD", ...(branch ? [`refs/heads/${branch}`] : [])],
      { timeoutMs: BUNDLE_TIMEOUT_MS },
    );
    const tree = parseTree((await gitRaw(GROW_DIR, ["ls-tree", "-r", "-z", "--full-tree", head])).toString("utf8"));
    const blobs = tree.filter((f) => f.mode === "100644" || f.mode === "100755");
    const contents = await readBlobs(GROW_DIR, [...new Set(blobs.map((f) => f.sha))]);

    const manifest: ExportManifest = {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      created: new Date().toISOString(),
      head,
      branch: branch || "main",
      commits,
      files: tree.length,
      uncommitted,
    };
    const entries: ZipInput[] = [
      { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2) + "\n") },
      { name: "README.txt", data: Buffer.from(readme(manifest)) },
      { name: "grow.bundle", data: bundle, store: true },
    ];
    // A name the zip format here does not allow stays in the bundle; only its readable copy is left out.
    for (const f of blobs) {
      const name = `files/${f.path}`;
      if (safeEntryName(name)) entries.push({ name, data: contents.get(f.sha) ?? Buffer.alloc(0) });
    }
    return { zip: writeZip(entries), manifest };
  });
}

/* ---------- Reading an upload (in memory) ---------- */

interface Upload {
  manifest: ExportManifest;
  bundle: Buffer;
}

/** The zip's manifest and bundle, after every structural check. Nothing is written. */
export function readUpload(buf: Buffer): Upload {
  const entries = readZip(buf);
  let manifestRaw: Buffer | null = null;
  let bundle: Buffer | null = null;
  for (const e of entries) {
    if (e.name === "manifest.json") manifestRaw = e.read();
    else if (e.name === "grow.bundle") bundle = e.read();
    else if (e.name === "README.txt" || e.name === "files/" || e.name.startsWith("files/")) continue;
    else throw new ArchiveError(`this doesn't look like a Grow export: it holds ${JSON.stringify(e.name.slice(0, 120))}`);
  }
  if (!manifestRaw || !bundle) throw new ArchiveError("this doesn't look like a Grow export: manifest.json or grow.bundle is missing");
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(manifestRaw.toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new ArchiveError("this doesn't look like a Grow export: manifest.json is not valid JSON");
  }
  if (!m || typeof m !== "object" || m.format !== EXPORT_FORMAT) {
    throw new ArchiveError("this doesn't look like a Grow export: manifest.json names another format");
  }
  if (m.version !== EXPORT_VERSION) throw new ArchiveError(`this export is format version ${String(m.version)}; this Krull reads version ${EXPORT_VERSION}`);
  if (typeof m.head !== "string" || !SHA_RE.test(m.head)) throw new ArchiveError("manifest.json has no valid head commit");
  const head = bundle.subarray(0, 16).toString("latin1");
  if (head !== "# v2 git bundle\n" && head !== "# v3 git bundle\n") throw new ArchiveError("grow.bundle is not a git bundle");
  const manifest: ExportManifest = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    created: typeof m.created === "string" ? m.created.slice(0, 40) : "",
    head: m.head,
    branch: "main",
    commits: 0,
    files: 0,
    uncommitted: [],
  };
  return { manifest, bundle };
}

/* ---------- Owner children: staging, cleanup, swap ---------- */

/**
 * Run as the repo owner. {data, prefix, bundle (base64)}: data must be a
 * real folder; makes data/<prefix><random>/ (mode 0700) holding repo/ and
 * grow.bundle (O_EXCL|O_NOFOLLOW) and prints that folder's path.
 */
const STAGER = `
const fs = require("fs"), path = require("path");
const C = fs.constants;
const refuse = (msg) => { process.stderr.write(msg); process.exit(3); };
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { buf += d; });
process.stdin.on("end", () => {
  try {
    const { data, prefix, bundle } = JSON.parse(buf);
    const st = fs.lstatSync(data);
    if (st.isSymbolicLink() || !st.isDirectory()) refuse("data/ is a symlink or not a directory");
    const dir = fs.mkdtempSync(path.join(data, prefix));
    fs.mkdirSync(path.join(dir, "repo"), 0o755);
    const fd = fs.openSync(path.join(dir, "grow.bundle"), C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
    try { fs.writeSync(fd, Buffer.from(bundle, "base64")); } finally { fs.closeSync(fd); }
    process.stdout.write(dir);
  } catch (e) {
    process.stderr.write(String((e && e.message) || e));
    process.exit(1);
  }
});
`;

/**
 * Run as the repo owner. {data, prefix, dir}: removes dir when it is a real
 * folder directly in data/ named <prefix>*. rmSync removes links, never
 * what they point at.
 */
const REMOVER = `
const fs = require("fs"), path = require("path");
const refuse = (msg) => { process.stderr.write(msg); process.exit(3); };
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { buf += d; });
process.stdin.on("end", () => {
  try {
    const { data, prefix, dir } = JSON.parse(buf);
    if (path.dirname(dir) !== data || !path.basename(dir).startsWith(prefix)) refuse("not a restore staging folder");
    let st;
    try { st = fs.lstatSync(dir); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    if (st.isSymbolicLink() || !st.isDirectory()) refuse("the staging folder is a symlink or not a directory");
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    process.stderr.write(String((e && e.message) || e));
    process.exit(1);
  }
});
`;

/**
 * Run as the repo owner. {data, grow, staging, backup}: renames data/grow
 * (a real folder, when there is one) to data/<backup>, then staging/repo
 * to data/grow, putting the first back if the second fails; then removes
 * the staging folder. Prints {"backup": name or null}.
 */
const SWAPPER = `
const fs = require("fs"), path = require("path");
const refuse = (msg) => { process.stderr.write(msg); process.exit(3); };
const lstatOrNull = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { buf += d; });
process.stdin.on("end", () => {
  try {
    const { data, grow, staging, backup } = JSON.parse(buf);
    const top = lstatOrNull(data);
    if (!top || top.isSymbolicLink() || !top.isDirectory()) refuse("data/ is a symlink or not a directory");
    if (path.dirname(grow) !== data || path.dirname(staging) !== data || backup.includes("/")) refuse("unexpected paths");
    const repo = path.join(staging, "repo");
    const r = lstatOrNull(repo);
    if (!r || r.isSymbolicLink() || !r.isDirectory()) refuse("the staged repo is missing");
    const g = lstatOrNull(grow);
    const bak = path.join(data, backup);
    if (g) {
      if (g.isSymbolicLink() || !g.isDirectory()) refuse("data/grow is a symlink or not a directory");
      if (lstatOrNull(bak)) refuse("data/" + backup + " already exists");
      fs.renameSync(grow, bak);
    }
    try {
      fs.renameSync(repo, grow);
    } catch (e) {
      if (g) fs.renameSync(bak, grow);
      throw e;
    }
    fs.rmSync(staging, { recursive: true, force: true });
    process.stdout.write(JSON.stringify({ backup: g ? backup : null }));
  } catch (e) {
    process.stderr.write(String((e && e.message) || e));
    process.exit(1);
  }
});
`;

async function owner(script: string, input: object, what: string): Promise<string> {
  const r = await runNodeAsOwner(await repoOwner(), script, JSON.stringify(input), 60_000);
  if (r.code === 3) throw new GrowUnsafeRepoError(r.stderr.trim());
  if (r.code !== 0) throw new Error(`${what} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  return r.stdout;
}

async function removeStaging(dir: string): Promise<void> {
  await owner(REMOVER, { data: DATA_DIR, prefix: RESTORE_PREFIX, dir }, "removing the restore staging folder").catch((err) =>
    console.error("[grow] restore cleanup:", (err as Error).message),
  );
}

/* ---------- Checking the bundle in a staging repo ---------- */

/**
 * A path the restore will let git write: no control characters or
 * backslash, no empty, ".", ".." or ".git" part, and no other .git* name
 * than .gitignore and .gitkeep (so no .gitattributes filters or .gitmodules).
 */
export function safeTreePath(p: string): boolean {
  if (!p || p.length > 400 || /[\x00-\x1f\x7f\\]/.test(p)) return false;
  return p.split("/").every((part) => {
    if (part === "" || part === "." || part === "..") return false;
    const lower = part.toLowerCase();
    if (lower.startsWith(".git")) return lower === ".gitignore" || lower === ".gitkeep";
    return true;
  });
}

/** git in the staging repo; a failure here is the upload's fault (400). */
async function checkGit(repo: string, args: string[], what: string): Promise<string> {
  try {
    return (await gitRaw(repo, args, { timeoutMs: BUNDLE_TIMEOUT_MS })).toString("utf8");
  } catch (err) {
    throw new GrowInputError(`${what}: ${(err as Error).message.slice(0, 300)}`);
  }
}

/**
 * Stage the upload's bundle and check it. Leaves a checked-out repo in
 * <staging>/repo when `checkout`, and returns the staging folder (the caller
 * removes or swaps it) with a summary of what the export holds.
 */
async function stage(up: Upload, checkout: boolean): Promise<{ staging: string; summary: GrowSummary }> {
  const staging = (
    await owner(STAGER, { data: DATA_DIR, prefix: RESTORE_PREFIX, bundle: up.bundle.toString("base64") }, "staging the restore")
  ).trim();
  if (path.dirname(staging) !== DATA_DIR || !path.basename(staging).startsWith(RESTORE_PREFIX)) {
    throw new Error("staging the restore made a folder in an unexpected place");
  }
  try {
    const repo = path.join(staging, "repo");
    const bundle = path.join(staging, "grow.bundle");
    await checkGit(repo, ["init", "-q", "-b", "main"], "making the staging repo");
    await checkGit(repo, ["bundle", "verify", bundle], "grow.bundle is damaged or needs history it does not hold");
    const heads = (await checkGit(repo, ["bundle", "list-heads", bundle], "grow.bundle cannot be read"))
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(" "));
    for (const [sha, ref] of heads) {
      if (!SHA_RE.test(sha) || !(ref === "HEAD" || /^refs\/heads\/[A-Za-z0-9._\/-]{1,100}$/.test(ref))) {
        throw new GrowInputError("grow.bundle holds a ref this restore does not take");
      }
    }
    const head = heads.find(([, ref]) => ref === "HEAD")?.[0];
    if (!head) throw new GrowInputError("grow.bundle has no HEAD");
    if (head !== up.manifest.head) throw new GrowInputError("grow.bundle's HEAD is not the commit manifest.json names");

    await checkGit(repo, ["bundle", "unbundle", bundle], "grow.bundle could not be unpacked");
    if ((await checkGit(repo, ["cat-file", "-t", head], "HEAD is missing")).trim() !== "commit") {
      throw new GrowInputError("grow.bundle's HEAD is not a commit");
    }
    await checkGit(repo, ["update-ref", "refs/heads/main", head], "setting the branch");
    await checkGit(repo, ["fsck", "--full", "--strict", "--no-dangling", "--no-progress"], "grow.bundle failed git fsck");

    // The tree git would write: regular files at plain paths, grow.json at the top.
    const tree = parseTree(await checkGit(repo, ["ls-tree", "-r", "-z", "--full-tree", head], "reading the tree"));
    for (const f of tree) {
      const shown = JSON.stringify(f.path.slice(0, 120));
      if (f.mode !== "100644" && f.mode !== "100755") {
        throw new GrowInputError(`the export holds ${shown}, which is a symlink or submodule, not a file`);
      }
      if (!safeTreePath(f.path)) throw new GrowInputError(`the export holds ${shown}, which is not a plain path`);
    }
    const growJson = tree.find((f) => f.path === GROW_JSON);
    if (!growJson) throw new GrowInputError(`this doesn't look like a Grow export: it has no ${GROW_JSON}`);
    const json = (await readBlobs(repo, [growJson.sha])).get(growJson.sha)?.toString("utf8") ?? null;
    const counts = countDocs(json);
    const commits = Number((await checkGit(repo, ["rev-list", "--count", head], "counting commits")).trim());
    const [date, subject] = (await checkGit(repo, ["log", "-1", "--format=%aI%x1f%s", head], "reading the last commit"))
      .trim()
      .split("\x1f");

    if (checkout) await checkGit(repo, ["reset", "-q", "--hard", "main"], "checking out the export");
    return {
      staging,
      summary: {
        exists: true,
        head,
        commits,
        lastChange: { date, subject },
        ...counts,
        files: tree.length,
        uncommitted: 0,
        exported: up.manifest.created,
      },
    };
  } catch (err) {
    await removeStaging(staging);
    throw err;
  }
}

/* ---------- The current side ---------- */

export async function currentSummary(): Promise<GrowSummary> {
  const head = await currentHead();
  const none: GrowSummary = {
    exists: await hasRepo(),
    head: null,
    commits: 0,
    lastChange: null,
    theories: 0,
    proofs: 0,
    stages: 0,
    files: 0,
    uncommitted: 0,
  };
  if (!head) return none;
  const [date, subject] = (await git(["log", "-1", "--format=%aI%x1f%s", head])).trim().split("\x1f");
  const commits = Number((await git(["rev-list", "--count", head])).trim());
  const files = (await git(["ls-tree", "-r", "-z", "--full-tree", "--name-only", head])).split("\0").filter(Boolean).length;
  const uncommitted = statusPaths(await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"])).length;
  let counts = { theories: 0, proofs: 0, stages: 0 };
  try {
    counts = countDocs((await readTexts([GROW_JSON]))[GROW_JSON]);
  } catch (err) {
    if (err instanceof GrowUnsafeRepoError) throw err;
  }
  return { exists: true, head, commits, lastChange: { date, subject }, ...counts, files, uncommitted };
}

/* ---------- Preview and restore ---------- */

/** Check an upload fully and say what it would replace. Changes nothing in data/grow. */
export async function previewRestore(buf: Buffer): Promise<{ incoming: GrowSummary; current: GrowSummary }> {
  const up = readUpload(buf);
  const { staging, summary } = await stage(up, false);
  await removeStaging(staging);
  return { incoming: summary, current: await currentSummary() };
}

/** data/grow.bak-<UTC date>-<time>, unique to the millisecond. */
function backupName(now = new Date()): string {
  const s = now.toISOString().replace(/[-:]/g, "").replace("T", "-").replace(".", "-").replace("Z", "");
  return `grow.bak-${s}`;
}

/**
 * Replace data/grow with the upload. `expect` is the HEAD the user saw in
 * the preview ("none" for no commits): when data/grow has moved on since,
 * nothing is replaced (409). The old data/grow is kept as data/<backup>.
 */
export async function restoreGrow(
  buf: Buffer,
  expect: string,
): Promise<{ backup: string | null; restored: GrowSummary }> {
  const up = readUpload(buf);
  return withLock(async () => {
    const head = await currentHead();
    if ((head ?? "none") !== expect) throw new GrowConflictError(["data/grow"]);
    const { staging, summary } = await stage(up, true);
    let out: string;
    try {
      out = await owner(
        SWAPPER,
        { data: DATA_DIR, grow: GROW_DIR, staging, backup: backupName() },
        "moving the restored documents into place",
      );
    } catch (err) {
      await removeStaging(staging);
      throw err;
    }
    const { backup } = JSON.parse(out) as { backup: string | null };
    return { backup: backup ? `data/${backup}` : null, restored: { ...summary, uncommitted: 0 } };
  });
}

/** The download's file name: krull-grow-<YYYY-MM-DD>-<HHMMSS>.zip (UTC). */
export function exportFileName(created: string): string {
  return `krull-grow-${created.slice(0, 10)}-${created.slice(11, 19).replace(/:/g, "")}.zip`;
}
