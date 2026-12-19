import { Router, type Response } from "express";
import path from "node:path";
import { readEngineConfig, modelStatus, probeEngine, pickEngineModelId } from "../lib/models.js";
import { createJob, getJob, type Job } from "../lib/jobs.js";
import {
  readWebuiDefaultModel,
  setWebuiDefaultModel,
  startModelInstall,
} from "../lib/modelInstaller.js";
import { SwitchError, startSwitch } from "../lib/engineSwitch.js";
import { readEnvFile, getValue } from "../lib/envFile.js";
import {
  ACCEPTED_FORMATS,
  REFUSED_FORMATS,
  ImportError,
  cancelImport,
  finishImport,
  importStatus,
  listImported,
  startImport,
  useImported,
  writeSlice,
} from "../lib/modelImport.js";

const router = Router();
const REPO = process.env.KRULL_REPO ?? "/workspace";

/* One install at a time: two curls resuming the same shard would corrupt it. */
let installJobId: string | null = null;

function runningInstall(): Job | undefined {
  const job = installJobId ? getJob(installJobId) : undefined;
  if (!job || job.phase === "done" || job.phase === "failed") return undefined;
  return job;
}

async function strataKey(): Promise<string | undefined> {
  const env = await readEnvFile(path.join(REPO, ".env"));
  return getValue(env, "KRULL_STRATA_KEY") || undefined;
}

/**
 * The model card: the engine the hardware check picked (from .env), whether
 * it serves, and Open WebUI's current default. The Strata key is used for
 * the probe and never returned.
 */
router.get("/models", async (_req, res) => {
  const engine = await readEngineConfig();
  const [model, chatDefault] = await Promise.all([
    modelStatus(engine, engine.backend === "strata" ? await strataKey() : undefined),
    readWebuiDefaultModel(),
  ]);
  res.json({
    model,
    chatDefault,
    installJobId: runningInstall()?.id ?? null,
    hostCommand: engine.backend ? "./krull install-model" : "./krull start",
  });
});

router.post("/models/install", async (_req, res) => {
  const engine = await readEngineConfig();
  if (engine.backend !== "llamacpp") {
    res.status(409).json({
      error:
        engine.backend === "strata"
          ? "This machine runs Strata, which installs on the host: run ./krull install-model."
          : engine.backend === "halogen"
            ? "This machine runs Halogen, whose pack downloads on the host: run ./krull install-model."
            : engine.backend === "vulkan" || engine.backend === "crucible"
              ? "An imported model is active, so there is nothing to install."
            : "No engine detected yet: run ./krull start on the host first.",
    });
    return;
  }
  const running = runningInstall();
  if (running) {
    res.json({ jobId: running.id, key: engine.model });
    return;
  }
  const job = createJob("model", engine.model);
  installJobId = job.id;
  startModelInstall(job, engine);
  res.json({ jobId: job.id, key: engine.model });
});

/** Point Open WebUI's default model at the id the engine reports. */
router.post("/models/chat-default", async (_req, res) => {
  const engine = await readEngineConfig();
  const probe = await probeEngine(
    engine,
    engine.backend === "strata" ? await strataKey() : undefined,
  );
  const modelId = pickEngineModelId(probe.modelIds, engine);
  if (probe.status !== "ready" || !modelId) {
    res.status(409).json({ error: "The engine is not serving a model yet." });
    return;
  }
  try {
    await setWebuiDefaultModel(modelId);
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
    return;
  }
  res.json({ ok: true, modelId });
});

/* ---------- Import a model from a folder (modelImport.ts) ---------- */

/** Errors carry their status; anything else is a 500 with its message. */
function sendError(res: Response, err: unknown): void {
  if (err instanceof ImportError) {
    res.status(err.status).json({ error: err.message, ...err.body });
    return;
  }
  res.status(err instanceof SwitchError ? 409 : 500).json({ error: (err as Error).message });
}

router.get("/models/import/formats", (_req, res) => {
  res.json({ accepted: ACCEPTED_FORMATS, refused: REFUSED_FORMATS });
});

/**
 * ?preview=1: classify, name and disk only, nothing kept. Otherwise open (or
 * resume) the import. The page sends the file list and the files' first bytes
 * as one octet-stream, which no parser in index.ts touches; JSON is the list alone.
 */
router.post("/models/import", async (req, res) => {
  try {
    res.json(await startImport(req.is("application/octet-stream") ? req : (req.body ?? {}), req.query.preview !== "1"));
  } catch (err) {
    if (!req.complete) res.setHeader("Connection", "close");
    sendError(res, err);
  }
});

router.get("/models/import/:id", async (req, res) => {
  try {
    res.json(await importStatus(req.params.id));
  } catch (err) {
    sendError(res, err);
  }
});

/**
 * One slice of one file, streamed to disk as the repo owner. The body is
 * never parsed: index.ts skips the JSON parser for this route.
 */
router.put("/models/import/:id/file", async (req, res) => {
  const len = req.get("content-length");
  try {
    res.json(
      await writeSlice(req.params.id, req.query.path, req.query.offset, len === undefined ? null : Number(len), req),
    );
  } catch (err) {
    // Stop reading a body we refused; the client sees the status.
    if (!req.complete) res.setHeader("Connection", "close");
    sendError(res, err);
  }
});

router.post("/models/import/:id/finish", async (req, res) => {
  try {
    await finishImport(req.params.id);
    res.status(202).json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

router.delete("/models/import/:id", async (req, res) => {
  try {
    await cancelImport(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

router.get("/models/imported", async (_req, res) => {
  try {
    res.json(await listImported());
  } catch (err) {
    sendError(res, err);
  }
});

/** Starts the switch; GET /engine says how it is going and how it ended. */
router.post("/models/imported/:name/use", async (req, res) => {
  try {
    await useImported(req.params.name, req.query.uncensored === "1", typeof req.query.addon === "string" ? req.query.addon : "");
    res.status(202).json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

/** Back to the starter model. */
router.post("/models/starter/use", async (_req, res) => {
  try {
    await startSwitch(["--starter"]);
    res.status(202).json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
