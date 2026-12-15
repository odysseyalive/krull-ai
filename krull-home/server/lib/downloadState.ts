/**
 * Persistent download state + error log.
 *
 * This module is the bridge between the bash download scripts (which
 * write their manifest to data/downloads/state.json via
 * scripts/lib/download-log.sh) and the web UI (which polls
 * /api/library/downloads/state to render live progress and queue
 * position across page navigations).
 *
 * Design notes:
 *   - The state file stores only the manifest (list of target paths +
 *     expected byte sizes). Progress percentages are computed on read
 *     by stat-ing the files on disk. This means there is no PID to
 *     track and no IPC coupling: if the bash script dies, the file
 *     sizes simply stop advancing and the reader notices via the
 *     `updatedAt` field.
 *   - Writes are atomic (temp-file + rename) and guarded by an async
 *     mutex so the installer, the installQueue, and the bash scripts
 *     (which write the file directly via python3) don't trample each
 *     other.
 *   - krull-home runs as root, and data/downloads belongs to the repo
 *     owner (ISSUE-008), who could swap any file or folder in it for a
 *     symlink. So root never writes there: every write runs in a child as
 *     the owner (repoOwner.ownerWrite). Root only reads, opening the file
 *     O_NOFOLLOW and requiring a regular file.
 *   - Errors are append-only JSONL — never truncated. This file is a
 *     diagnostic tool: users grep it to find bad catalog URLs that
 *     need replacement or removal.
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { ownerWrite } from "./repoOwner.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";
const STATE_DIR = path.join(REPO, "data", "downloads");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const ERRORS_FILE = path.join(STATE_DIR, "errors.jsonl");

export interface ManifestEntry {
  path: string;
  expectedBytes: number;
}

export interface ActiveDownload {
  jobId: string;
  kind: string;
  key: string;
  name: string;
  phase: "queued" | "downloading" | "restarting" | "done" | "failed";
  startedAt: number;
  updatedAt: number;
  manifest: ManifestEntry[];
  message?: string;
  /** Host curl is fetching from, written by dl_state_note in download-log.sh. */
  mirror?: string;
  /** Current curl attempt and the retry limit (dl_run_curl). */
  attempt?: number;
  maxAttempts?: number;
  /** 1 while the script checks the finished file's SHA-256 (no bytes move then). */
  verifying?: number;
  /** A website crawl (lib/crawler.ts): pages, not bytes, measure progress. */
  crawl?: CrawlProgress;
}

export interface CrawlProgress {
  crawler: "zimit" | "e2e";
  /** preparing: image or folder set-up; crawling; writing: the ZIM is being
   *  written; installing: moving it into zim/. */
  stage: "preparing" | "crawling" | "writing" | "installing";
  /** Pages crawled so far, and pages known (found so far, up to the limit). */
  pages: number;
  total: number;
  failed: number;
  /** Writing stage: entries written of total (zimit's warc2zim). */
  written?: number;
  writeTotal?: number;
  /** When the page count last grew (ms epoch). */
  lastPageAt: number;
  /** Pages the last successful build of this package had (data/crawl/<key>.last.json). */
  expected?: number;
  /**
   * What the bar measures against: the last build's page count, or (a first
   * build) the pages found so far, which grows while links are discovered.
   */
  basis?: "last-build" | "found-so-far";
  /** 0-100, never lower than an earlier reading of the same crawl. */
  percent?: number;
  /** Pages a minute over the last few minutes; null until there is enough history. */
  rate?: number | null;
  /** Seconds left; null when unknown. */
  eta?: number | null;
  /** True when eta covers the crawl only: no earlier build says how long writing takes. */
  etaExcludesWrite?: boolean;
}

export interface QueuedDownload {
  jobId: string;
  kind: string;
  key: string;
  name: string;
  queuedAt: number;
}

export interface DownloadState {
  active: ActiveDownload | null;
  queue: QueuedDownload[];
}

export interface DownloadStateWithProgress {
  active:
    | (ActiveDownload & {
        bytes: number;
        total: number;
        percent: number | null;
        /** Bytes per second over the last SPEED_WINDOW_MS; null until known. */
        speed: number | null;
        /** Seconds left at that speed; null when unknown. */
        eta: number | null;
        /** Downloading, but no new bytes for STALL_MS. */
        stalled: boolean;
        /** When the byte count last grew (ms epoch); first sighting until then. */
        lastProgressAt: number;
      })
    | null;
  queue: QueuedDownload[];
}

