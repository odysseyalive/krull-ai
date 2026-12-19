/**
 * The Autopoiesis page's Storage panel: every training-related folder on
 * disk, how big it is, why it is kept, whether it can be downloaded again,
 * and a delete the user confirms on the page.
 *
 *   data/models/<name>/                    one model each (the engine's, imported, made by ./krull heretic)
 *   data/heretic/work/src/<repo@rev>/      a downloaded BF16 source
 *   data/heretic/work/<name>-bf16/         an edited BF16 model, before halogen quant
 *   data/heretic/runs/<name>/              a Heretic run's checkpoints
 *   data/heretic/halogen-models/           the published Halogen pack halogen quant needs
 *   data/heretic/calibration/<name>/       the calibration text a quant read
 *   data/heretic/cache/                    datasets and models a Heretic config reads
 *   data/train/runs/<name>/                a LoRA run: its copy of the training set, checkpoints, adapter
 *   data/train/work/<name>-merged/         a LoRA merged into BF16, before halogen quant
 *   data/grow/training/                    the training set (listed, never deleted here)
 *   data/grow-papers/<id>/                 a research-shelf paper's PDF and text (growPapers.ts)
 *
 * The folders are tens of GB, so a listing with sizes is kept for a short
 * while; the page can ask for a fresh one.
 *
 * Root never touches these folders. The listing (lstat only, never following
 * a symlink) and the delete both run in a child process as the owner of the
 * repo mount (repoOwner.ts, the precedent of commit 4f361b6), which cannot
 * open the Docker socket. Root keeps only the Docker questions: is the
 * engine running on this model, is a ./krull heretic or ./krull train
 * container up.
 *
 * A delete names an item id, never a path. The id must be in a listing made
 * right then; the path comes from that listing. The active model, a model
 * the engine has loaded, and every data/heretic folder while a Heretic
 * container runs are refused. The child walks to the folder one part at a
 * time from data/, refuses a symlink anywhere on the way or as the folder
 * itself, checks the parent's realpath is the expected one, and removes the
 * folder with fs.rmSync, which unlinks a symlink inside it and never follows
 * one.
 */
import path from "node:path";
import { execFile } from "node:child_process";
import { readEngineConfig, isImported, HGN_DIR } from "./models.js";
import { freeBytes } from "./modelImport.js";
import { docker } from "./docker.js";
import { type Owner, OwnerError, dropTo, repoOwner } from "./repoOwner.js";
import { ARXIV_ID_RE, isPaperBusy } from "./growPapers.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";
const DATA = path.join(REPO, "data");

/* The pinned sources scripts/heretic.sh and scripts/lib/krull-backend.sh download. */
const HGN_REPO = "peonist-ai/halogen-qwen4-35b-a3b-ht4";
const GGUF_REPO = "unsloth/Qwen4-35B-A3B-GGUF";

/** A listing with sizes is reused for this long. */
const CACHE_MS = 120_000;
const SCAN_TIMEOUT_MS = 120_000;
const DELETE_TIMEOUT_MS = 10 * 60_000;

/** Compose services of the ./krull heretic tool (docker-compose.yml, profile heretic). */
const HERETIC_SERVICES = new Set(["heretic", "heretic-gpu", "halogen-quant"]);
/** Compose services of ./krull train (profile train); Krull Home's own run carries the label krull.train. */
const TRAIN_SERVICES = new Set(["train", "train-gpu"]);

export type StorageGroup = "models" | "heretic" | "training" | "papers";

export interface StorageItem {
  /** "model:<name>", "heretic-src:<dir>", "heretic-bf16:<name>", ...: the only thing a delete names. */
  id: string;
  group: StorageGroup;
  label: string;
  /** Repo-relative, for display only. */
  path: string;
  what: string;
  why: string;
  /** null when it could not be measured. */
  bytes: number | null;
  /** Bytes in files with another hard link: deleting this alone frees less. */
  shared: number;
  /** Some of it could not be read, so bytes is a lower bound. */
  partial?: boolean;
  again: { can: boolean; how: string };
  deletable: boolean;
  /** Why it cannot be deleted, when it cannot. */
  keep?: string;
}

