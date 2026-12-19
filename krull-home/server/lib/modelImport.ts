/**
 * Import a model from a folder the user picks on the Settings page, into
 * data/models/<name>/ with a krull-model.json beside it (the contract
 * scripts/detect-backend.sh reads when .env names it in KRULL_ACTIVE_MODEL).
 *
 * Accepted (see ACCEPTED_FORMATS, which the page shows as a table):
 *   GGUF            one *.gguf, or a complete split set *-0000k-of-0000N.gguf,
 *                   plus optional mmproj*.gguf and one optional draft model
 *                   (DRAFT_NAME): llama.cpp, any machine, on the GPU
 *                   (krull-llm-vulkan) when it fits, else the CPU (krull-llm).
 *   Halogen HGN     one main *.hgn (not -ngram/-drafter*\/-vision) plus
 *                   tokenizer/; optional n-gram, drafter and vision files;
 *                   sha256.txt verified when present: halogen-flash-server
 *                   (krull-halogen), AMD Strix Halo (gfx1151) only.
 *   Mistral 5 Nano  the model's safetensors download: every part of
 *                   consolidated-*.safetensors with its index, params.json and
 *                   tekken.json, plus the optional uncensored add-on
 *                   (CRUCIBLE_ABLATE): Crucible (krull-crucible), AMD Strix
 *                   Halo with enough memory only.
 * Everything else is refused with a plain reason. Junk (hidden folders such
 * as .cache/ and .git, images, files no engine reads) is listed as skipped
 * and never uploaded. README/LICENSE and small text metadata (*.json, *.txt,
 * *.md, *.jinja, *.yaml) are kept.
 *
 * Root never touches data/models: every mkdir, write, hash, rename and
 * delete there runs in a node child as the repo owner (repoOwner.ts), the
 * same drop the Grow page uses, with each path component checked by lstat
 * and files opened O_NOFOLLOW. When krull-home is not root (a dev server)
 * the same child runs as the current user, so the path is the same.
 *
 * Upload: the page sends the file list (paths relative to the chosen folder
 * plus byte sizes). The server classifies it and opens
 * data/models/.import-<id>/ with the manifest saved inside, so a restart can
 * resume or clean up. Each file arrives as slices: PUT ...?path=&offset=,
 * appended only when offset equals the bytes already on disk (otherwise 409
 * with the real size), capped at the declared size. Finish checks sizes,
 * GGUF magic, that the main GGUF is not a draft model, and sha256.txt, writes
 * krull-model.json and renames the folder into place in one step.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { type Owner, dropTo, repoOwner, OwnerError } from "./repoOwner.js";
import { DEFAULT_MODEL, HGN_DIR, readEngineConfig } from "./models.js";
import { readEnvFile, getValue } from "./envFile.js";
import { type EngineContainer, getContainerState, recreateEngine, stopEngine } from "./docker.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";
const DATA_DIR = path.join(REPO, "data");
export const MODELS_DIR = path.join(DATA_DIR, "models");
const SYSFS_ROOT = process.env.KRULL_SYSFS_ROOT ?? "/sys";

export type ModelFormat = "gguf" | "hgn" | "crucible";
export type ModelEngine = "llamacpp" | "halogen" | "crucible";

export const ACCEPTED_FORMATS = [
  {
    format: "GGUF",
    recognisedBy:
      "One .gguf file, or every part of a split model (name-00001-of-00003.gguf and so on). An mmproj .gguf vision file may sit beside it, and one smaller draft model whose name says so (draft, dflash, eagle3 and the like).",
    engine: "llama.cpp",
    runsOn: "Any machine: on the GPU (AMD, NVIDIA or Intel) when it fits its memory, otherwise on the CPU.",
  },
  {
    format: "Halogen pack (.hgn)",
    recognisedBy:
      "One main .hgn file plus a tokenizer folder. The n-gram, drafter and vision .hgn files are optional. A sha256.txt is checked when present.",
    engine: "Halogen",
    runsOn: "AMD Strix Halo GPU only, such as the ROG Z13.",
  },
  {
    format: "Mistral 5 Nano (safetensors)",
    recognisedBy:
      "The folder of NemoChonk-Nano-95B-A7B-Preview as downloaded: the consolidated .safetensors parts with their index, params.json and tekken.json. With ablation/abliteration_edit.safetensors inside, the uncensored version can be chosen too.",
    engine: "Crucible",
    runsOn: "AMD Strix Halo GPU only, with 80 GiB or more of memory.",
  },
];

export const REFUSED_FORMATS =
  "Not accepted: other Hugging Face safetensors folders, Ollama model folders, and Strata packs (Strata installs its own).";

/** Folder and file names: plain, no leading dot (staging is .import-*), as detect-backend.sh requires. */
const NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;
/** krull-model.json `main` ends up in the bash-sourced .env: one plain segment here. */
const MAIN_RE = /^[A-Za-z0-9._-]+$/;
const ID_RE = /^[a-f0-9]{32}$/;
const MAX_FILES = 5000;
const MAX_PATH = 512;
const MAX_BYTES = 2 ** 50;
const DISK_HEADROOM = 2 * 1024 ** 3;

export class ImportError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface ManifestFile {
  path: string;
  bytes: number;
}

export interface Classified {
  format: ModelFormat;
  engine: ModelEngine;
  main: string;
  /** GGUF only: the draft model beside it (speculative decoding), never the main file. */
  draft?: string;
  /** Mistral 5 Nano only: the add-on file its uncensored version needs. */
  ablate?: string;
  files: ManifestFile[];
  skipped: Array<{ path: string; reason: string }>;
  totalBytes: number;
}

/* ---------- Classification ---------- */

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|ico|tiff?)$/i;
const META_EXT = /\.(json|txt|md|jinja|ya?ml)$/i;
const DOC_NAME = /^(readme|license|licence|notice|copying)(\.[A-Za-z0-9]+)?$/i;
const SPLIT_RE = /^(.+)-(\d{5})-of-(\d{5})\.gguf$/i;
/**
 * A draft model's file name: one of these words on its own, or a leading
 * mtp-, as llama.cpp names that sidecar ("mtp" inside a name is a full model
 * with MTP layers). A draft runs only beside the model it was made for.
 */
const DRAFT_NAME = /(^|[-_.\s])(draft(er)?|dflash\d?|eagle3|dspark|lilicorr|speculator)([-_.\s]|$)|^mtp[-_.]/i;
const HGN_SIDE = /(-ngram|-drafter[^/]*|-vision)\.hgn$/i;
/** Mistral 5 Nano as Mistral publishes it; the index is the manifest's main file. */
const CRUCIBLE_INDEX = "consolidated.safetensors.index.json";
const CRUCIBLE_PART = /^consolidated-(\d{5})-of-(\d{5})\.safetensors$/;
const CRUCIBLE_ABLATE = "ablation/abliteration_edit.safetensors";

