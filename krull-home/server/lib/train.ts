/**
 * The Autopoiesis page's Training runs panel (loop steps 5 to 7): what a
 * LoRA run needs, a Start that launches the run itself, its live progress,
 * Cancel, and the runs on disk.
 *
 * The pipeline is ./krull train (scripts/train.sh, train/krull_train.py):
 *   prepare  the BF16 base (./krull heretic apply or download), on the host
 *   run      the LoRA, in the krull-train image on the GPU      <- Start here
 *   merge    adapter into BF16, CPU, on the host
 *   quant    ./krull heretic quant -> data/models/<name>/, on the host
 * Only `run` is started from the page. prepare downloads about 72 GB and
 * runs ./krull heretic, merge needs about 70 GB of memory for an hour, and
 * quant is heretic.sh's own assembly (hashes, krull-model.json) around
 * halogen quant; those stay host commands, which the page shows with a copy
 * button. Both the page's Start and ./krull train run end in the same
 * trainer, the same mounts and the same progress file, so the page follows a
 * run whichever way it was started.
 *
 * Docker. Like the Library's crawler (crawler.ts, which this follows), this
 * process (root, with the Docker socket) creates the container, and nothing
 * else: every read and write in the repo runs in a child as the repo owner
 * (repoOwner.ts). The container runs as the owner uid with every capability
 * dropped, no-new-privileges, no network at all, the Hugging Face libraries
 * offline, the GPU devices and the host's video/render group ids (copied from
 * krull-halogen's own container, else KRULL_VIDEO_GID / KRULL_RENDER_GID in
 * .env), and seccomp unconfined as AMD's ROCm containers need. It is the
 * compose service train-gpu (docker-compose.yml) in Docker API form; the two
 * are kept in step by hand. Two bind mounts: data/train/runs (read-write) and
 * data/heretic/work (read-only, the BF16 bases). Docker resolves a bind
 * source on the host and follows symlinks, so right before the create every
 * folder from the repo down to each source is checked to be a real folder
 * owned by the owner that resolves to exactly that path (scripts/heretic.sh's
 * no_links, crawler.ts's checkBindSource). The trainer writes into
 * data/train/runs, so its files are read with O_NOFOLLOW by the owner child.
 *
 * Two methods, the trainer's --method: "sft" learns the approved examples
 * (training/approved.jsonl), "dpo" the approved preference pairs
 * (training/preferences.jsonl), with the base (adapter disabled) as DPO's
 * reference. A run keeps the method of its first start.
 *
 * Refused: while krull-halogen runs (it holds the same memory), while any
 * training or ./krull heretic container runs, on a machine whose engine is
 * not Halogen (no Strix Halo GPU), with fewer approved examples than
 * MIN_EXAMPLES (or pairs than MIN_PREFERENCES), without a prepared base, or
 * when data/models/<name> exists.
 */
import path from "node:path";
import fs from "node:fs/promises";
import type Docker from "dockerode";
import { docker, engineContainerState } from "./docker.js";
import { readEngineConfig } from "./models.js";
import { readEnvFile, getValue } from "./envFile.js";
import { freeBytes } from "./modelImport.js";
import { type Owner, OwnerError, repoOwner, runNodeAsOwner } from "./repoOwner.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";
const SELF_CONTAINER = process.env.KRULL_HOME_CONTAINER ?? "krull-home";

export const TRAIN_IMAGE = "krull-train:peft0.22-trl1.19";
const TRAINER = "/opt/krull-train/krull_train.py";
/** The page's one run container. ./krull train run's are compose containers (service train-gpu). */
const RUN_CONTAINER = "krull-train-run";
/** Below this many approved examples a LoRA mostly learns noise (scripts/train.sh MIN_EXAMPLES). */
export const MIN_EXAMPLES = 50;
/**
 * Below this many approved preference pairs, DPO latches onto whatever
 * happens to separate the chosen answers from the rejected ones (length, a
 * phrase) rather than what made them better (scripts/train.sh MIN_PREFERENCES).
 */
