import { Router } from "express";
import path from "node:path";
import { readEngineConfig, modelStatus, probeEngine, pickEngineModelId } from "../lib/models.js";
import { createJob, getJob, type Job } from "../lib/jobs.js";
import {
  readWebuiDefaultModel,
  setWebuiDefaultModel,
  startModelInstall,
} from "../lib/modelInstaller.js";
import { readEnvFile, getValue } from "../lib/envFile.js";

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
      error: engine.backend
        ? "This machine runs Strata, which installs on the host: run ./krull install-model."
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
  const modelId = pickEngineModelId(probe.modelIds);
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

export default router;