function checkPath(p: unknown): string {
  if (typeof p !== "string" || p.length === 0 || p.length > MAX_PATH) {
    throw new ImportError(400, "Every file needs a path of 1 to 512 characters.");
  }
  const parts = p.split("/");
  for (const seg of parts) {
    if (seg === "" || seg === "." || seg === ".." || /[\\\x00-\x1f\x7f]/.test(seg)) {
      throw new ImportError(400, `"${p.slice(0, 120)}" is not a plain path inside the chosen folder.`);
    }
  }
  return p;
}

export function checkName(name: unknown): string {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    throw new ImportError(
      400,
      "The name may use letters, digits, dot, dash and underscore (up to 64), and may not start with a dot.",
    );
  }
  // The shipped models' folders: ./krull install-model downloads into them.
  if (name === DEFAULT_MODEL || name === HGN_DIR) {
    throw new ImportError(409, `"${name}" is the folder of the model Krull ships; choose another name.`);
  }
  return name;
}

/** Folder name to a default model name: unsafe characters become dashes. */
export function defaultName(folder: string): string {
  const n = folder.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 64);
  return n || "imported-model";
}

export function classify(input: unknown): Classified {
  if (!Array.isArray(input) || input.length === 0) {
    throw new ImportError(400, "The chosen folder has no files.");
  }
  if (input.length > MAX_FILES) {
    throw new ImportError(422, `The folder has ${input.length} files; a model folder has far fewer. Choose the model's own folder.`, { code: "refused" });
  }
  const seen = new Set<string>();
  const all: ManifestFile[] = input.map((f: { path?: unknown; bytes?: unknown }) => {
    const p = checkPath(f?.path);
    const bytes = f?.bytes;
    if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0 || bytes > MAX_BYTES) {
      throw new ImportError(400, `"${p}" needs a byte size.`);
    }
    if (seen.has(p)) throw new ImportError(400, `"${p}" is listed twice.`);
    seen.add(p);
    return { path: p, bytes };
  });

  const refuse = (reason: string): never => {
    throw new ImportError(422, reason, { code: "refused" });
  };
  const has = (re: RegExp) => all.some((f) => re.test(f.path));
  const safetensors = has(/\.safetensors$/i) || has(/(^|\/)pytorch_model[^/]*\.bin$/i);
  const ollama = has(/(^|\/)blobs\/sha256[-:][0-9a-f]+$/i) || has(/(^|\/)manifests\/registry\.ollama\.ai\//i);

  const crucible = [CRUCIBLE_INDEX, "params.json", "tekken.json"].every((p) => seen.has(p));

  const files: ManifestFile[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  for (const f of all) {
    const parts = f.path.split("/");
    const base = parts[parts.length - 1];
    if (parts.some((s) => s.startsWith("."))) skipped.push({ path: f.path, reason: "hidden (cache or git data)" });
    else if (IMAGE_EXT.test(base)) skipped.push({ path: f.path, reason: "image" });
    else if (/\.(gguf|hgn)$/i.test(base) || parts[0] === "tokenizer" || (crucible && (CRUCIBLE_PART.test(f.path) || f.path === CRUCIBLE_ABLATE)) || DOC_NAME.test(base) || META_EXT.test(base)) files.push(f);
    else skipped.push({ path: f.path, reason: "not used by the engine" });
  }

  const top = (re: RegExp) => files.filter((f) => !f.path.includes("/") && re.test(f.path));
  const nested = files.filter((f) => f.path.includes("/") && /\.(gguf|hgn)$/i.test(f.path));
  const ggufs = top(/\.gguf$/i);
  const hgns = top(/\.hgn$/i);

  if (ggufs.length && hgns.length) refuse("This folder holds both GGUF and Halogen files. Choose a folder with one model.");
  if (crucible && (ggufs.length || hgns.length)) refuse("This folder holds Mistral 5 Nano and another model. Choose a folder with one model.");
  if (!ggufs.length && !hgns.length && !crucible) {
    if (nested.length) {
      refuse(`The model files sit in a subfolder (${nested[0].path}). Choose that subfolder instead.`);
    }
    if (ollama) refuse("This is an Ollama model folder. Krull no longer uses Ollama; import the model as a GGUF file instead.");
    if (safetensors) {
      refuse("This is a Hugging Face safetensors folder. Krull's engines load GGUF or Halogen .hgn files; download a GGUF build of the model instead.");
    }
    refuse(`No GGUF or Halogen .hgn model was found in this folder. ${REFUSED_FORMATS}`);
  }

  let format: ModelFormat;
  let main: string;
  let draft: string | undefined;
  let ablate: string | undefined;
  if (crucible) {
    format = "crucible";
    main = CRUCIBLE_INDEX;
    const parts = files.map((f) => CRUCIBLE_PART.exec(f.path)).filter((m) => m !== null);
    const total = parseInt(parts[0]?.[2] ?? "0", 10);
    const have = new Set(parts.filter((m) => parseInt(m[2], 10) === total).map((m) => parseInt(m[1], 10)));
    const missing = Array.from({ length: Math.min(total, MAX_FILES) }, (_, k) => k + 1).filter((k) => !have.has(k));
    if (!total || missing.length || parts.length !== total) {
      refuse(`The model is incomplete: it has ${parts.length} of ${total || "its"} consolidated .safetensors parts${missing.length ? ` (missing ${missing.slice(0, 20).join(", ")})` : ""}. Finish the download first.`);
    }
    if (files.some((f) => f.path === CRUCIBLE_ABLATE)) ablate = CRUCIBLE_ABLATE;
  } else if (ggufs.length) {
    format = "gguf";
    const weights = ggufs.filter((f) => !/^mmproj/i.test(f.path));
    if (!weights.length) refuse("This folder only has an mmproj vision file, not the model itself.");
    const drafts = weights.filter((f) => DRAFT_NAME.test(f.path));
    const models = weights.filter((f) => !DRAFT_NAME.test(f.path));
    if (!models.length) {
      refuse(`This folder only has a draft model (${drafts[0].path}), not the model it speeds up. Choose a folder with both.`);
    }
    if (drafts.length > 1) {
      refuse(`This folder holds ${drafts.length} draft model files (${drafts.map((f) => f.path).join(", ")}). Krull uses one, in a single file.`);
    }
    draft = drafts[0]?.path;
    if (draft && drafts[0].bytes >= models.reduce((a, f) => a + f.bytes, 0)) {
      refuse(`"${draft}" is named as a draft model but is not smaller than the model beside it. Rename the files so only the draft says so.`);
    }
    if (draft && !MAIN_RE.test(draft)) {
      refuse(`The draft model's file name "${draft}" has characters Krull cannot use. Rename it to letters, digits, dot, dash and underscore.`);
    }
    const splits = models.map((f) => SPLIT_RE.exec(f.path));
    if (models.length === 1 && !splits[0]) {
      main = models[0].path;
    } else if (splits.every((m) => m)) {
      const ms = splits as RegExpExecArray[];
      const prefix = ms[0][1];
      const total = parseInt(ms[0][3], 10);
      if (ms.some((m) => m[1] !== prefix || parseInt(m[3], 10) !== total)) {
        refuse("This folder holds parts of more than one split GGUF model. Choose a folder with one model.");
      }
      const have = new Set(ms.map((m) => parseInt(m[2], 10)));
      const missing: string[] = [];
      for (let k = 1; k <= total; k++) if (!have.has(k)) missing.push(String(k).padStart(5, "0"));
      if (missing.length || have.size !== total) {
        refuse(`The split GGUF model is incomplete: it has ${have.size} of ${total} parts (missing ${missing.join(", ") || "none"}).`);
      }
      main = models.find((f) => SPLIT_RE.exec(f.path)![2] === "00001")!.path;
    } else {
      refuse(`This folder holds ${models.length} separate GGUF files. Krull imports one model per folder; a draft model beside it needs "draft" in its name.`);
    }
  } else {
    format = "hgn";
    const mains = hgns.filter((f) => !HGN_SIDE.test(f.path));
    if (mains.length !== 1) {
      refuse(
        mains.length
          ? `This folder holds ${mains.length} main .hgn files (${mains.map((f) => f.path).join(", ")}). A Halogen pack has one.`
          : "This folder has Halogen n-gram, drafter or vision files but no main .hgn checkpoint.",
      );
    }
    main = mains[0].path;
    if (!files.some((f) => f.path.startsWith("tokenizer/"))) {
      refuse("A Halogen pack needs its tokenizer folder beside the .hgn files, and this folder has none.");
    }
  }
  if (!MAIN_RE.test(main!) || main! === "." || main! === "..") {
    refuse(`The model file name "${main!}" has characters Krull cannot use. Rename it to letters, digits, dot, dash and underscore.`);
  }
  return {
    format: format!,
    engine: ({ gguf: "llamacpp", hgn: "halogen", crucible: "crucible" } as const)[format!],
    main: main!,
    ...(draft ? { draft } : {}),
    ...(ablate ? { ablate } : {}),
    files,
    skipped,
    totalBytes: files.reduce((a, f) => a + f.bytes, 0),
  };
}

/* ---------- The owner child ---------- */

/**
 * One node script, run as the repo owner, for every file operation under
 * data/models (and the in-place .env write). argv[1] is the JSON op.
 * Exit codes: 0 ok (last stdout line is the JSON result), 3 refused (stderr
 * says why), 4 offset conflict, 5 over the declared size, 6 name taken,
 * 7 checksum or format check failed.
 */
const WORKER = `
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const C = fs.constants;
// Owner rw, group r, other nothing (files 0640, folders 0750), whatever umask the server had.
process.umask(0o027);
const op = JSON.parse(process.argv[1]);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const fail = (code, msg) => { process.stderr.write(String(msg)); process.exit(code); };
const lst = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
const realDir = (p, what) => { const s = lst(p); if (!s || !s.isDirectory() || s.isSymbolicLink()) fail(3, what + " is not a plain folder"); };
const ensureDir = (p) => { const s = lst(p); if (!s) { fs.mkdirSync(p, 0o750); return; } if (!s.isDirectory() || s.isSymbolicLink()) fail(3, path.basename(p) + " is not a plain folder"); };
const chain = (base, segs) => { let p = base; for (const s of segs) { p = path.join(p, s); ensureDir(p); } return p; };
const staging = () => { if (!/^[a-f0-9]{32}$/.test(op.id)) fail(3, "bad import id"); return path.join(op.models, ".import-" + op.id); };
const readSmall = (p, max) => { const s = lst(p); if (!s || !s.isFile() || s.size > max) return null; return fs.readFileSync(p, "utf8"); };
const sizeOf = (p) => { const s = lst(p); return s && s.isFile() ? s.size : 0; };
const writeNew = (p, text) => { const fd = fs.openSync(p, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o640); fs.writeSync(fd, text); fs.closeSync(fd); };

function scan() {
  const res = { staging: [], names: [] };
  if (!lst(op.models)) return res;
  realDir(op.models, "data/models");
  for (const e of fs.readdirSync(op.models)) {
    const m = /^\\.import-([a-f0-9]{32})$/.exec(e);
    if (m) {
      const dir = path.join(op.models, e);
      const s = lst(dir);
      if (!s || !s.isDirectory()) continue;
      let meta = null;
      try { meta = JSON.parse(readSmall(path.join(dir, ".krull-import.json"), 4 << 20) || "null"); } catch (_) {}
      const bytes = {};
      if (meta && Array.isArray(meta.files)) for (const f of meta.files) bytes[f.path] = sizeOf(path.join(dir, f.path));
      res.staging.push({ id: m[1], meta, bytes });
    } else if (!e.startsWith(".")) res.names.push(e);
  }
  return res;
}

function list() {
  const models = [];
  if (!lst(op.models)) return { models };
  realDir(op.models, "data/models");
  for (const e of fs.readdirSync(op.models)) {
    if (e.startsWith(".")) continue;
    const dir = path.join(op.models, e);
    const s = lst(dir);
    if (!s || !s.isDirectory()) continue;
    let manifest = null;
    try { manifest = JSON.parse(readSmall(path.join(dir, "krull-model.json"), 4 << 20) || "null"); } catch (_) {}
    if (manifest) models.push({ name: e, manifest });
  }
  return { models };
}

function prepare() {
  realDir(op.data, "data");
  ensureDir(op.models);
  const st = staging();
  fs.mkdirSync(st, 0o750);
  writeNew(path.join(st, ".krull-import.json"), JSON.stringify(op.meta));
  return { ok: true };
}

function write() {
  realDir(op.models, "data/models");
  const st = staging();
  realDir(st, "the import folder");
  const segs = op.rel.split("/");
  chain(st, segs.slice(0, -1));
  const fp = path.join(st, op.rel);
  let fd;
  try { fd = fs.openSync(fp, C.O_WRONLY | C.O_CREAT | C.O_NOFOLLOW, 0o640); }
  catch (e) { fail(3, "cannot open " + op.rel + ": " + e.code); }
  const s = fs.fstatSync(fd);
  if (!s.isFile()) fail(3, op.rel + " is not a plain file");
  if (s.size !== op.offset) { out({ bytes: s.size }); process.exit(4); }
  let pos = op.offset;
  process.stdin.on("data", (chunk) => {
    if (pos + chunk.length > op.max) { fs.closeSync(fd); out({ bytes: pos }); process.exit(5); }
    let off = 0;
    while (off < chunk.length) off += fs.writeSync(fd, chunk, off, chunk.length - off, pos + off);
    pos += chunk.length;
  });
  process.stdin.on("end", () => { fs.closeSync(fd); out({ bytes: pos }); process.exit(0); });
  return undefined;
}

// general.architecture, which GGUF writers put first; null when it is not near the start.
function ggufArch(p) {
  const fd = fs.openSync(p, C.O_RDONLY | C.O_NOFOLLOW);
  const b = Buffer.alloc(65536);
  const n = fs.readSync(fd, b, 0, b.length, 0);
  fs.closeSync(fd);
  const key = "general.architecture";
  const i = b.indexOf(key), at = i + key.length + 12;
  if (i < 0 || at > n || b.readUInt32LE(i + key.length) !== 8) return null;
  return b.toString("latin1", at, Math.min(n, at + b.readUInt32LE(at - 8)));
}

function finish() {
  realDir(op.models, "data/models");
  const st = staging();
  realDir(st, "the import folder");
  for (const f of op.files) {
    const s = lst(path.join(st, f.path));
    if (!s || !s.isFile()) fail(7, f.path + " was not uploaded");
    if (s.size !== f.bytes) fail(7, f.path + " is " + s.size + " bytes on disk, but the folder had " + f.bytes);
    if (/\\.gguf$/i.test(f.path)) {
      const fd = fs.openSync(path.join(st, f.path), C.O_RDONLY | C.O_NOFOLLOW);
      const b = Buffer.alloc(4); fs.readSync(fd, b, 0, 4, 0); fs.closeSync(fd);
      if (b.toString("latin1") !== "GGUF") fail(7, f.path + " is not a GGUF file (its first bytes are not GGUF)");
      // The main file must be a model that runs on its own, whatever its name says.
      const arch = f.path === op.main ? ggufArch(path.join(st, f.path)) : null;
      if (arch === "dflash" || arch === "eagle3") fail(7, f.path + " is a draft model (" + arch + "), not the model itself. Import it together with its model, with the word draft in its file name.");
    }
  }
  if (op.format === "crucible") {
    // Other Mistral models come as the same files; Krull runs Crucible for this one only.
    let p = null;
    try { p = JSON.parse(readSmall(path.join(st, "params.json"), 1 << 20) || "null"); } catch (_) {}
    if (!p || p.n_layers !== 72 || p.dim !== 3072 || !p.moe || p.moe.num_experts !== 512) fail(7, "This is not Mistral 5 Nano (NemoChonk-Nano-95B-A7B-Preview): params.json describes another model. It is the only safetensors model Krull runs.");
  }
  const sums = {};
  const sumFile = op.files.find((f) => f.path === "sha256.txt");
  if (sumFile) {
    const text = readSmall(path.join(st, "sha256.txt"), 1 << 20) || "";
    for (const line of text.split(/\\r?\\n/)) {
      if (!line.trim() || line.trim().startsWith("#")) continue;
      const m = /^([0-9a-fA-F]{64})\\s+\\*?(?:\\.\\/)?(.+?)\\s*$/.exec(line);
      if (!m) fail(7, "sha256.txt has a line Krull cannot read: " + line.slice(0, 80));
      if (!op.files.some((f) => f.path === m[2])) fail(7, "sha256.txt lists " + m[2] + ", which is not in the imported folder");
      sums[m[2]] = m[1].toLowerCase();
    }
    const names = Object.keys(sums);
    const total = names.reduce((a, n) => a + op.files.find((f) => f.path === n).bytes, 0);
    let done = 0, last = 0;
    const buf = Buffer.alloc(8 << 20);
    for (const n of names) {
      const h = crypto.createHash("sha256");
      const fd = fs.openSync(path.join(st, n), C.O_RDONLY | C.O_NOFOLLOW);
      let r;
      while ((r = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        h.update(buf.subarray(0, r)); done += r;
        if (done - last >= (64 << 20)) { last = done; out({ hashed: done, total, file: n }); }
      }
      fs.closeSync(fd);
      const got = h.digest("hex");
      if (got !== sums[n]) fail(7, "The sha256 of " + n + " does not match sha256.txt; the copy is damaged. Import it again.");
      out({ hashed: done, total, file: n });
    }
  }
  const files = op.files.map((f) => (sums[f.path] ? { path: f.path, bytes: f.bytes, sha256: sums[f.path] } : { path: f.path, bytes: f.bytes }));
  const manifest = { format: op.format, engine: op.engine, main: op.main, draft: op.draft, ablate: op.ablate, files, importedAt: op.importedAt, source: "import" };
  fs.unlinkSync(path.join(st, ".krull-import.json"));
  writeNew(path.join(st, "krull-model.json"), JSON.stringify(manifest, null, 2) + "\\n");
  const target = path.join(op.models, op.name);
  if (lst(target)) {
    fs.unlinkSync(path.join(st, "krull-model.json"));
    writeNew(path.join(st, ".krull-import.json"), JSON.stringify(op.meta));
    fail(6, "data/models/" + op.name + " already exists");
  }
  fs.renameSync(st, target);
  return { manifest };
}

function remove() {
  realDir(op.models, "data/models");
  const st = staging();
  const s = lst(st);
  if (!s) return { removed: false };
  if (s.isSymbolicLink() || !s.isDirectory()) fs.unlinkSync(st);
  else fs.rmSync(st, { recursive: true, force: true });
  return { removed: true };
}

function envset() {
  const s = lst(op.file);
  if (!s || !s.isFile()) fail(3, ".env is missing or not a plain file");
  const text = fs.readFileSync(op.file, "utf8");
  const kept = text.split("\\n").filter((l, i, a) => !l.startsWith(op.key + "=") && !(i === a.length - 1 && l === ""));
  kept.push(op.key + "=" + op.value);
  const fd = fs.openSync(op.file, C.O_WRONLY | C.O_TRUNC | C.O_NOFOLLOW);
  fs.writeSync(fd, kept.join("\\n") + "\\n");
  fs.closeSync(fd);
  return { ok: true };
}

const ops = { scan, list, prepare, write, finish, remove, envset };
if (!ops[op.op]) fail(3, "unknown op");
const r = ops[op.op]();
if (r !== undefined) out(r);
`;

interface WorkerResult {
  code: number;
  result: Record<string, unknown> | null;
  stderr: string;
}

interface WorkerOptions {
  stdin?: Readable;
  onLine?: (o: Record<string, unknown>) => void;
  /** Lets the caller kill the child (cancel). */
  onSpawn?: (kill: () => void) => void;
  timeoutMs?: number;
}

async function owner(): Promise<Owner> {
  try {
    return await repoOwner();
  } catch (err) {
    if (err instanceof OwnerError) {
      throw new ImportError(503, `Model import is refused because nothing can run as the repo owner: ${err.message}`);
    }
    throw err;
  }
}

async function runWorker(op: Record<string, unknown>, opts: WorkerOptions = {}): Promise<WorkerResult> {
  const who = await owner();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", WORKER, JSON.stringify(op)], {
      env: { PATH: process.env.PATH ?? "" },
      cwd: "/",
      stdio: ["pipe", "pipe", "pipe"],
      ...dropTo(who),
    });
    opts.onSpawn?.(() => child.kill("SIGTERM"));
    const timer = opts.timeoutMs ? setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs) : null;
    let buf = "";
    let last: Record<string, unknown> | null = null;
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      buf += c.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          last = JSON.parse(line);
          opts.onLine?.(last!);
        } catch {
          /* not ours */
        }
      }
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-2000);
    });
    child.stdin.on("error", () => undefined);
    if (opts.stdin) opts.stdin.pipe(child.stdin);
    else child.stdin.end();
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      reject(new Error(`the import helper did not start (${e.message})`));
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? -1, result: last, stderr: stderr.trim() });
    });
  });
}