export const MIN_PREFERENCES = 100;
export type TrainMethod = "sft" | "dpo";
const DATA_FILE: Record<TrainMethod, string> = { sft: "approved.jsonl", dpo: "preferences.jsonl" };
/** Checkpoints: adapter and optimizer state, two kept (scripts/train.sh GB_RUN). */
const NEED_BYTES = 5 * 1024 ** 3;
const NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;
const BASE_RE = /^[A-Za-z0-9_.@-]+(\/[A-Za-z0-9_.@-]+)*$/;
const TOOL_SERVICES = new Set(["train", "train-gpu", "heretic", "heretic-gpu", "halogen-quant"]);

export class TrainError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/* ---------- Reading data/train as the repo owner ---------- */

/**
 * Run as the owner. Reads {repo, names?} and lists data/train/runs/*: each
 * run's base.json, progress.json, run.json and command.json (small regular
 * files, O_NOFOLLOW), whether its adapter, merged copy and finished model
 * exist (lstat), and whether its base folder holds config.json and a
 * .safetensors file. A symlink anywhere on the way is skipped, never
 * followed. Also counts data/grow/training/approved.jsonl's and
 * preferences.jsonl's lines.
 *
 * op "copy" {name, file}: the first start of a run from the page: copies the
 * approved file (approved.jsonl or preferences.jsonl) into
 * data/train/runs/<name>/data/ (when not there yet) and writes command.json,
 * the settings a resume reuses. Exit 3 is a refusal.
 */
