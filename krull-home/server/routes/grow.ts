import express, { Router, type NextFunction, type Request, type Response } from "express";
import {
  AUTHORS,
  GrowConflictError,
  GrowInputError,
  GrowUnsafeRepoError,
  ID_RE,
  STATUSES,
  addPreferences,
  addTrainingExample,
  initGrowRepo,
  movePreference,
  isDocPath,
  moveTrainingExample,
  readGrow,
  readHistory,
  readTraining,
  saveGrowSettings,
  saveProject,
  saveProof,
  saveStages,
  type GrowAuthor,
  type GrowStatus,
  type ProjectInput,
  type ProofInput,
  type StagesInput,
  type TrainingInput,
} from "../lib/grow.js";
import { promptExamplesInfo } from "../lib/growExamples.js";
import { STORAGE_ID_RE, StorageError, deleteStorageItem, readStorage } from "../lib/growStorage.js";
import { ChatUnavailableError, runGrowChat, type ChatEvent, type ChatTurn } from "../lib/growChat.js";
import { ArchiveError, MAX_ARCHIVE_BYTES } from "../lib/growArchive.js";
import { exportFileName, exportGrow, previewRestore, restoreGrow } from "../lib/growBackup.js";

const router = Router();

/* Length caps for every string a client can store. */
const MAX = {
  url: 2048,
  path: 300,
  title: 200,
  anchor: 200,
  prose: 4000,
  issue: 100,
  evidence: 500,
  theories: 200,
  stages: 100,
  items: 200,
  evidenceCount: 50,
  claim: 1000,
  subject: 100,
  requires: 30,
  source: 500,
  sources: 50,
  question: 4000,
  answer: 8000,
};

/** A library package name, as `requires` lists it (e.g. wikipedia_en_all_maxi). */
const PACKAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export class BadInput extends Error {}

export function text(v: unknown, field: string, max: number, required = false): string {
  if (v === undefined || v === null) {
    if (required) throw new BadInput(`${field} is required`);
    return "";
  }
  if (typeof v !== "string") throw new BadInput(`${field} must be a string`);
  const s = v.trim();
  if (required && !s) throw new BadInput(`${field} is required`);
  if (s.length > max) throw new BadInput(`${field} is longer than ${max} characters`);
  return s;
}

/** text(), for a value that lands on one line (a title, a front-matter value). */
export function line(v: unknown, field: string, max: number, required = false): string {
  const s = text(v, field, max, required);
  if (/[\r\n]/.test(s)) throw new BadInput(`${field} must be a single line`);
  return s;
}

export function arr(v: unknown, field: string, max: number): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new BadInput(`${field} must be a list`);
  if (v.length > max) throw new BadInput(`${field} has more than ${max} entries`);
  return v;
}

export function obj(v: unknown, field: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new BadInput(`${field} must be an object`);
  return v as Record<string, unknown>;
}

function statusOf(v: unknown, field: string): GrowStatus {
  if (!(STATUSES as readonly unknown[]).includes(v)) {
    throw new BadInput(`${field} must be one of ${STATUSES.join(", ")}`);
  }
  return v as GrowStatus;
}

export function idOf(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || !ID_RE.test(v)) {
    throw new BadInput(`${field} must be lowercase letters, digits and dashes (at most 64)`);
  }
  return v;
}

export function authorOf(v: unknown): GrowAuthor {
  if (!(AUTHORS as readonly unknown[]).includes(v)) {
    throw new BadInput(`author must be one of ${AUTHORS.join(", ")}`);
  }
  return v as GrowAuthor;
}

/**
 * The content hashes the client read, sent back so a stale save is refused.
 * Keys must be grow.json or a doc path GET /api/grow reports; anything else
 * (a "../" path, an arbitrary file) is a 400 and is never read.
 */
function baseOf(v: unknown): Record<string, string | null> {
  const b = obj(v, "base");
  const out: Record<string, string | null> = {};
  for (const [k, h] of Object.entries(b)) {
    if (k.length > MAX.path || !isDocPath(k)) {
      throw new BadInput(
        "base may only name grow.json, docs/theories/<id>.md, docs/proofs/<id>.md, docs/stages/<id>.md or docs/stages/<id>/<id>.md",
      );
    }
    if (h !== null && (typeof h !== "string" || !/^[0-9a-f]{64}$/.test(h))) {
      throw new BadInput(`base["${k}"] must be a sha256 hex string or null`);
    }
    out[k] = h as string | null;
  }
  return out;
}