function workerError(r: WorkerResult, what: string): ImportError {
  if (r.code === 3) return new ImportError(409, `${what} was refused: ${r.stderr}`);
  return new ImportError(500, `${what} failed: ${r.stderr || `exit ${r.code}`}`);
}

/* ---------- Disk ---------- */

export async function freeBytes(): Promise<number> {
  for (const p of [MODELS_DIR, DATA_DIR, REPO]) {
    try {
      const s = await fs.statfs(p);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      /* try the parent */
    }
  }
  return 0;
}

/* ---------- Where a model can run ---------- */

export interface Here {
  backend: string | null;
  /** true: AMD Strix Halo (gfx1151) seen in sysfs; false: not there; null: sysfs unreadable. */
  strixHalo: boolean | null;
  activeModel: string | null;
  /** KRULL_UNCENSORED=1: Mistral 5 Nano's uncensored version is the one Krull uses. */
  uncensored: boolean;
}

async function readText(p: string): Promise<string | null> {
  try {
    return (await fs.readFile(p, "utf8")).trim();
  } catch {
    return null;
  }
}

/** The PCI ID and KFD check detect-backend.sh makes, read from the host's sysfs (visible in the container). */
export async function detectStrixHalo(): Promise<boolean | null> {
  try {
    const nodes = await fs.readdir(path.join(SYSFS_ROOT, "class", "kfd", "kfd", "topology", "nodes"));
    for (const n of nodes) {
      const props = await readText(path.join(SYSFS_ROOT, "class", "kfd", "kfd", "topology", "nodes", n, "properties"));
      if (props && /^gfx_target_version 110501$/m.test(props)) return true;
    }
  } catch {
    /* no KFD: look at PCI */
  }
  let devs: string[];
  try {
    devs = await fs.readdir(path.join(SYSFS_ROOT, "bus", "pci", "devices"));
  } catch {
    return null;
  }
  for (const d of devs) {
    const base = path.join(SYSFS_ROOT, "bus", "pci", "devices", d);
    if ((await readText(path.join(base, "vendor"))) !== "0x1002") continue;
    if ((await readText(path.join(base, "device"))) === "0x1586") return true;
  }
  return false;
}