const WORKER = `
const fs = require("fs"), path = require("path");
const C = fs.constants;
class Refusal extends Error {}
const refuse = (m) => { throw new Refusal(m); };
const lst = (p) => { try { return fs.lstatSync(p); } catch (e) { return null; } };
const isDir = (p) => { const s = lst(p); return !!s && s.isDirectory() && !s.isSymbolicLink(); };
const isFile = (p) => { const s = lst(p); return !!s && s.isFile(); };
const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;
const BASE = /^[A-Za-z0-9_.@-]+(\\/[A-Za-z0-9_.@-]+)*$/;
const readSmall = (p, max) => {
  let fd;
  try { fd = fs.openSync(p, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK); } catch (e) { return null; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
};
const json = (p) => { try { const v = JSON.parse(readSmall(p, 1 << 20) || "null"); return v && typeof v === "object" ? v : null; } catch (_) { return null; } };
// Every part from the repo down must be a real folder; null when one is missing or a link.
const walk = (repo, rel) => {
  let p = repo;
  for (const part of rel.split("/")) {
    if (!part || part === "." || part === "..") return null;
    p = path.join(p, part);
    if (!isDir(p)) return null;
  }
  return p;
};
const countLines = (p) => {
  const t = readSmall(p, 64 << 20);
  return t === null ? 0 : t.split(/\\r?\\n/).filter((l) => l.trim()).length;
};

function list(repo) {
  const runsDir = walk(repo, "data/train/runs");
  const grow = walk(repo, "data/grow/training");
  const out = {
    runs: [],
    approved: grow ? countLines(path.join(grow, "approved.jsonl")) : 0,
    preferences: grow ? countLines(path.join(grow, "preferences.jsonl")) : 0,
    trainDir: !!walk(repo, "data/train"),
  };
  if (!runsDir) return out;
  for (const name of fs.readdirSync(runsDir).sort()) {
    if (!NAME.test(name)) continue;
    const dir = path.join(runsDir, name);
    if (!isDir(dir)) continue;
    const base = json(path.join(dir, "base.json"));
    let baseOk = false;
    if (base && typeof base.base === "string" && BASE.test(base.base) && !base.base.includes("..")) {
      const b = walk(repo, "data/heretic/work/" + base.base);
      baseOk = !!b && isFile(path.join(b, "config.json")) && fs.readdirSync(b).some((f) => f.endsWith(".safetensors"));
    }
    const dataDir = isDir(path.join(dir, "data")) ? path.join(dir, "data") : null;
    const command = json(path.join(dir, "command.json"));
    const args = command && Array.isArray(command.args) ? command.args : [];
    const at = args.indexOf("--method");
    let method = at >= 0 && args[at + 1] === "dpo" ? "dpo" : null;
    if (!method && dataDir) method = isFile(path.join(dataDir, "preferences.jsonl")) && !isFile(path.join(dataDir, "approved.jsonl")) ? "dpo" : "sft";
    const data = dataDir ? path.join(dataDir, method === "dpo" ? "preferences.jsonl" : "approved.jsonl") : null;
    out.runs.push({
      name,
      base, baseOk,
      progress: json(path.join(dir, "progress.json")),
      run: json(path.join(dir, "run.json")),
      command,
      method: method || (command ? "sft" : null),
      copied: data && isFile(data) ? countLines(data) : null,
      adapter: isDir(path.join(dir, "adapter")) && isFile(path.join(dir, "adapter", "adapter_config.json")),
      merged: !!walk(repo, "data/train/work/" + name + "-merged"),
      model: !!walk(repo, "data/models/" + name),
    });
  }
  return out;
}

function copy(repo, name, args, file) {
  if (file !== "approved.jsonl" && file !== "preferences.jsonl") refuse("not a training file");
  if (!NAME.test(name)) refuse("not a run name");
  const dir = walk(repo, "data/train/runs/" + name);
  if (!dir) refuse("data/train/runs/" + name + " is missing, a symlink, or not a folder; run ./krull train prepare --name " + name);
  const dataDir = path.join(dir, "data");
  const s = lst(dataDir);
  if (s && (s.isSymbolicLink() || !s.isDirectory())) refuse("data/train/runs/" + name + "/data is a symlink or not a folder");
  if (!s) fs.mkdirSync(dataDir, 0o755);
  const other = path.join(dataDir, file === "approved.jsonl" ? "preferences.jsonl" : "approved.jsonl");
  if (lst(other)) refuse("run " + name + " already started with the other method; a run keeps its first method, so pick another name");
  const dest = path.join(dataDir, file);
  let copied = false;
  if (!lst(dest)) {
    const src = walk(repo, "data/grow/training") ? path.join(repo, "data/grow/training", file) : null;
    const text = src && readSmall(src, 64 << 20);
    if (text === null || text === undefined) refuse("data/grow/training/" + file + " can't be read");
    const fd = fs.openSync(dest, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o644);
    try { fs.writeSync(fd, text); } finally { fs.closeSync(fd); }
    copied = true;
  } else if (!isFile(dest)) refuse("data/train/runs/" + name + "/data/" + file + " is not a plain file");
  const cmdPath = path.join(dir, "command.json");
  let command = json(cmdPath);
  if (!command || !Array.isArray(command.args)) {
    if (lst(cmdPath)) fs.unlinkSync(cmdPath);
    command = { args, startedBy: "Krull Home (Autopoiesis page)", at: new Date().toISOString() };
    const fd = fs.openSync(cmdPath, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o644);
    try { fs.writeSync(fd, JSON.stringify(command, null, 2) + "\\n"); } finally { fs.closeSync(fd); }
  }
  return { copied, args: command.args.filter((a) => typeof a === "string") };
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  let out;
  try {
    const op = JSON.parse(input);
    out = op.op === "copy" ? copy(op.repo, op.name, op.args, op.file) : list(op.repo);
  } catch (e) {
    process.stderr.write(String((e && e.message) || e));
    process.exitCode = e instanceof Refusal ? 3 : 1;
    return;
  }
  process.stdout.write(JSON.stringify(out));
});
`;

async function owner(): Promise<Owner> {
  try {
    return await repoOwner();
  } catch (err) {
    if (err instanceof OwnerError) throw new TrainError(503, `Nothing can run as the repo owner: ${err.message}`);
    throw err;
  }
}

