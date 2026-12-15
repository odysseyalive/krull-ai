/**
 * Back up and restore installed Library files: the ZIMs in zim/ and the map
 * tiles in data/tiles/.
 *
 * Back up: GET /api/library/files lists every library file on disk with its
 * size and the package it belongs to, and GET /api/library/file/:dir/:name
 * streams one (Range requests, so a 100 GB download can resume). Per-file
 * downloads rather than one archive: a browser cannot resume a generated
 * tar stream, and copying zim/ and data/tiles/ on the host is faster still.
 *
 * Restore (import): the page sends the file's name, size and first bytes.
 * The first bytes say what it is (ZIM, PMTiles or MBTiles) and so which
 * folder it goes to; a file that is none of these is refused before
 * anything is written. The file then arrives as slices appended to
 * <dir>/.krull-import-<id>.part (a name kiwix and martin never load). The
 * check reads the finished file and names its package: by its file name
 * against the catalog (catalog.ts fileIsPackage, the rule that decides what
 * is installed), and for a ZIM also by its own metadata (Name, Flavour,
 * Date), so a renamed copy is still recognised. A file that names no
 * package, or whose name and contents disagree, is deleted with the reason.
 * Placing it (rename over, after the page has asked about replacing an
 * installed copy) and restarting kiwix / tileserver run as a job in the
 * install queue, so an import never lands in the middle of an install.
 *
 * Root never writes in zim/ or data/tiles: create, append, place and
 * discard run in a node child as the repo owner (repoOwner.ts), with every
 * folder checked by lstat and files opened O_NOFOLLOW. Root only reads, and
 * only through O_NOFOLLOW descriptors of plain files.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { constants as C } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { PassThrough, type Readable } from "node:stream";
import { type Owner, dropTo, repoOwner, OwnerError } from "./repoOwner.js";
import {
  loadCatalog,
  fileIsPackage,
  mapExtraFor,
  type Catalog,
  type CatalogPackage,
  type PackageKind,
} from "./catalog.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";

/** The two library folders, by the short name the URLs use. */
export const LIBRARY_DIRS = { zim: "zim", tiles: "data/tiles" } as const;
export type LibraryDir = keyof typeof LIBRARY_DIRS;

/** What a library file may be called: no path, no dotfile, a library extension. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,200}\.(zim|pmtiles|mbtiles)$/;
const EXT_DIR: Record<string, LibraryDir> = { zim: "zim", pmtiles: "tiles", mbtiles: "tiles" };

export class LibraryFileError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function dirPath(dir: LibraryDir): string {
  return path.join(REPO, LIBRARY_DIRS[dir]);
}

/** Every folder from the repo down to `dir` is a real folder (no link). */
async function assertRealDir(dir: LibraryDir): Promise<string> {
  let p = REPO;
  for (const part of ["", ...LIBRARY_DIRS[dir].split("/")]) {
    p = part ? path.join(p, part) : p;
    const st = await fs.lstat(p);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new LibraryFileError(409, `${path.relative(REPO, p) || "the repo"} is a symlink or not a folder; refusing.`);
    }
  }
  return p;
}

/* ---------- Back up: list and download ---------- */

export interface LibraryFile {
  dir: LibraryDir;
  name: string;
  bytes: number;
  /** The catalog package this file is (installed or an older edition). */
  package?: { kind: PackageKind; key: string; name: string; installed: boolean };
  /** A map file that belongs with the regions (terrain, chart sections). */
  extra?: string;
}

/** The library files on disk, largest first, each with what it belongs to. */
export async function listLibraryFiles(): Promise<{ files: LibraryFile[]; totalBytes: number; repo: string }> {
  const catalog = await loadCatalog(REPO);
  const files: LibraryFile[] = [];
  for (const dir of Object.keys(LIBRARY_DIRS) as LibraryDir[]) {
    let names: string[];
    try {
      names = await fs.readdir(await assertRealDir(dir));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!FILE_NAME.test(name) || EXT_DIR[path.extname(name).slice(1)] !== dir) continue;
      const st = await fs.lstat(path.join(dirPath(dir), name)).catch(() => null);
      if (!st || !st.isFile()) continue;
      const f: LibraryFile = { dir, name, bytes: st.size };
      const pkg = packagesForFile(catalog, dir, name)[0];
      if (pkg) f.package = { kind: pkg.pkg.kind, key: pkg.pkg.key, name: pkg.pkg.name, installed: !!pkg.pkg.installed && pkg.pkg.file === name };
      else if (dir === "tiles") f.extra = (await mapExtraFor(REPO, name)) ?? undefined;
      files.push(f);
    }
  }
  files.sort((a, b) => b.bytes - a.bytes);
  return { files, totalBytes: files.reduce((a, f) => a + f.bytes, 0), repo: REPO };
}

