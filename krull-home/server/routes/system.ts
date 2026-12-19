import { Router } from "express";
import {
  engineContainerState,
  isRestartable,
  restartContainer,
  startEngine,
  stopEngine,
  type EngineContainer,
} from "../lib/docker.js";
import { detectHardware } from "../lib/hardware.js";
import { readEngineConfig } from "../lib/models.js";

const router = Router();

/**
 * Host hardware — RAM plus the engine the hardware check picked. Powers
 * the HardwarePill in the top nav so the user can see at a glance whether
 * inference runs on the GPU (Strata, Halogen, an imported GGUF on Vulkan) or
 * the CPU (llama.cpp), with a warning if it fell back to the CPU, and how much
 * memory is left. Cached for ~10 s inside detectHardware().
 */
router.get("/system/hardware", async (_req, res) => {
  try {
    const hardware = await detectHardware();
    res.json({ hardware });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

/**
 * The model engine's switch (the top bar's Engine toggle). It does what
 * ./krull engine stop|start does for the container that holds the model:
 * krull-halogen on Halogen, krull-crucible on Crucible, krull-llm on the CPU, krull-llm-vulkan for an
 * imported GGUF on the GPU (krull-llm-relay is a
 * socat forwarder that holds no memory and is left alone). Stopping frees
 * the model's memory, for training or anything else, while the rest of
 * Krull keeps running. Strata runs on the host, outside Docker, so it has
 * no switch here. One change at a time: a second request while one is
 * under way gets 409.
 */
function engineContainer(backend: string | null): EngineContainer | null {
  if (backend === "halogen") return "krull-halogen";
  if (backend === "llamacpp") return "krull-llm";
  if (backend === "vulkan") return "krull-llm-vulkan";
  if (backend === "crucible") return "krull-crucible";
  return null;
}

let engineBusy: "starting" | "stopping" | null = null;

async function engineStatus(): Promise<Record<string, unknown>> {
  const { backend } = await readEngineConfig();
  const container = engineContainer(backend);
  if (!container) return { backend, container: null, state: backend === "strata" ? "external" : "missing", health: null };
  const { state, health } = await engineContainerState(container);
  return { backend, container, state: engineBusy ?? state, health };
}

router.get("/engine", async (_req, res) => {
  try {
    res.json(await engineStatus());
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/engine/:action", async (req, res) => {
  const action = req.params.action;
  if (action !== "start" && action !== "stop") {
    res.status(404).json({ error: `unknown engine action: ${action}` });
    return;
  }
  if (engineBusy) {
    res.status(409).json({ error: `the engine is already ${engineBusy}` });
    return;
  }
  try {
    const { backend } = await readEngineConfig();
    const container = engineContainer(backend);
    if (!container) {
      res.status(409).json({
        error: backend === "strata"
          ? "Strata runs on the host, outside Docker; stop or start it with Strata's own command"
          : "no engine has been picked yet; run ./krull start",
      });
      return;
    }
    engineBusy = action === "start" ? "starting" : "stopping";
    try {
      if (action === "start") await startEngine(container);
      else await stopEngine(container);
    } finally {
      engineBusy = null;
    }
    res.json(await engineStatus());
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/restart/:container", async (req, res) => {
  const name = req.params.container;
  if (!isRestartable(name)) {
    res.status(403).json({ error: `container not in restart whitelist: ${name}` });
    return;
  }
  try {
    await restartContainer(name);
    res.json({ ok: true, container: name });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

export default router;
