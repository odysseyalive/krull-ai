/**
 * Build a ZIM from a website: the Library's crawl entries (the CRAWL list in
 * scripts/download-knowledge.sh). Kiwix publishes no ZIM for some sites, so
 * Krull crawls them on this machine and installs the result as
 * zim/<key>_<YYYY-MM-DD>.zim like any downloaded ZIM. Installing an entry
 * that is already built crawls it again (Rebuild); the old file is replaced
 * only after the new one is complete.
 *
 * Two crawlers, chosen per entry:
 *   zimit  Kiwix's own crawler (ghcr.io/openzim/zimit): a browser copy of the
 *          pages with their styles and images. The default.
 *   e2e    For sites zimit cannot get through (CAPTCHA, bot walls, logins):
 *          each page is read by e2e-proof-mcp inside krull-web-broker (POST
 *          /crawl/page), and broker/crawl_e2e.py writes a text-only ZIM with
 *          an index page. Runs in a one-shot container of the broker's own
 *          image, on the broker's internal network only.
 *
 * Docker. A crawl needs a container, and the repo scripts run as the repo
 * owner without the Docker socket (ISSUE-008), so this process (root, which
 * already restarts kiwix through the Docker API) creates the crawler
 * container. Root still never touches the repo's files: the work folder is
 * made, and the finished ZIM moved into zim/, by children running as the
 * owner (runNodeAsOwner). The crawler container runs as the owner uid too,
 * with every capability dropped and no-new-privileges, and gets exactly one
 * bind mount: data/crawl/<key>/, its output folder.
 *
 * Bind mounts and links (the scripts/heretic.sh precedent, commits abb2f92
 * and e6f6894). Docker resolves a bind source on the host and follows
 * symlinks, and the crawler runs third-party code that can write symlinks
 * into its folder. So right before every container create, data,
 * data/crawl and data/crawl/<key> are checked to be real folders (not
 * links) owned by the owner, resolving to exactly that path; the folder is
 * new for each run (the owner child deletes and recreates it), and nothing
 * the crawler wrote is followed: root reads its progress files with
 * O_NOFOLLOW, and the owner child moves the ZIM only after checking it is a
 * plain file with one link. One crawl at a time (the install queue has one
 * worker), so no other crawler is running between the check and the create.
 */
import path from "node:path";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import { PassThrough, Readable } from "node:stream";
import type Docker from "dockerode";
import { docker, restartContainer, isRestartable } from "./docker.js";
import type { CatalogPackage, CrawlSpec } from "./catalog.js";
import { type Job, pushEvent } from "./jobs.js";
import { appendError, crawlPercent, setActive, patchActiveCrawl, stateWritesSettled, type CrawlProgress } from "./downloadState.js";
import { type Owner, OwnerError, repoOwner, runNodeAsOwner, ownerWrite, handOver } from "./repoOwner.js";
import { affectedContainer } from "./installer.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";
const SELF_CONTAINER = process.env.KRULL_HOME_CONTAINER ?? "krull-home";

/** zimit, pinned; the derived image only makes it runnable as a non-root uid. */
export const ZIMIT_BASE = "ghcr.io/openzim/zimit:3.2.0";
export const ZIMIT_IMAGE = "krull-zimit:3.2.0";
/*
 * Built from this text, never from a file in the repo (which the owner, and
 * so anything running as the owner, could edit).
 */
const ZIMIT_DOCKERFILE = `FROM ${ZIMIT_BASE}
# zimit's Python lives under /root (0700); let the owner uid traverse to it.
RUN chmod 0711 /root
# The stock entrypoint appends an ad blocklist to /etc/hosts, which a non-root
# run cannot write.
ENTRYPOINT []
`;

const BROKER_CONTAINER = "krull-web-broker";
const BROKER_URL = "http://krull-web-broker:8130";

/** zimit's parallel browser workers. */
const ZIMIT_WORKERS = 4;
const POLL_MS = 3000;
/** The page rate is measured over this long: zimit's pages land in bursts. */
const RATE_WINDOW_MS = 5 * 60_000;
/** Under this much history the rate is mostly noise. */
const RATE_MIN_MS = 60_000;

/**
 * What the last successful build of a package took, kept beside its log as
 * data/crawl/<key>.last.json so the next build's bar knows the site's size
 * from its first page. Written by the owner; read with O_NOFOLLOW.
 */
interface LastBuild {
  pages: number;
  crawlMs: number;
  writeMs: number;
}

