/**
 * The Grow page's documents, kept in data/grow as a git repository of its
 * own (the krull-ai repo ignores data/grow/). Krull, the user and a Claude
 * session on the host all edit the same files, and every change is a commit.
 *
 * Layout (also written to data/grow/README.md on first use):
 *   grow.json                    paper link, theories and stages (no prose)
 *   docs/theories/<id>.md        "## What" and "## Why" for one theory
 *   docs/stages/<id>.md          "## What" and "## Why" for one stage
 *   docs/stages/<id>/<item>.md   "## What" and "## Why" for one stage item
 *   docs/proofs/<id>.md          one proof: front matter, a title, five sections
 *   docs/discoveries/<id>.md     one discovery under a theory: front matter, What, Why, Sources
 *   docs/papers/<id>.md          one paper on the research shelf (its PDF and text are
 *                                in data/grow-papers/<id>/, outside git: growPapers.ts)
 *   training/<status>.jsonl      training examples: waiting, approved, used
 *
 * Everything is read fresh from disk on every call, so edits made directly
 * on disk show up. Each API write is one commit of only the paths it wrote,
 * serialized by an in-process lock, and refused with a conflict when a file
 * changed on disk since the client read it.
 *
 * krull-home runs as root and holds the Docker socket, so root here is host
 * root. Root therefore never touches data/grow at all: every read (the .git
 * checks, grow.json, the docs and their hashes), every write and every git
 * call runs in a child process as the owner of the repo mount (the host
 * user), which cannot open the socket. This process only spawns those
 * children and exchanges JSON with them over stdio. A child that hangs is
 * stopped after a fixed time, so nothing can hold the write lock forever.
 * A GET never creates anything: the repo is made by POST /api/grow/init.
 */
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { readEngineConfig } from "./models.js";
import { readEnvFile, getValue } from "./envFile.js";
import { measureTexts, type ProofSize } from "./growSize.js";
import { type Owner, OwnerError, dropTo, repoOwner as sharedRepoOwner } from "./repoOwner.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";
export const GROW_DIR = path.join(REPO, "data", "grow");
export const GROW_JSON = "grow.json";
const EMAIL = "grow@krull.local";

export const STATUSES = ["proposed", "testing", "supported", "refuted"] as const;
/** One enum for theories and stage items alike (the order names one). */
export type GrowStatus = (typeof STATUSES)[number];

/**
 * Who a page write is committed as. "krull" is named after whatever model
 * the engine runs at commit time; Grow is not tied to one model.
 */
export const AUTHORS = ["user", "krull"] as const;
export type GrowAuthor = (typeof AUTHORS)[number];

/* ---------- On-disk shapes (grow.json) ---------- */

export interface TheoryRecord {
  id: string;
  title: string;
  status: GrowStatus;
  paperAnchor?: string;
  /** Ids of this theory's proofs, in order: docs/proofs/<id>.md. */
  proofs: string[];
  /** Ids of this theory's discoveries, in order: docs/discoveries/<id>.md. Written only when there are some. */
  discoveries?: string[];
}
export interface ItemRecord {
  id: string;
  title: string;
  status: GrowStatus;
  issue?: string;
  evidence: string[];
}
export interface StageRecord {
  id: string;
  title: string;
  items: ItemRecord[];
}
export interface GrowFile {
  paperUrl: string;
  paperCopyPath?: string;
  theories: TheoryRecord[];
  stages: StageRecord[];
  /** Ids of the papers on the research shelf, in the order saved: docs/papers/<id>.md. Written only when there are some. */
  papers?: string[];
  /** Page settings kept with the documents, so a change is a commit. Written only when one is set. */
  settings?: GrowSettings;
}
export interface GrowSettings {
  /** Show approved training examples to Krull as worked examples before it answers (growExamples.ts). */
  promptExamples?: boolean;
}

/* ---------- API shapes: records joined with their docs ---------- */

export interface Prose {
  what: string;
  why: string;
}
/** One small claim with its check (plan part 8): docs/proofs/<id>.md. */
export interface ProofFields extends Prose {
  title: string;
  status: GrowStatus;
  claim: string;
  check: string;
  requires: string[];
  sources: string[];
  paperAnchor?: string;
  subject?: string;
}
export interface Proof extends ProofFields {
  id: string;
  /** The theory whose proofs[] lists it (also written to the file's front matter). */
  theory: string;
  /** grow.json lists it but docs/proofs/<id>.md is absent. */
  missing?: boolean;
  /** Filled in by readGrow; absent for a missing file. */
  size?: ProofSize;
}
/** Something new to the project, found while researching a theory: docs/discoveries/<id>.md. */
export interface DiscoveryFields extends Prose {
  title: string;
  sources: string[];
  added: string;
}
export interface Discovery extends DiscoveryFields {
  id: string;
  theory: string;
  missing?: boolean;
}
/** A paper on the research shelf: docs/papers/<id>.md (the PDF and its text live outside git). */
export interface PaperFields {
  arxiv: string;
  title: string;
  authors: string[];
  published: string;
  abs: string;
  pdf: string;
  /** The theory it was saved for, or "". */
  theory: string;
  why: string;
  abstract: string;
  saved: string;
}
export interface Paper extends PaperFields {
  id: string;
  missing?: boolean;
}
export type Theory = Omit<TheoryRecord, "proofs" | "discoveries"> & Prose & { proofs: Proof[]; discoveries: Discovery[] };
export type Item = ItemRecord & Prose;
export interface Stage extends Prose {
  id: string;
  title: string;
  items: Item[];
}
export interface Project {
  paperUrl: string;
  paperCopyPath?: string;
  theories: Theory[];
  papers: Paper[];
  settings: GrowSettings;
}
export interface GrowState {
  project: Project;
  stages: Stage[];
  /** sha256 of every file the state was read from; null = file absent. */
  versions: Record<string, string | null>;
}

export class GrowConflictError extends Error {
  constructor(public readonly paths: string[]) {
    super(`changed on disk since you loaded it: ${paths.join(", ")}`);
  }
}

/** A request that names something grow.json does not hold (the route answers 400). */
export class GrowInputError extends Error {}

/* ---------- Paths ---------- */

/** Ids end up in file paths, so only plain slugs are accepted. */
export const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function theoryDoc(id: string): string {
  return `docs/theories/${id}.md`;
}
export function stageDoc(id: string): string {
  return `docs/stages/${id}.md`;
}
export function itemDoc(stageId: string, itemId: string): string {
  return `docs/stages/${stageId}/${itemId}.md`;
}
export function proofDoc(id: string): string {
  return `docs/proofs/${id}.md`;
}
export function discoveryDoc(id: string): string {
  return `docs/discoveries/${id}.md`;
}
export function paperDoc(id: string): string {
  return `docs/papers/${id}.md`;
}

/**
 * The only paths a client may name in `base`: grow.json and the docs whose
 * hashes GET /api/grow reports. Anything else is refused before any read.
 */
export function isDocPath(rel: string): boolean {
  if (rel === GROW_JSON) return true;
  const p = rel.split("/");
  const md = (s: string): boolean => s.endsWith(".md") && ID_RE.test(s.slice(0, -3));
  if (p.length === 3) return p[0] === "docs" && ["theories", "stages", "proofs", "discoveries", "papers"].includes(p[1]) && md(p[2]);
  if (p.length === 4) return p[0] === "docs" && p[1] === "stages" && ID_RE.test(p[2]) && md(p[3]);
  return false;
}

export function newId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

/**
 * A proof's permanent id (plan part 14): a ULID, lowercased so it passes
 * ID_RE. 10 characters of millisecond time, then 16 random ones.
 */
export function newProofId(): string {
  let t = Date.now();
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let rand = "";
  for (const b of crypto.randomBytes(16)) rand += CROCKFORD[b % 32]; // 256 % 32 = 0: no bias
  return time + rand;
}

/* ---------- Refusals ---------- */

/**
 * Refused before git runs or a file is written: something in data/grow, or
 * the repo mount itself, could make git or a write reach outside data/grow.
 */
export class GrowUnsafeRepoError extends Error {
  constructor(detail: string) {
    super(
      `git was not run on data/grow, and nothing was written: ${detail}. ` +
        "Remove that from data/grow by hand, then try again.",
    );
  }
}

/* ---------- Running as the repo owner, never as root ---------- */

interface RunOptions {
  /** Named in errors, e.g. "reading data/grow" or "git commit". */
  what: string;
  /** The child is killed after this long, so it can never hold the write lock. */
  timeoutMs: number;
  maxBuffer?: number;
}

/** Child time limits: a FIFO or a stuck git fails the call instead of hanging. */
const READ_TIMEOUT_MS = 10_000;
const WRITE_TIMEOUT_MS = 20_000;
const GIT_TIMEOUT_MS = 30_000;

/** execFile as the owner: uid and gid only, never the socket's group. */
function runAs(
  owner: Owner,
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  input: string | undefined,
  opts: RunOptions,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        env,
        cwd: "/",
        maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
        timeout: opts.timeoutMs,
        // SIGTERM, not SIGKILL: git removes its own lock files on SIGTERM.
        killSignal: "SIGTERM",
        // uid and gid only, never the socket's group (see repoOwner.ts).
        ...dropTo(owner),
      },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr, code: 0 });
        const e = err as { code?: unknown; killed?: boolean };
        // A string code is a spawn failure or the output cap; never echo the
        // command line, which for the node children is the whole script.
        if (typeof e.code === "string") reject(new Error(`${opts.what} failed (${e.code})`));
        else if (typeof e.code === "number") resolve({ stdout, stderr, code: e.code });
        else if (e.killed) reject(new Error(`${opts.what} did not finish within ${opts.timeoutMs / 1000}s and was stopped`));
        else reject(new Error(`${opts.what} failed (killed by a signal)`));
      },
    );
    child.stdin?.on("error", () => undefined); // a child that exits early closes stdin
    child.stdin?.end(input ?? "");
  });
}

/**
 * The owner of the repo mount (repoOwner.ts finds it once and proves the
 * drop). A refusal there is a Grow refusal here: git never runs as root.
 */
export async function repoOwner(): Promise<Owner> {
  try {
    return await sharedRepoOwner();
  } catch (err) {
    if (err instanceof OwnerError) throw new GrowUnsafeRepoError(err.message);
    throw err;
  }
}

/* ---------- .git checks ---------- */

/** The only sections .git/config may have, and the only core keys. */
const ALLOWED_SECTIONS = new Set(["core", "user", "init"]);
const ALLOWED_CORE = new Set([
  "repositoryformatversion", "filemode", "bare", "logallrefupdates",
  "ignorecase", "precomposeunicode", "symlinks",
]);

/**
 * Every refused line in a git config file. An allow-list: [core] with the
 * keys above, any key in [user] and [init], and nothing else (no remote,
 * url, protocol, extensions, include, or any subsection). Names are matched
 * case-insensitively, as git reads them, and a line this parser cannot read
 * is refused rather than skipped.
 *
 * The result ends up in an error body, so it names line numbers only and
 * never quotes the file: a section or key outside the allow-list is "an
 * unrecognised entry". At most 10 are listed.
 */