export interface OpenedFile {
  handle: fs.FileHandle;
  size: number;
  mtimeMs: number;
  name: string;
}

/**
 * Open one library file for download: the folder must be zim or tiles,
 * the name a plain library file name, every folder on the way a real
 * folder, and the file itself a plain file (O_NOFOLLOW, so a symlink in
 * zim/ cannot hand out a file from elsewhere). The caller closes `handle`.
 */
export async function openLibraryFile(dirRaw: string, name: string): Promise<OpenedFile> {
  if (!(dirRaw in LIBRARY_DIRS)) throw new LibraryFileError(404, "Only files in zim/ and data/tiles/ can be downloaded.");
  const dir = dirRaw as LibraryDir;
  if (!FILE_NAME.test(name)) throw new LibraryFileError(400, "That is not a library file name.");
  const full = path.join(await assertRealDir(dir), name);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(full, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new LibraryFileError(404, `${LIBRARY_DIRS[dir]}/${name} is not on disk.`);
    throw new LibraryFileError(403, `${LIBRARY_DIRS[dir]}/${name} cannot be opened (${code}).`);
  }
  const st = await handle.stat();
  if (!st.isFile()) {
    await handle.close();
    throw new LibraryFileError(403, `${LIBRARY_DIRS[dir]}/${name} is not a plain file.`);
  }
  return { handle, size: st.size, mtimeMs: st.mtimeMs, name };
}

/** Parse a single-range Range header against `size`. null: send it all. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null; // multi-range or junk: the whole file
  let start: number;
  let end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return "unsatisfiable";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || start >= size || end < start) return "unsatisfiable";
  return { start, end };
}

/* ---------- Recognising a file ---------- */

type FileType = "zim" | "pmtiles" | "mbtiles";

/** The file type its first bytes say, or null. */
export function sniff(head: Buffer): FileType | null {
  if (head.length >= 4 && head.readUInt32LE(0) === 0x044d495a) return "zim";
  if (head.length >= 7 && head.subarray(0, 7).toString("latin1") === "PMTiles") return "pmtiles";
  if (head.length >= 16 && head.subarray(0, 16).toString("latin1") === "SQLite format 3\0") return "mbtiles";
  return null;
}

/** A ZIM's own metadata (M/Name, M/Title, ...), the small text entries only. */
export type ZimMetadata = Record<string, string>;

/**
 * Read a ZIM's metadata entries from an open file: binary-search the URL
 * pointer list for namespace M, then read each entry's blob from its
 * cluster (stored or zstd; an xz cluster, from ZIMs before 2021, is
 * skipped and the file is recognised by its name instead). Every read is
 * bounded, so a damaged or hostile file cannot make this allocate much.
 */