async function readLastBuild(file: string): Promise<LastBuild | null> {
  const doc = await readCrawlerJson(file);
  if (!doc || num(doc.pages) < 1) return null;
  return { pages: num(doc.pages), crawlMs: num(doc.crawlMs), writeMs: num(doc.writeMs) };
}

interface RunningCrawl {
  container: Docker.Container | null;
  stopping: boolean;
}
const running = new Map<string, RunningCrawl>();

/**
 * Stop a running crawl for POST /api/library/restart: kill its container;
 * the run then fails with `restarted` and the route queues it again. False
 * when there is no crawler container yet (still preparing).
 */
export function stopCrawlForRestart(jobId: string): boolean {
  const entry = running.get(jobId);
  if (!entry?.container) return false;
  entry.stopping = true;
  void entry.container.kill().catch(() => undefined);
  return true;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function fail(job: Job, pkg: CatalogPackage, reason: string, source = "crawler"): void {
  void appendError({
    kind: pkg.kind,
    key: pkg.key,
    file: pkg.file,
    url: pkg.crawl?.seed ?? "",
    httpStatus: null,
    curlExit: null,
    reason,
    source,
  }).catch(() => undefined);
  pushEvent(job, { phase: "failed", error: reason, timestamp: Date.now() });
}

/* ---------- Files, as the owner ---------- */

/** Shared by the owner scripts: refuse a path part that is a symlink or not a folder. */
const DIR_OK = `
const fs = require("fs"), path = require("path");
const refuse = (msg) => { process.stderr.write(msg); process.exit(3); };
const dirOk = (p, make) => {
  let st;
  try { st = fs.lstatSync(p); } catch (e) {
    if (e.code !== "ENOENT" || !make) throw e;
    fs.mkdirSync(p, 0o755);
    st = fs.lstatSync(p);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) refuse(p + " is a symlink or not a folder; refusing (remove it by hand after checking where it points)");
};
`;

/** A fresh, empty data/crawl/<key>/ (the old one, links and all, is deleted, never followed). */
const PREPARE = `${DIR_OK}
let buf = "";
process.stdin.on("data", (d) => (buf += d));
process.stdin.on("end", () => {
  try {
    const { repo, key } = JSON.parse(buf);
    dirOk(repo, false);
    dirOk(path.join(repo, "data"), true);
    dirOk(path.join(repo, "data", "crawl"), true);
    const work = path.join(repo, "data", "crawl", key);
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, 0o755);
    dirOk(work, false);
  } catch (e) { process.stderr.write(String((e && e.message) || e)); process.exit(1); }
});
`;

/**
 * Move the finished ZIM into zim/: a plain file with one link (the crawler
 * could have left a symlink or a hard link there), a ZIM header, and as long
 * as its header says (a complete file). Then the older editions of the same
 * entry go, and the work folder. Prints {file, size}.
 */
const FINISH = `${DIR_OK}
const C = fs.constants;
let buf = "";
process.stdin.on("data", (d) => (buf += d));
process.stdin.on("end", () => {
  try {
    const { repo, key, file } = JSON.parse(buf);
    const work = path.join(repo, "data", "crawl", key);
    for (const d of [repo, path.join(repo, "data"), path.join(repo, "data", "crawl"), work, path.join(repo, "zim")]) dirOk(d, false);
    const src = path.join(work, file);
    let fd;
    try { fd = fs.openSync(src, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK); }
    catch (e) { refuse("the crawler left no ZIM (" + file + ": " + e.code + ")"); }
    let size;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) refuse(file + " is not a plain file; refusing");
      size = st.size;
      const head = Buffer.alloc(80);
      const n = fs.readSync(fd, head, 0, 80, 0);
      if (n < 80 || head.readUInt32LE(0) !== 0x044d495a) refuse(file + " is not a ZIM file");
      if (size < Number(head.readBigUInt64LE(72)) + 16) refuse(file + " is incomplete (shorter than its header says)");
    } finally { fs.closeSync(fd); }
    const zimDir = path.join(repo, "zim");
    const dest = path.join(zimDir, file);
    try { fs.renameSync(src, dest); }
    catch (e) {
      if (e.code !== "EXDEV") throw e;
      const tmp = path.join(zimDir, "." + file + ".tmp");
      fs.copyFileSync(src, tmp, C.COPYFILE_EXCL);
      fs.renameSync(tmp, dest);
    }
    const re = new RegExp("^" + key + "_\\\\d{4}-\\\\d{2}-\\\\d{2}\\\\.zim$");
    for (const f of fs.readdirSync(zimDir)) {
      if (f === file || !re.test(f)) continue;
      const st = fs.lstatSync(path.join(zimDir, f));
      if (st.isFile() || st.isSymbolicLink()) fs.unlinkSync(path.join(zimDir, f));
    }
    fs.rmSync(work, { recursive: true, force: true });
    process.stdout.write(JSON.stringify({ file, size }));
  } catch (e) { process.stderr.write(String((e && e.message) || e)); process.exit(1); }
});
`;

/**
 * Root's own check right before the container create: the bind source and
 * every folder from the repo down to it are real folders owned by the owner,
 * and it resolves to exactly that path.
 */
async function checkBindSource(owner: Owner, key: string): Promise<string> {
  const parts = ["data", "crawl", key];
  let p = REPO;
  for (const part of parts) {
    p = path.join(p, part);
    const st = await fs.lstat(p);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`${path.relative(REPO, p)} is a symlink or not a folder; refusing to mount it`);
    }
    if (st.uid !== owner.uid) throw new Error(`${path.relative(REPO, p)} is not owned by the repo owner; refusing to mount it`);
  }
  const real = await fs.realpath(p);
  const want = path.join(await fs.realpath(REPO), ...parts);
  if (real !== want) throw new Error(`data/crawl/${key} resolves to ${real}; refusing to mount it`);
  return p;
}