/** An NVIDIA display device on the host (sysfs). Its driver can't be asked from inside the container. */
async function hasNvidia(): Promise<boolean> {
  const root = path.join(SYSFS_ROOT, "bus", "pci", "devices");
  for (const d of await fs.readdir(root).catch(() => [] as string[])) {
    if ((await readText(path.join(root, d, "vendor"))) !== "0x10de") continue;
    if ((await readText(path.join(root, d, "class")))?.startsWith("0x03")) return true;
  }
  return false;
}

export async function whereAmI(): Promise<Here> {
  const env = await readEnvFile(path.join(REPO, ".env"));
  const active = getValue(env, "KRULL_ACTIVE_MODEL") ?? "";
  return {
    backend: getValue(env, "KRULL_BACKEND") || null,
    strixHalo: await detectStrixHalo(),
    activeModel: NAME_RE.test(active) ? active : null,
    uncensored: getValue(env, "KRULL_UNCENSORED") === "1",
  };
}

export interface Verdict {
  runnable: "yes" | "no" | "unknown";
  why: string;
}

export const HALOGEN_ELSEWHERE =
  "This is a Halogen pack. It needs an AMD Strix Halo GPU, such as the ROG Z13, and this machine does not have one. It is stored and ready to use on that machine.";

export function verdict(engine: ModelEngine, here: Here): Verdict {
  if (engine === "crucible") {
    if (here.backend === "halogen" || here.backend === "crucible" || here.strixHalo === true) {
      return { runnable: "yes", why: "Runs on this machine's AMD Strix Halo GPU with Crucible, if it has 80 GiB or more of memory." };
    }
    return {
      runnable: here.strixHalo === false ? "no" : "unknown",
      why: `This is Mistral 5 Nano, which needs an AMD Strix Halo GPU, such as the ROG Z13, with 80 GiB or more of memory. ${here.strixHalo === false ? "This machine does not have one." : "Krull cannot see this machine's GPU from inside its container, so it cannot offer to switch here."} It is stored and ready to use on that machine.`,
    };
  }
  if (engine === "llamacpp") return { runnable: "yes", why: "Runs on this machine with llama.cpp: on the GPU when the model fits its memory, otherwise on the CPU." };
  if (here.backend === "halogen" || here.strixHalo === true) {
    return { runnable: "yes", why: "Runs on this machine's AMD Strix Halo GPU with Halogen." };
  }
  if (here.strixHalo === false) return { runnable: "no", why: HALOGEN_ELSEWHERE };
  return {
    runnable: "unknown",
    why: "This is a Halogen pack, which needs an AMD Strix Halo GPU such as the ROG Z13. Krull cannot see this machine's GPU from inside its container, so it cannot offer to switch here. It is stored and ready to use on a Strix Halo machine.",
  };
}