export interface StorageListing {
  items: StorageItem[];
  /** Every item's bytes, each file counted once even when hard-linked. */
  total: number;
  free: number;
  measuredAt: string;
  /** Something the scan refused to look into (a symlinked folder, say). */
  warnings: string[];
}

export class StorageError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/* ---------- The child: list, measure and delete as the repo owner ---------- */

/**
 * Reads {op, data, ...} on stdin, writes one JSON object on stdout; exit 3
 * is a refusal. Only lstat, readdir and small regular-file reads (opened
 * O_NOFOLLOW): no symlink is ever followed.
 *
 * op "scan": the candidate folders under data/ and, with sizes, a walk of
 * each. A folder on the way that is a symlink or not a folder is skipped
 * with a warning; an item that is itself a symlink is listed as one.
 *
 * op "delete" {parent, name}: parent is a path relative to data/ (models,
 * heretic, heretic/work, ...), name one plain folder name in it.
 */
const WORKER = `
const fs = require("fs"), path = require("path");
const C = fs.constants;
class Refusal extends Error {}
const refuse = (m) => { throw new Refusal(m); };
const lst = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") return null; throw e; } };
const NAME = /^[A-Za-z0-9_@-][A-Za-z0-9._@-]{0,127}$/;

function main(op) {
  const dataReal = fs.realpathSync(op.data);
  const warnings = [];
  // The real folder data/<rel>, or null with a warning when any part is missing, a link or not a folder.
  const dirOf = (rel, warn) => {
    let p = dataReal;
    for (const part of rel.split("/")) {
      if (!part || part === "." || part === "..") refuse(rel + " is not a plain path");
      p = path.join(p, part);
      const st = lst(p);
      if (!st) return null;
      if (st.isSymbolicLink() || !st.isDirectory()) {
        const msg = "data/" + path.relative(dataReal, p) + " is a symlink or not a folder, so nothing in it is listed or deleted";
        if (warn) { if (!warnings.includes(msg)) warnings.push(msg); return null; }
        refuse(msg);
      }
    }
    if (fs.realpathSync(p) !== path.join(dataReal, rel)) refuse("data/" + rel + " resolves somewhere else");
    return p;
  };
  const readSmall = (p, max) => {
    let fd;
    try { fd = fs.openSync(p, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK); } catch (e) { return null; }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > max) return null;
      return fs.readFileSync(fd, "utf8");
    } finally { fs.closeSync(fd); }
  };
  const json = (p) => { try { return JSON.parse(readSmall(p, 4 << 20) || "null"); } catch (_) { return null; } };

  if (op.op === "delete") {
    if (!NAME.test(op.name)) refuse("not a plain folder name");
    const parent = dirOf(op.parent, false);
    if (!parent) refuse("data/" + op.parent + " is not there");
    const target = path.join(parent, op.name);
    const st = lst(target);
    if (!st) return { removed: false };
    if (st.isSymbolicLink()) refuse("data/" + op.parent + "/" + op.name + " is a symlink; Krull never follows or deletes one. Remove it by hand after checking where it points");
    if (!st.isDirectory()) refuse("data/" + op.parent + "/" + op.name + " is not a folder");
    // rmSync lstat()s every entry and unlinks a symlink without following it.
    fs.rmSync(target, { recursive: true, force: false, maxRetries: 2 });
    return { removed: true };
  }

  // op "scan"
  const items = [];
  const seen = new Set();
  const add = (kind, parentRel, name, extra) => {
    const parent = dirOf(parentRel, true);
    if (!parent) return;
    const p = path.join(parent, name);
    const st = lst(p);
    if (!st) return;
    const it = Object.assign({ kind, parent: parentRel, name, link: st.isSymbolicLink(), dir: st.isDirectory() }, extra || {});
    if (it.dir && !it.link && op.sizes) {
      // Iterative walk, lstat only. Each inode counts once per item, and once in the total.
      let bytes = 0, shared = 0, uniq = 0, n = 0;
      const mine = new Set();
      const stack = [p];
      while (stack.length) {
        const d = stack.pop();
        let names;
        try { names = fs.readdirSync(d); } catch (e) { it.partial = true; continue; }
        for (const e of names) {
          const q = path.join(d, e);
          let s;
          try { s = fs.lstatSync(q, { bigint: false }); } catch (_) { it.partial = true; continue; }
          if (++n > 2000000) { it.partial = true; stack.length = 0; break; }
          if (s.isDirectory()) { stack.push(q); continue; }
          if (!s.isFile()) continue;
          const key = s.dev + ":" + s.ino;
          if (mine.has(key)) continue;
          mine.add(key);
          bytes += s.size;
          if (s.nlink > 1) shared += s.size;
          if (!seen.has(key)) { seen.add(key); uniq += s.size; }
        }
      }
      it.bytes = bytes; it.shared = shared; it.uniq = uniq;
    }
    items.push(it);
  };
  const names = (rel) => {
    const d = dirOf(rel, true);
    if (!d) return [];
    return fs.readdirSync(d).filter((e) => !e.startsWith(".") && NAME.test(e)).sort();
  };

  for (const e of names("models")) {
    const st = lst(path.join(dataReal, "models", e));
    if (!st || (!st.isDirectory() && !st.isSymbolicLink())) continue;
    const m = st.isDirectory() && !st.isSymbolicLink() ? json(path.join(dataReal, "models", e, "krull-model.json")) : null;
    const h = m && m.heretic && typeof m.heretic === "object" ? m.heretic : null;
    // An imported model's README often names its Hugging Face repo in its own
    // download command ("hf download org/name ..."); that is where to get it again.
    // (No backslashes in this regex: the worker is a template string.)
    const readme = m ? readSmall(path.join(dataReal, "models", e, "README.md"), 256 << 10) : null;
    const dl = readme && /(?:^|[^A-Za-z0-9_-])(?:hf|huggingface-cli) download[ \t]+([A-Za-z0-9][A-Za-z0-9._-]*[/][A-Za-z0-9][A-Za-z0-9._-]*)/m.exec(readme);
    add("model", "models", e, { manifest: m ? {
      format: String(m.format || ""), engine: String(m.engine || ""), source: String(m.source || ""),
      heretic: h && h.source && typeof h.source === "object" ? { repo: String(h.source.repo || ""), revision: String(h.source.revision || ""), method: String(h.method || "") } : null,
      hfRepo: dl ? dl[1] : "",
    } : null });
  }
  for (const e of names("heretic/work/src")) add("heretic-src", "heretic/work/src", e);
  for (const e of names("heretic/work")) {
    if (!/-bf16$/.test(e)) continue;
    const p = json(path.join(dataReal, "heretic", "work", e, "krull-heretic.json"));
    const src = p && p.source && typeof p.source === "object" ? p.source : null;
    add("heretic-bf16", "heretic/work", e, { provenance: src ? { repo: String(src.repo || ""), revision: String(src.revision || ""), method: String(p.method || "") } : null });
  }
  for (const e of names("heretic/runs")) add("heretic-run", "heretic/runs", e);
  add("heretic-pack", "heretic", "halogen-models");
  for (const e of names("heretic/calibration")) add("heretic-calibration", "heretic/calibration", e);
  add("heretic-cache", "heretic", "cache");
  for (const e of names("train/runs")) add("train-run", "train/runs", e);
  for (const e of names("train/work")) if (/-merged$/.test(e)) add("train-merged", "train/work", e);
  add("training", "grow", "training");
  for (const e of names("grow-papers")) {
    const m = json(path.join(dataReal, "grow-papers", e, "paper.json"));
    add("paper", "grow-papers", e, { arxiv: m && typeof m.arxiv === "string" ? m.arxiv.slice(0, 40) : "" });
  }
  return { items, warnings };
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  let out;
  try { out = main(JSON.parse(input)); }
  catch (e) {
    process.stderr.write(String((e && e.message) || e));
    process.exitCode = e instanceof Refusal ? 3 : 1;
    return;
  }
  process.stdout.write(JSON.stringify(out));
});
`;