export async function readZimMetadata(fh: fs.FileHandle, size: number): Promise<ZimMetadata | null> {
  const read = async (pos: number, len: number): Promise<Buffer> => {
    if (pos < 0 || pos >= size) throw new Error("pointer outside the file");
    const b = Buffer.alloc(Math.min(len, size - pos));
    const { bytesRead } = await fh.read(b, 0, b.length, pos);
    return b.subarray(0, bytesRead);
  };
  const u64 = (b: Buffer, at: number): number => {
    const v = b.readBigUInt64LE(at);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("pointer too large");
    return Number(v);
  };
  try {
    const h = await read(0, 80);
    if (h.length < 80 || h.readUInt32LE(0) !== 0x044d495a) return null;
    const entryCount = h.readUInt32LE(24);
    const clusterCount = h.readUInt32LE(28);
    const urlPtrPos = u64(h, 32);
    const clusterPtrPos = u64(h, 48);
    const checksumPos = u64(h, 72);
    const entry = async (i: number) => {
      const p = u64(await read(urlPtrPos + i * 8, 8), 0);
      const b = await read(p, 600);
      const mime = b.readUInt16LE(0);
      const ns = String.fromCharCode(b[3]);
      const start = mime === 0xffff ? 12 : 16;
      const end = b.indexOf(0, start);
      return {
        ns,
        url: b.subarray(start, end < 0 ? b.length : end).toString("utf8"),
        redirect: mime === 0xffff,
        cluster: b.readUInt32LE(8),
        blob: b.readUInt32LE(12),
      };
    };
    let lo = 0;
    let hi = entryCount;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((await entry(mid)).ns < "M") lo = mid + 1;
      else hi = mid;
    }
    const meta: ZimMetadata = {};
    const clusters = new Map<number, Buffer | null>();
    for (let i = lo, n = 0; i < entryCount && n < 200; i++, n++) {
      const e = await entry(i);
      if (e.ns !== "M") break;
      if (e.redirect || e.url.startsWith("Illustration") || e.cluster >= clusterCount) continue;
      let data = clusters.get(e.cluster);
      if (data === undefined) {
        const ptrs = await read(clusterPtrPos + e.cluster * 8, 16);
        const from = u64(ptrs, 0);
        const to = e.cluster + 1 < clusterCount ? u64(ptrs, 8) : checksumPos;
        if (to <= from || to - from > 32 << 20) {
          clusters.set(e.cluster, null);
          continue;
        }
        const raw = await read(from, to - from);
        const comp = raw[0] & 0x0f;
        data = null;
        if (comp === 0 || comp === 1) data = raw.subarray(1);
        else if (comp === 5) data = zlib.zstdDecompressSync(raw.subarray(1), { maxOutputLength: 64 << 20 });
        if (data) data = Buffer.concat([Buffer.from([raw[0]]), data]);
        clusters.set(e.cluster, data);
      }
      if (!data) continue;
      const ext = (data[0] & 0x10) !== 0;
      const body = data.subarray(1);
      const w = ext ? 8 : 4;
      const off = (k: number) => (ext ? u64(body, k * w) : body.readUInt32LE(k * w));
      if ((e.blob + 2) * w > body.length) continue;
      const a = off(e.blob);
      const b = off(e.blob + 1);
      if (b < a || b > body.length || b - a > 4096) continue;
      meta[e.url] = body.subarray(a, b).toString("utf8");
    }
    return meta;
  } catch {
    return null;
  }
}

/**
 * The file name a ZIM's metadata says it would have: Kiwix names books
 * <Name>[_<Flavour>]_<YYYY-MM>.zim, Krull's crawls <key>_<YYYY-MM-DD>.zim.
 */
function namesFromMetadata(meta: ZimMetadata): string[] {
  const name = (meta.Name ?? "").trim();
  const date = (meta.Date ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,150}$/.test(name) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
  const flavour = (meta.Flavour ?? "").trim();
  const base = flavour && !name.endsWith(`_${flavour}`) && /^[A-Za-z0-9_-]{1,40}$/.test(flavour) ? `${name}_${flavour}` : name;
  return [`${base}_${date.slice(0, 7)}.zim`, `${name}_${date}.zim`];
}

interface PackageHit {
  pkg: CatalogPackage;
  file: string;
  older: boolean;
}

function packagesForFile(catalog: Catalog, dir: LibraryDir, name: string): PackageHit[] {
  return catalog.packages
    .filter((p) => p.targetDir === LIBRARY_DIRS[dir])
    .map((pkg) => ({ pkg, file: name, m: fileIsPackage(pkg, name) }))
    .filter((h) => h.m)
    .map((h) => ({ pkg: h.pkg, file: h.file, older: h.m!.older }));
}

export interface Recognised {
  how: "name" | "metadata";
  /** The name it is saved under in its folder. */
  file: string;
  dir: LibraryDir;
  /** Set for a catalog package. */
  kind?: PackageKind;
  key?: string;
  name: string;
  /** The catalog groups (bundles) that include this package. */
  bundles: string[];
  /** The package is installed now, so placing this replaces it: ask first. */
  installed: boolean;
  /** Files on disk this import removes: the installed copy, a partial download. */
  replaces: string[];
  /** Older than the edition the catalog pins: kiwix serves it, but the Library lists the package as not installed. */
  older: boolean;
  /** Title from the ZIM's metadata, when it has one. */
  title?: string;
}