async function worker<T>(op: Record<string, unknown>): Promise<T> {
  const r = await runNodeAsOwner(await owner(), WORKER, JSON.stringify({ ...op, repo: REPO }), 60_000);
  if (r.code === 3) throw new TrainError(409, r.stderr.trim());
  if (r.code !== 0) throw new TrainError(500, `reading data/train failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  return JSON.parse(r.stdout) as T;
}

/* ---------- What the page shows ---------- */

export interface TrainProgress {
  phase: "loading" | "training" | "saving" | "done" | "failed" | "stopped" | string;
  step: number;
  total: number | null;
  loss: number | null;
  /** Seconds left, at the pace so far. */
  eta: number | null;
  epoch: number | null;
  updated: string;
  error?: string;
}

export interface TrainRun {
  name: string;
  base: { base: string; source: string; heretic: boolean; preparedAt: string } | null;
  baseOk: boolean;
  progress: TrainProgress | null;
  run: Record<string, unknown> | null;
  command: { args: string[]; startedBy?: string; at?: string } | null;
  /** The method of its first start, or null before it. */
  method: TrainMethod | null;
  /** Examples (or pairs, for dpo) in the run's own copy, or null before the first start. */
  copied: number | null;
  adapter: boolean;
  merged: boolean;
  model: boolean;
  /** Where the run stands, from its files and whether its container is up. */
  state: "prepared" | "running" | "stopped" | "failed" | "trained" | "merged" | "done" | "unprepared";
}

export interface TrainCheck {
  /** "examples" applies to sft, "preferences" to dpo; the page shows the one for its method. */
  id: "gpu" | "image" | "engine" | "examples" | "preferences" | "disk" | "busy";
  ok: boolean;
  label: string;
  detail: string;
}

export interface TrainStatus {
  checks: TrainCheck[];
  approved: number;
  minExamples: number;
  preferences: number;
  minPreferences: number;
  image: { name: string; built: boolean };
  engine: { backend: string | null; state: string };
  free: number;
  /** The training container that is up, if one is. */
  active: { name: string | null; container: string; startedAt: string | null; via: "page" | "cli" } | null;
  runs: TrainRun[];
}

interface Listing {
  runs: Array<Omit<TrainRun, "state">>;
  approved: number;
  preferences: number;
  trainDir: boolean;
}

async function imageBuilt(): Promise<boolean> {
  try {
    await docker.getImage(TRAIN_IMAGE).inspect();
    return true;
  } catch {
    return false;
  }
}

/** Every container of a tool that needs the GPU or writes data/train: the page's run, ./krull train, ./krull heretic. */
async function toolContainers(): Promise<Docker.ContainerInfo[] | null> {
  try {
    const all = await docker.listContainers();
    return all.filter(
      (c) => c.Labels?.["krull.train"] !== undefined || TOOL_SERVICES.has(c.Labels?.["com.docker.compose.service"] ?? ""),
    );
  } catch {
    return null;
  }
}

function runState(r: Omit<TrainRun, "state">, activeName: string | null): TrainRun["state"] {
  if (!r.base) return "unprepared";
  if (activeName === r.name) return "running";
  if (r.model) return "done";
  if (r.merged) return "merged";
  if (r.adapter && r.run?.status === "done") return "trained";
  const phase = r.progress?.phase;
  if (phase === "failed" || r.run?.status === "failed") return "failed";
  // A run whose container is gone mid-way (cancelled, crashed, host restarted).
  if (phase && phase !== "done") return "stopped";
  return "prepared";
}

export async function trainStatus(): Promise<TrainStatus> {
  const [listing, built, cfg, free, tools] = await Promise.all([
    worker<Listing>({ op: "list" }),
    imageBuilt(),
    readEngineConfig(),
    freeBytes(),
    toolContainers(),
  ]);
  const engine = cfg.backend === "halogen" ? await engineContainerState("krull-halogen") : null;
  let active: TrainStatus["active"] = null;
  const mine = tools?.find((c) => c.Labels?.["krull.train"] !== undefined);
  const cli = tools?.find((c) => ["train", "train-gpu"].includes(c.Labels?.["com.docker.compose.service"] ?? ""));
  if (mine) {
    active = { name: mine.Labels["krull.train"] || null, container: RUN_CONTAINER, startedAt: new Date(mine.Created * 1000).toISOString(), via: "page" };
  } else if (cli) {
    // ./krull train run: the run is the one whose progress file moved last.
    const recent = [...listing.runs]
      .filter((r) => r.progress && !["done", "failed", "stopped"].includes(r.progress.phase))
      .sort((a, b) => (b.progress?.updated ?? "").localeCompare(a.progress?.updated ?? ""))[0];
    active = { name: recent?.name ?? null, container: (cli.Names?.[0] ?? "").replace(/^\//, ""), startedAt: new Date(cli.Created * 1000).toISOString(), via: "cli" };
  }
  const heretic = tools?.some((c) => ["heretic", "heretic-gpu", "halogen-quant"].includes(c.Labels?.["com.docker.compose.service"] ?? ""));
  const runs = listing.runs.map((r) => ({ ...r, state: runState(r, active?.name ?? null) }));

  const engineLabel = engine ? engine.state : cfg.backend ?? "not set up";
  const checks: TrainCheck[] = [
    {
      id: "gpu",
      ok: cfg.backend === "halogen",
      label: "This machine trains on its AMD Strix Halo GPU",
      detail: cfg.backend === "halogen"
        ? "The engine is Halogen, so the GPU (gfx1151) is here."
        : `The engine is ${cfg.backend ?? "not set up"}, not Halogen. Training needs the Strix Halo GPU and its shared memory.`,
    },
    {
      id: "image",
      ok: built,
      label: "The training image is built",
      detail: built
        ? `${TRAIN_IMAGE} is on this machine.`
        : `${TRAIN_IMAGE} isn't built yet. ./krull train prepare builds it (or ./krull train build); the ROCm base is a download of several GB.`,
    },
    {
      id: "engine",
      ok: engine?.state === "stopped",
      label: "Krull is unloaded",
      detail: engine?.state === "stopped"
        ? "The engine is off, so its memory is free for training."
        : engine?.state === "running"
          ? "The engine is on and holds about 40 GB of the shared memory training needs. Turn it off with the Engine switch in the top bar."
          : `The engine is ${engineLabel}.`,
    },
    {
      id: "examples",
      ok: listing.approved >= MIN_EXAMPLES,
      label: `At least ${MIN_EXAMPLES} approved examples`,
      detail: `${listing.approved} approved now. With fewer, a LoRA mostly memorises a handful of answers instead of learning the pattern, and can make the model worse at everything else. A run that already copied its examples resumes with its own copy.`,
    },
    {
      id: "preferences",
      ok: listing.preferences >= MIN_PREFERENCES,
      label: `At least ${MIN_PREFERENCES} approved preference pairs`,
      detail: `${listing.preferences} approved now. Each pair teaches only the difference between two answers, a thinner signal than a whole example, so it takes more of them: with fewer, the model tends to learn whatever happened to set the chosen answers apart (being longer, a phrase they share) instead of what made them better. A run that already copied its pairs resumes with its own copy.`,
    },
    {
      id: "disk",
      ok: free >= NEED_BYTES,
      label: "Enough free disk for checkpoints",
      detail: `About 5 GB for the adapter and its checkpoints; ${(free / 1024 ** 3).toFixed(0)} GB free. The merge later needs about 72 GB more.`,
    },
    {
      id: "busy",
      ok: tools !== null && !active && !heretic,
      label: "No other training or Heretic step is running",
      detail: tools === null
        ? "Krull couldn't ask Docker what's running."
        : active
          ? `A run is going (${active.container}).`
          : heretic
            ? "A ./krull heretic step is running on the GPU."
            : "Nothing else is using the GPU tools.",
    },
  ];
  return {
    checks,
    approved: listing.approved,
    minExamples: MIN_EXAMPLES,
    preferences: listing.preferences,
    minPreferences: MIN_PREFERENCES,
    image: { name: TRAIN_IMAGE, built },
    engine: { backend: cfg.backend, state: engineLabel },
    free,
    active,
    runs,
  };
}

