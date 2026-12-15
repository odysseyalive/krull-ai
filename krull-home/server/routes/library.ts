import { Router } from "express";
import { loadCatalog, type CatalogPackage, type CatalogBundle } from "../lib/catalog.js";
import { createJob, getJob, pushEvent, type Job } from "../lib/jobs.js";
import {
  deletePackage,
  startInstall,
  startBundleInstall,
  affectedContainer,
  stopScriptForRestart,
} from "../lib/installer.js";
import { restartContainer, isRestartable } from "../lib/docker.js";
import { startCrawl, stopCrawlForRestart } from "../lib/crawler.js";
import { installQueue } from "../lib/installQueue.js";
import {
  LibraryFileError,
  listLibraryFiles,
  openLibraryFile,
  parseRange,
  openImport,
  writeImportSlice,
  checkImport,
  cancelImport,
  claimForPlacing,
  placeImport,
  sweepImportLeftovers,
} from "../lib/libraryFiles.js";
import {
  readStateWithProgress,
  readErrors,
  readStateSync,
  clearActive,
  stateWritesSettled,
} from "../lib/downloadState.js";

const router = Router();
const REPO = process.env.KRULL_REPO ?? "/workspace";

router.get("/library", async (_req, res) => {
  try {
    const catalog = await loadCatalog(REPO);
    res.json(catalog);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

async function findPackage(
  kind: string,
  key: string,
): Promise<CatalogPackage | undefined> {
  const catalog = await loadCatalog(REPO);
  return catalog.packages.find((p) => p.kind === kind && p.key === key);
}

async function findBundle(
  kind: string,
  key: string,
): Promise<CatalogBundle | undefined> {
  const catalog = await loadCatalog(REPO);
  return catalog.bundles.find((b) => b.kind === kind && b.key === key);
}

router.post("/library/install", async (req, res) => {
  const body = req.body as { kind?: string; key?: string } | undefined;
  if (!body || typeof body.kind !== "string" || typeof body.key !== "string") {
    res.status(400).json({ error: "expected { kind, key }" });
    return;
  }
  const pkg = await findPackage(body.kind, body.key);
  if (!pkg) {
    res.status(404).json({ error: `unknown package: ${body.kind}/${body.key}` });
    return;
  }
  const { job, position } = enqueueInstall(pkg);
  res.json({ jobId: job.id, kind: pkg.kind, key: pkg.key, position });
});

/**
 * The job already waiting (or running) for this kind/key, so a second
 * click, or a restore on top of a click, does not queue the same work
 * twice (the queue once held "Delete Wikipedia Mini" two times).
 */
function existingJob(kind: string, key: string): { job: Job; position: number } | null {
  const ids = [installQueue.runningJobId(), installQueue.pendingJobId(kind, key)];
  for (const id of ids) {
    const job = id ? getJob(id) : undefined;
    if (job && job.kind === kind && job.key === key && job.phase !== "done" && job.phase !== "failed") {
      return { job, position: installQueue.positionOf(job.id) };
    }
  }
  return null;
}

/** front: queue ahead of everything waiting, and never reuse a job (restart). */
function enqueueInstall(pkg: CatalogPackage, front = false): { job: Job; position: number } {
  const existing = front ? null : existingJob(pkg.kind, pkg.key);
  if (existing) return existing;
  const job = createJob(pkg.kind, pkg.key);
  // A crawl entry is built from its website (lib/crawler.ts); installing
  // one that is built already crawls it again (Rebuild).
  const runner = pkg.crawl ? () => startCrawl(job, pkg) : () => startInstall(job, pkg);
  const label = pkg.crawl ? `${pkg.installed ? "Rebuild" : "Build"} ${pkg.name}` : pkg.name;
  const position = installQueue.enqueue(job, label, runner, { front });
  return { job, position };
}

function enqueueBundle(bundle: CatalogBundle, front = false): { job: Job; position: number } {
  const existing = front ? null : existingJob(`${bundle.kind}-bundle`, bundle.key);
  if (existing) return existing;
  const job = createJob(`${bundle.kind}-bundle`, bundle.key);
  const position = installQueue.enqueue(
    job,
    `${bundle.name} (bundle)`,
    () => startBundleInstall(job, bundle.key, bundle.members.length, bundle.members),
    { front },
  );
  return { job, position };
}

router.post("/library/install-bundle", async (req, res) => {
  const body = req.body as { kind?: string; key?: string } | undefined;
  if (!body || typeof body.kind !== "string" || typeof body.key !== "string") {
    res.status(400).json({ error: "expected { kind, key }" });
    return;
  }
  const bundle = await findBundle(body.kind, body.key);
  if (!bundle) {
    res.status(404).json({ error: `unknown bundle: ${body.kind}/${body.key}` });
    return;
  }
  const { job, position } = enqueueBundle(bundle);
  res.json({ jobId: job.id, kind: bundle.kind, key: bundle.key, position });
});

/**
 * Restart the running download: kill its script (the whole process group,
 * so curl stops too and the partial file stays), fail its job with
 * `restarted` (logged to data/.install-log), and queue the same package
 * again at the front, so it resumes from the partial at once with a fresh
 * mirror pick. The HEAD/ETag probe still wipes the partial if upstream
 * changed. Body: { jobId } or { kind, key }, naming the running job; an
 * empty body means whatever is running.
 */
router.post("/library/restart", async (req, res) => {
  const body = (req.body ?? {}) as { jobId?: unknown; kind?: unknown; key?: unknown };
  const runningId = installQueue.runningJobId();
  const job = runningId ? getJob(runningId) : undefined;
  if (!job) {
    const { active } = readStateSync();
    res.status(409).json({
      error: active?.jobId.startsWith("cli-")
        ? "This download was started from a terminal; stop and rerun it there."
        : "No download is running right now.",
    });
    return;
  }
  if (
    (typeof body.jobId === "string" && body.jobId !== job.id) ||
    (typeof body.kind === "string" && body.kind !== job.kind) ||
    (typeof body.key === "string" && body.key !== job.key)
  ) {
    res.status(409).json({ error: "That download is no longer the one running." });
    return;
  }
  if (job.phase !== "downloading") {
    res.status(409).json({ error: `The running job is ${job.phase}, not downloading.` });
    return;
  }

  let requeue: (() => { job: Job; position: number }) | null = null;
  if (job.kind.endsWith("-bundle")) {
    const bundle = await findBundle(job.kind.slice(0, -"-bundle".length), job.key);
    if (bundle) requeue = () => enqueueBundle(bundle, true);
  } else if (!job.kind.endsWith("-delete")) {
    const pkg = await findPackage(job.kind, job.key);
    if (pkg) requeue = () => enqueueInstall(pkg, true);
  }
  if (!requeue) {
    res.status(409).json({ error: `${job.kind}/${job.key} is not a download that can be restarted.` });
    return;
  }
  // Nothing awaited from here on: the kill and the requeue happen in this
  // tick, so the new job is at the front before the old one's close
  // handler fails it and the queue worker moves on.
  // A crawl restarts from the beginning: its container is killed, the
  // previous edition stays installed until the new crawl completes.
  if (installQueue.runningJobId() !== job.id || !(stopScriptForRestart(job.id) || stopCrawlForRestart(job.id))) {
    res.status(409).json({ error: "The download script is not running yet; try again in a moment." });
    return;
  }
  const next = requeue();
  console.log(`[krull-home] download restarted: ${job.kind}/${job.key} (${job.id} -> ${next.job.id})`);
  res.json({ jobId: next.job.id, previousJobId: job.id, kind: job.kind, key: job.key, position: next.position });
});

/**
 * Take one waiting job out of the queue. Body: { jobId }. Only pending
 * jobs can be removed; the running download is left alone (Restart
 * download is the control for that one).
 */
router.post("/library/unqueue", async (req, res) => {
  const body = (req.body ?? {}) as { jobId?: unknown };
  if (typeof body.jobId !== "string") {
    res.status(400).json({ error: "expected { jobId }" });
    return;
  }
  if (installQueue.runningJobId() === body.jobId) {
    res.status(409).json({ error: "That job is running now, not waiting in the queue." });
    return;
  }
  const removed = installQueue.removePending(body.jobId);
  if (removed.length === 0) {
    res.status(404).json({ error: "That job is not in the queue any more." });
    return;
  }
  console.log(`[krull-home] download queue: removed ${body.jobId}`);
  // Reply once state.json has the shorter queue, so the page's next read
  // does not bring the removed item back.
  await stateWritesSettled();
  res.json({ removed });
});

/** Empty the queue of waiting jobs. The running download keeps going. */
router.post("/library/queue/clear", async (_req, res) => {
  const removed = installQueue.removePending();
  console.log(`[krull-home] download queue: cleared ${removed.length} waiting job(s)`);
  await stateWritesSettled();
  res.json({ removed, running: installQueue.runningJobId() });
});

router.get("/library/queue", (_req, res) => {
  res.json(installQueue.snapshot());
});

/**
 * Persistent download snapshot with computed per-file progress. This
 * is the endpoint the library page polls on mount (and every ~2s
 * while visible) so it can display active downloads and queued
 * entries across page navigations without relying on the SSE stream.
 */
router.get("/library/downloads/state", async (_req, res) => {
  try {
    const state = await readStateWithProgress();
    res.json(state);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

/**
 * Tail of data/downloads/errors.jsonl — parsed as a JSON array with
 * the newest entries first. Used by the library page's error panel
 * so users can spot stale upstream URLs without grepping the file.
 */
router.get("/library/downloads/errors", async (req, res) => {
  try {
    const limit = Math.min(
      parseInt(String(req.query.limit ?? "200"), 10) || 200,
      1000,
    );
    const entries = await readErrors(limit);
    res.json({ entries });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

router.get("/library/log", async (_req, res) => {
  // Persistent log of every install/delete result, including failures.
  // Survives container restarts and the in-memory job GC. Each line
  // looks like: 2026-04-08T22:11:33.456Z FAIL knowledge/devdocs-react — <reason>
  try {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const logPath = path.join(REPO, "data", ".install-log");
    const text = await fs.readFile(logPath, "utf8");
    res.type("text/plain").send(text);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") {
      res.type("text/plain").send("(no install log yet)");
      return;
    }
    res.status(500).type("text/plain").send(`error reading log: ${e.message}`);
  }
});

router.post("/library/delete", async (req, res) => {
  const body = req.body as { kind?: string; key?: string } | undefined;
  if (!body || typeof body.kind !== "string" || typeof body.key !== "string") {
    res.status(400).json({ error: "expected { kind, key }" });
    return;
  }
  const pkg = await findPackage(body.kind, body.key);
  if (!pkg) {
    res.status(404).json({ error: `unknown package: ${body.kind}/${body.key}` });
    return;
  }
  if (!pkg.installed) {
    res.status(400).json({ error: "package is not installed" });
    return;
  }

  const { job, position } = enqueueDelete(pkg);
  res.json({ jobId: job.id, kind: pkg.kind, key: pkg.key, position });
});

/* ---------- Back up and import (lib/libraryFiles.ts) ---------- */

function sendFileError(res: import("express").Response, err: unknown): void {
  if (err instanceof LibraryFileError) {
    res.status(err.status).json({ error: err.message, ...err.body });
    return;
  }
  res.status(500).json({ error: (err as Error).message });
}

/** Every library file on disk with its size and package: what to copy for a backup. */
router.get("/library/files", async (_req, res) => {
  try {
    res.json(await listLibraryFiles());
  } catch (err) {
    sendFileError(res, err);
  }
});

/**
 * Download one library file: dir is zim or tiles. Range requests are
 * answered (one range), with an ETag and Last-Modified so a resumed
 * download (If-Range) only continues the same file.
 */
router.get("/library/file/:dir/:name", async (req, res) => {
  let opened;
  try {
    opened = await openLibraryFile(req.params.dir, req.params.name);
  } catch (err) {
    sendFileError(res, err);
    return;
  }
  const { handle, size, mtimeMs, name } = opened;
  const etag = `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
  const lastModified = new Date(mtimeMs).toUTCString();
  let range = parseRange(req.get("range"), size);
  const ifRange = req.get("if-range");
  if (range && ifRange && ifRange !== etag && ifRange !== lastModified) range = null;
  res.set({
    "Accept-Ranges": "bytes",
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${name}"`,
    ETag: etag,
    "Last-Modified": lastModified,
    "Cache-Control": "no-store",
  });
  if (range === "unsatisfiable") {
    await handle.close();
    res.status(416).set("Content-Range", `bytes */${size}`).end();
    return;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  if (range) res.status(206).set("Content-Range", `bytes ${start}-${end}/${size}`);
  res.set("Content-Length", String(size === 0 ? 0 : end - start + 1));
  if (req.method === "HEAD" || size === 0) {
    await handle.close();
    res.end();
    return;
  }
  const stream = handle.createReadStream({ start, end, autoClose: true });
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
});

/** Open an import: { name, bytes, head } (head: the first bytes, hex). */
router.post("/library/import", async (req, res) => {
  try {
    res.json(await openImport((req.body ?? {}) as Record<string, unknown>));
  } catch (err) {
    sendFileError(res, err);
  }
});

/**
 * One slice of the file at ?offset=, streamed to disk as the repo owner.
 * Sent as application/octet-stream, which index.ts's JSON parser leaves
 * unread.
 */
router.put("/library/import/:id", async (req, res) => {
  const len = req.get("content-length");
  try {
    res.json(await writeImportSlice(req.params.id, req.query.offset, len === undefined ? null : Number(len), req));
  } catch (err) {
    if (!req.complete) res.setHeader("Connection", "close");
    sendFileError(res, err);
  }
});

/** Read the uploaded file and name its package; an unknown file is deleted (422). */
router.post("/library/import/:id/check", async (req, res) => {
  try {
    res.json(await checkImport(req.params.id));
  } catch (err) {
    sendFileError(res, err);
  }
});

/**
 * Put the checked file in place, through the install queue: { replace }
 * must be true when the package is installed already (409 code confirm
 * otherwise). Then kiwix or tileserver restarts, as after an install.
 */
router.post("/library/import/:id/finish", (req, res) => {
  const replace = (req.body as { replace?: unknown } | undefined)?.replace === true;
  try {
    const s = claimForPlacing(req.params.id, replace);
    const rec = s.recognised;
    const kind = rec.kind ?? "maps";
    const job = createJob(`${kind}-import`, rec.key ?? rec.file);
    const position = installQueue.enqueue(job, `Import ${rec.name}`, async () => {
      pushEvent(job, { phase: "downloading", message: `Importing ${rec.file}…`, timestamp: Date.now() });
      let placed: { file: string; removed: string[] };
      try {
        placed = await placeImport(s);
      } catch (err) {
        pushEvent(job, { phase: "failed", error: (err as Error).message, timestamp: Date.now() });
        return;
      }
      console.log(
        `[krull-home] library import: ${rec.dir === "zim" ? "zim" : "data/tiles"}/${placed.file}` +
          (placed.removed.length ? ` (removed ${placed.removed.join(", ")})` : ""),
      );
      const container = affectedContainer(kind);
      if (container && isRestartable(container)) {
        pushEvent(job, { phase: "restarting", message: `Restarting ${container}`, timestamp: Date.now() });
        try {
          await restartContainer(container);
        } catch (err) {
          pushEvent(job, {
            phase: "failed",
            error: `imported ${placed.file} but failed to restart ${container}: ${(err as Error).message}`,
            timestamp: Date.now(),
          });
          return;
        }
      }
      pushEvent(job, { phase: "done", message: `Imported ${rec.name} (${placed.file})`, timestamp: Date.now() });
    });
    res.json({ jobId: job.id, position, match: rec });
  } catch (err) {
    sendFileError(res, err);
  }
});

router.delete("/library/import/:id", async (req, res) => {
  try {
    await cancelImport(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    sendFileError(res, err);
  }
});

router.get("/jobs/:id/stream", (req, res) => {
  const job = getJob(req.params.id);
  if (!job) {
    res.status(404).json({ error: "no such job" });
    return;
  }
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();

  const send = (event: unknown) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  // Replay history so a late subscriber catches up
  for (const ev of job.events) send(ev);

  // Live updates
  const onEvent = (ev: unknown) => {
    send(ev);
    if (
      typeof ev === "object" &&
      ev !== null &&
      "phase" in ev &&
      (ev.phase === "done" || ev.phase === "failed")
    ) {
      // Close the stream once the job is terminal.
      res.end();
    }
  };
  job.emitter.on("event", onEvent);

  // If the job already finished before subscription, end immediately
  // after replaying history.
  if (job.phase === "done" || job.phase === "failed") {
    res.end();
    return;
  }

  req.on("close", () => {
    job.emitter.off("event", onEvent);
  });
});

export default router;

function enqueueDelete(pkg: CatalogPackage): { job: Job; position: number } {
  // Run deletes through the same queue as installs so a delete that
  // races against an in-progress install doesn't restart kiwix in the
  // middle of the install.
  const job = createJob(`${pkg.kind}-delete`, pkg.key);
  const position = installQueue.enqueue(job, `Delete ${pkg.name}`, async () => {
    pushEvent(job, {
      phase: "downloading",
      message: `Deleting ${pkg.name}…`,
      timestamp: Date.now(),
    });
    try {
      await deletePackage(pkg);
    } catch (err) {
      pushEvent(job, {
        phase: "failed",
        error: (err as Error).message,
        timestamp: Date.now(),
      });
      return;
    }
    const container = affectedContainer(pkg.kind);
    if (container && isRestartable(container)) {
      pushEvent(job, {
        phase: "restarting",
        message: `Restarting ${container}`,
        timestamp: Date.now(),
      });
      try {
        await restartContainer(container);
      } catch (err) {
        pushEvent(job, {
          phase: "failed",
          error: `deleted ${pkg.file} but failed to restart ${container}: ${(err as Error).message}`,
          timestamp: Date.now(),
        });
        return;
      }
    }
    pushEvent(job, {
      phase: "done",
      message: `Deleted ${pkg.name}`,
      timestamp: Date.now(),
    });
  });
  return { job, position };
}

/**
 * Put back the downloads a krull-home restart (a reboot, ./krull start,
 * an update) interrupted. The queue lives in memory, but every change to
 * it is mirrored to data/downloads/state.json (active job + pending
 * list), so on startup the interrupted job is queued first and the
 * pending ones follow in their old order. The scripts resume partial
 * files with curl -C -, so a 119 GB Wikipedia picks up where it stopped.
 * A delete runs only if the package is still installed; an entry the
 * catalog no longer knows is dropped with a log line.
 */
export async function restoreLibraryQueue(): Promise<void> {
  // An import's upload cannot outlive the process that took it: remove
  // the half-uploaded files a restart left behind.
  await sweepImportLeftovers().catch((err) =>
    console.log(`[krull-home] library import: could not clean up old uploads: ${(err as Error).message}`),
  );
  const saved = readStateSync();
  const entries = [
    ...(saved.active && saved.active.phase !== "done" && saved.active.phase !== "failed"
      ? [{ kind: saved.active.kind, key: saved.active.key }]
      : []),
    ...saved.queue.map((q) => ({ kind: q.kind, key: q.key })),
  ];
  // The saved active job is not running any more (this process just
  // started), so clear it rather than show a download that is not moving.
  await clearActive().catch(() => {});
  if (entries.length === 0) return;
  const seen = new Set<string>();
  let restored = 0;
  for (const { kind, key } of entries) {
    const id = `${kind}/${key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      if (kind.endsWith("-bundle")) {
        const bundle = await findBundle(kind.slice(0, -"-bundle".length), key);
        if (bundle) { enqueueBundle(bundle); restored++; continue; }
      } else if (kind.endsWith("-delete")) {
        const pkg = await findPackage(kind.slice(0, -"-delete".length), key);
        if (pkg?.installed) { enqueueDelete(pkg); restored++; }
        continue;
      } else if (kind.endsWith("-import")) {
        // Its upload was swept above; the page has to send the file again.
        console.log(`[krull-home] download queue: dropped ${id} (an import does not survive a restart)`);
        continue;
      } else {
        const pkg = await findPackage(kind, key);
        if (pkg) { enqueueInstall(pkg); restored++; continue; }
      }
      console.log(`[krull-home] download queue: dropped ${id} (not in the catalog any more)`);
    } catch (err) {
      console.log(`[krull-home] download queue: could not restore ${id}: ${(err as Error).message}`);
    }
  }
  console.log(`[krull-home] download queue: restored ${restored} job(s) interrupted by the last restart`);
}