export interface DownloadErrorEntry {
  timestamp: string;
  kind: string;
  key: string;
  file: string;
  url: string;
  httpStatus: number | null;
  curlExit: number | null;
  reason: string;
  source: string;
}

// ---- async mutex ----------------------------------------------------------
// A tiny chain-of-promises lock so writes never race. The bash scripts
// write directly via python3 (not through this mutex), so writes can
// still interleave across processes — but within krull-home, at least
// we're self-consistent. The atomic rename semantics of POSIX give us
// cross-process safety against torn reads.

let writeChain: Promise<void> = Promise.resolve();
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeChain.then(fn, fn);
  // Don't propagate rejections through the chain; each caller handles
  // its own errors.
  writeChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Resolves once every state write queued so far has landed. Each write
 * reads the file, then replaces it a few hundred ms later from a child
 * process, so one still in flight when a script starts would overwrite
 * the script's first entries (dl_state_begin/dl_state_add) with the older
 * copy it read: the manifest vanished and progress read 0 bytes. The
 * installer waits on this before it spawns a script.
 */
export function stateWritesSettled(): Promise<void> {
  return writeChain;
}

/** Temp file + rename, as the repo owner (it creates data/downloads too). */
async function atomicWriteJSON(filePath: string, doc: unknown): Promise<void> {
  await ownerWrite(filePath, JSON.stringify(doc), "replace");
}

/*
 * Root reads these files, but the owner can swap them for a symlink to a
 * file only root may read, or for a FIFO. O_NOFOLLOW refuses a symlinked
 * file and O_NONBLOCK a FIFO; the descriptor must be a regular file. A
 * swapped folder above it (data/downloads itself) is not caught, but then
 * only a file with this exact name is read, and nothing is written.
 */
const READ_FLAGS = fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW | fsSync.constants.O_NONBLOCK;