interface Found {
  kind:
    | "model" | "heretic-src" | "heretic-bf16" | "heretic-run" | "heretic-pack" | "heretic-calibration" | "heretic-cache"
    | "train-run" | "train-merged" | "training" | "paper";
  parent: string;
  name: string;
  link: boolean;
  dir: boolean;
  bytes?: number;
  shared?: number;
  uniq?: number;
  partial?: boolean;
  manifest?: {
    format: string;
    engine: string;
    source: string;
    heretic: { repo: string; revision: string; method: string } | null;
    /** The Hugging Face repo the model's README downloads it from, or "". */
    hfRepo?: string;
  } | null;
  provenance?: { repo: string; revision: string; method: string } | null;
  /** A shelf paper's arXiv id, from its paper.json. */
  arxiv?: string;
}

async function owner(): Promise<Owner> {
  try {
    return await repoOwner();
  } catch (err) {
    if (err instanceof OwnerError) throw new StorageError(503, `Nothing can run as the repo owner, so storage is not read: ${err.message}`);
    throw err;
  }
}

function runWorker(op: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
  return owner().then(
    (who) =>
      new Promise((resolve, reject) => {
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
                return resolve(JSON.parse(stdout) as Record<string, unknown>);
              } catch {
                return reject(new StorageError(500, "the storage helper answered with something unreadable"));
              }
            }
            const why = stderr.trim().slice(0, 500);
            if (e.code === 3) reject(new StorageError(409, why));
            else if (e.killed) reject(new StorageError(504, `the storage helper did not finish within ${timeoutMs / 1000} s`));
            else reject(new StorageError(500, why || `the storage helper failed (${String(e.code ?? "signal")})`));
          },
        );
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(JSON.stringify({ ...op, data: DATA }));
      }),
  );
}

