/**
 * The Autopoiesis page's research shelf, discoveries and drafted training
 * examples (steps 2 and 4 of the loop). Every write here is a user action
 * on the page: Accept on a chat card, "Download again" on the shelf, or
 * "Draft examples" on a proof or discovery. The chat itself never calls
 * these; its tools only propose.
 */
import { Router } from "express";
import {
  GrowInputError,
  addTrainingExamples,
  readGrow,
  saveDiscovery,
  savePaper,
  type TrainingSourceKind,
} from "../lib/grow.js";
import {
  ARXIV_ID_RE,
  PAPER_ID_RE,
  ShelfError,
  arxivIdOf,
  arxivQuery,
  paperFiles,
  paperIdFor,
  startPaperJob,
} from "../lib/growPapers.js";
import { DRAFT_MAX, DraftError, draftExamples } from "../lib/growDraft.js";
import { ChatUnavailableError } from "../lib/growChat.js";
import { BadInput, arr, authorOf, fail as failGrow, idOf, line, obj, text } from "./grow.js";
import type { Response } from "express";

const router = Router();

/* The caps PUT /api/grow/* applies elsewhere. */
const MAX = { title: 200, prose: 4000, source: 500, sources: 50, question: 4000, answer: 8000, batch: 20 };

function fail(res: Response, err: unknown): void {
  if (err instanceof DraftError) res.status(400).json({ error: err.message });
  else if (err instanceof ChatUnavailableError) res.status(503).json({ error: err.message });
  else if (err instanceof ShelfError) {
    console.error("[grow-papers]", err.message);
    res.status(503).json({ error: err.message });
  } else failGrow(res, err);
}

/** The shelf: each paper's record (from git) with its files on disk and any download running. */
router.get("/grow/shelf", async (_req, res) => {
  try {
    const grow = await readGrow();
    const papers = grow.project.papers;
    const files = await paperFiles(papers.map((p) => p.id));
    const titles = new Map(grow.project.theories.map((t) => [t.id, t.title]));
    res.json({
      papers: papers.map((p) => ({
        ...p,
        theoryTitle: p.theory ? (titles.get(p.theory) ?? "") : "",
        files: files[p.id] ?? { pdf: null, text: null },
      })),
    });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Accept on a "save this paper" card. The paper's details come from arXiv
 * (looked up by id now), never from the card, so the record is what arXiv
 * says. Then the PDF is downloaded and turned into text in the background.
 */
router.put("/grow/papers", async (req, res) => {
  try {
    const body = obj(req.body, "body");
    const arxiv = arxivIdOf(line(body.arxiv, "arxiv", 200, true));
    if (!arxiv) throw new BadInput("arxiv must be an arXiv id such as 2106.09685 or 2106.09685v2");
    const why = text(body.why, "why", MAX.prose, true);
    const theory = idOf(body.theory, "theory") ?? "";
    const found = await arxivQuery({ ids: [arxiv] });
    if (!found.ok) throw new ShelfError(`arXiv couldn't be asked about ${arxiv}: ${found.reason}`);
    const e = found.entries[0];
    if (!e) throw new BadInput(`arXiv has no paper ${arxiv}`);
    const id = paperIdFor(e.id);
    const result = await savePaper(authorOf(body.author), id, {
      arxiv: `${e.id}${e.version}`,
      title: e.title.replace(/[\r\n]+/g, " ").slice(0, MAX.title) || e.id,
      authors: e.authors,
      published: e.published.slice(0, 10),
      abs: e.abs,
      pdf: e.pdf,
      theory,
      why,
      abstract: e.summary,
      saved: new Date().toISOString(),
    });
    startPaperJob(id, `${e.id}${e.version}`);
    res.json({ ok: true, ...result });
  } catch (err) {
    fail(res, err);
  }
});

/** "Download again": fetch a shelf paper's PDF anew and convert it. Writes only data/grow-papers/<id>/. */
router.post("/grow/papers/:id/fetch", async (req, res) => {
  try {
    const id = req.params.id;
    if (typeof id !== "string" || !PAPER_ID_RE.test(id)) throw new BadInput("not a paper id");
    const paper = (await readGrow()).project.papers.find((p) => p.id === id && !p.missing);
    if (!paper || !ARXIV_ID_RE.test(paper.arxiv)) throw new GrowInputError("that paper isn't on the research shelf");
    res.json({ ok: true, started: startPaperJob(id, paper.arxiv) });
  } catch (err) {
    fail(res, err);
  }
});

/** Accept on a discovery card: docs/discoveries/<id>.md and grow.json, one commit. */
router.put("/grow/discovery", async (req, res) => {
  try {
    const body = obj(req.body, "body");
    const theory = idOf(body.theory, "theory");
    if (!theory) throw new BadInput("theory is required");
    const result = await saveDiscovery(authorOf(body.author), {
      theory,
      title: line(body.title, "title", MAX.title, true),
      what: text(body.what, "what", MAX.prose, true),
      why: text(body.why, "why", MAX.prose),
      sources: arr(body.sources, "sources", MAX.sources).map((s, k) => line(s, `sources[${k}]`, MAX.source, true)),
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    fail(res, err);
  }
});

function sourceOf(v: unknown): { kind: TrainingSourceKind; id: string } {
  const src = obj(v, "source");
  if (src.kind !== "theory" && src.kind !== "proof" && src.kind !== "discovery") {
    throw new BadInput("source.kind must be theory, proof or discovery");
  }
  const id = idOf(src.id, "source.id");
  if (!id) throw new BadInput("source.id is required");
  return { kind: src.kind, id };
}

/** Accept on a card of several examples from one source: one commit to training/waiting.jsonl. */
router.put("/grow/training-batch", async (req, res) => {
  try {
    const body = obj(req.body, "body");
    const pairs = arr(body.examples, "examples", MAX.batch).map((e0, k) => {
      const e = obj(e0, `examples[${k}]`);
      return {
        question: text(e.question, `examples[${k}].question`, MAX.question, true),
        answer: text(e.answer, `examples[${k}].answer`, MAX.answer, true),
      };
    });
    res.json({ ok: true, ...(await addTrainingExamples(authorOf(body.author), sourceOf(body.source), pairs)) });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * "Draft examples": the running engine writes up to DRAFT_MAX examples from
 * a supported proof or a discovery; they land as waiting. The page closing
 * the request stops the engine.
 */
router.post("/grow/draft", async (req, res) => {
  const stop = new AbortController();
  res.on("close", () => stop.abort());
  try {
    const body = obj(req.body, "body");
    if (body.kind !== "proof" && body.kind !== "discovery") throw new BadInput("kind must be proof or discovery");
    const id = idOf(body.id, "id");
    if (!id) throw new BadInput("id is required");
    const n = body.n ?? 4;
    if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > DRAFT_MAX) {
      throw new BadInput(`n must be a whole number from 1 to ${DRAFT_MAX}`);
    }
    const result = await draftExamples(body.kind, id, n as number, stop.signal);
    res.json({ ok: true, ...result });
  } catch (err) {
    if (stop.signal.aborted) return;
    fail(res, err);
  }
});

export default router;