async function recognise(
  dir: LibraryDir,
  originalName: string,
  meta: ZimMetadata | null,
): Promise<Recognised> {
  const catalog = await loadCatalog(REPO);
  const base = path.basename(originalName);
  let how: "name" | "metadata" = "name";
  let hits = packagesForFile(catalog, dir, base);
  const metaNames = meta ? namesFromMetadata(meta) : [];
  const metaHits = metaNames.flatMap((n) => packagesForFile(catalog, dir, n));
  // Name and contents must not disagree: a file named like one package
  // whose metadata names another is refused. Metadata that names no
  // package (a book whose Name does not follow its file name) leaves the
  // name to decide.
  if (hits.length > 0 && meta && metaHits.length > 0) {
    const keys = new Set(metaHits.map((h) => `${h.pkg.kind}/${h.pkg.key}`));
    if (!hits.some((h) => keys.has(`${h.pkg.kind}/${h.pkg.key}`))) {
      throw new LibraryFileError(
        422,
        `${base} is named like ${hits[0].pkg.name}, but its contents say it is "${meta.Name}"` +
          `${meta.Title ? ` (${meta.Title})` : ""}. Nothing was imported.`,
      );
    }
    hits = hits.filter((h) => keys.has(`${h.pkg.kind}/${h.pkg.key}`));
  }
  if (hits.length === 0 && metaHits.length > 0) {
    hits = metaHits;
    how = "metadata";
  }
  if (hits.length === 0) {
    if (dir === "tiles") {
      const extra = await mapExtraFor(REPO, base);
      if (extra) {
        const exists = await fs.lstat(path.join(dirPath(dir), base)).then(() => true, () => false);
        return { how: "name", file: base, dir, name: extra, bundles: [], installed: exists, replaces: exists ? [base] : [], older: false };
      }
      throw new LibraryFileError(
        422,
        `${base} is not a map file Krull knows. Map files are recognised by name only: a region is <region>.pmtiles ` +
          `(for example north-america.pmtiles), and terrain-*.pmtiles, nautical-*.mbtiles and aero-*.mbtiles go with them. Nothing was imported.`,
      );
    }
    const said = meta?.Name ? ` Its metadata names it "${meta.Name}"${meta.Title ? ` (${meta.Title})` : ""}.` : "";
    throw new LibraryFileError(
      422,
      `${base} is a ZIM, but not one of the Library's packages.${said} Nothing was imported.`,
    );
  }

  const { pkg, older } = hits[0];
  // The name it gets: its own when that is a valid name for the package,
  // else the name its metadata gives (a renamed copy, a "(1)" suffix).
  const file = how === "name" ? base : metaNames.find((n) => fileIsPackage(pkg, n)) ?? pkg.file;
  const onDisk = await fs.readdir(dirPath(dir)).catch(() => [] as string[]);
  // Everything of this package's on disk goes: the installed copy (another
  // edition), a partial download, a same-named file.
  const replaces = onDisk.filter((f) => f === file || fileIsPackage(pkg, f));
  const bundles = catalog.bundles
    .filter((b) => b.kind === pkg.kind && b.members.includes(pkg.key))
    .map((b) => b.name);
  return {
    how,
    file,
    dir,
    kind: pkg.kind,
    key: pkg.key,
    name: pkg.name,
    bundles,
    installed: !!pkg.installed,
    replaces,
    older,
    title: meta?.Title,
  };
}

/* ---------- The owner child ---------- */

/**
 * One node script, run as the repo owner, for every write in zim/ and
 * data/tiles. argv[1] is the JSON op. Exit codes: 0 ok (last stdout line
 * is the JSON result), 3 refused (stderr says why), 4 offset conflict,
 * 5 over the declared size, 6 the target exists and replace was not asked.
 */
