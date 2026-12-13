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
 * Read the state and augment the active entry with computed progress
 * by stat-ing each manifest file. This is what the HTTP endpoint
 * returns on each poll.
 */
export async function readStateWithProgress(): Promise<DownloadStateWithProgress> {
  const state = await readState();
  if (!state.active) {
    return { active: null, queue: state.queue };
  }
  let bytes = 0;
  let total = 0;
  for (const entry of state.active.manifest) {
    // Prefer the captured Content-Length from the .meta sidecar over
    // the catalog estimate. The sidecar is the upstream's own answer
    // to "how big is this file"; the catalog string is a hand-typed
    // approximation that goes stale when upstream files grow.
    const metaLength = await readMetaContentLength(entry.path);
    total += metaLength ?? entry.expectedBytes ?? 0;
    try {
      const st = await fs.stat(entry.path);
      bytes += st.size;
    } catch {
      // file not yet created — counts as 0 bytes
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
  return {
    active: { ...state.active, bytes, total, percent },
    queue: state.queue,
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

/** Clear the active slot. */
export async function clearActive(): Promise<void> {
  await setActive(null);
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
): Promise<void> {
  await withLock(async () => {
    const current = await readState();
    if (!current.active) return;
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