/* ---------- Import sessions ---------- */

type SessionState = "uploading" | "verifying" | "done" | "failed";

interface Session extends Classified {
  id: string;
  name: string;
  createdAt: string;
  state: SessionState;
  hashed?: number;
  hashTotal?: number;
  error?: string;
  busy: Set<string>;
  kills: Set<() => void>;
}

const sessions = new Map<string, Session>();

function meta(s: Session) {
  return {
    id: s.id,
    name: s.name,
    format: s.format,
    engine: s.engine,
    main: s.main,
    draft: s.draft,
    ablate: s.ablate,
    files: s.files,
    skipped: s.skipped,
    totalBytes: s.totalBytes,
    createdAt: s.createdAt,
  };
}

function sameFiles(a: ManifestFile[], b: ManifestFile[]): boolean {
  if (a.length !== b.length) return false;
  const m = new Map(a.map((f) => [f.path, f.bytes]));
  return b.every((f) => m.get(f.path) === f.bytes);
}

function fromMeta(id: string, m: Record<string, unknown>): Session | null {
  try {
    const c = classify(m.files);
    const name = checkName(m.name);
    return { ...c, skipped: (m.skipped as Session["skipped"]) ?? [], id, name, createdAt: String(m.createdAt), state: "uploading", busy: new Set(), kills: new Set() };
  } catch {
    return null;
  }
}