const WORKER = `
const fs = require("fs"), path = require("path");
const C = fs.constants;
process.umask(0o022);
const op = JSON.parse(process.argv[1]);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const fail = (code, msg) => { process.stderr.write(String(msg)); process.exit(code); };
const lst = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
const dirOk = (p, make) => {
  let s = lst(p);
  if (!s && make) { fs.mkdirSync(p, 0o755); s = lst(p); }
  if (!s || s.isSymbolicLink() || !s.isDirectory()) fail(3, p + " is a symlink or not a folder");
};
const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,200}\\.(zim|pmtiles|mbtiles)$/;
const TMP = /^\\.krull-import-[a-f0-9]{32}\\.part$/;
const parts = op.dir.split("/");
let dir = op.repo;
dirOk(dir, false);
for (const p of parts) { dir = path.join(dir, p); dirOk(dir, op.op === "create"); }
const tmp = () => { if (!TMP.test(op.tmp)) fail(3, "bad temp name"); return path.join(dir, op.tmp); };
const plain = (p, what) => { const s = lst(p); if (!s || !s.isFile() || s.nlink !== 1) fail(3, what + " is not a plain file"); return s; };

if (op.op === "create") {
  const fd = fs.openSync(tmp(), C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o644);
  fs.closeSync(fd);
  out({ ok: true });
} else if (op.op === "write") {
  let fd;
  try { fd = fs.openSync(tmp(), C.O_WRONLY | C.O_NOFOLLOW); } catch (e) { fail(3, "cannot open the upload (" + e.code + ")"); }
  const s = fs.fstatSync(fd);
  if (!s.isFile() || s.nlink !== 1) fail(3, "the upload is not a plain file");
  if (s.size !== op.offset) { out({ bytes: s.size }); process.exit(4); }
  let pos = op.offset;
  process.stdin.on("data", (chunk) => {
    if (pos + chunk.length > op.max) { fs.closeSync(fd); out({ bytes: pos }); process.exit(5); }
    let o = 0;
    while (o < chunk.length) o += fs.writeSync(fd, chunk, o, chunk.length - o, pos + o);
    pos += chunk.length;
  });
  process.stdin.on("end", () => { fs.closeSync(fd); out({ bytes: pos }); process.exit(0); });
} else if (op.op === "place") {
  if (!NAME.test(op.file)) fail(3, "bad file name " + op.file);
  const src = tmp();
  const s = plain(src, "the upload");
  if (s.size !== op.bytes) fail(3, "the upload is " + s.size + " bytes, not " + op.bytes);
  const dest = path.join(dir, op.file);
  const d = lst(dest);
  if (d && !op.replaces.includes(op.file)) fail(6, op.file + " is already there");
  if (d && (d.isDirectory() && !d.isSymbolicLink())) fail(3, op.file + " is a folder");
  fs.renameSync(src, dest);
  const removed = [];
  for (const f of op.replaces) {
    if (!NAME.test(f)) continue;
    for (const g of f === op.file ? [f + ".meta", f + ".aria2"] : [f, f + ".meta", f + ".aria2"]) {
      const p = path.join(dir, g);
      const t = lst(p);
      if (t && (t.isFile() || t.isSymbolicLink())) { fs.unlinkSync(p); removed.push(g); }
    }
  }
  out({ file: op.file, removed });
} else if (op.op === "discard") {
  const p = tmp();
  const s = lst(p);
  if (s && (s.isFile() || s.isSymbolicLink())) fs.unlinkSync(p);
  out({ removed: !!s });
} else if (op.op === "sweep") {
  const removed = [];
  for (const f of fs.readdirSync(dir)) {
    if (!TMP.test(f) || (op.keep || []).includes(f)) continue;
    const s = lst(path.join(dir, f));
    if (s && (s.isFile() || s.isSymbolicLink())) { fs.unlinkSync(path.join(dir, f)); removed.push(f); }
  }
  out({ removed });
} else fail(3, "unknown op");
`;

interface WorkerResult {
  code: number;
  result: Record<string, unknown> | null;
  stderr: string;
}

async function owner(): Promise<Owner> {
  try {
    return await repoOwner();
  } catch (err) {
    if (err instanceof OwnerError) {
      throw new LibraryFileError(503, `Library import is refused because nothing can run as the repo owner: ${err.message}`);
    }
    throw err;
  }
}