/* ---------- Start, cancel, log ---------- */

export interface StartInput {
  name: string;
  method?: TrainMethod;
  epochs?: number;
  rank?: number;
  alpha?: number;
  lr?: number;
  maxLen?: number;
}

/** The trainer's options from the page's numbers, the same flags ./krull train run takes. */
function trainerArgs(i: StartInput): string[] {
  const out: string[] = i.method === "dpo" ? ["--method", "dpo"] : [];
  const add = (flag: string, v: number | undefined, min: number, max: number, int: boolean): void => {
    if (v === undefined) return;
    if (!Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) {
      throw new TrainError(400, `${flag} must be ${int ? "a whole number" : "a number"} from ${min} to ${max}`);
    }
    out.push(flag, String(v));
  };
  add("--epochs", i.epochs, 0.1, 20, false);
  add("--rank", i.rank, 1, 256, true);
  add("--alpha", i.alpha, 1, 512, true);
  add("--lr", i.lr, 1e-6, 1e-2, false);
  add("--max-len", i.maxLen, 128, 32768, true);
  return out;
}

/** The host path of the repo, from krull-home's own /workspace mount (crawler.ts hostRepo). */
async function hostRepo(): Promise<string> {
  const self = await docker.getContainer(SELF_CONTAINER).inspect();
  const mount = self.Mounts.find((m) => m.Destination === REPO && m.Type === "bind");
  if (!mount || !path.isAbsolute(mount.Source)) throw new TrainError(500, `cannot find the host path of ${REPO} on ${SELF_CONTAINER}`);
  return mount.Source;
}