/* ---------- What each folder is, and whether it comes back ---------- */

function itemId(f: Found): string {
  return f.kind === "heretic-pack" || f.kind === "heretic-cache" || f.kind === "training" ? f.kind : `${f.kind}:${f.name}`;
}

/** "Qwen__Qwen4-35B-A3B@c93e56b88723" (heretic.sh resolve_source) back to its repo and revision. */
function srcRepo(dir: string): { repo: string; rev: string } | null {
  const m = /^([A-Za-z0-9._-]+)__([A-Za-z0-9._-]+)@([0-9a-f]{6,40})$/.exec(dir);
  return m ? { repo: `${m[1]}/${m[2]}`, rev: m[3] } : null;
}

interface InUse {
  /** data/models folders the engine config names (.env). */
  configured: Set<string>;
  /** data/models folders a running engine container has loaded; null when Docker could not be asked. */
  loaded: Set<string> | null;
  /** A ./krull heretic container is up; null when Docker could not be asked. */
  hereticRunning: boolean | null;
  /** A training container (Krull Home's run, ./krull train) is up; null when Docker could not be asked. */
  trainRunning: boolean | null;
}

function describe(f: Found, use: InUse): StorageItem {
  const rel = `data/${f.parent}/${f.name}`;
  const base = {
    id: itemId(f),
    path: rel,
    bytes: f.dir && !f.link ? (f.bytes ?? null) : null,
    shared: f.shared ?? 0,
    ...(f.partial ? { partial: true } : {}),
  };
  let item: Omit<StorageItem, "id" | "path" | "bytes" | "shared" | "partial" | "deletable" | "keep">;
  switch (f.link ? "link" : f.kind) {
    case "link":
      item = {
        group: f.kind === "model" ? "models" : f.kind === "training" || f.kind.startsWith("train-") ? "training" : f.kind === "paper" ? "papers" : "heretic",
        label: f.name,
        what: "A symbolic link where a folder belongs. It points somewhere else, and Krull doesn't look inside it.",
        why: "Krull didn't make it. Someone put it here by hand, or a tool did.",
        again: { can: false, how: "Krull can't tell what it points to." },
      };
      break;
    case "model": {
      const m = f.manifest;
      const what = m
        ? `A ${m.format === "hgn" ? "Halogen (.hgn)" : m.format === "gguf" ? "GGUF" : m.format === "crucible" ? "Mistral 5 Nano (safetensors)" : m.format} model for ${m.engine === "halogen" ? "Halogen" : m.engine === "llamacpp" ? "llama.cpp" : m.engine === "crucible" ? "Crucible" : m.engine || "an engine"}${m.source === "heretic" ? ", made on this machine by ./krull heretic" : m.source === "train" ? ", trained on this machine by ./krull train (a LoRA merged in)" : ", imported on the Settings page"}.`
        : f.name === HGN_DIR
          ? "The published Halogen pack the engine runs on a Strix Halo GPU, from ./krull install-model."
          : "A model folder from ./krull install-model (the llama.cpp GGUF files), or one without a krull-model.json.";
      let again: StorageItem["again"];
      if (f.name === HGN_DIR) {
        again = { can: true, how: `Yes, from Hugging Face (${HGN_REPO}) with ./krull install-model, while that repository is still published.` };
      } else if (m?.source === "heretic") {
        again = m.heretic?.repo
          ? { can: false, how: `No. It was made here. It can be made again with ./krull heretic from ${m.heretic.repo}${m.heretic.revision ? `@${m.heretic.revision.slice(0, 12)}` : ""}, which takes hours and needs that download to still exist.` }
          : { can: false, how: "No. It was made here, and its recipe doesn't name a downloadable source." };
      } else if (m?.source === "train") {
        again = { can: false, how: `No. It was trained here. ./krull train can make it again from data/train/runs/${f.name} (its copy of the training set and its settings) and the same base, which takes hours.` };
      } else if (m?.hfRepo && /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(m.hfRepo)) {
        again = { can: true, how: `Yes, from Hugging Face (${m.hfRepo}, named in the model's README), while that repository is still published. Download it to a folder, then import it again on the Settings page.` };
      } else if (m) {
        again = { can: false, how: "No. It was imported from a folder, so Krull doesn't know where to download it. Keep a copy somewhere else if you may want it back." };
      } else {
        again = { can: true, how: `Probably, with ./krull install-model (the shipped model comes from ${GGUF_REPO} on Hugging Face), while that repository is still published.` };
      }
      item = {
        group: "models",
        label: f.name,
        what,
        why: "This is a version of Krull you can switch to. Keeping it means you can go back to it, and compare it with a new one, without downloading or rebuilding anything.",
        again,
      };
      break;
    }
    case "heretic-src": {
      const s = srcRepo(f.name);
      item = {
        group: "heretic",
        label: s ? `${s.repo} (BF16 source)` : `${f.name} (BF16 source)`,
        what: "The full-precision (BF16) weights ./krull heretic downloaded. Every edit, and later every LoRA run, starts from these.",
        why: "Downloads can disappear. A model repository can be taken down or made private, and then nothing could be rebuilt. A copy here means Krull can make a new version without the internet.",
        again: s
          ? { can: true, how: `Yes, from Hugging Face (${s.repo} at ${s.rev}), while that repository is still published. It's about 72 GB.` }
          : { can: false, how: "Not by Krull. It was put here by hand." },
      };
      break;
    }
    case "heretic-bf16": {
      const p = f.provenance;
      item = {
        group: "heretic",
        label: `${f.name.replace(/-bf16$/, "")} (edited BF16)`,
        what: `A model ./krull heretic ${p?.method === "run" ? "ran Heretic on" : "edited"}, still at full precision, waiting for halogen quant to turn it into a .hgn model.`,
        why: "It's the step before the finished model. Keeping it means a new quant (different calibration text, say) doesn't have to redo the edit.",
        again: {
          can: false,
          how: p?.repo
            ? `No, but ./krull heretic can make it again from ${p.repo}, if the BF16 source is still here or still downloadable.`
            : "No, but ./krull heretic can make it again from its source.",
        },
      };
      break;
    }
    case "heretic-run":
      item = {
        group: "heretic",
        label: `${f.name} (Heretic checkpoints)`,
        what: "A full Heretic run's progress, saved as it goes.",
        why: "Running the same command again picks up where it stopped instead of starting over, which saves hours.",
        again: { can: false, how: "No. Deleting it means a stopped run starts from the beginning." },
      };
      break;
    case "heretic-pack":
      item = {
        group: "heretic",
        label: "Published Halogen pack (for halogen quant)",
        what: "The published Qwen4 Halogen files that halogen quant needs beside every new .hgn it makes.",
        why: "Without it, turning an edited or trained model into something Halogen can run means downloading about 41 GB first.",
        again: { can: true, how: `Yes, from Hugging Face (${HGN_REPO}), while that repository is still published.` },
      };
      break;
    case "heretic-calibration":
      item = {
        group: "heretic",
        label: `${f.name} (calibration text)`,
        what: "Copies of the text halogen quant read to decide how to round the weights for this model.",
        why: "It's the record of what the quant was tuned on, and lets the same quant run again.",
        again: { can: false, how: "No, but these are copies. The originals are wherever you got them." },
      };
      break;
    case "heretic-cache":
      item = {
        group: "heretic",
        label: "Heretic downloads cache",
        what: "Datasets and helper models a Heretic config reads (prompt sets, classifiers, benchmark tasks), fetched before the GPU step, which has no network.",
        why: "The GPU step can only use what's already here. Those datasets can disappear from the internet too.",
        again: { can: true, how: "Mostly, with ./krull heretic fetch, while those datasets are still published." },
      };
      break;
    case "train-run":
      item = {
        group: "training",
        label: `${f.name} (LoRA run)`,
        what: "A training run: its own copy of the approved examples, its settings, checkpoints, the finished adapter, and its progress file.",
        why: "The copy and settings make the run repeatable. The checkpoints let a stopped run resume instead of starting over, and the adapter is what the merge folds into the model.",
        again: { can: false, how: "No. Deleting it loses the checkpoints and the adapter; a new run would start from the beginning." },
      };
      break;
    case "train-merged":
      item = {
        group: "training",
        label: `${f.name.replace(/-merged$/, "")} (merged BF16)`,
        what: "A LoRA folded into the full-precision (BF16) weights by ./krull train merge, waiting for halogen quant to make a .hgn version of it.",
        why: "It's the step before the finished model. Keeping it means a new quant doesn't have to merge again.",
        again: { can: false, how: "No, but ./krull train merge makes it again from the run's adapter and the base, in about an hour." },
      };
      break;
    case "training":
      item = {
        group: "training",
        label: "Training set",
        what: "The examples Krull would learn from: questions and answers drawn from your theories and proofs.",
        why: "It's the skill half of what Krull learns. It lives in your Grow documents, so its whole history comes with every copy you save.",
        again: { can: false, how: "Not from the internet, but every version is in the Grow history and in your saved copies." },
      };
      break;
    case "paper": {
      const id = ARXIV_ID_RE.test(f.arxiv ?? "") ? f.arxiv : "";
      item = {
        group: "papers",
        label: id ? `arXiv ${id} (research shelf)` : `${f.name} (research shelf)`,
        what: "A paper Krull saved to the research shelf: the PDF from arXiv and the text taken from it, page by page.",
        why: "The text is what Krull searches and cites offline. Its record (title, why it was saved) is in your Grow documents, so deleting this keeps the paper on the shelf, without its text.",
        again: id
          ? { can: true, how: `Yes, from arXiv (${id}), with Download again on the research shelf, while arXiv still has it.` }
          : { can: false, how: "Krull can't tell which arXiv paper this was." },
      };
      break;
    }
  }

  let keep: string | undefined;
  if (f.link) keep = "This is a symbolic link. Krull never follows or deletes one. Remove it by hand after checking where it points.";
  else if (!f.dir) keep = "This isn't a folder, so it isn't deleted from here.";
  else if (f.kind === "training") keep = "Manage the training set in its own panel. It's part of your Grow documents.";
  else if (f.kind === "paper") {
    if (isPaperBusy(f.name)) keep = "This paper is being downloaded or turned into text right now. Try again when it's done.";
  }
  else if (f.kind === "model" && use.configured.has(f.name)) keep = "This is the version Krull is set to run. Switch to another version first.";
  else if (f.kind === "model" && use.loaded === null) keep = "Krull couldn't ask Docker whether the engine has it loaded, so it isn't deleted.";
  else if (f.kind === "model" && use.loaded?.has(f.name)) keep = "The engine has this version loaded right now.";
  else if (f.kind.startsWith("train-") && use.trainRunning === null) keep = "Krull couldn't ask Docker whether a training run is going, so nothing here is deleted.";
  else if (f.kind.startsWith("train-") && use.trainRunning) keep = "A training run is going and may be using this. Try again when it's done.";
  else if (f.kind.startsWith("train-")) keep = undefined;
  else if (f.kind !== "model" && use.hereticRunning === null) keep = "Krull couldn't ask Docker whether ./krull heretic is running, so nothing here is deleted.";
  else if (f.kind !== "model" && use.hereticRunning) keep = "A ./krull heretic step is running and may be using this. Try again when it's done.";
  return { ...base, ...item, deletable: !keep, ...(keep ? { keep } : {}) };
}