async function runWorker(
  op: Record<string, unknown>,
  opts: { stdin?: Readable; onSpawn?: (kill: () => void) => void } = {},
): Promise<WorkerResult> {
  const who = await owner();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", WORKER, JSON.stringify({ repo: REPO, ...op })], {
      env: { PATH: process.env.PATH ?? "" },
      cwd: "/",
      stdio: ["pipe", "pipe", "pipe"],
      ...dropTo(who),
    });
    opts.onSpawn?.(() => child.kill("SIGTERM"));
    let buf = "";
    let last: Record<string, unknown> | null = null;
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      buf += c.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        try {
          last = JSON.parse(buf.slice(0, nl));
        } catch {
          /* not ours */
        }
        buf = buf.slice(nl + 1);
      }
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-2000);
    });
    child.stdin.on("error", () => undefined);
    if (opts.stdin) opts.stdin.pipe(child.stdin);
    else child.stdin.end();
    child.on("error", (e) => reject(new Error(`the import helper did not start (${e.message})`)));
    child.on("close", (code) => resolve({ code: code ?? -1, result: last, stderr: stderr.trim() }));
  });
}

function workerError(r: WorkerResult, what: string): LibraryFileError {
  if (r.code === 3) return new LibraryFileError(409, `${what} was refused: ${r.stderr}`);
  return new LibraryFileError(500, `${what} failed: ${r.stderr || `exit ${r.code}`}`);
}

/* ---------- Import sessions ---------- */

type SessionState = "uploading" | "checking" | "checked" | "placing";

interface Session {
  id: string;
  tmp: string;
  originalName: string;
  bytes: number;
  type: FileType;
  dir: LibraryDir;
  state: SessionState;
  busy: boolean;
  touchedAt: number;
  recognised?: Recognised;
  kill?: () => void;
}

const sessions = new Map<string, Session>();
/** An upload nobody has touched for this long is abandoned: its file goes. */
const IDLE_MS = 2 * 60 * 60 * 1000;

function getSession(id: string): Session {
  const s = /^[a-f0-9]{32}$/.test(id) ? sessions.get(id) : undefined;
  if (!s) throw new LibraryFileError(404, "That import is not open any more; pick the file again.");
  s.touchedAt = Date.now();
  return s;
}

async function dropSession(s: Session): Promise<void> {
  sessions.delete(s.id);
  s.kill?.();
  await runWorker({ op: "discard", dir: LIBRARY_DIRS[s.dir], tmp: s.tmp }).catch(() => undefined);
}

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (!s.busy && s.state !== "placing" && now - s.touchedAt > IDLE_MS) void dropSession(s);
  }
}, 10 * 60 * 1000).unref();

/**
 * Remove upload leftovers (.krull-import-*.part) no open import owns: at
 * startup every one of them is from before the restart, and nothing can
 * resume it.
 */
export async function sweepImportLeftovers(): Promise<void> {
  const keep = [...sessions.values()].map((s) => s.tmp);
  for (const dir of Object.values(LIBRARY_DIRS)) {
    const exists = await fs.lstat(path.join(REPO, dir)).then((s) => s.isDirectory(), () => false);
    if (!exists) continue;
    const r = await runWorker({ op: "sweep", dir, keep }).catch(() => null);
    const removed = (r?.result?.removed as string[] | undefined) ?? [];
    if (removed.length) console.log(`[krull-home] library import: removed ${removed.length} unfinished upload(s) in ${dir}/`);
  }
}

async function freeBytes(dir: LibraryDir): Promise<number | null> {
  for (const p of [dirPath(dir), path.dirname(dirPath(dir)), REPO]) {
    try {
      const s = await fs.statfs(p);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      /* try the parent */
    }
  }
  return null;
}

/**
 * Open an import: `head` is the file's first bytes (hex), which say what
 * it is. A file that is not a ZIM or a map tile file, a map file whose
 * name is not one Krull knows, or one larger than the free disk is refused
 * here, before anything is written. The name match (when there is one) is
 * returned so the page can ask about replacing before uploading 100 GB.
 */