/** Right before the create: each folder from the repo down is a real folder of the owner's, resolving to exactly that path. */
async function checkBindSource(who: Owner, rel: string): Promise<void> {
  let p = REPO;
  for (const part of rel.split("/")) {
    p = path.join(p, part);
    const st = await fs.lstat(p).catch(() => null);
    if (!st) throw new TrainError(409, `${path.relative(REPO, p)} doesn't exist; ./krull train prepare makes it`);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new TrainError(409, `${path.relative(REPO, p)} is a symlink or not a folder; refusing to mount it`);
    if (st.uid !== who.uid) throw new TrainError(409, `${path.relative(REPO, p)} is not owned by the repo owner; refusing to mount it`);
  }
  const real = await fs.realpath(p);
  if (real !== path.join(await fs.realpath(REPO), rel)) throw new TrainError(409, `${rel} resolves to ${real}; refusing to mount it`);
}

/** The host's video and render group ids: krull-halogen's own (numeric), else .env. */
async function gpuGroups(): Promise<string[]> {
  try {
    const info = await docker.getContainer("krull-halogen").inspect();
    const g = info.HostConfig.GroupAdd ?? [];
    if (g.length && g.every((x) => /^\d+$/.test(x))) return g;
  } catch {
    /* fall through to .env */
  }
  const env = await readEnvFile(path.join(REPO, ".env"));
  const v = getValue(env, "KRULL_VIDEO_GID") ?? "";
  const r = getValue(env, "KRULL_RENDER_GID") ?? "";
  if (/^\d+$/.test(v) && /^\d+$/.test(r)) return [...new Set([v, r])];
  throw new TrainError(409, "Krull doesn't know the host's video and render group ids. Set KRULL_VIDEO_GID and KRULL_RENDER_GID in .env (from: stat -c %g /dev/kfd /dev/dri/renderD128), or start the run with ./krull train run");
}

let starting = false;

/**
 * Start (or resume) run `name` on the GPU. Every check the panel shows is
 * made again here, then the run's copy of the training set and its settings
 * are written by the owner child, then the container is created and started.
 */
