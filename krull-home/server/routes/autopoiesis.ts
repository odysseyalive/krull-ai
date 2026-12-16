/**
 * The Autopoiesis page's training and scoring API (loop steps 5 to 8),
 * kept apart from routes/grow.ts:
 *
 *   GET  /api/grow/train          checklist, active run, runs on disk (lib/train.ts)
 *   POST /api/grow/train/start    {name, method?: "sft" | "dpo", epochs?, rank?, alpha?, lr?, maxLen?}
 *   POST /api/grow/train/cancel   stop the page's run (the checkpoint stays)
 *   GET  /api/grow/train/log      the page's run container's last lines
 *   GET  /api/grow/scores         scores per version, the scoring job (lib/growScore.ts)
 *   POST /api/grow/scores/run     {prompt?: "plain" | "examples"} score the loaded version on the proof suite
 *   POST /api/grow/scores/cancel
 *   GET  /api/grow/star           self-training's job and the proofs it could ask (lib/growStar.ts)
 *   POST /api/grow/star/run       {k?, temperature?, exactOnly?, pairs?} ask each proof K times, keep the passes
 *   POST /api/grow/star/cancel
 */
import { Router, type Response } from "express";
import { TrainError, cancelRun, runLog, startRun, trainStatus, type StartInput } from "../lib/train.js";
import { ScoreError, cancelScoring, readScores, startScoring } from "../lib/growScore.js";
import { GrowUnsafeRepoError } from "../lib/grow.js";
import { cancelStar, startStar, starStatus } from "../lib/growStar.js";

const router = Router();

function fail(res: Response, err: unknown): void {
  if (err instanceof TrainError || err instanceof ScoreError) {
    if (err.status >= 500) console.error("[autopoiesis]", err.message);
    res.status(err.status).json({ error: err.message });
  } else if (err instanceof GrowUnsafeRepoError) {
    res.status(423).json({ error: err.message });
  } else {
    console.error("[autopoiesis]", err);
    res.status(500).json({ error: (err as Error).message });
  }
}

function num(v: unknown, field: string): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "number") throw new TrainError(400, `${field} must be a number`);
  return v;
}

router.get("/grow/train", async (_req, res) => {
  try {
    res.json(await trainStatus());
  } catch (err) {
    fail(res, err);
  }
});

router.post("/grow/train/start", async (req, res) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.name !== "string") throw new TrainError(400, "name is required");
    if (b.method !== undefined && b.method !== "sft" && b.method !== "dpo") throw new TrainError(400, "method must be sft or dpo");
    const input: StartInput = {
      name: b.name,
      method: b.method as StartInput["method"],
      epochs: num(b.epochs, "epochs"),
      rank: num(b.rank, "rank"),
      alpha: num(b.alpha, "alpha"),
      lr: num(b.lr, "lr"),
      maxLen: num(b.maxLen, "maxLen"),
    };
    res.json({ ok: true, ...(await startRun(input)) });
  } catch (err) {
    fail(res, err);
  }
});

router.post("/grow/train/cancel", async (_req, res) => {
  try {
    res.json({ ok: true, ...(await cancelRun()) });
  } catch (err) {
    fail(res, err);
  }
});

router.get("/grow/train/log", async (_req, res) => {
  try {
    res.json({ log: await runLog() });
  } catch (err) {
    fail(res, err);
  }
});

router.get("/grow/scores", async (_req, res) => {
  try {
    res.json(await readScores());
  } catch (err) {
    fail(res, err);
  }
});

router.post("/grow/scores/run", async (req, res) => {
  try {
    const prompt = (req.body ?? {}).prompt ?? "plain";
    if (prompt !== "plain" && prompt !== "examples") throw new ScoreError(400, "prompt must be plain or examples");
    res.json({ ok: true, job: await startScoring(prompt) });
  } catch (err) {
    fail(res, err);
  }
});

router.post("/grow/scores/cancel", (_req, res) => {
  res.json({ ok: true, job: cancelScoring() });
});

router.get("/grow/star", async (_req, res) => {
  try {
    res.json(await starStatus());
  } catch (err) {
    fail(res, err);
  }
});

router.post("/grow/star/run", async (req, res) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const n = (v: unknown, field: string): number | undefined => {
      if (v === undefined || v === null || v === "") return undefined;
      if (typeof v !== "number") throw new ScoreError(400, `${field} must be a number`);
      return v;
    };
    for (const f of ["exactOnly", "pairs"]) {
      if (b[f] !== undefined && typeof b[f] !== "boolean") throw new ScoreError(400, `${f} must be true or false`);
    }
    res.json({
      ok: true,
      job: await startStar({
        k: n(b.k, "k"),
        temperature: n(b.temperature, "temperature"),
        exactOnly: b.exactOnly as boolean | undefined,
        pairs: b.pairs as boolean | undefined,
      }),
    });
  } catch (err) {
    fail(res, err);
  }
});

router.post("/grow/star/cancel", (_req, res) => {
  res.json({ ok: true, job: cancelStar() });
});

export default router;