export async function openImport(body: { name?: unknown; bytes?: unknown; head?: unknown }): Promise<{
  id: string;
  type: FileType;
  dir: string;
  match: Recognised | null;
}> {
  const name = typeof body.name === "string" ? path.basename(body.name).slice(0, 255) : "";
  const bytes = Number(body.bytes);
  if (!name) throw new LibraryFileError(400, "expected { name, bytes, head }");
  if (!Number.isSafeInteger(bytes) || bytes < 80) throw new LibraryFileError(400, `${name} is too small to be a ZIM or map file.`);
  const head = typeof body.head === "string" && /^[0-9a-f]{0,256}$/i.test(body.head) ? Buffer.from(body.head, "hex") : Buffer.alloc(0);
  const type = sniff(head);
  if (!type) {
    throw new LibraryFileError(
      415,
      `${name} is not a ZIM, PMTiles or MBTiles file (its first bytes say so), so it is not a Library item. Nothing was imported.`,
    );
  }
  const dir = EXT_DIR[type];
  let match: Recognised | null = null;
  try {
    match = await recognise(dir, name, null);
  } catch (err) {
    // A map file is recognised by name alone; a ZIM may still be by its metadata.
    if (type !== "zim" || !(err instanceof LibraryFileError) || err.status !== 422) throw err;
  }
  const free = await freeBytes(dir);
  if (free !== null && free < bytes + (256 << 20)) {
    throw new LibraryFileError(
      507,
      `${name} needs ${(bytes / 1e9).toFixed(1)} GB, and ${LIBRARY_DIRS[dir]}/ has ${(free / 1e9).toFixed(1)} GB free.`,
    );
  }
  const id = randomBytes(16).toString("hex");
  const s: Session = {
    id,
    tmp: `.krull-import-${id}.part`,
    originalName: name,
    bytes,
    type,
    dir,
    state: "uploading",
    busy: false,
    touchedAt: Date.now(),
  };
  const r = await runWorker({ op: "create", dir: LIBRARY_DIRS[dir], tmp: s.tmp });
  if (r.code !== 0) throw workerError(r, `Starting the upload of ${name}`);
  sessions.set(id, s);
  return { id, type, dir: LIBRARY_DIRS[dir], match };
}

/** Append one slice at `offset`; `body` is the raw request stream. */
export async function writeImportSlice(
  id: string,
  offsetRaw: unknown,
  contentLength: number | null,
  body: Readable,
): Promise<{ bytes: number }> {
  const s = getSession(id);
  if (s.state !== "uploading") throw new LibraryFileError(409, `This import is ${s.state}, not uploading.`);
  const offset = Number(offsetRaw ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > s.bytes) {
    throw new LibraryFileError(400, "offset must be a whole number of bytes within the file.");
  }
  if (contentLength !== null && offset + contentLength > s.bytes) {
    throw new LibraryFileError(413, `${s.originalName} is ${s.bytes} bytes; this slice would go past the end.`, { bytes: offset });
  }
  if (s.busy) throw new LibraryFileError(409, "A slice of this file is already being written.", { code: "busy" });
  s.busy = true;
  let seen = 0;
  let over = false;
  let kill: (() => void) | null = null;
  const counter = new PassThrough();
  counter.on("error", () => undefined);
  body.on("data", (c: Buffer) => {
    if (over) return;
    seen += c.length;
    if (offset + seen > s.bytes) {
      over = true;
      body.unpipe(counter);
      kill?.();
    }
  });
  body.on("aborted", () => kill?.());
  body.on("error", () => kill?.());
  body.pipe(counter);
  try {
    const r = await runWorker(
      { op: "write", dir: LIBRARY_DIRS[s.dir], tmp: s.tmp, offset, max: s.bytes },
      {
        stdin: counter,
        onSpawn: (k) => {
          kill = k;
          s.kill = k;
          if (over) k();
        },
      },
    );
    const bytes = Number(r.result?.bytes ?? offset);
    if (over || r.code === 5) throw new LibraryFileError(413, `${s.originalName} is ${s.bytes} bytes; the upload sent more.`, { bytes });
    if (r.code === 4) throw new LibraryFileError(409, `${bytes} bytes are on disk; resume from there.`, { code: "offset", bytes });
    if (r.code !== 0) throw workerError(r, `Writing ${s.originalName}`);
    return { bytes };
  } finally {
    s.busy = false;
    s.kill = undefined;
    s.touchedAt = Date.now();
  }
}

/**
 * Read the uploaded file and name its package. The file must be complete
 * and whole (ZIM: its header's checksum position within the file;
 * PMTiles: every section within the file); then by name, and for a ZIM by
 * its metadata. Anything refused here is deleted with the reason.
 */