async function scan(): Promise<{ staging: Array<{ id: string; meta: Record<string, unknown> | null; bytes: Record<string, number> }>; names: string[] }> {
  const r = await runWorker({ op: "scan", models: MODELS_DIR }, { timeoutMs: 30_000 });
  if (r.code !== 0 || !r.result) throw workerError(r, "Reading data/models");
  return r.result as never;
}

export interface Preview extends Classified {
  name: string;
  freeBytes: number;
  needBytes: number;
  verdict: Verdict;
  id?: string;
  onDisk?: Record<string, number>;
}

/**
 * Classify a chosen folder and check the name and the disk. With open=false
 * (the page's preview) nothing is written. With open=true the staging folder
 * is created, or an unfinished import of the same name and files is resumed.
 */
export async function startImport(body: { name?: unknown; folder?: unknown; files?: unknown }, open: boolean): Promise<Preview> {
  const c = classify(body.files);
  const name = checkName(body.name ?? defaultName(String(body.folder ?? "")));
  const here = await whereAmI();
  const disk = await scan();

  if (disk.names.includes(name)) {
    throw new ImportError(409, `A model named "${name}" is already in data/models. Pick another name.`, { code: "name-taken" });
  }
  // One import at a time; the same name and file list resumes it.
  let resume: { id: string; bytes: Record<string, number> } | null = null;
  for (const st of disk.staging) {
    const m = st.meta as { name?: string; files?: ManifestFile[] } | null;
    if (m && m.name === name && Array.isArray(m.files) && sameFiles(m.files, c.files)) resume = st;
    else {
      throw new ImportError(409, `An earlier import${m?.name ? ` of "${m.name}"` : ""} was left unfinished. Discard it first.`, {
        code: "pending",
        pending: { id: st.id, name: m?.name ?? null },
      });
    }
  }
  const onDisk = resume?.bytes ?? {};
  const have = c.files.reduce((a, f) => a + Math.min(onDisk[f.path] ?? 0, f.bytes), 0);
  const free = await freeBytes();
  const need = c.totalBytes - have + DISK_HEADROOM;
  const preview: Preview = { ...c, name, freeBytes: free, needBytes: need, verdict: verdict(c.engine, here) };
  if (free < need) {
    throw new ImportError(507, `Not enough free disk: this model needs ${gib(need)} (its size plus 2 GiB to spare), and data/models has ${gib(free)} free.`, {
      code: "no-space",
      freeBytes: free,
      needBytes: need,
    });
  }
  if (!open) return preview;

  if (resume) {
    let s = sessions.get(resume.id);
    if (!s) {
      s = { ...c, id: resume.id, name, createdAt: new Date().toISOString(), state: "uploading", busy: new Set(), kills: new Set() };
      sessions.set(s.id, s);
    }
    s.state = "uploading";
    s.error = undefined;
    return { ...preview, id: s.id, onDisk };
  }
  const id = randomBytes(16).toString("hex");
  const s: Session = { ...c, id, name, createdAt: new Date().toISOString(), state: "uploading", busy: new Set(), kills: new Set() };
  const r = await runWorker({ op: "prepare", data: DATA_DIR, models: MODELS_DIR, id, meta: meta(s) }, { timeoutMs: 30_000 });
  if (r.code !== 0) throw workerError(r, "Opening the import folder");
  sessions.set(id, s);
  return { ...preview, id, onDisk: {} };
}

function gib(n: number): string {
  return `${(n / 1024 ** 3).toFixed(1)} GiB`;
}

async function session(id: string): Promise<Session> {
  if (!ID_RE.test(id)) throw new ImportError(404, "No such import.");
  const s = sessions.get(id);
  if (s) return s;
  // After a restart: the manifest is saved in the staging folder.
  const disk = await scan();
  const st = disk.staging.find((x) => x.id === id);
  const restored = st?.meta ? fromMeta(id, st.meta) : null;
  if (!restored) throw new ImportError(404, "No such import.");
  sessions.set(id, restored);
  return restored;
}

export async function importStatus(id: string) {
  const s = await session(id);
  let onDisk: Record<string, number> = {};
  if (s.state === "uploading" || s.state === "failed") {
    const disk = await scan();
    onDisk = disk.staging.find((x) => x.id === id)?.bytes ?? {};
  }
  return {
    ...meta(s),
    state: s.state,
    hashed: s.hashed ?? 0,
    hashTotal: s.hashTotal ?? 0,
    error: s.error ?? null,
    onDisk,
  };
}

/** Append one slice of one file. `body` is the raw request stream. */
export async function writeSlice(
  id: string,
  rel: unknown,
  offsetRaw: unknown,
  contentLength: number | null,
  body: Readable,
): Promise<{ bytes: number }> {
  const s = await session(id);
  if (s.state !== "uploading" && s.state !== "failed") throw new ImportError(409, `This import is ${s.state}.`);
  const p = checkPath(rel);
  const file = s.files.find((f) => f.path === p);
  if (!file) throw new ImportError(400, `"${p}" is not in this import's file list.`);
  const offset = Number(offsetRaw ?? 0);
  if (!Number.isInteger(offset) || offset < 0 || offset > file.bytes) throw new ImportError(400, "offset must be a whole number of bytes within the file.");
  if (contentLength !== null && offset + contentLength > file.bytes) {
    throw new ImportError(413, `"${p}" is ${file.bytes} bytes; this slice would go past the end.`, { bytes: offset });
  }
  if (s.busy.has(p)) throw new ImportError(409, `"${p}" is already being written.`, { code: "busy" });
  s.busy.add(p);
  s.state = "uploading";

  // The parent also counts, so an over-long body is cut off even without
  // Content-Length; the child refuses to write past the declared size too.
  let seen = 0;
  let over = false;
  let kill: (() => void) | null = null;
  const stop = () => {
    over = true;
    body.unpipe(counter);
    kill?.();
  };
  const counter = new PassThrough();
  counter.on("error", () => undefined);
  body.on("data", (c: Buffer) => {
    if (over) return;
    seen += c.length;
    if (offset + seen > file.bytes) stop();
  });
  body.on("aborted", () => kill?.());
  body.on("error", () => kill?.());
  body.pipe(counter);
  try {
    const r = await runWorker(
      { op: "write", models: MODELS_DIR, id, rel: p, offset, max: file.bytes },
      {
        stdin: counter,
        onSpawn: (k) => {
          kill = k;
          s.kills.add(k);
          if (over) k();
        },
      },
    );
    if (kill) s.kills.delete(kill);
    const bytes = Number((r.result as { bytes?: number } | null)?.bytes ?? offset);
    if (over || r.code === 5) throw new ImportError(413, `"${p}" is ${file.bytes} bytes; the upload sent more.`, { bytes });
    if (r.code === 4) throw new ImportError(409, `"${p}" has ${bytes} bytes on disk; resume from there.`, { code: "offset", bytes });
    if (r.code !== 0) throw workerError(r, `Writing "${p}"`);
    return { bytes };
  } finally {
    s.busy.delete(p);
  }
}