async function readPlainFile(filePath: string): Promise<string> {
  const fh = await fs.open(filePath, READ_FLAGS);
  try {
    if (!(await fh.stat()).isFile()) throw new Error(`${path.basename(filePath)} is not a plain file`);
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

function readPlainFileSync(filePath: string): string {
  const fd = fsSync.openSync(filePath, READ_FLAGS);
  try {
    if (!fsSync.fstatSync(fd).isFile()) throw new Error(`${path.basename(filePath)} is not a plain file`);
    return fsSync.readFileSync(fd, "utf8");
  } finally {
    fsSync.closeSync(fd);
  }
}

// ---- reads ---------------------------------------------------------------

/** Read the raw state document — no progress computation. */
export async function readState(): Promise<DownloadState> {
  try {
    const text = await readPlainFile(STATE_FILE);
    const doc = JSON.parse(text) as Partial<DownloadState>;
    return {
      active: doc.active ?? null,
      queue: Array.isArray(doc.queue) ? doc.queue : [],
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { active: null, queue: [] };
    }
    // JSON.parse or partial-write failures — behave as if empty rather
    // than crashing the endpoint.
    return { active: null, queue: [] };
  }
}

/**
 * Parse the `content-length=` field out of a `<file>.meta` sidecar.
 * The sidecars are written by scripts/lib/download-log.sh whenever it
 * HEAD-probes an upstream URL, and capture the server's authoritative
 * Content-Length. We prefer that number over the catalog estimate
 * because the catalog strings (e.g. "~80 GB") are hand-maintained and
 * drift as upstream files grow. A stale estimate makes the progress
 * bar stick at 99% while the actual download keeps running, which is
 * the bug this code path is here to avoid.
 *
 * Returns a positive integer or null. Never throws.
 */
async function readMetaContentLength(filePath: string): Promise<number | null> {
  try {
    const text = await fs.readFile(filePath + ".meta", "utf8");
    for (const line of text.split("\n")) {
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      if (line.slice(0, eq).trim() !== "content-length") continue;
      const n = parseInt(line.slice(eq + 1).trim(), 10);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
  } catch {
    // No sidecar yet, or unreadable — fall back to the catalog estimate.
  }
  return null;
}

/**
 * Bytes aria2c has finished of <file>, from its <file>.aria2 control file,
 * or null when there is none (or it cannot be parsed). scripts/lib/
 * download-log.sh downloads big Kiwix files with aria2c from several
 * mirrors at once: it writes ranges all over the file, so the size on disk
 * runs far ahead of the data, and only the control file knows what is done.
 * aria2c saves it every 2 s (--auto-save-interval) and deletes it when the
 * file is complete.
 *
 * Control file format (version 1, big-endian; aria2 manual, "Control
 * File"): version u16, extension u32, info hash length u32 + hash, piece
 * length u32, total length u64, upload length u64, bitfield length u32 +
 * bitfield (one bit per finished piece, high bit first), in-flight piece
 * count u32, then per piece: index u32, length u32, bitfield length u32 +
 * bitfield of finished 16 KiB blocks.
 */
export async function readAria2Done(filePath: string): Promise<number | null> {
  let buf: Buffer;
  try {
    const fh = await fs.open(filePath + ".aria2", READ_FLAGS);
    try {
      if (!(await fh.stat()).isFile()) return null;
      buf = await fh.readFile();
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
  try {
    if (buf.readUInt16BE(0) !== 1) return null;
    let o = 6;
    o += 4 + buf.readUInt32BE(o);
    const pieceLength = buf.readUInt32BE(o);
    const totalLength = Number(buf.readBigUInt64BE(o + 4));
    o += 4 + 8 + 8;
    const bitfieldLength = buf.readUInt32BE(o);
    o += 4;
    if (pieceLength <= 0 || o + bitfieldLength > buf.length) return null;
    const pieces = Math.ceil(totalLength / pieceLength);
    let done = 0;
    for (let i = 0; i < pieces; i++) {
      if (buf[o + (i >> 3)] & (0x80 >> (i & 7))) {
        done += i === pieces - 1 ? totalLength - i * pieceLength : pieceLength;
      }
    }
    o += bitfieldLength;
    const inFlight = buf.readUInt32BE(o);
    o += 4;
    for (let k = 0; k < inFlight; k++) {
      const length = buf.readUInt32BE(o + 4);
      const blockBytes = buf.readUInt32BE(o + 8);
      o += 12;
      let blocks = 0;
      for (let j = 0; j < blockBytes; j++) {
        for (let v = buf[o + j]; v; v &= v - 1) blocks++;
      }
      o += blockBytes;
      done += Math.min(length, blocks * 16384);
    }
    return Math.min(done, totalLength);
  } catch {
    return null;
  }
}

// ---- speed / stall sampler -----------------------------------------------
// The scripts only declare files; speed is how fast those files grow. Every
// read (the installer polls every 600 ms, the page every 2 s) records one
// sample for the active job, so speed and stall need no extra timer and
// work for terminal-started downloads too, while the page is open.

const SPEED_WINDOW_MS = 20_000;
const STALL_MS = 60_000;

interface Sampler {
  jobId: string;
  samples: Array<{ t: number; bytes: number }>;
  lastProgressAt: number;
  lastBytes: number;
}
let sampler: Sampler | null = null;

function sample(
  jobId: string,
  bytes: number,
  now: number,
): { speed: number | null; lastProgressAt: number } {
  if (!sampler || sampler.jobId !== jobId) {
    sampler = { jobId, samples: [], lastProgressAt: now, lastBytes: bytes };
  }
  if (bytes > sampler.lastBytes) sampler.lastProgressAt = now;
  // A shrink is the probe wiping a stale partial: start the window over.
  if (bytes < sampler.lastBytes) sampler.samples = [];
  sampler.lastBytes = bytes;
  sampler.samples.push({ t: now, bytes });
  while (sampler.samples.length > 2 && now - sampler.samples[0].t > SPEED_WINDOW_MS) {
    sampler.samples.shift();
  }
  const first = sampler.samples[0];
  const span = now - first.t;
  // Under 3 s of history the rate is mostly noise.
  const speed = span >= 3_000 ? Math.max(0, ((bytes - first.bytes) * 1000) / span) : null;
  return { speed, lastProgressAt: sampler.lastProgressAt };
}

/**
 * Read the state and augment the active entry with computed progress
 * by stat-ing each manifest file (or reading its aria2 control file, see
 * readAria2Done). This is what the HTTP endpoint
 * returns on each poll.
 */
export async function readStateWithProgress(): Promise<DownloadStateWithProgress> {
  const state = await readState();
  if (!state.active) {
    return { active: null, queue: state.queue };
  }
  if (state.active.crawl) return { active: crawlProgress(state.active, state.active.crawl), queue: state.queue };
  let bytes = 0;
  let total = 0;
  for (const entry of state.active.manifest ?? []) {
    // Prefer the captured Content-Length from the .meta sidecar over
    // the catalog estimate. The sidecar is the upstream's own answer
    // to "how big is this file"; the catalog string is a hand-typed
    // approximation that goes stale when upstream files grow.
    const metaLength = await readMetaContentLength(entry.path);
    total += metaLength ?? entry.expectedBytes ?? 0;
    const aria2Done = await readAria2Done(entry.path);
    if (aria2Done !== null) {
      bytes += aria2Done;
    } else {
      try {
        const st = await fs.stat(entry.path);
        bytes += st.size;
      } catch {
        // file not yet created — counts as 0 bytes
      }
    }
  }
  let percent: number | null = null;
  if (total > 0) {
    // Cap at 99 during download so the bar only flips to 100 when the
    // script explicitly marks phase=done (matches installer.ts behavior).
    if (state.active.phase === "done") {
      percent = 100;
    } else {
      percent = Math.min(99, Math.round((bytes / total) * 100));
    }
  }
  const now = Date.now();
  const { speed, lastProgressAt } = sample(state.active.jobId, bytes, now);
  const downloading = state.active.phase === "downloading";
  const stalled = downloading && !state.active.verifying && now - lastProgressAt >= STALL_MS;
  const eta =
    downloading && !stalled && speed && speed > 0 && total > bytes
      ? Math.round((total - bytes) / speed)
      : null;
  return {
    active: {
      ...state.active,
      bytes,
      total,
      percent,
      speed: speed === null ? null : Math.round(speed),
      eta,
      stalled,
      lastProgressAt,
    },
    queue: state.queue,
  };
}

/** A crawl stalls when no page lands for this long while it is crawling. */
const CRAWL_STALL_MS = 10 * 60_000;

/**
 * Percent for a crawl, following zimit's own split: crawling is 90% of the
 * work, writing the ZIM the next 9%, installing the last 1%. Crawling is
 * measured against the larger of the pages found so far and the last
 * build's page count, so a rebuild knows the site's size from the start.
 * lib/crawler.ts keeps the result from ever going down.
 */
export function crawlPercent(c: CrawlProgress): number {
  if (c.stage === "installing") return 99;
  if (c.stage === "writing") return 90 + (c.writeTotal ? Math.round((9 * (c.written ?? 0)) / c.writeTotal) : 0);
  const of = Math.max(c.total, c.expected ?? 0);
  return c.stage === "crawling" && of > 0 ? Math.min(89, Math.round((c.pages / of) * 90)) : 0;
}

/**
 * Progress for a crawl: bytes/total carry pages crawled / pages expected
 * (the page reads them as pages when `crawl` is set). Percent, rate and
 * time left come from lib/crawler.ts, which sees every reading.
 */
function crawlProgress(active: ActiveDownload, c: CrawlProgress): NonNullable<DownloadStateWithProgress["active"]> {
  const now = Date.now();
  return {
    ...active,
    manifest: active.manifest ?? [],
    bytes: c.pages,
    total: Math.max(c.total, c.expected ?? 0),
    percent: c.stage === "preparing" ? null : (c.percent ?? crawlPercent(c)),
    speed: c.rate ?? null,
    eta: c.eta ?? null,
    stalled: active.phase === "downloading" && c.stage === "crawling" && now - c.lastPageAt >= CRAWL_STALL_MS,
    lastProgressAt: c.lastPageAt,
  };
}

// ---- writes --------------------------------------------------------------

/** Replace the active slot entirely. Pass `null` to clear. */
export async function setActive(active: ActiveDownload | null): Promise<void> {
  await withLock(async () => {
    const current = await readState();
    await atomicWriteJSON(STATE_FILE, { ...current, active });
  });
}

/**
 * Clear the active slot. With `keep`, an entry whose jobId it accepts is
 * left alone: a job's terminal event must not wipe the entry the next job's
 * script has already written (a restarted download starts straight away).
 */
export async function clearActive(keep?: (jobId: string) => boolean): Promise<void> {
  await withLock(async () => {
    const current = await readState();
    if (!current.active) return;
    if (keep && keep(current.active.jobId)) return;
    await atomicWriteJSON(STATE_FILE, { ...current, active: null });
  });
}

/** Replace the queue list atomically. */
export async function writeQueue(queue: QueuedDownload[]): Promise<void> {
  await withLock(async () => {
    const current = await readState();
    await atomicWriteJSON(STATE_FILE, { ...current, queue });
  });
}

const PATCH_REFRESH_MS = 10_000;

/**
 * Update a few fields on the active entry (phase, message, updatedAt).
 * If there is no active entry, does nothing. Each write is a child process
 * now, and the installer patches every 600 ms, so a patch that changes
 * neither phase nor message only refreshes updatedAt once it is
 * PATCH_REFRESH_MS old (no krull-home code or page reads updatedAt, and
 * the download scripts refresh it themselves).
 */
export async function patchActive(
  patch: Partial<Pick<ActiveDownload, "phase" | "message" | "updatedAt">>,
  jobId?: string,
): Promise<void> {
  await withLock(async () => {
    const current = await readState();
    if (!current.active) return;
    // Only the job's own entry: never another job's (see clearActive).
    if (jobId !== undefined && current.active.jobId !== jobId) return;
    if (
      patch.updatedAt === undefined &&
      (patch.phase === undefined || patch.phase === current.active.phase) &&
      (!("message" in patch) || patch.message === current.active.message) &&
      Date.now() - current.active.updatedAt < PATCH_REFRESH_MS
    ) {
      return;
    }
    const updated: ActiveDownload = {
      ...current.active,
      ...patch,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    await atomicWriteJSON(STATE_FILE, { ...current, active: updated });
  });
}

/**
 * Update the crawl fields of a job's own active entry (lib/crawler.ts).
 * Written only when something changed: each write is a child process.
 */
export async function patchActiveCrawl(
  jobId: string,
  crawl: CrawlProgress,
  message?: string,
): Promise<void> {
  await withLock(async () => {
    const current = await readState();
    if (!current.active || current.active.jobId !== jobId) return;
    const prev = current.active.crawl;
    const same =
      prev &&
      prev.stage === crawl.stage &&
      prev.pages === crawl.pages &&
      prev.total === crawl.total &&
      prev.failed === crawl.failed &&
      prev.written === crawl.written &&
      prev.percent === crawl.percent &&
      prev.rate === crawl.rate &&
      prev.eta === crawl.eta &&
      (message === undefined || message === current.active.message);
    if (same) return;
    const updated: ActiveDownload = {
      ...current.active,
      crawl,
      ...(message === undefined ? {} : { message }),
      updatedAt: Date.now(),
    };
    await atomicWriteJSON(STATE_FILE, { ...current, active: updated });
  });
}

// ---- errors log ----------------------------------------------------------

export async function appendError(
  entry: Omit<DownloadErrorEntry, "timestamp"> & { timestamp?: string },
): Promise<void> {
  const line =
    JSON.stringify({
      timestamp: entry.timestamp ?? new Date().toISOString(),
      kind: entry.kind,
      key: entry.key,
      file: entry.file,
      url: entry.url,
      httpStatus: entry.httpStatus ?? null,
      curlExit: entry.curlExit ?? null,
      reason: entry.reason,
      source: entry.source,
    }) + "\n";
  // An O_APPEND write of one short line lands whole, beside the bash
  // scripts' own appends. No need for the mutex here.
  await ownerWrite(ERRORS_FILE, line, "append");
}

/** Read the last `limit` error entries, newest first. */
export async function readErrors(limit = 200): Promise<DownloadErrorEntry[]> {
  try {
    const text = await readPlainFile(ERRORS_FILE);
    const lines = text.split("\n").filter((l) => l.trim().length > 0);
    const tail = lines.slice(-limit).reverse();
    const out: DownloadErrorEntry[] = [];
    for (const line of tail) {
      try {
        out.push(JSON.parse(line) as DownloadErrorEntry);
      } catch {
        // skip malformed lines
      }
    }
    return out;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** Synchronous version used only at krull-home startup for recovery. */
export function readStateSync(): DownloadState {
  try {
    const text = readPlainFileSync(STATE_FILE);
    const doc = JSON.parse(text) as Partial<DownloadState>;
    return {
      active: doc.active ?? null,
      queue: Array.isArray(doc.queue) ? doc.queue : [],
    };
  } catch {
    return { active: null, queue: [] };
  }
}