/* ---------- In use: the engine config, the engine containers, Heretic ---------- */

async function configuredModels(): Promise<Set<string>> {
  const cfg = await readEngineConfig();
  const out = new Set<string>();
  if (cfg.activeModel) out.add(cfg.activeModel);
  if (cfg.modelFile) out.add(cfg.modelFile.split("/")[0]);
  if (cfg.backend === "llamacpp" && !isImported(cfg)) out.add(cfg.model);
  if (cfg.backend === "halogen" && !isImported(cfg)) out.add(HGN_DIR);
  return out;
}

/** The data/models folders each running engine container has loaded, from its mounts, env and command. */
async function loadedModels(): Promise<Set<string> | null> {
  const out = new Set<string>();
  const top = (p: string): string | null => {
    const m = /^\/models\/([^/]+)/.exec(p);
    return m ? m[1] : null;
  };
  try {
    for (const name of ["krull-llm", "krull-llm-vulkan", "krull-halogen", "krull-crucible"]) {
      let info;
      try {
        info = await docker.getContainer(name).inspect();
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 404) continue;
        throw err;
      }
      if (!info.State.Running && !info.State.Restarting) continue;
      for (const m of info.Mounts ?? []) {
        const t = typeof m.Destination === "string" ? top(m.Destination) : null;
        if (t) out.add(t);
      }
      for (const e of info.Config.Env ?? []) {
        const v = e.slice(e.indexOf("=") + 1);
        const t = top(v);
        if (t) out.add(t);
      }
      for (const a of info.Config.Cmd ?? []) {
        const t = top(a);
        if (t) out.add(t);
      }
    }
    return out;
  } catch {
    return null;
  }
}