/** Verify and move into place, in the background; the page polls importStatus. */
export async function finishImport(id: string): Promise<void> {
  const s = await session(id);
  if (s.state === "verifying") return;
  if (s.state === "done") throw new ImportError(409, "This import is already done.");
  if (s.busy.size) throw new ImportError(409, "Files are still uploading.");
  s.state = "verifying";
  s.hashed = 0;
  s.hashTotal = 0;
  s.error = undefined;
  void (async () => {
    try {
      const r = await runWorker(
        {
          op: "finish",
          models: MODELS_DIR,
          id,
          name: s.name,
          format: s.format,
          engine: s.engine,
          main: s.main,
          draft: s.draft,
          ablate: s.ablate,
          files: s.files,
          importedAt: new Date().toISOString(),
          meta: meta(s),
        },
        {
          onLine: (o) => {
            if (typeof o.hashed === "number") {
              s.hashed = o.hashed;
              s.hashTotal = Number(o.total) || 0;
            }
          },
          onSpawn: (k) => s.kills.add(k),
        },
      );
      if (r.code === 0) {
        s.state = "done";
        return;
      }
      s.state = "failed";
      s.error = r.code === 6 ? `A model named "${s.name}" appeared in data/models while this one was checked. Discard this import and pick another name.` : r.stderr || `exit ${r.code}`;
    } catch (err) {
      s.state = "failed";
      s.error = (err as Error).message;
    }
  })();
}

export async function cancelImport(id: string): Promise<void> {
  if (!ID_RE.test(id)) throw new ImportError(404, "No such import.");
  const s = sessions.get(id);
  if (s?.state === "done") throw new ImportError(409, "This import is done; nothing to discard.");
  for (const k of s?.kills ?? []) k();
  const r = await runWorker({ op: "remove", models: MODELS_DIR, id }, { timeoutMs: 120_000 });
  if (r.code !== 0) throw workerError(r, "Discarding the import");
  sessions.delete(id);
}

/* ---------- Imported models and "Use this model" ---------- */

export interface ImportedModel {
  name: string;
  format: ModelFormat;
  engine: ModelEngine;
  main: string;
  bytes: number;
  importedAt: string | null;
  active: boolean;
  verdict: Verdict;
  /** Mistral 5 Nano: whether the uncensored version can be chosen, and whether it is the one in use. */
  uncensored?: { available: boolean; active: boolean };
}

export async function listImported(): Promise<{ models: ImportedModel[]; here: Here }> {
  const here = await whereAmI();
  const r = await runWorker({ op: "list", models: MODELS_DIR }, { timeoutMs: 30_000 });
  if (r.code !== 0 || !r.result) throw workerError(r, "Reading data/models");
  const models: ImportedModel[] = [];
  for (const { name, manifest } of (r.result as { models: Array<{ name: string; manifest: Record<string, unknown> }> }).models) {
    const fmt = manifest.format;
    const engine = manifest.engine;
    const main = manifest.main;
    if (!NAME_RE.test(name)) continue;
    if (!((fmt === "gguf" && engine === "llamacpp") || (fmt === "hgn" && engine === "halogen") || (fmt === "crucible" && engine === "crucible"))) continue;
    if (typeof main !== "string" || !MAIN_RE.test(main)) continue;
    const files = Array.isArray(manifest.files) ? (manifest.files as Array<{ bytes?: unknown }>) : [];
    models.push({
      name,
      format: fmt,
      engine,
      main,
      bytes: files.reduce((a, f) => a + (typeof f.bytes === "number" ? f.bytes : 0), 0),
      importedAt: typeof manifest.importedAt === "string" ? manifest.importedAt : null,
      active: here.activeModel === name,
      verdict: verdict(engine, here),
      ...(fmt === "crucible"
        ? { uncensored: { available: typeof manifest.ablate === "string", active: here.activeModel === name && here.uncensored && typeof manifest.ablate === "string" } }
        : {}),
    });
  }
  models.sort((a, b) => a.name.localeCompare(b.name));
  return { models, here };
}

const DETECT_TIMEOUT_MS = 60_000;

/** scripts/detect-backend.sh as the repo owner; returns its KEY=VALUE lines, and what it noted ("# ...") under "notes". */
async function detectBackend(write: boolean): Promise<Record<string, string>> {
  const who = await owner();
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["scripts/detect-backend.sh", ...(write ? ["--write"] : [])], {
      cwd: REPO,
      env: { PATH: process.env.PATH ?? "", HOME: "/tmp", KRULL_REPO: REPO },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: DETECT_TIMEOUT_MS,
      ...dropTo(who),
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.stderr.on("data", (c: Buffer) => (err = (err + c.toString()).slice(-2000)));
    child.on("error", (e) => reject(new Error(`detect-backend.sh did not start: ${e.message}`)));
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`detect-backend.sh exited ${code}: ${err.trim().split("\n").pop() ?? ""}`));
      const kv: Record<string, string> = { notes: err };
      for (const line of out.split("\n")) {
        const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
        if (m) kv[m[1]] = m[2];
      }
      resolve(kv);
    });
  });
}

/** Each backend an imported model can run on: its container, and its name for messages. */
const ENGINE: Record<string, { container: EngineContainer; label: string }> = {
  llamacpp: { container: "krull-llm", label: "llama.cpp on the CPU" },
  vulkan: { container: "krull-llm-vulkan", label: "llama.cpp on the GPU" },
  halogen: { container: "krull-halogen", label: "Halogen" },
  crucible: { container: "krull-crucible", label: "Crucible" },
};

/**
 * llama-server's command (docker-compose.yml) for another model: its file,
 * context, vision and draft files in place of the old ones. `kv` is what
 * detect-backend.sh printed. Only the part before --host is Krull's to
 * change; the tuning flags after it may be the user's own.
 */