/** The host path of the repo, from krull-home's own /workspace mount. */
export async function hostRepo(): Promise<string> {
  const self = await docker.getContainer(SELF_CONTAINER).inspect();
  const mount = self.Mounts.find((m) => m.Destination === REPO && m.Type === "bind");
  if (!mount || !path.isAbsolute(mount.Source)) {
    throw new Error(`cannot find the host path of ${REPO} on ${SELF_CONTAINER}`);
  }
  return mount.Source;
}

/* ---------- Progress files (written by the crawler: read with O_NOFOLLOW) ---------- */

async function readCrawlerJson(file: string): Promise<Record<string, unknown> | null> {
  let fh;
  try {
    fh = await fs.open(file, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW | fsSync.constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > 1_000_000) return null;
    const doc = JSON.parse(await fh.readFile("utf8"));
    return doc && typeof doc === "object" ? (doc as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

/* ---------- Images ---------- */

/** A one-file tar (the Dockerfile) for the Docker build API. */
export function dockerfileTar(text: string): Buffer {
  const body = Buffer.from(text, "utf8");
  const header = Buffer.alloc(512, 0);
  const put = (s: string, off: number, len: number) => header.write(s, off, len, "ascii");
  put("Dockerfile", 0, 100);
  put("0000644\0", 100, 8);
  put("0000000\0", 108, 8);
  put("0000000\0", 116, 8);
  put(body.length.toString(8).padStart(11, "0") + "\0", 124, 12);
  put(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0", 136, 12);
  put("        ", 148, 8);
  put("0", 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const b of header) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512, 0);
  return Buffer.concat([header, body, pad, Buffer.alloc(1024, 0)]);
}

export async function imageExists(name: string): Promise<boolean> {
  try {
    await docker.getImage(name).inspect();
    return true;
  } catch {
    return false;
  }
}

/** Build krull-zimit once (pulling zimit, about 4 GB). */
async function ensureZimitImage(onLine: (line: string) => void): Promise<void> {
  if (await imageExists(ZIMIT_IMAGE)) return;
  const stream = await docker.buildImage(Readable.from([dockerfileTar(ZIMIT_DOCKERFILE)]), {
    t: ZIMIT_IMAGE,
    pull: true,
    rm: true,
    forcerm: true,
  });
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(
      stream,
      (err: Error | null, out: Array<{ error?: string }>) => {
        if (err) return reject(err);
        const bad = out.find((o) => o.error);
        if (bad) return reject(new Error(bad.error));
        resolve();
      },
      (ev: { stream?: string; status?: string; progress?: string }) => {
        const line = (ev.stream ?? `${ev.status ?? ""} ${ev.progress ?? ""}`).trim();
        if (line) onLine(line);
      },
    );
  });
  if (!(await imageExists(ZIMIT_IMAGE))) throw new Error(`building ${ZIMIT_IMAGE} finished without the image`);
}

/* ---------- Container options per crawler ---------- */

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** ZIM metadata limits (libzim): Title 30 characters, Description 80. */
function clip(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`;
}

function zimitCmd(pkg: CatalogPackage, spec: CrawlSpec, file: string): string[] {
  const cmd = [
    "zimit",
    "--seeds", spec.seed,
    "--name", pkg.key,
    "--zim-file", file,
    "--title", clip(pkg.name, 30),
    "--description", clip(pkg.description, 80),
    "--long-description", clip(`${pkg.description}. Built by Krull from ${spec.seed} on ${today()}.`, 4000),
    "--scopeType", "custom",
    "--scopeIncludeRx", `^${escapeRe(spec.scope)}`,
    "--pageLimit", String(spec.limit),
    "--workers", String(ZIMIT_WORKERS),
    // zimit's defaults wait for network idle and run autoscroll/autoplay up
    // to 90 s on every page (about 30 s a page on docs.comfy.org); docs pages
    // need neither. Images and styles are still captured (autofetch).
    "--waitUntil", "load",
    "--netIdleWait", "2",
    "--behaviors", "autofetch,siteSpecific",
    "--behaviorTimeout", "10",
    "--output", "/output",
    "--statsFilename", "/output/crawl.json",
    "--warc2zim-progress-file", "/output/w2z.json",
    "--zimit-progress-file", "/output/progress.json",
  ];
  if (spec.exclude) cmd.push("--scopeExcludeRx", spec.exclude);
  if (spec.sitemap) cmd.push("--useSitemap", spec.sitemap);
  return cmd;
}

const HARDENING = {
  CapDrop: ["ALL"],
  SecurityOpt: ["no-new-privileges"],
  PidsLimit: 4096,
};

interface CrawlerPlan {
  image: string;
  cmd: string[];
  env: string[];
  network: string;
  shmSize?: number;
}

async function zimitPlan(pkg: CatalogPackage, spec: CrawlSpec, file: string, onLine: (l: string) => void): Promise<CrawlerPlan> {
  await ensureZimitImage(onLine);
  return {
    image: ZIMIT_IMAGE,
    cmd: zimitCmd(pkg, spec, file),
    env: ["HOME=/tmp"],
    // Docker's default bridge: a route to the internet, and none of the
    // stack's networks, so the crawler cannot reach any Krull service.
    network: "bridge",
    shmSize: 1024 ** 3,
  };
}

/**
 * The e2e crawler runs broker/crawl_e2e.py from the broker's own image, on
 * the broker's network only (internal, no route out): every page it gets
 * comes through the broker's /crawl/page, so through its URL guard and its
 * egress proxy.
 */
async function e2ePlan(pkg: CatalogPackage, spec: CrawlSpec, file: string): Promise<CrawlerPlan> {
  let info: Docker.ContainerInspectInfo;
  try {
    info = await docker.getContainer(BROKER_CONTAINER).inspect();
  } catch {
    throw new Error(`${BROKER_CONTAINER} is not there; the e2e crawler reads pages through it (./krull start brings it up)`);
  }
  if (!info.State?.Running) throw new Error(`${BROKER_CONTAINER} is not running; the e2e crawler reads pages through it`);
  const network = Object.keys(info.NetworkSettings?.Networks ?? {}).find((n) => n.endsWith("web-internal"));
  if (!network) throw new Error(`${BROKER_CONTAINER} is not on its web-internal network`);
  const key = (info.Config.Env ?? []).find((e) => e.startsWith("BROKER_API_KEY="));
  const cmd = [
    "python", "/app/crawl_e2e.py",
    "--broker", BROKER_URL,
    "--seed", spec.seed,
    "--scope", spec.scope,
    "--limit", String(spec.limit),
    "--name", pkg.key,
    "--title", clip(pkg.name, 30),
    "--description", clip(pkg.description, 80),
    "--out", `/output/${file}`,
    "--progress", "/output/progress.json",
  ];
  if (spec.session) cmd.push("--session", spec.session);
  return { image: info.Image, cmd, env: ["HOME=/tmp", ...(key ? [key] : [])], network };
}

/**
 * The crawler's last few telling log lines for an error message: zimit's
 * crawler logs JSON lines, so those are shortened to level, message and
 * page, and error or warning lines are preferred over the rest.
 */
function lastErrors(tail: string): string {
  const lines = tail.trim().split("\n").filter(Boolean).map((l) => {
    try {
      const d = JSON.parse(l.slice(l.indexOf("{"))) as { logLevel?: string; message?: string; details?: Record<string, unknown> };
      const where = d.details?.page ?? d.details?.url ?? "";
      return { level: d.logLevel ?? "", text: `${d.logLevel ?? ""}: ${d.message ?? ""}${where ? ` (${String(where)})` : ""}` };
    } catch {
      return { level: /error|fail|traceback/i.test(l) ? "error" : "", text: l };
    }
  });
  const bad = lines.filter((l) => l.level === "error" || l.level === "fatal" || l.level === "warn");
  return (bad.length ? bad : lines).slice(-3).map((l) => l.text.slice(0, 200)).join(" | ") || "no output";
}

/* ---------- The run ---------- */

export async function startCrawl(job: Job, pkg: CatalogPackage): Promise<void> {
  const spec = pkg.crawl;
  if (!spec) return fail(job, pkg, `${pkg.key} is not a crawl entry`);
  const started = Date.now();
  const file = `${pkg.key}_${today()}.zim`;
  const work = path.join(REPO, "data", "crawl", pkg.key);
  const logFile = path.join(REPO, "data", "crawl", `${pkg.key}.log`);
  const lastFile = path.join(REPO, "data", "crawl", `${pkg.key}.last.json`);
  const last = await readLastBuild(lastFile);
  const entry: RunningCrawl = { container: null, stopping: false };
  running.set(job.id, entry);

  let progress: CrawlProgress = {
    crawler: spec.crawler,
    stage: "preparing",
    pages: 0,
    total: 0,
    failed: 0,
    lastPageAt: started,
    ...(last ? { expected: last.pages } : {}),
    basis: last ? "last-build" : "found-so-far",
  };
  // Page-count samples for the rate, when crawling started, when writing did.
  const rateSamples: Array<{ t: number; pages: number }> = [];
  let crawlStartedAt = 0;
  let writeStartedAt = 0;
  const note = (message: string) => {
    pushEvent(job, { phase: "downloading", message, timestamp: Date.now() });
    void patchActiveCrawl(job.id, progress, message).catch(() => undefined);
  };

  // The crawl log, data/crawl/<key>.log (beside the work folder, so it stays
  // after a successful build), written as the owner every few seconds.
  let logBuf = `${new Date().toISOString()} ${spec.crawler} crawl of ${spec.seed} (scope ${spec.scope}, limit ${spec.limit}) -> zim/${file}\n`;
  let logStarted = false;
  let tail = "";
  const log = (line: string) => {
    logBuf += line.endsWith("\n") ? line : `${line}\n`;
    tail = (tail + line + "\n").slice(-3000);
  };
  const flushLog = async () => {
    if (!logBuf) return;
    const text = logBuf;
    logBuf = "";
    await ownerWrite(logFile, text, logStarted ? "append" : "replace").catch(() => undefined);
    logStarted = true;
  };

  let owner: Owner;
  try {
    owner = await repoOwner();
  } catch (err) {
    running.delete(job.id);
    const why = err instanceof OwnerError ? err.message : (err as Error).message;
    return fail(job, pkg, `Crawls are refused because nothing can run as the repo owner (${why}).`);
  }

  // The active slot in state.json, so the page shows this crawl like a download.
  await handOver([path.join(REPO, "data", "downloads"), path.join(REPO, "data", "downloads", "state.json")]);
  await stateWritesSettled();
  await setActive({
    jobId: job.id,
    kind: pkg.kind,
    key: pkg.key,
    name: pkg.name,
    phase: "downloading",
    startedAt: started,
    updatedAt: started,
    manifest: [],
    message: "Preparing the crawl…",
    crawl: progress,
  }).catch(() => undefined);
  pushEvent(job, { phase: "downloading", percent: 0, bytes: 0, total: 0, message: "Preparing the crawl…", timestamp: Date.now() });

  let poll: NodeJS.Timeout | null = null;
  let flusher: NodeJS.Timeout | null = null;
  const cleanup = async () => {
    if (poll) clearInterval(poll);
    if (flusher) clearInterval(flusher);
    running.delete(job.id);
    await flushLog();
  };

  try {
    // A container left by an earlier run (krull-home restarted mid-crawl).
    const name = `krull-crawl-${pkg.key}`;
    await docker.getContainer(name).remove({ force: true }).catch(() => undefined);

    const prep = await runNodeAsOwner(owner, PREPARE, JSON.stringify({ repo: REPO, key: pkg.key }));
    if (prep.code !== 0) throw new Error(`preparing data/crawl/${pkg.key} failed: ${prep.stderr.trim() || `exit ${prep.code}`}`);

    let lastImageNote = 0;
    const plan =
      spec.crawler === "zimit"
        ? await zimitPlan(pkg, spec, file, (line) => {
            log(line);
            if (Date.now() - lastImageNote > 5000) {
              lastImageNote = Date.now();
              note(`Getting the crawler image (first time only, about 4 GB): ${line.slice(0, 80)}`);
            }
          })
        : await e2ePlan(pkg, spec, file);
    if (entry.stopping) throw new Error("stopped before the crawl started");

    const source = await checkBindSource(owner, pkg.key);
    const bind = `${path.join(await hostRepo(), path.relative(REPO, source))}:/output`;
    const container = await docker.createContainer({
      name,
      Image: plan.image,
      Cmd: plan.cmd,
      Env: plan.env,
      User: `${owner.uid}:${owner.gid}`,
      WorkingDir: "/output",
      Labels: { "krull.crawl": pkg.key },
      HostConfig: {
        ...HARDENING,
        Binds: [bind],
        NetworkMode: plan.network,
        ...(plan.shmSize ? { ShmSize: plan.shmSize } : {}),
        AutoRemove: false,
      },
    });
    entry.container = container;
    log(`container ${name}: ${plan.image} as ${owner.uid}:${owner.gid}, network ${plan.network}, ${bind}`);
    log(`command: ${plan.cmd.join(" ")}`);

    const logs = (await container.attach({ stream: true, stdout: true, stderr: true })) as NodeJS.ReadableStream;
    const out = new PassThrough();
    docker.modem.demuxStream(logs, out, out);
    let partial = "";
    out.on("data", (chunk: Buffer) => {
      partial += chunk.toString();
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const l of lines) log(l);
    });

    await container.start();
    progress = { ...progress, stage: "crawling" };
    crawlStartedAt = Date.now();
    note(spec.crawler === "zimit" ? "Crawling with zimit…" : "Crawling through the web broker…");
    flusher = setInterval(() => void flushLog(), 5000);

    /**
     * Percent (never lower than before), pages a minute and time left for one
     * reading. Crawling: pages still expected at the measured rate, plus the
     * last build's writing time when there was one. Writing: entries left at
     * the measured writing rate.
     */
    const timing = (c: CrawlProgress, now: number): void => {
      c.percent = Math.max(progress.percent ?? 0, crawlPercent(c));
      if (c.stage === "crawling") {
        rateSamples.push({ t: now, pages: c.pages });
        while (rateSamples.length > 2 && now - rateSamples[0].t > RATE_WINDOW_MS) rateSamples.shift();
        const first = rateSamples[0];
        const span = now - first.t;
        const perMs = span >= RATE_MIN_MS ? (c.pages - first.pages) / span : null;
        c.rate = perMs === null ? null : Math.round(perMs * 60_000 * 10) / 10;
        const left = Math.max(c.total, c.expected ?? 0) - c.pages;
        if (perMs && perMs > 0) {
          const crawlLeft = left / perMs;
          c.eta = Math.round((crawlLeft + (last?.writeMs ?? 0)) / 30_000) * 30;
          c.etaExcludesWrite = !last?.writeMs;
        } else {
          c.eta = null;
        }
      } else if (c.stage === "writing") {
        c.rate = null;
        const span = now - writeStartedAt;
        const done = c.written ?? 0;
        c.eta =
          c.writeTotal && done > 0 && span >= 10_000
            ? Math.round((((c.writeTotal - done) * span) / done) / 30_000) * 30
            : last?.writeMs
              ? Math.max(0, Math.round((last.writeMs - span) / 30_000) * 30)
              : null;
        c.etaExcludesWrite = false;
      }
    };

    poll = setInterval(async () => {
      const next = { ...progress };
      if (spec.crawler === "zimit") {
        const crawl = await readCrawlerJson(path.join(work, "crawl.json"));
        const w2z = await readCrawlerJson(path.join(work, "w2z.json"));
        if (crawl) {
          next.pages = num(crawl.crawled);
          next.total = Math.max(num(crawl.total), next.pages);
          next.failed = num(crawl.failed);
        }
        if (w2z) {
          next.stage = "writing";
          next.written = num(w2z.written);
          next.writeTotal = num(w2z.total);
        }
      } else {
        const p = await readCrawlerJson(path.join(work, "progress.json"));
        if (p) {
          next.pages = num(p.pages);
          next.total = Math.max(num(p.total), next.pages);
          next.failed = num(p.failed);
          if (p.stage === "writing") {
            next.stage = "writing";
            next.written = num(p.written);
            next.writeTotal = num(p.writeTotal);
          }
        }
      }
      const now = Date.now();
      if (next.pages > progress.pages) next.lastPageAt = now;
      if (next.stage === "writing" && !writeStartedAt) writeStartedAt = now;
      timing(next, now);
      progress = next;
      const message =
        next.stage === "writing"
          ? `Writing the ZIM (${next.pages} pages)…`
          : `${next.pages} of ${Math.max(next.total, next.expected ?? 0) || "?"} pages crawled${next.failed ? `, ${next.failed} failed` : ""}`;
      pushEvent(job, {
        phase: "downloading",
        percent: next.percent,
        bytes: next.pages,
        total: Math.max(next.total, next.expected ?? 0),
        timestamp: now,
      });
      void patchActiveCrawl(job.id, next, message).catch(() => undefined);
    }, POLL_MS);

    const { StatusCode } = (await container.wait()) as { StatusCode: number };
    if (poll) clearInterval(poll);
    poll = null;
    if (partial) log(partial);
    await container.remove({ force: true }).catch(() => undefined);
    entry.container = null;

    if (entry.stopping) {
      await cleanup();
      pushEvent(job, {
        phase: "failed",
        error: "Stopped from the Library page to crawl again",
        restarted: true,
        timestamp: Date.now(),
      });
      return;
    }
    if (StatusCode !== 0) {
      const how = StatusCode === 137 ? "was killed" : `exited ${StatusCode}`;
      throw new Error(`the ${spec.crawler} crawler ${how}: ${lastErrors(tail)}`);
    }

    progress = { ...progress, stage: "installing" };
    note("Installing the ZIM…");
    const fin = await runNodeAsOwner(owner, FINISH, JSON.stringify({ repo: REPO, key: pkg.key, file }), 600_000);
    if (fin.code !== 0) throw new Error(`installing zim/${file} failed: ${fin.stderr.trim() || `exit ${fin.code}`}`);
    let size = 0;
    try {
      size = (JSON.parse(fin.stdout) as { size: number }).size;
    } catch {
      /* the move happened; the size is only for the message */
    }
    const finished = Date.now();
    const lastBuild: LastBuild = {
      pages: progress.pages,
      crawlMs: (writeStartedAt || finished) - (crawlStartedAt || started),
      writeMs: writeStartedAt ? finished - writeStartedAt : 0,
    };
    await ownerWrite(lastFile, `${JSON.stringify({ ...lastBuild, built: new Date(finished).toISOString(), file })}\n`, "replace").catch(
      () => undefined,
    );
    const minutes = Math.max(1, Math.round((finished - started) / 60_000));
    const summary = `Built ${pkg.name}: ${progress.pages} pages, ${(size / 1024 / 1024).toFixed(1)} MB, in ${minutes} min (zim/${file})`;
    log(summary);
    pushEvent(job, { phase: "downloading", percent: 100, bytes: progress.pages, total: progress.pages, message: summary, timestamp: Date.now() });
  } catch (err) {
    const c = entry.container;
    if (c) await c.remove({ force: true }).catch(() => undefined);
    const reason = (err as Error).message;
    log(`FAILED: ${reason}`);
    await cleanup();
    if (entry.stopping) {
      pushEvent(job, { phase: "failed", error: "Stopped from the Library page to crawl again", restarted: true, timestamp: Date.now() });
      return;
    }
    return fail(job, pkg, `${reason} (log: data/crawl/${pkg.key}.log; the previous edition, if any, is untouched)`);
  }
  await cleanup();

  const container = affectedContainer(pkg.kind);
  if (container && isRestartable(container)) {
    pushEvent(job, { phase: "restarting", message: `Restarting ${container}`, timestamp: Date.now() });
    try {
      await restartContainer(container);
    } catch (err) {
      pushEvent(job, { phase: "failed", error: `restart failed: ${(err as Error).message}`, timestamp: Date.now() });
      return;
    }
  }
  pushEvent(job, { phase: "done", message: `Built ${pkg.name}`, timestamp: Date.now() });
}