async function hereticRunning(): Promise<boolean | null> {
  try {
    const list = await docker.listContainers();
    return list.some((c) => HERETIC_SERVICES.has(c.Labels?.["com.docker.compose.service"] ?? ""));
  } catch {
    return null;
  }
}

async function trainRunning(): Promise<boolean | null> {
  try {
    const list = await docker.listContainers();
    return list.some((c) => c.Labels?.["krull.train"] !== undefined || TRAIN_SERVICES.has(c.Labels?.["com.docker.compose.service"] ?? ""));
  } catch {
    return null;
  }
}

async function inUse(): Promise<InUse> {
  const [configured, loaded, heretic, train] = await Promise.all([configuredModels(), loadedModels(), hereticRunning(), trainRunning()]);
  return { configured, loaded, hereticRunning: heretic, trainRunning: train };
}

/* ---------- The listing, kept briefly ---------- */

interface Scan {
  at: number;
  found: Found[];
  total: number;
  measuredAt: string;
  warnings: string[];
}

let cache: Scan | null = null;
let scanning: Promise<Scan> | null = null;

async function scan(): Promise<Scan> {
  const raw = await runWorker({ op: "scan", sizes: true }, SCAN_TIMEOUT_MS);
  const found = (raw.items ?? []) as Found[];
  return {
    at: Date.now(),
    found,
    total: found.reduce((a, f) => a + (f.uniq ?? 0), 0),
    measuredAt: new Date().toISOString(),
    warnings: (raw.warnings ?? []) as string[],
  };
}