export function llamaCommand(old: string[], kv: Record<string, string>): string[] {
  const host = old.indexOf("--host");
  if (old.indexOf("-m") < 0 || host < 0) throw new Error("the engine's command has no -m model path");
  const cmd = ["-m", `/models/${kv.KRULL_MODEL_FILE}`];
  if (kv.KRULL_MMPROJ_FILE) cmd.push("--mmproj", `/models/${kv.KRULL_MMPROJ_FILE}`);
  if (kv.KRULL_DRAFT_FILE) cmd.push("--model-draft", `/models/${kv.KRULL_DRAFT_FILE}`, "--spec-type", kv.KRULL_DRAFT_TYPE);
  cmd.push("-c", kv.KRULL_CONTEXT);
  return [...cmd, ...old.slice(host)];
}

/**
 * Make an imported model the one the engine serves:
 *   1. .env KRULL_ACTIVE_MODEL=<name>, written in place as the repo owner.
 *   2. detect-backend.sh, first without --write. The container cannot see
 *      everything the host sees (no nvidia-smi, never macOS), so it writes
 *      only when its pick is one the container can judge: the same engine
 *      as .env, or llama.cpp and Halogen (sysfs and /proc/meminfo, which
 *      the Strix Halo memory threshold reads, are visible). Otherwise the
 *      host decides on ./krull start (Strata runs on the host, so leaving it
 *      always goes there). A GGUF on a machine with an NVIDIA GPU is also the
 *      host's call: only there can the driver be asked for the GPU's memory.
 *   3. Same engine: recreate the engine container with the new model path.
 *      Engine switch: stop the old engine (compose up would leave it
 *      running) and ask for ./krull start, which also repoints chat.
 * Mistral 5 Nano has two versions: `uncensored` picks one, saved as .env
 * KRULL_UNCENSORED. The engine serves both, so only the id that chat and the
 * coding clients ask for changes, which ./krull start does.
 */
export async function useImported(name: string, uncensored = false): Promise<{ applied: boolean; message: string }> {
  checkName(name);
  const { models, here } = await listImported();
  const m = models.find((x) => x.name === name);
  if (!m) throw new ImportError(404, `No imported model named "${name}".`);
  if (m.verdict.runnable !== "yes") throw new ImportError(409, m.verdict.why);
  if (uncensored && !m.uncensored?.available) throw new ImportError(409, `"${name}" has no uncensored version in its folder.`);

  const env = path.join(REPO, ".env");
  const save = async (key: string, value: string): Promise<void> => {
    const set = await runWorker({ op: "envset", file: env, key, value }, { timeoutMs: 30_000 });
    if (set.code !== 0) throw workerError(set, "Writing .env");
  };
  await save("KRULL_ACTIVE_MODEL", name);
  if (m.engine === "crucible") await save("KRULL_UNCENSORED", uncensored ? "1" : "0");

  const { backend: before, context: contextBefore } = await readEngineConfig();
  const dry = await detectBackend(false);
  const picked = dry.KRULL_BACKEND ?? "";
  const judgeable = (b: string | null) => b !== null && b in ENGINE;
  if (
    (m.engine === "llamacpp" && (await hasNvidia())) ||
    (picked !== before && !(judgeable(picked) && (judgeable(before) || before === null)))
  ) {
    return {
      applied: false,
      message: `Saved "${name}" as the active model. This machine's engine is chosen on the host, so run ./krull start there to apply it.`,
    };
  }
  const wrote = await detectBackend(true);
  const expected = `${name}/${m.main}`;
  if (wrote.KRULL_MODEL_FILE !== expected && m.engine === "crucible") {
    const why = wrote.notes.split("\n").find((l) => l.includes(`model ${name} `))?.replace(/^# /, "");
    return {
      applied: false,
      message: `Saved "${name}" as the active model, but the hardware check did not pick it: ${why ?? "run ./krull start on the host to see why"}.`,
    };
  }
  if (wrote.KRULL_MODEL_FILE !== expected) {
    return {
      applied: false,
      message: `Saved "${name}" as the active model, but the hardware check did not pick it up (KRULL_MODEL_FILE is "${wrote.KRULL_MODEL_FILE ?? ""}"). The scripts on this machine may predate model import: run ./krull update, then ./krull start.`,
    };
  }
  const { container, label } = ENGINE[wrote.KRULL_BACKEND];
  const version = m.engine === "crucible" ? ` (${uncensored ? "the uncensored" : "the normal"} version)` : "";
  if (before !== wrote.KRULL_BACKEND) {
    const old = before ? ENGINE[before]?.container : undefined;
    if (old) await stopEngine(old).catch(() => undefined);
    return {
      applied: false,
      message: `Saved "${name}"${version} and switched the engine to ${label}. Run ./krull start on the host to start it and point chat at it.`,
    };
  }
  if (container === "krull-crucible") {
    return {
      applied: false,
      message: `Saved "${name}"${version}. Run ./krull start on the host: chat, krull-claude and krull-opencode use it from then on.`,
    };
  }
  if ((await getContainerState(container)) === "missing") {
    return { applied: false, message: `Saved "${name}" as the active model. Run ./krull start on the host to start the engine with it.` };
  }
  await recreateEngine(container, (info) => {
    if (container !== "krull-halogen") return { Cmd: llamaCommand(info.Config.Cmd ?? [], wrote) };
    // krull-halogen mounts only the active model, at /models/<name>.
    const retarget = (src: string): string | null => {
      const dir = path.posix.dirname(src);
      return path.posix.basename(dir) === "models" ? path.posix.join(dir, name) : null;
    };
    const binds = (info.HostConfig.Binds ?? []).map((b) => {
      const [src, dst] = b.split(":");
      const ns = dst?.startsWith("/models/") ? retarget(src) : null;
      return ns ? `${ns}:/models/${name}:ro` : b;
    });
    const mounts = (info.HostConfig.Mounts ?? []).map((mt) => {
      const ns = mt.Target?.startsWith("/models/") && mt.Source ? retarget(mt.Source) : null;
      return ns ? { ...mt, Source: ns, Target: `/models/${name}`, ReadOnly: true } : mt;
    });
    const envs = (info.Config.Env ?? []).filter((e) => !e.startsWith("HALOGEN_CHECKPOINT="));
    envs.push(`HALOGEN_CHECKPOINT=/models/${expected}`);
    return { Env: envs, Binds: binds, Mounts: mounts };
  });
  // The proxy and Open WebUI keep the window they started with until ./krull start.
  const resized =
    container !== "krull-halogen" && Number(wrote.KRULL_CONTEXT) !== contextBefore
      ? ` Its context window is now ${wrote.KRULL_CONTEXT} tokens: run ./krull start on the host so chat and coding clients use it.`
      : "";
  return {
    applied: true,
    message: `Restarting ${container} with "${name}". Loading takes a few minutes for a large model; then use "Set as chat default" above.${resized}`,
  };
}