export function unsafeGitConfig(text: string): string[] {
  const found: string[] = [];
  let section: string | null = null;
  text.replace(/^\uFEFF/, "").split(/\r?\n/).forEach((raw, n) => {
    const at = `line ${n + 1}`;
    // git joins a line ending in an odd number of backslashes to the next
    // one, which would hide that line's key from this parser. Comment lines
    // too: refusing a few harmless lines costs nothing. Counted by a loop:
    // a regex anchored at the end is quadratic on a long run of backslashes.
    const t = raw.trimEnd();
    let slashes = 0;
    while (slashes < t.length && t[t.length - 1 - slashes] === "\\") slashes++;
    if (slashes % 2 === 1) {
      found.push(`${at} ends in a backslash that joins it to the next line`);
      return;
    }
    let line = raw.trimStart();
    while (line && !/^[#;]/.test(line)) {
      if (line.startsWith("[")) {
        const m = /^\[([A-Za-z0-9-]+)\]/.exec(line);
        if (!m) {
          found.push(`${at} is a section header with a subsection, or one this check cannot read`);
          section = null;
          return;
        }
        section = m[1].toLowerCase();
        if (!ALLOWED_SECTIONS.has(section)) found.push(`an unrecognised entry at ${at}`);
        line = line.slice(m[0].length).trimStart();
        continue;
      }
      const k = /^([A-Za-z][A-Za-z0-9-]*)/.exec(line);
      if (!k) {
        found.push(`an unrecognised entry at ${at}`);
        return;
      }
      const key = k[1].toLowerCase();
      if (section === null) {
        found.push(`a setting outside any section at ${at}`);
      } else if (section === "core" && !ALLOWED_CORE.has(key)) {
        found.push(`an unrecognised entry at ${at}`);
      }
      // A key in a refused section was reported with its header.
      return; // the rest of the line is the value
    }
  });
  return found.length > 10 ? [...found.slice(0, 10), `${found.length - 10} more`] : found;
}

/* ---------- Reads, as the repo owner ---------- */

/**
 * Run in a child as the repo owner: every read of data/grow happens here,
 * never in the root process. Reads {root, rels, check, want} on stdin and
 * writes {repo, config, files} on stdout; exit 3 is a refusal.
 *
 * - data/grow itself must be a real directory, not a symlink. Its parent is
 *   resolved once; data/grow and everything below it are taken literally.
 * - Each file: every directory on the way must be a real directory, the file
 *   is opened O_NOFOLLOW|O_NONBLOCK (a FIFO cannot block), it must be a
 *   regular file, the opened fd's own path (/proc/self/fd) must be inside
 *   data/grow, and it is read through the fd up to 1 MB. When the fd's path
 *   cannot be resolved the read is refused, never skipped.
 * - check "repo" (or "repo-or-missing", which allows no .git yet) runs the
 *   .git structure checks and returns .git/config's text; the parent parses
 *   it, so the allow-list lives in one place.
 * - want "hash" returns only the sha256 of each file, "text" both.
 */
const READER = `
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const MAX_FILE = 1024 * 1024, MAX_TOTAL = 32 * 1024 * 1024;
class Refusal extends Error {}
const refuse = (msg) => { throw new Refusal(msg); };
const code = (e) => (e && e.code) || "";
const gone = (e) => code(e) === "ENOENT" || code(e) === "ENOTDIR";
const lstatOrNull = (p) => { try { return fs.lstatSync(p); } catch (e) { if (gone(e)) return null; throw e; } };
const buf = Buffer.alloc(MAX_FILE + 1);

function main({ root, rels, check, want }) {
  const none = () => {
    if (check === "repo") refuse(".git cannot be read (data/grow does not exist)");
    const files = {};
    for (const rel of rels) files[rel] = null;
    return { repo: false, config: null, files };
  };
  let parent;
  try { parent = fs.realpathSync(path.dirname(root)); } catch (e) { if (gone(e)) return none(); throw e; }
  const realRoot = path.join(parent, path.basename(root));
  const top = lstatOrNull(realRoot);
  if (!top) return none();
  if (top.isSymbolicLink() || !top.isDirectory()) refuse("data/grow is a symlink or not a directory");
  const inside = (p) => p === realRoot || p.startsWith(realRoot + path.sep);
  let total = 0;

  const readOne = (rel) => {
    const parts = rel.split("/");
    if (parts.some((p) => !p || p === "." || p === "..")) refuse(rel + " is not a plain relative path");
    let dir = realRoot;
    for (const part of parts.slice(0, -1)) {
      dir = path.join(dir, part);
      const st = lstatOrNull(dir);
      if (!st) return null;
      if (st.isSymbolicLink()) refuse(path.relative(realRoot, dir) + " is a symlink");
      if (!st.isDirectory()) return null;
    }
    let fd;
    try {
      fd = fs.openSync(path.join(dir, parts[parts.length - 1]), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (e) {
      if (gone(e)) return null;
      if (code(e) === "ELOOP") refuse(rel + " is a symlink");
      if (code(e) === "ENXIO") refuse(rel + " is not a regular file");
      throw e;
    }
    try {
      if (!fs.fstatSync(fd).isFile()) refuse(rel + " is not a regular file");
      let real;
      try { real = fs.readlinkSync("/proc/self/fd/" + fd); } catch (e) { real = null; }
      if (real === null) refuse("where " + rel + " resolves cannot be confirmed (no /proc/self/fd), so it was not read");
      if (!inside(real)) refuse(rel + " resolves outside data/grow");
      let n = 0;
      for (;;) {
        const k = fs.readSync(fd, buf, n, buf.length - n, null);
        if (k === 0) break;
        n += k;
        if (n > MAX_FILE) refuse(rel + " is larger than 1 MB");
      }
      total += n;
      if (total > MAX_TOTAL) refuse("the files read from data/grow total more than 32 MB");
      const text = buf.toString("utf8", 0, n);
      const hash = crypto.createHash("sha256").update(text).digest("hex");
      return want === "hash" ? { hash } : { text, hash };
    } finally {
      fs.closeSync(fd);
    }
  };

  // Is p a symlink, or (depth levels down) does it hold one? Names no entry:
  // a directory swapped between lstat and readdir cannot leak a filename.
  const holdsLink = (p, depth) => {
    const st = lstatOrNull(p);
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
    if (!st.isDirectory() || depth === 0) return false;
    for (const d of fs.readdirSync(p, { withFileTypes: true })) {
      if (d.isSymbolicLink()) return true;
      if (d.isDirectory() && depth > 1 && holdsLink(path.join(p, d.name), depth - 1)) return true;
    }
    return false;
  };

  const dotGit = path.join(realRoot, ".git");
  const git = lstatOrNull(dotGit);
  const out = { repo: git !== null, config: null, files: {} };
  if (check !== "none") {
    if (!git) {
      if (check === "repo") refuse(".git is missing");
    } else {
      if (!git.isDirectory()) refuse(".git is not a plain directory");
      const at = (rel) => path.join(dotGit, rel);
      if (lstatOrNull(at("commondir"))) refuse(".git/commondir points git at another repository");
      for (const rel of ["objects/info/alternates", "objects/info/http-alternates"]) {
        if (lstatOrNull(at(rel))) refuse(".git/" + rel + " points git at objects somewhere else");
      }
      // Files git opens by name: a FIFO here would block git, so only regular files.
      for (const rel of ["HEAD", "config", "index", "packed-refs"]) {
        const st = lstatOrNull(at(rel));
        if (st && !st.isFile()) refuse(".git/" + rel + " is a symlink or not a regular file");
      }
      // refs and logs whole, objects and its fan-out dirs.
      for (const [rel, depth] of [["refs", Infinity], ["logs", Infinity], ["objects", 1]]) {
        if (holdsLink(at(rel), depth)) refuse(".git/" + rel + " is or holds a symlink");
      }
      const cfg = readOne(".git/config");
      if (!cfg) refuse(".git/config is missing");
      out.config = cfg.text;
    }
  }
  for (const rel of rels) out.files[rel] = readOne(rel);
  return out;
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  let out;
  try {
    out = main(JSON.parse(input));
  } catch (e) {
    process.stderr.write(String((e && e.message) || e));
    process.exitCode = e instanceof Refusal ? 3 : 1;
    return;
  }
  // exitCode, not exit(): exit() can cut a large write to the stdout pipe short.
  process.stdout.write(JSON.stringify(out));
});
`;

type ReadCheck = "none" | "repo" | "repo-or-missing";

interface Snapshot {
  /** Whether data/grow/.git exists. */
  repo: boolean;
  /** .git/config's text, when a check ran on an existing repo. */
  config: string | null;
  /** null = absent; text is left out when only hashes were asked for. */
  files: Record<string, { text?: string; hash: string } | null>;
}

/** Read data/grow in a child as the repo owner. Root never opens a file there. */
async function snapshot(rels: string[], check: ReadCheck = "none", want: "text" | "hash" = "text"): Promise<Snapshot> {
  const owner = await repoOwner();
  const r = await runAs(
    owner,
    process.execPath,
    ["-e", READER],
    { PATH: process.env.PATH ?? "" },
    JSON.stringify({ root: GROW_DIR, rels, check, want }),
    // 32 MB of text, plus room for JSON escaping.
    { what: "reading data/grow", timeoutMs: READ_TIMEOUT_MS, maxBuffer: 96 * 1024 * 1024 },
  );
  if (r.code === 3) throw new GrowUnsafeRepoError(r.stderr.trim());
  if (r.code !== 0) throw new Error(`reading data/grow failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  return JSON.parse(r.stdout) as Snapshot;
}

/** The text of each file (null when absent). */
export async function readTexts(rels: string[]): Promise<Record<string, string | null>> {
  const s = await snapshot(rels);
  const out: Record<string, string | null> = {};
  for (const rel of rels) out[rel] = s.files[rel]?.text ?? null;
  return out;
}

/**
 * Refuse a repo whose config could make git run a program or fetch, whose
 * .git points git at files somewhere else (a gitfile, a commondir, an
 * alternates file, a symlink), or that git would otherwise leave data/grow
 * for. `init` is the one call allowed before .git exists.
 *
 * This check and the git run that follows are not atomic: whoever can write
 * data/grow could change .git/config in between. That no longer reaches
 * root, because git runs as the repo owner (the host user, who could run
 * git there anyway) and that uid cannot open the Docker socket. The check
 * stays as defence in depth.
 */
export async function assertSafeRepo(allowMissing = false): Promise<void> {
  const s = await snapshot([], allowMissing ? "repo-or-missing" : "repo");
  if (s.config === null) return;
  const bad = unsafeGitConfig(s.config);
  if (bad.length) throw new GrowUnsafeRepoError(`.git/config has ${bad.join(", ")}`);
}

/* ---------- git, through execFile with an argument array ---------- */

/** The process env minus every GIT_* variable, so none can redirect git. */
export function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return {
    ...env,
    // root's HOME is not the owner's: point both at nothing so git reads no user files.
    HOME: "/nonexistent",
    XDG_CONFIG_HOME: "/nonexistent",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    // No /etc/gitconfig and no ~/.gitconfig: only the -c flags below and the checked repo config.
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    // Never walk up into the krull-ai repo when data/grow/.git is missing.
    GIT_CEILING_DIRECTORIES: path.dirname(GROW_DIR),
  };
}

/**
 * git as the repo owner. No safe.directory: git runs as the user who owns
 * data/grow, so git's own ownership check stays on and refuses a .git
 * someone else made.
 */
export async function git(args: string[]): Promise<string> {
  const owner = await repoOwner();
  await assertSafeRepo(args[0] === "init");
  const r = await runAs(owner, "git", [...gitBase(GROW_DIR), ...args], gitEnv(), undefined, {
    what: `git ${args[0]}`,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (r.code !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim() || `exit ${r.code}`}`);
  return r.stdout;
}

/** The flags every git run gets, ahead of its own arguments. */
function gitBase(dir: string): string[] {
  return [
    "-c", "user.name=Krull Home",
    "-c", `user.email=${EMAIL}`,
    "-c", "commit.gpgsign=false",
    "-c", "log.showSignature=false",
    // Never run hooks someone dropped into .git/hooks.
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    // No transport of any kind: no fetch, no ext:: or file:: helpers.
    "-c", "protocol.allow=never",
    "-C", dir,
  ];
}

/** The folders a restore unpacks into: data/.grow-restore-<random>/repo (growBackup.ts). */
export const RESTORE_PREFIX = ".grow-restore-";

/**
 * git() with bytes in and out (a bundle on stdout, a blob batch), in
 * data/grow or in a restore's staging repo, as the repo owner with the same
 * flags. data/grow gets the same .git checks as git(); a staging repo was
 * made by `git init` in a folder only the restore writes, and nothing from
 * the upload reaches its .git but objects and refs (growBackup.ts).
 */
export async function gitRaw(
  dir: string,
  args: string[],
  opts: { input?: Buffer; timeoutMs?: number } = {},
): Promise<Buffer> {
  const staging = path.basename(path.dirname(dir)).startsWith(RESTORE_PREFIX) && path.basename(dir) === "repo"
    && path.dirname(path.dirname(dir)) === path.dirname(GROW_DIR);
  if (dir !== GROW_DIR && !staging) throw new Error(`git refused to run outside data/grow: ${dir}`);
  const owner = await repoOwner();
  if (dir === GROW_DIR) await assertSafeRepo();
  const timeoutMs = opts.timeoutMs ?? GIT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [...gitBase(dir), ...args],
      {
        env: gitEnv(),
        cwd: "/",
        encoding: "buffer",
        maxBuffer: 256 * 1024 * 1024,
        timeout: timeoutMs,
        killSignal: "SIGTERM",
        ...dropTo(owner),
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const e = err as { code?: unknown; killed?: boolean };
        const why = stderr.toString("utf8").trim().slice(0, 500);
        if (typeof e.code === "number") reject(new Error(`git ${args[0]}: ${why || `exit ${e.code}`}`));
        else if (e.killed) reject(new Error(`git ${args[0]} did not finish within ${timeoutMs / 1000}s and was stopped`));
        else reject(new Error(`git ${args[0]} failed (${String(e.code ?? "signal")})`));
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(opts.input ?? "");
  });
}