export async function checkImport(id: string): Promise<Recognised> {
  const s = getSession(id);
  if (s.state === "checked" && s.recognised) return s.recognised;
  if (s.state !== "uploading" || s.busy) throw new LibraryFileError(409, `This import is ${s.busy ? "still uploading" : s.state}.`);
  s.state = "checking";
  try {
    const full = path.join(await assertRealDir(s.dir), s.tmp);
    const fh = await fs.open(full, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    let meta: ZimMetadata | null = null;
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new LibraryFileError(422, "The upload is not a plain file.");
      if (st.size !== s.bytes) {
        s.state = "uploading";
        throw new LibraryFileError(409, `${st.size} of ${s.bytes} bytes are uploaded; send the rest first.`, { code: "offset", bytes: st.size });
      }
      const head = Buffer.alloc(128);
      const { bytesRead } = await fh.read(head, 0, 128, 0);
      const type = sniff(head.subarray(0, bytesRead));
      if (type !== s.type) throw new LibraryFileError(422, `${s.originalName} changed type while uploading. Nothing was imported.`);
      const reason = wholeFileProblem(type, head.subarray(0, bytesRead), st.size);
      if (reason) throw new LibraryFileError(422, `${s.originalName} ${reason}. Nothing was imported.`);
      if (type === "zim") meta = await readZimMetadata(fh, st.size);
    } finally {
      await fh.close();
    }
    const rec = await recognise(s.dir, s.originalName, meta);
    s.recognised = rec;
    s.state = "checked";
    return rec;
  } catch (err) {
    if (s.state === "uploading") throw err;
    await dropSession(s);
    throw err;
  }
}

/** Why a complete file of `type` is not whole, or null. Mirrors catalog.ts inspectPackageFile. */
function wholeFileProblem(type: FileType, head: Buffer, size: number): string | null {
  if (type === "zim") {
    if (head.length < 80) return "is too short to be a ZIM";
    const checksumPos = head.readBigUInt64LE(72);
    if (BigInt(size) < checksumPos + 16n) return "is incomplete (shorter than its ZIM header says)";
  }
  if (type === "pmtiles") {
    if (head.length < 127 || head[7] !== 3) return "is not a PMTiles version 3 file";
    let need = 0n;
    for (let i = 0; i < 4; i++) {
      const end = head.readBigUInt64LE(8 + i * 16) + head.readBigUInt64LE(16 + i * 16);
      if (end > need) need = end;
    }
    if (BigInt(size) < need) return "is incomplete (shorter than its PMTiles header says)";
  }
  return null;
}

export function importSession(id: string): Session {
  return getSession(id);
}

/** Cancel: the upload's file goes. */
export async function cancelImport(id: string): Promise<void> {
  const s = getSession(id);
  if (s.state === "placing") throw new LibraryFileError(409, "This import is being put in place; it cannot be cancelled now.");
  await dropSession(s);
}

/**
 * Check the import may be placed: recognised, and either nothing installed
 * to replace or `replace` given. Marks it placing, so the queue job is the
 * only thing that touches it from here.
 */
export function claimForPlacing(id: string, replace: boolean): Session & { recognised: Recognised } {
  const s = getSession(id);
  if (s.state !== "checked" || !s.recognised) throw new LibraryFileError(409, `This import is ${s.state}; check it first.`);
  if (s.recognised.installed && !replace) {
    throw new LibraryFileError(409, `${s.recognised.name} is installed already. Replace it?`, {
      code: "confirm",
      match: s.recognised,
    });
  }
  s.state = "placing";
  return s as Session & { recognised: Recognised };
}

/** Rename the upload into place (the queue job's step). The session ends either way. */
export async function placeImport(s: Session & { recognised: Recognised }): Promise<{ file: string; removed: string[] }> {
  try {
    const r = await runWorker({
      op: "place",
      dir: LIBRARY_DIRS[s.dir],
      tmp: s.tmp,
      file: s.recognised.file,
      bytes: s.bytes,
      replaces: s.recognised.replaces,
    });
    if (r.code === 6) throw new LibraryFileError(409, `${s.recognised.file} appeared on disk after the check; nothing was replaced.`);
    if (r.code !== 0) throw workerError(r, `Putting ${s.recognised.file} in place`);
    sessions.delete(s.id);
    return { file: s.recognised.file, removed: (r.result?.removed as string[] | undefined) ?? [] };
  } catch (err) {
    await dropSession(s);
    throw err;
  }
}