export function paperUrlOf(v: unknown): string {
  const s = text(v, "paperUrl", MAX.url);
  if (!s) return "";
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new BadInput("paperUrl must be an http(s) URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new BadInput("paperUrl must be an http(s) URL");
  }
  return u.href;
}

/** A path inside data/grow, for the paper's offline copy. */
function copyPathOf(v: unknown): string {
  const s = text(v, "paperCopyPath", MAX.path);
  if (!s) return "";
  if (s.startsWith("/") || s.split(/[\\/]/).some((part) => part === ".." || part === "")) {
    throw new BadInput("paperCopyPath must be a relative path inside data/grow");
  }
  return s;
}

function projectInput(body: Record<string, unknown>): ProjectInput {
  const theories = arr(body.theories, "theories", MAX.theories).map((t0, n) => {
    const t = obj(t0, `theories[${n}]`);
    const at = `theories[${n}]`;
    return {
      id: idOf(t.id, `${at}.id`),
      title: text(t.title, `${at}.title`, MAX.title, true),
      status: statusOf(t.status, `${at}.status`),
      paperAnchor: text(t.paperAnchor, `${at}.paperAnchor`, MAX.anchor) || undefined,
      what: text(t.what, `${at}.what`, MAX.prose),
      why: text(t.why, `${at}.why`, MAX.prose),
    };
  });
  const ids = theories.map((t) => t.id).filter(Boolean);
  if (new Set(ids).size !== ids.length) throw new BadInput("theory ids must be unique");
  return {
    paperUrl: paperUrlOf(body.paperUrl),
    paperCopyPath: copyPathOf(body.paperCopyPath) || undefined,
    theories,
  };
}

/**
 * One proof. The caps let a proof pass the size budget on purpose: an
 * oversized proof is saved and flagged "split this proof", never refused.
 */
function proofInput(body: Record<string, unknown>): ProofInput {
  const theory = idOf(body.theory, "theory");
  if (!theory) throw new BadInput("theory is required");
  const p = obj(body.proof, "proof");
  return {
    id: idOf(p.id, "proof.id"),
    theory,
    title: line(p.title, "proof.title", MAX.title, true),
    status: statusOf(p.status ?? "proposed", "proof.status"),
    claim: text(p.claim, "proof.claim", MAX.claim, true),
    what: text(p.what, "proof.what", MAX.prose),
    why: text(p.why, "proof.why", MAX.prose),
    check: text(p.check, "proof.check", MAX.prose),
    requires: arr(p.requires, "proof.requires", MAX.requires).map((r, k) => {
      const s = line(r, `proof.requires[${k}]`, 100, true);
      if (!PACKAGE_RE.test(s)) throw new BadInput(`proof.requires[${k}] must be a library package name`);
      return s;
    }),
    sources: arr(p.sources, "proof.sources", MAX.sources).map((s, k) => line(s, `proof.sources[${k}]`, MAX.source, true)),
    paperAnchor: line(p.paperAnchor, "proof.paperAnchor", MAX.anchor) || undefined,
    subject: line(p.subject, "proof.subject", MAX.subject) || undefined,
  };
}

function stagesInput(body: Record<string, unknown>): StagesInput {
  const stages = arr(body.stages, "stages", MAX.stages).map((s0, n) => {
    const s = obj(s0, `stages[${n}]`);
    const at = `stages[${n}]`;
    const items = arr(s.items, `${at}.items`, MAX.items).map((i0, m) => {
      const i = obj(i0, `${at}.items[${m}]`);
      const it = `${at}.items[${m}]`;
      return {
        id: idOf(i.id, `${it}.id`),
        title: text(i.title, `${it}.title`, MAX.title, true),
        status: statusOf(i.status, `${it}.status`),
        issue: text(i.issue, `${it}.issue`, MAX.issue) || undefined,
        evidence: arr(i.evidence, `${it}.evidence`, MAX.evidenceCount).map((e, k) =>
          text(e, `${it}.evidence[${k}]`, MAX.evidence, true),
        ),
        what: text(i.what, `${it}.what`, MAX.prose),
        why: text(i.why, `${it}.why`, MAX.prose),
      };
    });
    const itemIds = items.map((i) => i.id).filter(Boolean);
    if (new Set(itemIds).size !== itemIds.length) throw new BadInput(`${at} item ids must be unique`);
    return {
      id: idOf(s.id, `${at}.id`),
      title: text(s.title, `${at}.title`, MAX.title, true),
      what: text(s.what, `${at}.what`, MAX.prose),
      why: text(s.why, `${at}.why`, MAX.prose),
      items,
    };
  });
  const ids = stages.map((s) => s.id).filter(Boolean);
  if (new Set(ids).size !== ids.length) throw new BadInput("stage ids must be unique");
  return { stages };
}