/**
 * The listing with sizes. The walk is reused for a short while (or made
 * again when `fresh`); the in-use checks and free space are read every time,
 * so a cached size never makes a folder look free to delete when it is not.
 */
export async function readStorage(fresh = false): Promise<StorageListing> {
  if (fresh || !cache || Date.now() - cache.at >= CACHE_MS) {
    scanning ??= scan()
      .then((s) => (cache = s))
      .finally(() => {
        scanning = null;
      });
    await scanning;
  }
  const s = cache as Scan;
  const [use, free] = await Promise.all([inUse(), freeBytes()]);
  return {
    items: s.found.map((f) => describe(f, use)),
    total: s.total,
    free,
    measuredAt: s.measuredAt,
    warnings: s.warnings,
  };
}

/** Ids as the listing makes them; anything else is refused before any listing runs. */
export const STORAGE_ID_RE =
  /^(?:(?:model|heretic-src|heretic-bf16|heretic-run|heretic-calibration|train-run|train-merged|paper):[A-Za-z0-9_@-][A-Za-z0-9._@-]{0,127}|heretic-pack|heretic-cache|training)$/;

let deleting: Promise<unknown> = Promise.resolve();

/**
 * Delete one listed folder by its id. A fresh listing (no sizes) is made
 * first and the id must be in it; the folder's place comes from there, and
 * the in-use checks run again right before the child removes it. One
 * delete at a time.
 */
export function deleteStorageItem(id: string): Promise<{ removed: boolean; path: string }> {
  const run = deleting.then(async () => {
    if (!STORAGE_ID_RE.test(id)) throw new StorageError(400, "not a storage item id");
    const [raw, use] = await Promise.all([runWorker({ op: "scan", sizes: false }, SCAN_TIMEOUT_MS), inUse()]);
    const f = ((raw.items ?? []) as Found[]).find((x) => itemId(x) === id);
    if (!f) throw new StorageError(404, "That folder isn't there any more. Measure again to see what's on disk now.");
    const item = describe(f, use);
    if (!item.deletable) throw new StorageError(409, item.keep ?? "This can't be deleted from here.");
    const r = await runWorker({ op: "delete", parent: f.parent, name: f.name }, DELETE_TIMEOUT_MS);
    return { removed: r.removed === true, path: item.path };
  });
  deleting = run.catch(() => undefined);
  return run.finally(() => {
    cache = null;
  });
}