/* ---------- Writes, as the repo owner ---------- */

/**
 * Run in a child as the repo owner. Reads {root, files: [{rel, text}],
 * remove?: [rel]} on stdin, creates root if missing, and writes each file
 * atomically (an O_EXCL temp file, then rename). root itself must be a real
 * directory, not a symlink. It walks each path one component at a time from
 * there and refuses (exit 3) any component that is a symlink or not a
 * directory, and any parent whose realpath leaves root. Each `remove` path
 * is walked the same way (creating nothing) and unlinked only when it is a
 * regular file; one already gone is skipped. Removal of a file git tracks
 * goes through git rm instead, so this is only for docs never committed.
 */
const WRITER = `
const fs = require("fs"), path = require("path");
const refuse = (msg) => { process.stderr.write(msg); process.exit(3); };
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { buf += d; });
process.stdin.on("end", () => {
  try {
    const { root, files, remove } = JSON.parse(buf);
    fs.mkdirSync(root, { recursive: true, mode: 0o755 });
    const top = fs.lstatSync(root);
    if (top.isSymbolicLink() || !top.isDirectory()) refuse("data/grow is a symlink or not a directory");
    const realRoot = path.join(fs.realpathSync(path.dirname(root)), path.basename(root));
    const inside = (p) => p === realRoot || p.startsWith(realRoot + path.sep);
    // The real directory a rel's file sits in, or null when it is missing and create is false.
    const dirOf = (rel, create) => {
      const parts = rel.split("/");
      if (parts.some((p) => !p || p === "." || p === "..")) refuse(rel + " is not a plain relative path");
      let dir = realRoot;
      for (const part of parts.slice(0, -1)) {
        dir = path.join(dir, part);
        let st;
        try { st = fs.lstatSync(dir); } catch (e) {
          if (e.code !== "ENOENT") throw e;
          if (!create) return null;
          fs.mkdirSync(dir, { mode: 0o755 });
          st = fs.lstatSync(dir);
        }
        if (st.isSymbolicLink()) refuse(path.relative(realRoot, dir) + " is a symlink");
        if (!st.isDirectory()) refuse(path.relative(realRoot, dir) + " is not a directory");
      }
      const real = fs.realpathSync(dir);
      if (!inside(real)) refuse(path.relative(realRoot, dir) + " resolves outside data/grow");
      return { real, name: parts[parts.length - 1] };
    };
    const lstatFile = (file, rel) => {
      let st = null;
      try { st = fs.lstatSync(file); } catch (e) { if (e.code !== "ENOENT") throw e; }
      if (st && !st.isFile()) refuse(rel + " is a symlink or not a regular file");
      return st;
    };
    for (const f of files) {
      const { real, name } = dirOf(f.rel, true);
      const file = path.join(real, name);
      lstatFile(file, f.rel);
      const tmp = path.join(real, "." + name + ".tmp." + process.pid + "." + Date.now());
      fs.writeFileSync(tmp, f.text, { encoding: "utf8", mode: 0o644, flag: "wx" });
      fs.renameSync(tmp, file);
    }
    for (const rel of remove || []) {
      const at = dirOf(rel, false);
      if (!at) continue;
      const file = path.join(at.real, at.name);
      if (lstatFile(file, rel)) fs.unlinkSync(file);
    }
  } catch (e) {
    process.stderr.write(String((e && e.message) || e));
    process.exit(1);
  }
});
`;

/**
 * Write files under data/grow (creating it) as the repo owner, then unlink
 * `remove`; [] only creates the dir.
 */
async function writeFiles(files: Array<{ rel: string; text: string }>, remove: string[] = []): Promise<void> {
  const owner = await repoOwner();
  const r = await runAs(
    owner,
    process.execPath,
    ["-e", WRITER],
    { PATH: process.env.PATH ?? "" },
    JSON.stringify({ root: GROW_DIR, files, remove }),
    { what: "writing data/grow", timeoutMs: WRITE_TIMEOUT_MS },
  );
  if (r.code === 3) throw new GrowUnsafeRepoError(r.stderr.trim());
  if (r.code !== 0) throw new Error(`writing data/grow failed: ${r.stderr.trim() || `exit ${r.code}`}`);
}

/* ---------- The model running at commit time ---------- */

interface CommitIdentity {
  author: string;
  /** "Krull-Model: <model> <variant> <backend>", on every commit krull-home makes. */
  trailer: string;
}

/** The model the engine is set to run, as commits and Krull's training examples name it. */
export async function krullModel(): Promise<string> {
  const cfg = await readEngineConfig();
  // readEngineConfig substitutes a default model for an empty KRULL_MODEL;
  // an unset model is named as such instead.
  const raw = getValue(await readEnvFile(path.join(REPO, ".env")), "KRULL_MODEL") ?? "";
  return raw.trim() ? cfg.model : "local model";
}

async function commitIdentity(who: GrowAuthor | "krull-home"): Promise<CommitIdentity> {
  const cfg = await readEngineConfig();
  const model = await krullModel();
  const parts = [model, cfg.variant, cfg.backend ?? ""].filter(Boolean);
  const name =
    who === "user" ? "You (Grow page)" : who === "krull" ? `Krull (${model})` : "Krull Home";
  return { author: `${name} <${EMAIL}>`, trailer: `Krull-Model: ${parts.join(" ")}` };
}

/**
 * One commit of exactly these paths, with the model trailer: `paths` were
 * written and are staged, `removed` are tracked files git rm deletes. -f
 * because the disk copy may differ from HEAD; the caller has already checked
 * it is the copy the client read. Never called with both lists empty: a
 * commit with no pathspec would take whatever else is staged.
 */
async function commitPaths(
  who: GrowAuthor | "krull-home",
  subject: string,
  paths: string[],
  removed: string[] = [],
): Promise<void> {
  if (paths.length + removed.length === 0) throw new Error("nothing to commit");
  const id = await commitIdentity(who);
  if (paths.length) await git(["add", "--", ...paths]);
  if (removed.length) await git(["rm", "-q", "-f", "--", ...removed]);
  await git(["commit", "-q", `--author=${id.author}`, "-m", subject, "-m", id.trailer, "--", ...paths, ...removed]);
}

/* ---------- Write lock ---------- */

let lock: Promise<unknown> = Promise.resolve();
export function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn, fn);
  lock = run.catch(() => undefined);
  return run;
}

/* ---------- File helpers ---------- */

/** Pure string work: the same hash the reader child computes for a file's text. */
function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/* ---------- grow.json: stable key order, pretty-printed ---------- */

const EMPTY: GrowFile = { paperUrl: "", theories: [], stages: [] };

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function status(v: unknown): GrowStatus {
  return (STATUSES as readonly string[]).includes(v as string) ? (v as GrowStatus) : "proposed";
}
function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Rebuild the object in a fixed key order so diffs stay readable. */
export function normalizeGrowFile(raw: unknown): GrowFile {
  const r = (raw ?? {}) as Record<string, unknown>;
  // Keys are assigned in the documented order: paperUrl, paperCopyPath?, theories, stages.
  const out = { paperUrl: str(r.paperUrl) } as GrowFile;
  if (str(r.paperCopyPath)) out.paperCopyPath = str(r.paperCopyPath);
  out.theories = list(r.theories).map((t0) => {
    const t = (t0 ?? {}) as Record<string, unknown>;
    // Keys in the documented order: id, title, status, paperAnchor?, proofs.
    const rec = { id: str(t.id), title: str(t.title), status: status(t.status) } as TheoryRecord;
    if (str(t.paperAnchor)) rec.paperAnchor = str(t.paperAnchor);
    // Only plain ids name a file; a duplicate is listed once.
    rec.proofs = [...new Set(list(t.proofs).filter((p): p is string => typeof p === "string" && ID_RE.test(p)))];
    const found = [...new Set(list(t.discoveries).filter((d): d is string => typeof d === "string" && ID_RE.test(d)))];
    if (found.length) rec.discoveries = found;
    return rec;
  });
  out.stages = list(r.stages).map((s0) => {
    const s = (s0 ?? {}) as Record<string, unknown>;
    return {
      id: str(s.id),
      title: str(s.title),
      items: list(s.items).map((i0) => {
        const i = (i0 ?? {}) as Record<string, unknown>;
        // Keys in the documented order: id, title, status, issue?, evidence.
        const rec = { id: str(i.id), title: str(i.title), status: status(i.status) } as ItemRecord;
        if (str(i.issue)) rec.issue = str(i.issue);
        rec.evidence = list(i.evidence).filter((e): e is string => typeof e === "string");
        return rec;
      }),
    };
  });
  const papers = [...new Set(list(r.papers).filter((p): p is string => typeof p === "string" && ID_RE.test(p)))];
  if (papers.length) out.papers = papers;
  // Known settings only, each written only when set.
  const st = (r.settings ?? {}) as Record<string, unknown>;
  if (typeof st.promptExamples === "boolean") out.settings = { promptExamples: st.promptExamples };
  return out;
}

export function serializeGrowFile(g: GrowFile): string {
  return JSON.stringify(normalizeGrowFile(g), null, 2) + "\n";
}

/**
 * grow.json's text (null = absent) as a GrowFile. The error never carries
 * JSON.parse's message, which quotes a piece of the file.
 */