/** One training example: a question, Krull's answer, and the theory or proof it comes from. */
function trainingInput(body: Record<string, unknown>): TrainingInput {
  const src = obj(body.source, "source");
  if (src.kind !== "theory" && src.kind !== "proof" && src.kind !== "discovery") {
    throw new BadInput("source.kind must be theory, proof or discovery");
  }
  const id = idOf(src.id, "source.id");
  if (!id) throw new BadInput("source.id is required");
  return {
    question: text(body.question, "question", MAX.question, true),
    answer: text(body.answer, "answer", MAX.answer, true),
    source: { kind: src.kind, id },
  };
}

export function fail(res: Response, err: unknown): void {
  if (err instanceof StorageError) {
    if (err.status >= 500) console.error("[grow-storage]", err.message);
    res.status(err.status).json({ error: err.message });
  } else if (err instanceof BadInput || err instanceof GrowInputError || err instanceof ArchiveError) {
    res.status(400).json({ error: err.message });
  } else if (err instanceof GrowConflictError) {
    res.status(409).json({ error: err.message, paths: err.paths });
  } else if (err instanceof GrowUnsafeRepoError) {
    console.error("[grow]", err.message);
    res.status(423).json({ error: err.message });
  } else {
    console.error("[grow]", err);
    res.status(500).json({ error: (err as Error).message });
  }
}

router.get("/grow", async (_req, res) => {
  try {
    const state = await readGrow();
    res.json({
      ...state,
      // Section B fills this in from the run store.
      activity: { state: "idle", message: "Idle" },
    });
  } catch (err) {
    fail(res, err);
  }
});

/** Make data/grow's repo if it is missing; a write, so it passes the Host and Origin checks. */
router.post("/grow/init", async (_req, res) => {
  try {
    res.json({ ok: true, created: await initGrowRepo() });
  } catch (err) {
    fail(res, err);
  }
});

router.get("/grow/history", async (_req, res) => {
  try {
    res.json({ commits: await readHistory(30) });
  } catch (err) {
    fail(res, err);
  }
});

router.put("/grow/project", async (req, res) => {
  try {
    const body = obj(req.body, "body");
    const result = await saveProject(authorOf(body.author), baseOf(body.base), projectInput(body));
    res.json({ ok: true, ...result });
  } catch (err) {
    fail(res, err);
  }
});

router.put("/grow/proof", async (req, res) => {
  try {
    const body = obj(req.body, "body");
    const result = await saveProof(authorOf(body.author), baseOf(body.base), proofInput(body));
    res.json({ ok: true, ...result });
  } catch (err) {
    fail(res, err);
  }
});

router.put("/grow/stages", async (req, res) => {
  try {
    const body = obj(req.body, "body");
    const result = await saveStages(authorOf(body.author), baseOf(body.base), stagesInput(body));
    res.json({ ok: true, ...result });
  } catch (err) {
    fail(res, err);
  }
});

/* ---------- The training set (training/<status>.jsonl in data/grow) ---------- */

router.get("/grow/training", async (_req, res) => {
  try {
    const [set, prompt] = await Promise.all([readTraining(), promptExamplesInfo()]);
    res.json({ ...set, prompt });
  } catch (err) {
    fail(res, err);
  }
});

/** Add one example as waiting: the page's Accept on a chat card. One commit. */
router.put("/grow/training", async (req, res) => {
  try {
    const body = obj(req.body, "body");
    const result = await addTrainingExample(authorOf(body.author), trainingInput(body));
    res.json({ ok: true, ...result });
  } catch (err) {
    fail(res, err);
  }
});