export async function startRun(input: StartInput): Promise<{ container: string; resumed: boolean }> {
  if (!NAME_RE.test(input.name)) throw new TrainError(400, "a run name is letters, digits, . _ - (up to 64), not starting with .");
  const method: TrainMethod = input.method ?? "sft";
  const args = trainerArgs(input);
  if (starting) throw new TrainError(409, "a run is already starting");
  starting = true;
  try {
    const st = await trainStatus();
    const run = st.runs.find((r) => r.name === input.name);
    if (!run?.base) throw new TrainError(409, `Run ${input.name} isn't prepared. On the host: ./krull train prepare --name ${input.name}`);
    if (!run.baseOk) throw new TrainError(409, `Run ${input.name}'s base (data/heretic/work/${run.base.base}) is missing or incomplete. Run ./krull train prepare --name ${input.name} again.`);
    if (!BASE_RE.test(run.base.base) || run.base.base.includes("..")) throw new TrainError(409, "the run's base.json names no usable base");
    if (run.model) throw new TrainError(409, `data/models/${input.name} already exists; a run's name becomes its model's, so pick another`);
    if (run.adapter && run.run?.status === "done") throw new TrainError(409, `Run ${input.name} is finished. Next: ./krull train merge --name ${input.name}`);
    const resumed = run.copied !== null;
    if (resumed && run.method && run.method !== method) {
      throw new TrainError(409, `Run ${input.name} started with ${run.method === "dpo" ? "preference pairs" : "examples"}; a run keeps its method. Pick that method to resume it, or another name for a new run.`);
    }
    const dataCheck = method === "dpo" ? "preferences" : "examples";
    for (const c of st.checks) {
      if (c.id === "examples" || c.id === "preferences") {
        if (c.id !== dataCheck || resumed) continue;
      }
      if (!c.ok) throw new TrainError(409, `${c.label}: not yet. ${c.detail}`);
    }
    const who = await owner();
    const groups = await gpuGroups();
    const copied = await worker<{ copied: boolean; args: string[] }>({ op: "copy", name: input.name, args, file: DATA_FILE[method] });
    // A resumed run keeps its first start's settings (command.json), as ./krull train run does.
    const finalArgs = copied.args.filter((a) => /^(--[a-z-]+|[0-9.eE+-]+|sft|dpo)$/.test(a));

    await docker.getContainer(RUN_CONTAINER).remove({ force: true }).catch(() => undefined);
    for (const rel of ["data/train/runs", "data/heretic/work"]) await checkBindSource(who, rel);
    const host = await hostRepo();
    const container = await docker.createContainer({
      name: RUN_CONTAINER,
      Image: TRAIN_IMAGE,
      Cmd: ["python", "-I", TRAINER, "train", "--run", `/runs/${input.name}`, "--base", `/bases/${run.base.base}`, ...finalArgs],
      User: `${who.uid}:${who.gid}`,
      WorkingDir: "/runs",
      Env: [
        "HOME=/tmp",
        "HF_HOME=/tmp/huggingface",
        "HF_HUB_DISABLE_TELEMETRY=1",
        "HF_HUB_OFFLINE=1",
        "HF_DATASETS_OFFLINE=1",
        "TRANSFORMERS_OFFLINE=1",
      ],
      Labels: { "krull.train": input.name },
      HostConfig: {
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges", "seccomp=unconfined"],
        NetworkMode: "none",
        Devices: [
          { PathOnHost: "/dev/kfd", PathInContainer: "/dev/kfd", CgroupPermissions: "rwm" },
          { PathOnHost: "/dev/dri", PathInContainer: "/dev/dri", CgroupPermissions: "rwm" },
        ],
        GroupAdd: groups,
        ShmSize: 16 * 1024 ** 3,
        Binds: [`${path.join(host, "data/train/runs")}:/runs`, `${path.join(host, "data/heretic/work")}:/bases:ro`],
        AutoRemove: false,
      },
    });
    await container.start();
    console.log(`[train] started ${RUN_CONTAINER} for ${input.name} as ${who.uid}:${who.gid}, args ${finalArgs.join(" ") || "(defaults)"}`);
    return { container: RUN_CONTAINER, resumed };
  } finally {
    starting = false;
  }
}

/** Cancel: SIGTERM, so the trainer writes "stopped"; the newest checkpoint stays for a resume. */
export async function cancelRun(): Promise<{ stopped: boolean }> {
  try {
    await docker.getContainer(RUN_CONTAINER).stop({ t: 30 });
    return { stopped: true };
  } catch (err) {
    const code = (err as { statusCode?: number }).statusCode;
    if (code === 304 || code === 404) return { stopped: false };
    throw err;
  }
}

/** The last lines the page's run container printed (kept until the next Start). */
export async function runLog(lines = 120): Promise<string> {
  try {
    const buf = (await docker.getContainer(RUN_CONTAINER).logs({ stdout: true, stderr: true, tail: lines })) as unknown as Buffer;
    // Strip the 8-byte stream headers of a non-TTY log.
    const out: string[] = [];
    let i = 0;
    while (i + 8 <= buf.length) {
      const size = buf.readUInt32BE(i + 4);
      out.push(buf.subarray(i + 8, i + 8 + size).toString("utf8"));
      i += 8 + size;
    }
    return out.join("").split(/\r?\n|\r/).filter((l) => l.trim()).slice(-lines).join("\n");
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return "";
    throw err;
  }
}