export function parseGrowJson(raw: string | null): GrowFile {
  if (raw === null) return EMPTY;
  try {
    return normalizeGrowFile(JSON.parse(raw));
  } catch {
    throw new Error(`data/grow/${GROW_JSON} is not valid JSON; fix it on disk, then reload`);
  }
}

/* ---------- Markdown docs: "## What" and "## Why" ---------- */

function sectionRange(lines: string[], name: string): [number, number] | null {
  const start = lines.findIndex((l) => new RegExp(`^##\\s+${name}\\s*$`, "i").test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,2}\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return [start, end];
}

/**
 * A line of user text that starts like a heading would end its section on
 * the next read, so it is written with a leading backslash (markdown shows
 * it as the literal text) and read back without it.
 */
function escapeBody(text: string): string {
  return text.split(/\r?\n/).map((l) => (/^\\*#+(\s|$)/.test(l) ? `\\${l}` : l)).join("\n");
}
function unescapeBody(text: string): string {
  return text.split("\n").map((l) => (/^\\+#+(\s|$)/.test(l) ? l.slice(1) : l)).join("\n");
}

/** The body of one "## name" section, trimmed; "" when absent. */
function sectionBody(lines: string[], name: string): string {
  const r = sectionRange(lines, name);
  return r ? unescapeBody(lines.slice(r[0] + 1, r[1]).join("\n").trim()) : "";
}

export function parseProse(md: string | null): Prose {
  if (md === null) return { what: "", why: "" };
  const lines = md.split(/\r?\n/);
  return { what: sectionBody(lines, "What"), why: sectionBody(lines, "Why") };
}

/** Replace only the named sections' bodies; any other section stays as it was. */
function writeSections(md: string | null, title: string, sections: Array<[string, string]>): string {
  // trimEnd(), not /\s+$/: that regex is quadratic on long whitespace runs.
  let lines = (md ?? `# ${title}\n`).trimEnd().split(/\r?\n/);
  for (const [name, text] of sections) {
    const block = [`## ${name}`, "", ...(text.trim() ? [escapeBody(text.trim()), ""] : [])];
    const r = sectionRange(lines, name);
    if (r) {
      lines = [...lines.slice(0, r[0]), ...block, ...lines.slice(r[1])];
    } else {
      lines = [...lines, "", ...block];
    }
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/** Replace only the What and Why bodies; any other section stays as it was. */
export function writeProse(md: string | null, title: string, prose: Prose): string {
  return writeSections(md, title, [["What", prose.what], ["Why", prose.why]]);
}

/* ---------- Proof docs: front matter, a title, five sections ---------- */

/** Keys the page owns in a proof's front matter; any other key is kept as it was. */
const PROOF_KEYS = ["id", "theory", "status", "subject", "paperAnchor", "requires"] as const;

/**
 * Split "---\nkey: <json>\n---\n" off the top. Values are JSON on one line,
 * so no value can carry a newline or start another key. A line that is not
 * "key: value" is kept verbatim, and a value that is not JSON stays raw.
 */
function splitFrontMatter(md: string): { fm: Array<[string, string]>; body: string } {
  const lines = md.split(/\r?\n/);
  if (lines[0] !== "---") return { fm: [], body: md };
  const end = lines.indexOf("---", 1);
  if (end < 0) return { fm: [], body: md };
  const fm = lines.slice(1, end).map((l): [string, string] => {
    const m = /^([A-Za-z][A-Za-z0-9_-]*):\s?(.*)$/.exec(l);
    return m ? [m[1], m[2]] : ["", l];
  });
  return { fm, body: lines.slice(end + 1).join("\n").replace(/^\n+/, "") };
}

function fmValue(fm: Array<[string, string]>, key: string): unknown {
  const raw = fm.find(([k]) => k === key)?.[1];
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** A proof file as the page shows it. Pure: the id and theory come from grow.json. */
export function parseProof(md: string | null): ProofFields {
  const { fm, body } = splitFrontMatter(md ?? "");
  const lines = body.split(/\r?\n/);
  const h1 = lines.find((l) => /^#\s+\S/.test(l));
  const sources = sectionBody(lines, "Sources")
    .split("\n")
    .map((l) => l.replace(/^\s*[-*]\s+/, "").trim())
    .filter(Boolean);
  const requires = fmValue(fm, "requires");
  const out: ProofFields = {
    title: h1 ? h1.replace(/^#\s+/, "").trim() : "",
    status: status(fmValue(fm, "status")),
    claim: sectionBody(lines, "Claim"),
    what: sectionBody(lines, "What"),
    why: sectionBody(lines, "Why"),
    check: sectionBody(lines, "Check"),
    requires: Array.isArray(requires) ? requires.filter((r): r is string => typeof r === "string") : [],
    sources,
  };
  if (str(fmValue(fm, "paperAnchor"))) out.paperAnchor = str(fmValue(fm, "paperAnchor"));
  if (str(fmValue(fm, "subject"))) out.subject = str(fmValue(fm, "subject"));
  return out;
}

/**
 * The proof file to write: the page's front-matter keys and sections
 * replaced, the title line set, everything else (other keys such as
 * `supersedes` or `after`, other sections) kept as it was.
 */
export function proofText(prev: string | null, id: string, theory: string, p: ProofFields): string {
  const { fm, body } = splitFrontMatter(prev ?? "");
  const mine: Array<[string, unknown]> = [
    ["id", id],
    ["theory", theory],
    ["status", p.status],
    ["subject", p.subject ?? ""],
    ["paperAnchor", p.paperAnchor ?? ""],
    ["requires", p.requires],
  ];
  const head: string[] = mine
    .filter(([k, v]) => k === "requires" || v !== "")
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  for (const [k, v] of fm) {
    if (!(PROOF_KEYS as readonly string[]).includes(k)) head.push(k ? `${k}: ${v}` : v);
  }
  // Set the title line, or start the body with one.
  const lines = body.trim() ? body.trimEnd().split(/\r?\n/) : [];
  const at = lines.findIndex((l) => /^#\s+/.test(l));
  if (at >= 0) lines[at] = `# ${p.title}`;
  else lines.unshift(`# ${p.title}`, "");
  const text = writeSections(lines.join("\n"), p.title, [
    ["Claim", p.claim],
    ["What", p.what],
    ["Why", p.why],
    ["Check", p.check],
    ["Sources", p.sources.map((s) => `- ${s}`).join("\n")],
  ]);
  return `---\n${head.join("\n")}\n---\n\n${text}`;
}

/* ---------- Discovery and paper docs: front matter, a title, sections ---------- */

function bullets(lines: string[], name: string): string[] {
  return sectionBody(lines, name)
    .split("\n")
    .map((l) => l.replace(/^\s*[-*]\s+/, "").trim())
    .filter(Boolean);
}

/** A discovery file as the page shows it. Pure: the id and theory come from grow.json. */
export function parseDiscovery(md: string | null): DiscoveryFields {
  const { fm, body } = splitFrontMatter(md ?? "");
  const lines = body.split(/\r?\n/);
  const h1 = lines.find((l) => /^#\s+\S/.test(l));
  return {
    title: h1 ? h1.replace(/^#\s+/, "").trim() : "",
    what: sectionBody(lines, "What"),
    why: sectionBody(lines, "Why"),
    sources: bullets(lines, "Sources"),
    added: str(fmValue(fm, "added")),
  };
}

/** A new discovery's file: front matter (id, theory, added), "# title", What, Why, Sources. */
export function discoveryText(id: string, theory: string, d: DiscoveryFields): string {
  const head = [`id: ${JSON.stringify(id)}`, `theory: ${JSON.stringify(theory)}`, `added: ${JSON.stringify(d.added)}`];
  const text = writeSections(`# ${d.title}`, d.title, [
    ["What", d.what],
    ["Why", d.why],
    ["Sources", d.sources.map((s) => `- ${s}`).join("\n")],
  ]);
  return `---\n${head.join("\n")}\n---\n\n${text}`;
}

/** A paper's record as the shelf shows it. Pure. */
export function parsePaper(md: string | null): PaperFields {
  const { fm, body } = splitFrontMatter(md ?? "");
  const lines = body.split(/\r?\n/);
  const h1 = lines.find((l) => /^#\s+\S/.test(l));
  const authors = fmValue(fm, "authors");
  return {
    arxiv: str(fmValue(fm, "arxiv")),
    title: h1 ? h1.replace(/^#\s+/, "").trim() : "",
    authors: Array.isArray(authors) ? authors.filter((a): a is string => typeof a === "string") : [],
    published: str(fmValue(fm, "published")),
    abs: str(fmValue(fm, "abs")),
    pdf: str(fmValue(fm, "pdf")),
    theory: str(fmValue(fm, "theory")),
    why: sectionBody(lines, "Why"),
    abstract: sectionBody(lines, "Abstract"),
    saved: str(fmValue(fm, "saved")),
  };
}

/** A paper's record file: front matter (one JSON value per line), "# title", "## Why", "## Abstract". */
export function paperText(id: string, p: PaperFields): string {
  const head: Array<[string, unknown]> = [
    ["id", id],
    ["arxiv", p.arxiv],
    ["theory", p.theory],
    ["published", p.published],
    ["authors", p.authors],
    ["abs", p.abs],
    ["pdf", p.pdf],
    ["saved", p.saved],
  ];
  const text = writeSections(`# ${p.title}`, p.title, [["Why", p.why], ["Abstract", p.abstract]]);
  return `---\n${head.filter(([k, v]) => k === "authors" || v !== "").map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n")}\n---\n\n${text}`;
}

/** The doc to write: the file as it is when its prose already matches. */
function docText(prev: string | null, title: string, prose: Prose): string {
  const cur = parseProse(prev);
  if (prev !== null && cur.what === prose.what.trim() && cur.why === prose.why.trim()) return prev;
  return writeProse(prev, title, prose);
}

/* ---------- First use: git init, README, initial commit ---------- */

const README = `# Grow

The documents behind Krull's Grow page (http://localhost:8000/grow). This
folder is its own git repository, separate from the krull-ai repo, which
ignores data/grow/. The Grow page, Krull and a Claude session on the host
all edit these files, and every change is a commit.

## Layout

- \`grow.json\`: the paper link, the theories and the build stages. Ids,
  titles, statuses and links only; no prose. Also \`settings\`, the page
  settings kept with the documents so changing one is a commit:
  \`promptExamples\` (true or false) is "Use approved examples in Krull's
  answers", which shows the approved examples closest to a question to
  Krull before it answers (the research chat, Claude Code, OpenCode and
  Open WebUI), with no training.
- \`docs/theories/<id>.md\`: one theory, with a "## What" and a "## Why"
  section. The page shows both inline.
- \`docs/stages/<id>.md\`: one build stage, with "## What" and "## Why".
- \`docs/stages/<stage-id>/<item-id>.md\`: one stage item, the same way.
- \`docs/proofs/<id>.md\`: one proof, a claim small enough for the local
  model to check in one run. Front matter (one JSON value per line: id,
  theory, status, subject, paperAnchor, requires), a "# title", then
  "## Claim", "## What", "## Why", "## Check" and "## Sources". Each
  theory in grow.json lists its proofs' ids in \`proofs\`. A proof should
  fit in an eighth of the smallest context Krull supports (4096 tokens);
  the page flags a bigger one with "split this proof".
- \`docs/discoveries/<id>.md\`: one discovery, something new to the
  project found while researching a theory. Front matter (id, theory,
  added), a "# title", then "## What", "## Why" and "## Sources". Each
  theory in grow.json lists its discoveries' ids in \`discoveries\`.
- \`docs/papers/<id>.md\`: one paper on the research shelf (from arXiv).
  Front matter (id, arxiv, theory, published, authors, abs, pdf, saved),
  a "# title", then "## Why" (one line on why it was saved) and
  "## Abstract". grow.json lists the shelf's ids in \`papers\`. The PDF
  and the text taken from it are not in git: they are in
  \`data/grow-papers/<id>/\` (paper.pdf, paper.txt, paper.json), and can
  be downloaded again from arXiv with "Download again" on the shelf.
- \`training/waiting.jsonl\`, \`training/approved.jsonl\` and
  \`training/used.jsonl\`: training examples, one JSON object per line
  with \`id\`, \`messages\` (a user question and the assistant's answer),
  \`source\` (the theory, proof or discovery it comes from), \`author\`,
  \`model\` (for one Krull wrote: the model that wrote it) and \`added\`.
  An example from "Self-train from proofs" also has \`method: "star"\` and
  \`grade\`: \`exact\` when Krull's answer matched the proof's Expected
  line (trustworthy), \`self\` when Krull graded its own answer (weak).
- \`training/preferences.jsonl\` and \`training/preferences-waiting.jsonl\`:
  preference pairs for a preference (DPO) training run, one JSON object
  per line with \`id\`, \`prompt\` (the conversation up to the question,
  ending with the user's turn), \`chosen\` (the better answer),
  \`rejected\` (the worse one), \`source\` (the research chat, or the
  proof), \`author\` (who chose: you, or Krull's grader), \`model\` (the
  model that wrote both answers), \`method\` (\`compare\` for "Compare two
  answers" in the chat, \`star\` for self-training's right-vs-wrong
  pairs), \`grade\` for a self-training pair, and \`added\`. A pair you
  picked in the chat goes straight to preferences.jsonl, since choosing is
  the approval; a pair Krull made waits in preferences-waiting.jsonl until
  you approve it. A preference run copies preferences.jsonl.
  The page reads each file up to 1 MB, so it warns as waiting.jsonl
  nears that and refuses to add past it.
  The file is the status: an example waits until you approve it, and moves
  to \`used\` once a training run has taken it.
- \`scores/<version>/<time>.json\`: one proof-suite score of a version
  ("Score this version"), with each proof's answer and verdict. \`prompt\`
  says how the proofs were asked: \`plain\`, or \`examples\`, with the
  approved examples closest to each proof shown first. The second is what
  the same weights do with no training, so it is the score a trained
  version has to beat.

Statuses are \`proposed\`, \`testing\`, \`supported\` or \`refuted\`.

## Model-neutral

These documents are not tied to one model. Krull runs whatever model the
engine is set to (KRULL_MODEL in .env), and that can change. A result that
depends on the model is tagged with the model that produced it, and every
commit krull-home makes carries a trailer naming the model running at the
time, even for edits made by hand on the page:

    Krull-Model: <model> <variant> <backend>

## Editing

Edit on disk and commit as usual. The page reads the files fresh on every
load. A page save that finds a file changed since the page loaded it is
refused, so nothing is overwritten. Page saves commit as "You (Grow page)"
or "Krull (<model>)", with the address ${EMAIL}.
`;

const GITIGNORE = "# atomic-write temp files\n.*.tmp.*\n";

/** Whether data/grow/.git exists, read fresh from disk (by the child) on every call. */
export async function hasRepo(): Promise<boolean> {
  return (await snapshot([])).repo;
}

/** POST /api/grow/init: make the repo if it is missing. True when it made one. */
export function initGrowRepo(): Promise<boolean> {
  return withLock(initRepo);
}

export async function initRepo(): Promise<boolean> {
  if (await hasRepo()) return false;
  await writeFiles([]); // data/grow itself, made by the owner
  await git(["init", "-q", "-b", "main"]);
  const seeds: Array<[string, string]> = [
    ["README.md", README],
    [".gitignore", GITIGNORE],
    [GROW_JSON, serializeGrowFile(EMPTY)],
    ...["theories", "stages", "proofs", "discoveries", "papers"].map((d): [string, string] => [`docs/${d}/.gitkeep`, ""]),
  ];
  const have = (await snapshot([...seeds.map(([rel]) => rel), ".gitkeep"], "none", "hash")).files;
  await writeFiles(seeds.filter(([rel]) => !have[rel]).map(([rel, text]) => ({ rel, text })));
  const seeded = seeds.map(([rel]) => rel);
  if (have[".gitkeep"]) seeded.push(".gitkeep");
  await commitPaths("krull-home", "Start the Grow documents", seeded);
  return true;
}

/* ---------- Read: never creates anything ---------- */

/**
 * The state, and whether the repo exists yet (the page calls init when not).
 * Each proof carries its size against the part-14 budget.
 */
export async function readGrow(): Promise<GrowState & { repo: boolean }> {
  const { proofTexts, ...state } = await readState();
  const proofs = state.project.theories.flatMap((t) => t.proofs).filter((p) => !p.missing);
  const sizes = await measureTexts(proofs.map((p) => proofTexts[p.id] ?? ""));
  proofs.forEach((p, n) => {
    p.size = sizes[n];
  });
  return state;
}

/**
 * Read without taking the lock (callers inside withLock use this). Two
 * reader children: grow.json, then every doc it names, in one batch.
 * proofTexts (proof id -> file text) is for measuring, never sent.
 */
async function readState(): Promise<GrowState & { repo: boolean; proofTexts: Record<string, string> }> {
  const first = await snapshot([GROW_JSON]);
  const json = first.files[GROW_JSON];
  const versions: Record<string, string | null> = { [GROW_JSON]: json?.hash ?? null };
  const file = parseGrowJson(json ? (json.text ?? "") : null);

  const rels: string[] = [];
  for (const t of file.theories) {
    if (ID_RE.test(t.id)) rels.push(theoryDoc(t.id));
    for (const p of t.proofs) rels.push(proofDoc(p));
    for (const d of t.discoveries ?? []) rels.push(discoveryDoc(d));
  }
  for (const p of file.papers ?? []) rels.push(paperDoc(p));
  for (const s of file.stages) {
    if (!ID_RE.test(s.id)) continue;
    rels.push(stageDoc(s.id));
    for (const i of s.items) if (ID_RE.test(i.id)) rels.push(itemDoc(s.id, i.id));
  }
  const docs = rels.length ? (await snapshot(rels)).files : {};
  const read = (rel: string): Prose => {
    const f = docs[rel] ?? null;
    versions[rel] = f?.hash ?? null;
    return parseProse(f ? (f.text ?? "") : null);
  };
  const none: Prose = { what: "", why: "" };

  const proofTexts: Record<string, string> = {};
  const theories: Theory[] = [];
  for (const t of file.theories) {
    const prose = ID_RE.test(t.id) ? read(theoryDoc(t.id)) : none;
    const proofs: Proof[] = t.proofs.map((id) => {
      const f = docs[proofDoc(id)] ?? null;
      versions[proofDoc(id)] = f?.hash ?? null;
      if (!f) return { id, theory: t.id, missing: true, ...parseProof(null) };
      proofTexts[id] = f.text ?? "";
      return { id, theory: t.id, ...parseProof(f.text ?? "") };
    });
    const discoveries: Discovery[] = (t.discoveries ?? []).map((id) => {
      const f = docs[discoveryDoc(id)] ?? null;
      versions[discoveryDoc(id)] = f?.hash ?? null;
      return f ? { id, theory: t.id, ...parseDiscovery(f.text ?? "") } : { id, theory: t.id, missing: true, ...parseDiscovery(null) };
    });
    const { discoveries: _ids, ...record } = t;
    theories.push({ ...record, ...prose, proofs, discoveries });
  }
  const papers: Paper[] = (file.papers ?? []).map((id) => {
    const f = docs[paperDoc(id)] ?? null;
    versions[paperDoc(id)] = f?.hash ?? null;
    return f ? { id, ...parsePaper(f.text ?? "") } : { id, missing: true, ...parsePaper(null) };
  });
  const stages: Stage[] = [];
  for (const s of file.stages) {
    const ok = ID_RE.test(s.id);
    const prose = ok ? read(stageDoc(s.id)) : none;
    const items: Item[] = [];
    for (const i of s.items) {
      const ip = ok && ID_RE.test(i.id) ? read(itemDoc(s.id, i.id)) : none;
      items.push({ ...i, ...ip });
    }
    stages.push({ id: s.id, title: s.title, ...prose, items });
  }

  const project: Project = { paperUrl: file.paperUrl, theories, papers, settings: file.settings ?? {} };
  if (file.paperCopyPath) project.paperCopyPath = file.paperCopyPath;
  return { project, stages, versions, repo: first.repo, proofTexts };
}

/* ---------- Write: one commit per call ---------- */

export interface CommitResult {
  committed: boolean;
  commit?: string;
  subject?: string;
  paths: string[];
}

export interface Planned {
  rel: string;
  /** null: remove the file in the same commit (git rm when tracked). */
  text: string | null;
}

/**
 * Check every path in `base` and every path about to be written or removed
 * against the disk, write the ones whose content changed, remove the ones
 * planned for removal that exist, and commit exactly those.
 */
export async function commitWrites(
  author: GrowAuthor,
  base: Record<string, string | null>,
  plan: Planned[],
  subject: string,
): Promise<CommitResult> {
  // The route refuses these with a 400; checked again so no caller can widen it.
  // Training files are named only by this module, never by a client's base.
  if (!Object.keys(base).every((rel) => isDocPath(rel) || isTrainingPath(rel) || SCORE_PATH_RE.test(rel))) {
    throw new Error("base names a path that is not a Grow document");
  }
  const rels = [...new Set([...Object.keys(base), ...plan.map((p) => p.rel)])];
  const disk = (await snapshot(rels, "none", "hash")).files;
  const current = (rel: string): string | null => disk[rel]?.hash ?? null;
  const conflicts: string[] = [];
  for (const rel of rels) {
    const expected = Object.prototype.hasOwnProperty.call(base, rel) ? base[rel] : null;
    if (current(rel) !== expected) conflicts.push(rel);
  }
  if (conflicts.length) throw new GrowConflictError(conflicts);

  const toWrite: Array<{ rel: string; text: string }> = [];
  const toRemove: string[] = [];
  for (const p of plan) {
    if (p.text === null) {
      if (current(p.rel) !== null) toRemove.push(p.rel);
    } else if (current(p.rel) !== sha256(p.text)) {
      toWrite.push({ rel: p.rel, text: p.text });
    }
  }
  if (toWrite.length + toRemove.length === 0) return { committed: false, paths: [] };

  // git rm what git tracks; a doc that was never committed is unlinked by the writer child.
  const tracked = toRemove.length
    ? new Set((await git(["ls-files", "-z", "--", ...toRemove])).split("\0").filter(Boolean))
    : new Set<string>();
  const removed = toRemove.filter((rel) => tracked.has(rel));
  await writeFiles(toWrite, toRemove.filter((rel) => !tracked.has(rel)));
  const paths = toWrite.map((p) => p.rel);
  if (paths.length + removed.length === 0) return { committed: false, paths: [] };
  await commitPaths(author, subject, paths, removed);
  const commit = (await git(["rev-parse", "HEAD"])).trim();
  return { committed: true, commit, subject, paths: [...paths, ...removed] };
}

interface Doc {
  rel: string;
  title: string;
  prose: Prose;
}

/** One read of grow.json and every doc: the doc texts to write, and grow.json as it is now. */
async function planDocs(docs: Doc[]): Promise<{ plan: Planned[]; current: GrowFile }> {
  const prev = await readTexts([GROW_JSON, ...docs.map((d) => d.rel)]);
  return {
    plan: docs.map((d) => ({ rel: d.rel, text: docText(prev[d.rel], d.title, d.prose) })),
    current: parseGrowJson(prev[GROW_JSON]),
  };
}

function subjectFrom(changes: string[], fallback: string): string {
  if (changes.length === 0) return fallback;
  const s = changes.join("; ");
  return s.length > 72 ? `${s.slice(0, 69)}...` : s;
}

export interface ProjectInput {
  paperUrl: string;
  paperCopyPath?: string;
  theories: Array<{ id?: string; title: string; status: GrowStatus; paperAnchor?: string; what: string; why: string }>;
}

export function saveProject(
  author: GrowAuthor,
  base: Record<string, string | null>,
  input: ProjectInput,
): Promise<CommitResult> {
  return withLock(async () => {
    await initRepo();
    await assertSafeRepo(); // before any file is written, not only before git runs
    const before = await readState();
    const changes: string[] = [];
    if (input.paperUrl !== before.project.paperUrl) {
      changes.push(input.paperUrl ? "Set the paper link" : "Clear the paper link");
    }
    const docs: Doc[] = [];
    const records: TheoryRecord[] = [];
    for (const t of input.theories) {
      const id = t.id || newId("theory");
      const old = before.project.theories.find((x) => x.id === id);
      if (!old) changes.push(`Add theory: ${t.title}`);
      else if (
        old.title !== t.title || old.status !== t.status || (old.paperAnchor ?? "") !== (t.paperAnchor ?? "") ||
        old.what !== t.what.trim() || old.why !== t.why.trim()
      ) {
        changes.push(old.status !== t.status ? `Mark theory ${t.status}: ${t.title}` : `Edit theory: ${t.title}`);
      }
      const rec = { id, title: t.title, status: t.status } as TheoryRecord;
      if (t.paperAnchor) rec.paperAnchor = t.paperAnchor;
      rec.proofs = []; // filled from grow.json on disk below, never from the client
      records.push(rec);
      docs.push({ rel: theoryDoc(id), title: t.title, prose: { what: t.what, why: t.why } });
    }
    const { plan, current } = await planDocs(docs);
    // A theory left out of the save is removed, and its doc goes in the same
    // commit, so docs/ and grow.json stay in step. Read from grow.json as it
    // is on disk now, under the lock; only plain ids name a path.
    // Its proofs go with it in that commit (they stay in the history), so no
    // proof file is left that no theory lists.
    for (const r of records) {
      const was = current.theories.find((t) => t.id === r.id);
      r.proofs = was?.proofs ?? [];
      if (was?.discoveries?.length) r.discoveries = was.discoveries;
    }
    const keep = new Set(records.map((r) => r.id));
    for (const t of current.theories) {
      if (!ID_RE.test(t.id) || keep.has(t.id)) continue;
      const n = t.proofs.length;
      changes.push(`Remove theory: ${t.title}${n ? ` and its ${n} proof${n === 1 ? "" : "s"}` : ""}`);
      plan.push({ rel: theoryDoc(t.id), text: null });
      for (const p of t.proofs) plan.push({ rel: proofDoc(p), text: null });
      for (const d of t.discoveries ?? []) plan.push({ rel: discoveryDoc(d), text: null });
    }
    const next: GrowFile = { ...current, paperUrl: input.paperUrl, theories: records };
    if (input.paperCopyPath) next.paperCopyPath = input.paperCopyPath;
    else delete next.paperCopyPath;
    plan.unshift({ rel: GROW_JSON, text: serializeGrowFile(next) });
    return commitWrites(author, base, plan, subjectFrom(changes, "Update the paper and theories"));
  });
}

export interface ProofInput extends ProofFields {
  /** Absent for a new proof: the server gives it a ULID. */
  id?: string;
  /** The theory to list it under; a different one from now moves it. */
  theory: string;
}

/**
 * Add or edit one proof: its file and, when the list changes, grow.json, in
 * one commit. A proof over the size budget is saved like any other; the
 * page flags it with "split this proof".
 */
export function saveProof(
  author: GrowAuthor,
  base: Record<string, string | null>,
  input: ProofInput,
): Promise<CommitResult & { id: string }> {
  return withLock(async () => {
    await initRepo();
    await assertSafeRepo(); // before any file is written, not only before git runs
    const file = parseGrowJson((await readTexts([GROW_JSON]))[GROW_JSON]);
    const target = file.theories.find((t) => t.id === input.theory);
    if (!target) throw new GrowInputError(`there is no theory with id ${input.theory}`);
    const owner = input.id ? file.theories.find((t) => t.proofs.includes(input.id as string)) : undefined;
    if (input.id && !owner) throw new GrowInputError(`there is no proof with id ${input.id}`);
    const id = input.id ?? newProofId();

    let subject: string;
    if (!owner) {
      target.proofs.push(id);
      subject = `Add proof: ${input.title}`;
    } else if (owner !== target) {
      owner.proofs = owner.proofs.filter((p) => p !== id);
      target.proofs.push(id);
      subject = `Move proof to ${target.title}: ${input.title}`;
    } else {
      subject = `Edit proof: ${input.title}`;
    }
    const prev = (await readTexts([proofDoc(id)]))[proofDoc(id)];
    const plan: Planned[] = [
      { rel: GROW_JSON, text: serializeGrowFile(file) },
      { rel: proofDoc(id), text: proofText(prev, id, target.id, input) },
    ];
    const result = await commitWrites(author, base, plan, subjectFrom([subject], subject));
    return { ...result, id };
  });
}

export interface StagesInput {
  stages: Array<{
    id?: string;
    title: string;
    what: string;
    why: string;
    items: Array<{ id?: string; title: string; status: GrowStatus; issue?: string; evidence: string[]; what: string; why: string }>;
  }>;
}

export function saveStages(
  author: GrowAuthor,
  base: Record<string, string | null>,
  input: StagesInput,
): Promise<CommitResult> {
  return withLock(async () => {
    await initRepo();
    await assertSafeRepo(); // before any file is written, not only before git runs
    const before = await readState();
    const docs: Doc[] = [];
    const stages: StageRecord[] = [];
    for (const s of input.stages) {
      const id = s.id || newId("stage");
      const items: ItemRecord[] = [];
      for (const i of s.items) {
        const iid = i.id || newId("item");
        const rec: ItemRecord = i.issue
          ? { id: iid, title: i.title, status: i.status, issue: i.issue, evidence: i.evidence }
          : { id: iid, title: i.title, status: i.status, evidence: i.evidence };
        items.push(rec);
        docs.push({ rel: itemDoc(id, iid), title: i.title, prose: { what: i.what, why: i.why } });
      }
      stages.push({ id, title: s.title, items });
      docs.push({ rel: stageDoc(id), title: s.title, prose: { what: s.what, why: s.why } });
    }
    const { plan, current } = await planDocs(docs);
    plan.unshift({ rel: GROW_JSON, text: serializeGrowFile({ ...current, stages }) });
    const n = input.stages.length;
    const subject = before.stages.length === 0 && n > 0
      ? `Load ${n} build stage${n === 1 ? "" : "s"}`
      : "Update the build stages";
    return commitWrites(author, base, plan, subject);
  });
}

/* ---------- Discoveries and the research shelf ---------- */

export interface DiscoveryInput {
  theory: string;
  title: string;
  what: string;
  why: string;
  sources: string[];
}

/** Add one discovery under a theory: its file and grow.json, one commit. */
export function saveDiscovery(author: GrowAuthor, input: DiscoveryInput): Promise<CommitResult & { id: string }> {
  return withLock(async () => {
    await initRepo();
    await assertSafeRepo(); // before any file is written, not only before git runs
    const texts = await readTexts([GROW_JSON]);
    const file = parseGrowJson(texts[GROW_JSON]);
    const target = file.theories.find((t) => t.id === input.theory);
    if (!target) throw new GrowInputError(`there is no theory with id ${input.theory}`);
    const id = newProofId();
    target.discoveries = [...(target.discoveries ?? []), id];
    const base = { [GROW_JSON]: texts[GROW_JSON] === null ? null : sha256(texts[GROW_JSON] as string), [discoveryDoc(id)]: null };
    const plan: Planned[] = [
      { rel: GROW_JSON, text: serializeGrowFile(file) },
      { rel: discoveryDoc(id), text: discoveryText(id, target.id, { ...input, added: new Date().toISOString() }) },
    ];
    const result = await commitWrites(author, base, plan, shortSubject("Add discovery: ", input.title));
    return { ...result, id };
  });
}

/**
 * Put a paper on the research shelf: its record file and grow.json, one
 * commit. A paper already there is refused (the shelf's "Download again"
 * fetches it anew). The PDF and its text are written by growPapers.ts,
 * outside git.
 */
export function savePaper(author: GrowAuthor, id: string, input: PaperFields): Promise<CommitResult & { id: string }> {
  return withLock(async () => {
    if (!ID_RE.test(id)) throw new GrowInputError(`${id} is not a paper id`);
    await initRepo();
    await assertSafeRepo(); // before any file is written, not only before git runs
    const texts = await readTexts([GROW_JSON]);
    const file = parseGrowJson(texts[GROW_JSON]);
    if (file.papers?.includes(id)) throw new GrowInputError(`"${input.title}" is already on the research shelf`);
    if (input.theory && !file.theories.some((t) => t.id === input.theory)) {
      throw new GrowInputError(`there is no theory with id ${input.theory}`);
    }
    file.papers = [...(file.papers ?? []), id];
    const base = { [GROW_JSON]: texts[GROW_JSON] === null ? null : sha256(texts[GROW_JSON] as string), [paperDoc(id)]: null };
    const plan: Planned[] = [
      { rel: GROW_JSON, text: serializeGrowFile(file) },
      { rel: paperDoc(id), text: paperText(id, input) },
    ];
    const result = await commitWrites(author, base, plan, shortSubject("Save paper: ", input.title));
    return { ...result, id };
  });
}

/* ---------- History ---------- */

export interface HistoryEntry {
  hash: string;
  author: string;
  date: string;
  subject: string;
  files: string[];
}

/** Read-only: no repo yet means no history, and nothing is created. */
export async function readHistory(limit = 30): Promise<HistoryEntry[]> {
  if (!(await hasRepo())) return [];
  let out: string;
  try {
    out = await git([
      "log", "--no-ext-diff", "--no-textconv", `-n${limit}`,
      "--format=%x1e%H%x1f%an%x1f%aI%x1f%s", "--name-only",
    ]);
  } catch (err) {
    if (err instanceof GrowUnsafeRepoError) throw err;
    return []; // no commits yet
  }
  return out
    .split("\x1e")
    .filter((chunk) => chunk.trim())
    .map((chunk) => {
      const [head, ...rest] = chunk.split("\n");
      const [hash, author, date, subject] = head.split("\x1f");
      return { hash, author, date, subject, files: rest.map((l) => l.trim()).filter(Boolean) };
    });
}

/* ---------- Training set: training/<status>.jsonl ---------- */

/**
 * Where an example is: waiting for the user, approved for the next run, or
 * used by one. The file is the status, so moving an example is one commit
 * of two files and nothing else has to agree with it.
 */
export const TRAINING_STATUSES = ["waiting", "approved", "used"] as const;
export type TrainingStatus = (typeof TRAINING_STATUSES)[number];

export function trainingFile(status: TrainingStatus): string {
  return `training/${status}.jsonl`;
}

export function isTrainingPath(rel: string): boolean {
  return TRAINING_STATUSES.some((s) => trainingFile(s) === rel) || PREFERENCE_STATUSES.some((s) => preferenceFile(s) === rel);
}

/** One line of a training file. `messages` is the shape PEFT and TRL read. */
export interface TrainingExample {
  id: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  /** The theory, proof or discovery the example comes from, as it was titled when added. */
  source: { kind: TrainingSourceKind; id: string; title: string };
  author: GrowAuthor;
  /** For an example Krull wrote: the model that wrote it ("Krull (<model>)" on the page). */
  model?: string;
  /** How Krull made it, when not proposed or drafted: "star" is self-training from a proof (growStar.ts). */
  method?: "star";
  /** For a self-trained example: how its answer was judged right. "exact" matched the proof's Expected line; "self" was graded by the model itself, weaker. */
  grade?: "exact" | "self";
  added: string;
}

/** What a self-trained example carries besides the usual fields. */
export interface ExampleExtra {
  method?: "star";
  grade?: "exact" | "self";
}

export type TrainingSourceKind = "theory" | "proof" | "discovery";

export interface TrainingSet {
  /** Preference pairs for DPO (training/preferences*.jsonl). */
  preferences: PreferenceSet;
  counts: Record<TrainingStatus, number>;
  /** Waiting and approved examples, newest first, at most TRAINING_LIST_MAX of each. */
  examples: Array<TrainingExample & { status: TrainingStatus }>;
  /** Lines that are not an example (edited by hand, say). They are kept as they are. */
  unreadable: number;
  /** Each file's size: the page reads a file up to TRAINING_FILE_MAX bytes, so it warns near that. */
  bytes: Record<TrainingStatus, number>;
  max: number;
}

const TRAINING_LIST_MAX = 50;
/** The reader child's per-file cap (1 MB), less a margin: waiting.jsonl never grows past it. */
export const TRAINING_FILE_MAX = 1024 * 1024 - 16 * 1024;

/** One line as an example, or null. Pure, so a hand-edited line never breaks the page. */
export function parseTrainingLine(line: string): TrainingExample | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  const r = (v ?? {}) as Record<string, unknown>;
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) return null;
  const messages = list(r.messages).filter(
    (m): m is { role: "user" | "assistant"; content: string } =>
      !!m && typeof m === "object" &&
      ((m as { role?: unknown }).role === "user" || (m as { role?: unknown }).role === "assistant") &&
      typeof (m as { content?: unknown }).content === "string",
  );
  if (!messages.length) return null;
  const src = (r.source ?? {}) as Record<string, unknown>;
  return {
    id: r.id,
    messages,
    source: {
      kind: src.kind === "theory" || src.kind === "discovery" ? src.kind : "proof",
      id: str(src.id),
      title: str(src.title),
    },
    author: r.author === "user" ? "user" : "krull",
    ...(typeof r.model === "string" && r.model ? { model: r.model.slice(0, 200) } : {}),
    ...(r.method === "star" ? { method: "star" as const } : {}),
    ...(r.grade === "exact" || r.grade === "self" ? { grade: r.grade } : {}),
    added: str(r.added),
  };
}

function lines(text: string | null | undefined): string[] {
  return (text ?? "").split(/\r?\n/).filter((l) => l.trim());
}

/** The three files' lines and hashes, read in one child. */
async function readTrainingFiles(): Promise<{
  lines: Record<TrainingStatus, string[]>;
  base: Record<string, string | null>;
}> {
  const files = (await snapshot(TRAINING_STATUSES.map(trainingFile))).files;
  const out = { lines: {} as Record<TrainingStatus, string[]>, base: {} as Record<string, string | null> };
  for (const s of TRAINING_STATUSES) {
    const f = files[trainingFile(s)];
    out.lines[s] = lines(f?.text);
    out.base[trainingFile(s)] = f?.hash ?? null;
  }
  return out;
}

/** Read-only: no repo or no training folder yet is an empty set. */
export async function readTraining(): Promise<TrainingSet> {
  const { lines: byStatus } = await readTrainingFiles();
  const set: TrainingSet = {
    preferences: await readPreferences(),
    counts: { waiting: 0, approved: 0, used: 0 },
    examples: [],
    unreadable: 0,
    bytes: { waiting: 0, approved: 0, used: 0 },
    max: TRAINING_FILE_MAX,
  };
  for (const s of TRAINING_STATUSES) {
    set.bytes[s] = Buffer.byteLength(joinLines(byStatus[s]));
    const parsed = byStatus[s].map(parseTrainingLine);
    set.unreadable += parsed.filter((e) => !e).length;
    const good = parsed.filter((e): e is TrainingExample => !!e);
    set.counts[s] = good.length;
    if (s !== "used") {
      set.examples.push(...good.slice(-TRAINING_LIST_MAX).reverse().map((e) => ({ ...e, status: s })));
    }
  }
  return set;
}

function joinLines(ls: string[]): string {
  return ls.length ? `${ls.join("\n")}\n` : "";
}

function shortSubject(prefix: string, text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  const room = 72 - prefix.length;
  return prefix + (one.length > room ? `${one.slice(0, room - 3)}...` : one);
}

export interface TrainingInput {
  question: string;
  answer: string;
  source: { kind: TrainingSourceKind; id: string };
}

/**
 * Append one example to training/waiting.jsonl, one commit. The source must
 * name a theory, proof or discovery grow.json lists now; its title is stored with it.
 */
export async function addTrainingExample(author: GrowAuthor, input: TrainingInput): Promise<CommitResult & { id: string }> {
  const r = await addTrainingExamples(author, input.source, [{ question: input.question, answer: input.answer }]);
  return { ...r, id: r.ids[0] };
}

/**
 * Append several examples from one source to training/waiting.jsonl, one
 * commit: a chat card that proposed a batch, or "Draft examples". Refused
 * when waiting.jsonl would pass TRAINING_FILE_MAX, which the page could then
 * no longer read. An example Krull wrote names the model that wrote it.
 */
export function addTrainingExamples(
  author: GrowAuthor,
  source: { kind: TrainingSourceKind; id: string },
  pairs: Array<{ question: string; answer: string }>,
  model?: string,
  extra: ExampleExtra = {},
): Promise<CommitResult & { ids: string[] }> {
  return withLock(async () => {
    if (!pairs.length) throw new GrowInputError("there are no examples to add");
    await initRepo();
    await assertSafeRepo(); // before any file is written, not only before git runs
    const file = parseGrowJson((await readTexts([GROW_JSON]))[GROW_JSON]);
    let title: string | undefined;
    if (source.kind === "theory") {
      title = file.theories.find((t) => t.id === source.id)?.title;
    } else if (source.kind === "proof" && file.theories.some((t) => t.proofs.includes(source.id))) {
      title = parseProof((await readTexts([proofDoc(source.id)]))[proofDoc(source.id)]).title || source.id;
    } else if (source.kind === "discovery" && file.theories.some((t) => t.discoveries?.includes(source.id))) {
      title = parseDiscovery((await readTexts([discoveryDoc(source.id)]))[discoveryDoc(source.id)]).title || source.id;
    }
    if (title === undefined) throw new GrowInputError(`there is no ${source.kind} with id ${source.id}`);
    const by = author === "krull" ? (model ?? (await krullModel())) : undefined;
    const added = new Date().toISOString();
    const ids: string[] = [];
    const rows = pairs.map((pair) => {
      const id = newProofId();
      ids.push(id);
      const example: TrainingExample = {
        id,
        messages: [
          { role: "user", content: pair.question },
          { role: "assistant", content: pair.answer },
        ],
        source: { ...source, title },
        author,
        ...(by ? { model: by } : {}),
        ...(extra.method ? { method: extra.method } : {}),
        ...(extra.grade ? { grade: extra.grade } : {}),
        added,
      };
      return JSON.stringify(example);
    });
    const { lines: byStatus, base } = await readTrainingFiles();
    const rel = trainingFile("waiting");
    const text = joinLines([...byStatus.waiting, ...rows]);
    if (Buffer.byteLength(text) > TRAINING_FILE_MAX) {
      throw new GrowInputError(
        `training/waiting.jsonl would pass ${Math.round(TRAINING_FILE_MAX / 1024)} KB, the most the page can read. Approve or discard some waiting examples first`,
      );
    }
    const subject = extra.method === "star"
      ? shortSubject(`Self-train: ${pairs.length} passing answer${pairs.length === 1 ? "" : "s"} to `, title)
      : pairs.length === 1
        ? shortSubject("Add training example: ", pairs[0].question)
        : shortSubject(`Add ${pairs.length} training examples from `, title);
    const result = await commitWrites(author, { [rel]: base[rel] }, [{ rel, text }], subject);
    return { ...result, ids };
  });
}

/**
 * Approve a waiting example (it moves to approved.jsonl) or discard it (it
 * leaves waiting.jsonl; the history keeps it). One commit. Other lines,
 * unreadable ones included, are kept exactly as they were.
 */
export function moveTrainingExample(
  author: GrowAuthor,
  id: string,
  action: "approve" | "discard",
): Promise<CommitResult> {
  return withLock(async () => {
    await assertSafeRepo();
    const { lines: byStatus, base } = await readTrainingFiles();
    const at = byStatus.waiting.findIndex((l) => parseTrainingLine(l)?.id === id);
    if (at < 0) throw new GrowInputError(`there is no waiting training example with id ${id}`);
    const line = byStatus.waiting[at];
    const question = parseTrainingLine(line)?.messages.find((m) => m.role === "user")?.content ?? id;
    const waiting = trainingFile("waiting");
    const approved = trainingFile("approved");
    const plan: Planned[] = [{ rel: waiting, text: joinLines(byStatus.waiting.filter((_, k) => k !== at)) }];
    const used: Record<string, string | null> = { [waiting]: base[waiting] };
    if (action === "approve") {
      plan.push({ rel: approved, text: joinLines([...byStatus.approved, line]) });
      used[approved] = base[approved];
    }
    const subject = shortSubject(action === "approve" ? "Approve training example: " : "Discard training example: ", question);
    return commitWrites(author, used, plan, subject);
  });
}

/** Every approved example, in file order. Read-only: no repo yet is none. */
export async function readApprovedExamples(): Promise<TrainingExample[]> {
  const { lines: byStatus } = await readTrainingFiles();
  return byStatus.approved.map(parseTrainingLine).filter((e): e is TrainingExample => !!e);
}

/** Every waiting and approved example, in file order. Self-training (growStar.ts) skips answers already here. */
export async function readOpenExamples(): Promise<TrainingExample[]> {
  const { lines: byStatus } = await readTrainingFiles();
  return [...byStatus.waiting, ...byStatus.approved].map(parseTrainingLine).filter((e): e is TrainingExample => !!e);
}

/* ---------- Preference pairs: training/preferences*.jsonl (DPO) ---------- */

/**
 * A preference pair: one prompt, the answer the user (or a proof's check)
 * preferred and the one it didn't. A DPO run (train/krull_train.py --method
 * dpo) learns from the difference. Two files, the file being the status as
 * with examples: preferences-waiting.jsonl for pairs Krull made (from
 * self-training: a passing and a failing answer to the same proof) until the
 * user approves them, and preferences.jsonl for approved pairs, which is
 * what a run copies. A pair the user picked in the chat's "Compare two
 * answers" goes straight to preferences.jsonl: picking the better answer is
 * the approval, and asking again would be a second click for nothing.
 */
export const PREFERENCE_STATUSES = ["waiting", "approved"] as const;
export type PreferenceStatus = (typeof PREFERENCE_STATUSES)[number];

export function preferenceFile(status: PreferenceStatus): string {
  return status === "approved" ? "training/preferences.jsonl" : "training/preferences-waiting.jsonl";
}

export interface PreferencePair {
  id: string;
  /** The conversation up to the question, ending with the user's turn. */
  prompt: Array<{ role: "user" | "assistant"; content: string }>;
  chosen: string;
  rejected: string;
  /** "chat": picked in the research chat; "proof": a self-training pass and fail on that proof. */
  source: { kind: "chat" | "proof"; id: string; title: string };
  /** Who decided which answer is better: the user, or Krull's grader. */
  author: GrowAuthor;
  /** The model that wrote both answers. */
  model?: string;
  method: "compare" | "star";
  /** For a pair from self-training: how the pass and the fail were judged. */
  grade?: "exact" | "self";
  added: string;
}

export interface PreferenceSet {
  counts: Record<PreferenceStatus, number>;
  /** Waiting and approved pairs, newest first, at most TRAINING_LIST_MAX of each. */
  pairs: Array<PreferencePair & { status: PreferenceStatus }>;
  unreadable: number;
  bytes: Record<PreferenceStatus, number>;
}

export function parsePreferenceLine(line: string): PreferencePair | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  const r = (v ?? {}) as Record<string, unknown>;
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) return null;
  if (typeof r.chosen !== "string" || typeof r.rejected !== "string" || !r.chosen || !r.rejected) return null;
  const prompt = list(r.prompt).filter(
    (m): m is { role: "user" | "assistant"; content: string } =>
      !!m && typeof m === "object" &&
      ((m as { role?: unknown }).role === "user" || (m as { role?: unknown }).role === "assistant") &&
      typeof (m as { content?: unknown }).content === "string",
  );
  if (!prompt.length || prompt[prompt.length - 1].role !== "user") return null;
  const src = (r.source ?? {}) as Record<string, unknown>;
  return {
    id: r.id,
    prompt,
    chosen: r.chosen,
    rejected: r.rejected,
    source: { kind: src.kind === "proof" ? "proof" : "chat", id: str(src.id), title: str(src.title) },
    author: r.author === "user" ? "user" : "krull",
    ...(typeof r.model === "string" && r.model ? { model: r.model.slice(0, 200) } : {}),
    method: r.method === "star" ? "star" : "compare",
    ...(r.grade === "exact" || r.grade === "self" ? { grade: r.grade } : {}),
    added: str(r.added),
  };
}

async function readPreferenceFiles(): Promise<{ lines: Record<PreferenceStatus, string[]>; base: Record<string, string | null> }> {
  const files = (await snapshot(PREFERENCE_STATUSES.map(preferenceFile))).files;
  const out = { lines: {} as Record<PreferenceStatus, string[]>, base: {} as Record<string, string | null> };
  for (const s of PREFERENCE_STATUSES) {
    const f = files[preferenceFile(s)];
    out.lines[s] = lines(f?.text);
    out.base[preferenceFile(s)] = f?.hash ?? null;
  }
  return out;
}

export async function readPreferences(): Promise<PreferenceSet> {
  const { lines: byStatus } = await readPreferenceFiles();
  const set: PreferenceSet = { counts: { waiting: 0, approved: 0 }, pairs: [], unreadable: 0, bytes: { waiting: 0, approved: 0 } };
  for (const s of PREFERENCE_STATUSES) {
    set.bytes[s] = Buffer.byteLength(joinLines(byStatus[s]));
    const parsed = byStatus[s].map(parsePreferenceLine);
    set.unreadable += parsed.filter((p) => !p).length;
    const good = parsed.filter((p): p is PreferencePair => !!p);
    set.counts[s] = good.length;
    set.pairs.push(...good.slice(-TRAINING_LIST_MAX).reverse().map((p) => ({ ...p, status: s })));
  }
  return set;
}

/** Every waiting and approved pair, in file order. Self-training (growStar.ts) skips pairs already here. */
export async function readAllPreferencePairs(): Promise<PreferencePair[]> {
  const { lines: byStatus } = await readPreferenceFiles();
  return [...byStatus.waiting, ...byStatus.approved].map(parsePreferenceLine).filter((p): p is PreferencePair => !!p);
}

export type PreferenceInput = Omit<PreferencePair, "id" | "added" | "model" | "author" | "source"> & {
  source: { kind: "chat" } | { kind: "proof"; id: string };
};

/**
 * Append pairs to one preference file, one commit: the user's pick in the
 * chat (approved), or self-training's pass-and-fail pairs (waiting). Refused
 * past TRAINING_FILE_MAX, which the page could then no longer read.
 */
export function addPreferences(
  author: GrowAuthor,
  status: PreferenceStatus,
  inputs: PreferenceInput[],
  model?: string,
): Promise<CommitResult & { ids: string[] }> {
  return withLock(async () => {
    if (!inputs.length) throw new GrowInputError("there are no pairs to add");
    await initRepo();
    await assertSafeRepo(); // before any file is written, not only before git runs
    const file = parseGrowJson((await readTexts([GROW_JSON]))[GROW_JSON]);
    const by = model ?? (await krullModel());
    const added = new Date().toISOString();
    const ids: string[] = [];
    const titles = new Map<string, string>();
    const rows: string[] = [];
    for (const input of inputs) {
      let source: PreferencePair["source"] = { kind: "chat", id: "", title: "Research chat" };
      if (input.source.kind === "proof") {
        const pid = input.source.id;
        if (!file.theories.some((t) => t.proofs.includes(pid))) throw new GrowInputError(`there is no proof with id ${pid}`);
        if (!titles.has(pid)) titles.set(pid, parseProof((await readTexts([proofDoc(pid)]))[proofDoc(pid)]).title || pid);
        source = { kind: "proof", id: pid, title: titles.get(pid) as string };
      }
      if (input.chosen.trim() === input.rejected.trim()) throw new GrowInputError("the two answers are the same; there's nothing to prefer");
      const id = newProofId();
      ids.push(id);
      const pair: PreferencePair = {
        id,
        prompt: input.prompt,
        chosen: input.chosen,
        rejected: input.rejected,
        source,
        author,
        ...(by ? { model: by } : {}),
        method: input.method,
        ...(input.grade ? { grade: input.grade } : {}),
        added,
      };
      rows.push(JSON.stringify(pair));
    }
    const { lines: byStatus, base } = await readPreferenceFiles();
    const rel = preferenceFile(status);
    const text = joinLines([...byStatus[status], ...rows]);
    if (Buffer.byteLength(text) > TRAINING_FILE_MAX) {
      throw new GrowInputError(
        `${rel} would pass ${Math.round(TRAINING_FILE_MAX / 1024)} KB, the most the page can read.${status === "waiting" ? " Approve or discard some waiting pairs first" : ""}`,
      );
    }
    const first = inputs[0];
    const subject = first.method === "compare"
      ? shortSubject("Prefer an answer: ", first.prompt[first.prompt.length - 1].content)
      : shortSubject(`Add ${rows.length} preference pair${rows.length === 1 ? "" : "s"} from `, [...titles.values()].join(", "));
    const result = await commitWrites(author, { [rel]: base[rel] }, [{ rel, text }], subject);
    return { ...result, ids };
  });
}

/** Approve a waiting pair (it moves to preferences.jsonl) or discard it. One commit. */
export function movePreference(author: GrowAuthor, id: string, action: "approve" | "discard"): Promise<CommitResult> {
  return withLock(async () => {
    await assertSafeRepo();
    const { lines: byStatus, base } = await readPreferenceFiles();
    const at = byStatus.waiting.findIndex((l) => parsePreferenceLine(l)?.id === id);
    if (at < 0) throw new GrowInputError(`there is no waiting preference pair with id ${id}`);
    const line = byStatus.waiting[at];
    const pair = parsePreferenceLine(line);
    const waiting = preferenceFile("waiting");
    const approved = preferenceFile("approved");
    const plan: Planned[] = [{ rel: waiting, text: joinLines(byStatus.waiting.filter((_, k) => k !== at)) }];
    const used: Record<string, string | null> = { [waiting]: base[waiting] };
    if (action === "approve") {
      const text = joinLines([...byStatus.approved, line]);
      if (Buffer.byteLength(text) > TRAINING_FILE_MAX) throw new GrowInputError(`${approved} would pass ${Math.round(TRAINING_FILE_MAX / 1024)} KB, the most the page can read`);
      plan.push({ rel: approved, text });
      used[approved] = base[approved];
    }
    const what = pair?.source.title || id;
    return commitWrites(author, used, plan, shortSubject(action === "approve" ? "Approve preference pair: " : "Discard preference pair: ", what));
  });
}

/* ---------- Settings: grow.json's "settings" ---------- */

/** grow.json's settings as they are on disk now. */
export async function readGrowSettings(): Promise<GrowSettings> {
  return parseGrowJson((await readTexts([GROW_JSON]))[GROW_JSON]).settings ?? {};
}

/**
 * Change page settings kept in grow.json, one commit. `base` is grow.json's
 * hash as the page read it, so a change made meanwhile is a conflict.
 */
export function saveGrowSettings(
  author: GrowAuthor,
  base: Record<string, string | null>,
  change: GrowSettings,
): Promise<CommitResult> {
  return withLock(async () => {
    await initRepo();
    await assertSafeRepo(); // before any file is written, not only before git runs
    const file = parseGrowJson((await readTexts([GROW_JSON]))[GROW_JSON]);
    const settings: GrowSettings = { ...(file.settings ?? {}) };
    const changes: string[] = [];
    if (typeof change.promptExamples === "boolean" && change.promptExamples !== !!settings.promptExamples) {
      settings.promptExamples = change.promptExamples;
      changes.push(change.promptExamples ? "Use approved examples in Krull's answers" : "Stop using approved examples in Krull's answers");
    }
    if (!changes.length) return { committed: false, paths: [] };
    const plan: Planned[] = [{ rel: GROW_JSON, text: serializeGrowFile({ ...file, settings }) }];
    return commitWrites(author, { [GROW_JSON]: base[GROW_JSON] ?? null }, plan, subjectFrom(changes, "Change settings"));
  });
}

/* ---------- Scores: scores/<version>/<timestamp>.json (growScore.ts) ---------- */

/** A proof-suite result file; growScore.ts writes one per "Score this version". */
export const SCORE_PATH_RE = /^scores\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ\.json$/;

/** Add one new score file, one commit as "Krull (<model>)". A file already there is a conflict. */
export function saveScoreFile(rel: string, text: string, subject: string): Promise<CommitResult> {
  if (!SCORE_PATH_RE.test(rel)) return Promise.reject(new Error("not a score file path"));
  return withLock(async () => {
    await initRepo();
    await assertSafeRepo(); // before any file is written, not only before git runs
    return commitWrites("krull", { [rel]: null }, [{ rel, text }], shortSubject("Score: ", subject));
  });
}

/** Every committed score file's text, by path. Read-only: no repo yet is none. */
export async function readScoreFiles(): Promise<Record<string, string>> {
  if (!(await hasRepo())) return {};
  let listed: string;
  try {
    listed = await git(["ls-files", "-z", "--", "scores"]);
  } catch (err) {
    if (err instanceof GrowUnsafeRepoError) throw err;
    return {}; // no commits yet
  }
  const rels = listed.split("\0").filter((r) => SCORE_PATH_RE.test(r)).slice(-500);
  if (!rels.length) return {};
  const texts = await readTexts(rels);
  const out: Record<string, string> = {};
  for (const rel of rels) if (texts[rel] !== null) out[rel] = texts[rel] as string;
  return out;
}