/** Approve or discard one waiting example. One commit. */
router.put("/grow/training/:id", async (req, res) => {
  try {
    const body = obj(req.body, "body");
    const id = idOf(req.params.id, "id");
    if (!id) throw new BadInput("id is required");
    if (body.action !== "approve" && body.action !== "discard") throw new BadInput("action must be approve or discard");
    res.json({ ok: true, ...(await moveTrainingExample(authorOf(body.author), id, body.action)) });
  } catch (err) {
    fail(res, err);
  }
});

/* The caps a preference pair gets, smaller than the chat's own (CHAT below): it is one training example. */
const PAIR = { turns: 12, chars: 8000 };

/**
 * A preference pair the user picked in the chat's "Compare two answers":
 * {prompt: the conversation up to the question, chosen, rejected}. The pick
 * is the approval, so it goes straight to training/preferences.jsonl. One commit.
 */
router.put("/grow/preferences", async (req, res) => {
  try {
    const body = obj(req.body, "body");
    const prompt = arr(body.prompt, "prompt", PAIR.turns).map((m0, n) => {
      const m = obj(m0, `prompt[${n}]`);
      if (m.role !== "user" && m.role !== "assistant") throw new BadInput(`prompt[${n}].role must be user or assistant`);
      return { role: m.role, content: text(m.content, `prompt[${n}].content`, PAIR.chars, true) } as { role: "user" | "assistant"; content: string };
    });
    if (!prompt.length || prompt[prompt.length - 1].role !== "user") throw new BadInput("prompt must end with the user's question");
    const chosen = text(body.chosen, "chosen", PAIR.chars, true);
    const rejected = text(body.rejected, "rejected", PAIR.chars, true);
    const result = await addPreferences(authorOf(body.author), "approved", [{ prompt, chosen, rejected, source: { kind: "chat" }, method: "compare" }]);
    res.json({ ok: true, ...result, id: result.ids[0] });
  } catch (err) {
    fail(res, err);
  }
});

/** Approve or discard one waiting preference pair (from self-training). One commit. */
router.put("/grow/preferences/:id", async (req, res) => {
  try {
    const body = obj(req.body, "body");
    const id = idOf(req.params.id, "id");
    if (!id) throw new BadInput("id is required");
    if (body.action !== "approve" && body.action !== "discard") throw new BadInput("action must be approve or discard");
    res.json({ ok: true, ...(await movePreference(authorOf(body.author), id, body.action)) });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Page settings kept in grow.json, one commit: {author, base, promptExamples}.
 * promptExamples turns "Use approved examples in Krull's answers" on or off.
 */
router.put("/grow/settings", async (req, res) => {
  try {
    const body = obj(req.body, "body");
    if (typeof body.promptExamples !== "boolean") throw new BadInput("promptExamples must be true or false");
    const result = await saveGrowSettings(authorOf(body.author), baseOf(body.base), { promptExamples: body.promptExamples });
    res.json({ ok: true, ...result });
  } catch (err) {
    fail(res, err);
  }
});

/* ---------- Storage (lib/growStorage.ts) ---------- */

/** Every training-related folder with its size. ?fresh=1 measures again instead of using the last walk. */
router.get("/grow/storage", async (req, res) => {
  try {
    res.json(await readStorage(req.query.fresh === "1"));
  } catch (err) {
    fail(res, err);
  }
});

/** Delete one folder by the id a listing gave it; never by a path. */
router.delete("/grow/storage/:id", async (req, res) => {
  try {
    const id = req.params.id;
    if (typeof id !== "string" || !STORAGE_ID_RE.test(id)) throw new BadInput("not a storage item id");
    res.json({ ok: true, ...(await deleteStorageItem(id)) });
  } catch (err) {
    fail(res, err);
  }
});

/*
 * The chat's history comes from the page, whole: the engine's window is the
 * limit, and growChat.ts sums up what doesn't fit. These only bound one body
 * (16 MB, server/index.ts).
 */
const CHAT = { turns: 10_000, chars: 16_000_000, summary: 200_000, firstSource: 10_000 };

function chatInput(body: Record<string, unknown>): { turns: ChatTurn[]; summary: string; firstSource: number } {
  const turns = arr(body.messages, "messages", CHAT.turns).map((m0, n) => {
    const m = obj(m0, `messages[${n}]`);
    if (m.role !== "user" && m.role !== "assistant") throw new BadInput(`messages[${n}].role must be user or assistant`);
    return { role: m.role, content: text(m.content, `messages[${n}].content`, CHAT.chars, m.role === "user") } as ChatTurn;
  });
  if (turns.at(-1)?.role !== "user") throw new BadInput("the last message must be the user's");
  const first = body.firstSource ?? 1;
  if (!Number.isInteger(first) || (first as number) < 1 || (first as number) > CHAT.firstSource) {
    throw new BadInput(`firstSource must be a whole number from 1 to ${CHAT.firstSource}`);
  }
  return { turns, summary: text(body.summary, "summary", CHAT.summary), firstSource: first as number };
}

/**
 * The Autopoiesis research chat, streamed as server-sent events (one JSON
 * ChatEvent per "data:" line). Read-only: proposals come back as events and
 * are written only when the page's Accept calls the PUT routes above. A POST
 * so it passes the Origin check; the page closing the stream stops the engine.
 */
router.post("/grow/chat", async (req, res) => {
  let input: { turns: ChatTurn[]; summary: string; firstSource: number };
  try {
    input = chatInput(obj(req.body, "body"));
  } catch (err) {
    fail(res, err);
    return;
  }
  const stop = new AbortController();
  res.on("close", () => stop.abort());
  const send = (event: ChatEvent): void => {
    if (!res.headersSent) {
      res.set({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders();
    }
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  try {
    await runGrowChat(input.turns, input.summary, input.firstSource, send, stop.signal);
  } catch (err) {
    if (stop.signal.aborted) return; // the page went away
    // Nothing streamed yet: a plain JSON error the page shows as is.
    if (!res.headersSent) {
      if (err instanceof ChatUnavailableError) res.status(503).json({ error: err.message });
      else fail(res, err);
      return;
    }
    console.error("[grow-chat]", err);
    send({ type: "error", message: (err as Error).message });
  }
  res.end();
});

/* ---------- Export and restore (lib/growBackup.ts) ---------- */

/** The whole of data/grow, history included, as krull-grow-<date>-<time>.zip. A read: no Origin check. */
router.get("/grow/export", async (_req, res) => {
  try {
    const { zip, manifest } = await exportGrow();
    res.set({
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${exportFileName(manifest.created)}"`,
      "Cache-Control": "no-store",
      // The page warns when these were left out (uncommitted at export time).
      "X-Grow-Uncommitted": String(manifest.uncommitted.length),
    });
    res.send(zip);
  } catch (err) {
    fail(res, err);
  }
});

/**
 * The upload is the raw zip (any Content-Type but JSON, which the app's
 * JSON parser claims first), held in memory up to MAX_ARCHIVE_BYTES; a
 * larger one is refused by the parser before the route runs.
 */
const zipBody = express.raw({ type: () => true, limit: MAX_ARCHIVE_BYTES });

function uploadOf(req: Request): Buffer {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new BadInput("send the export file as the request body");
  return req.body;
}

/** Check an export and say what a restore would replace. Writes nothing to data/grow. */
router.post("/grow/restore/preview", zipBody, async (req, res) => {
  try {
    res.json(await previewRestore(uploadOf(req)));
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Replace data/grow with an export. ?expect= is the HEAD commit the preview
 * showed ("none" when there was none); data/grow is first moved to
 * data/grow.bak-<stamp>.
 */
router.post("/grow/restore", zipBody, async (req, res) => {
  try {
    const expect = typeof req.query.expect === "string" ? req.query.expect : "";
    if (!/^(none|[0-9a-f]{40}|[0-9a-f]{64})$/.test(expect)) {
      throw new BadInput("expect must be the current HEAD commit the preview showed, or none");
    }
    res.json({ ok: true, ...(await restoreGrow(uploadOf(req), expect)) });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * The body parser's refusals on the restore routes (too large, aborted) as
 * JSON, like every other Grow error. Scoped to those paths: errors from the
 * routers mounted before this one pass through here too.
 */
router.use(["/grow/restore", "/grow/restore/preview"], (err: unknown, _req: Request, res: Response, next: NextFunction) => {
  const e = err as { type?: string; status?: number };
  if (res.headersSent || typeof e?.status !== "number") return next(err);
  const message =
    e.type === "entity.too.large"
      ? `the file is larger than ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB`
      : "the upload could not be read";
  res.status(e.status).json({ error: message });
});

export default router;
