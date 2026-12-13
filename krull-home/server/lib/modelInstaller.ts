/**
 * Install Qwen4 for the llama.cpp engine from inside krull-home, and point
 * Open WebUI's default model at what the engine serves.
 *
 * The install runs scripts/install-model.sh, the same script `./krull
 * install-model` runs on the host, the way the library installer runs the
 * download-* scripts (bash in /workspace). Two things make the container
 * differ from the host, and both are handled here rather than in the script:
 *
 *   - install-model.sh always runs detect-backend.sh --write first, and the
 *     container cannot see what the host sees (no nvidia-smi, never
 *     Darwin). So the script gets KRULL_ENV_FILE pointing at a throwaway
 *     copy of .env: the detection it writes never reaches the real .env,
 *     and if it picks anything but llamacpp the job stops before the first
 *     byte is downloaded.
 *   - Strata cannot be installed from a container at all (`strata launch`
 *     runs on the host), so only llamacpp is accepted. The picker shows the
 *     host command for Strata instead.
 *
 * The script runs as the repo owner with root dropped (ISSUE-008): it
 * lives in the bind-mounted repo the host user can write. Root keeps only
 * the krull-llm restart through the Docker API.
 *
 * Progress: the script writes no state file, so the job polls the two shard
 * files against their expected sizes. The script's ERROR: lines go to
 * stdout (stderr is curl's progress meter), so failures are read from there.
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { getContainerState, restartContainer } from "./docker.js";
import { type Job, pushEvent } from "./jobs.js";
import { readEnvFile, getValue } from "./envFile.js";
import { type EngineConfig, ggufShards, shardBytesOnDisk } from "./models.js";
import { type Owner, OwnerError, dropTo, handOver, repoOwner, runNodeAsOwner } from "./repoOwner.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";
const WEBUI_URL = process.env.WEBUI_INTERNAL_URL ?? "http://krull-webui:8080";
const LLM_CONTAINER = "krull-llm";

/**
 * The throwaway .env, made and removed by the repo owner, never by root:
 * the folder is the owner's, so a root write, chown or rm -r inside it could
 * be sent through a symlink the owner swaps in. Reads {op, base, env?, dir?}
 * on stdin. "make" creates base/krull-install-XXXXXX (0700) holding a copy
 * of env (O_CREAT | O_EXCL | O_NOFOLLOW, 0600) and prints the folder;
 * "remove" deletes such a folder. The owner reads .env with its own rights.
 */
const TEMP_ENV = `
const fs = require("fs"), path = require("path");
const C = fs.constants;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { buf += d; });
process.stdin.on("end", () => {
  let dir = null;
  try {
    const op = JSON.parse(buf);
    if (op.op === "remove") {
      if (path.dirname(op.dir) !== op.base || !/^krull-install-[A-Za-z0-9]{6}$/.test(path.basename(op.dir))) throw new Error("not an install temp folder");
      fs.rmSync(op.dir, { recursive: true, force: true });
      return;
    }
    dir = fs.mkdtempSync(path.join(op.base, "krull-install-"));
    const text = fs.readFileSync(op.env);
    const fd = fs.openSync(path.join(dir, ".env"), C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
    try { fs.writeSync(fd, text); } finally { fs.closeSync(fd); }
    process.stdout.write(dir);
  } catch (e) {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
    process.stderr.write(String((e && e.message) || e));
    process.exit(1);
  }
});
`;

const TEMP_BASE = os.tmpdir();
const TEMP_DIR_RE = /^krull-install-[A-Za-z0-9]{6}$/;

/** Make the owner's throwaway .env; resolves to its folder. */
async function makeTempEnv(owner: Owner): Promise<string> {
  const r = await runNodeAsOwner(owner, TEMP_ENV, JSON.stringify({ op: "make", base: TEMP_BASE, env: path.join(REPO, ".env") }));
  const dir = r.stdout.trim();
  if (r.code !== 0 || path.dirname(dir) !== TEMP_BASE || !TEMP_DIR_RE.test(path.basename(dir))) {
    throw new Error(r.stderr.trim() || `exit ${r.code}`);
  }
  return dir;
}

/** Remove it again, as the owner. Never throws. */
async function removeTempEnv(owner: Owner, dir: string): Promise<void> {
  await runNodeAsOwner(owner, TEMP_ENV, JSON.stringify({ op: "remove", base: TEMP_BASE, dir })).catch(() => undefined);
}

/** Resolves true when `cmd --version` runs. */
function hasCommand(cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(cmd, ["--version"], { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

export function startModelInstall(job: Job, engine: EngineConfig): void {
  // Fire-and-forget: the job's event stream is what the caller watches.
  void runModelInstall(job, engine).catch((err) => {
    pushEvent(job, {
      phase: "failed",
      error: `install crashed: ${(err as Error).message}`,
      timestamp: Date.now(),
    });
  });
}

async function runModelInstall(job: Job, engine: EngineConfig): Promise<void> {
  const fail = (error: string) =>
    pushEvent(job, { phase: "failed", error, timestamp: Date.now() });

  if (engine.backend !== "llamacpp") {
    fail("Only the llama.cpp engine installs from here. Run ./krull install-model on the host.");
    return;
  }
  // install-model.sh reads the Hugging Face listing with python3. An image
  // built before python3 was added to the Dockerfile lacks it, and the
  // script would then report every shard as missing from the listing.
  if (!(await hasCommand("python3"))) {
    fail(
      "This krull-home image has no python3, which the install script needs. " +
        "Run ./krull install-model on the host, or rebuild krull-home first.",
    );
    return;
  }

  const shards = ggufShards(engine);
  const total = shards.reduce((a, s) => a + (s.expectedBytes ?? 0), 0);
  const progress = async (message?: string) => {
    const have = await shardBytesOnDisk(shards);
    const bytes = have.reduce((a, b) => a + b, 0);
    pushEvent(job, {
      phase: "downloading",
      percent: total > 0 ? Math.min(100, Math.floor((bytes / total) * 100)) : undefined,
      bytes,
      total,
      message,
      timestamp: Date.now(),
    });
  };
  await progress("Checking the model files…");

  let owner: Owner;
  try {
    owner = await repoOwner();
  } catch (err) {
    const why = err instanceof OwnerError ? err.message : (err as Error).message;
    fail(`Installs from this page are refused because nothing can run as the repo owner (${why}). Run ./krull install-model on the host.`);
    return;
  }
  await handOver(shards.map((s) => s.path));

  // The throwaway .env the script's detection writes to: made by the repo
  // owner, who runs the script (TEMP_ENV).
  let tmpDir: string;
  try {
    tmpDir = await makeTempEnv(owner);
  } catch (err) {
    fail(`could not read .env: ${(err as Error).message}`);
    return;
  }
  const tmpEnv = path.join(tmpDir, ".env");

  const child = spawn("bash", ["scripts/install-model.sh"], {
    cwd: REPO,
    env: { ...process.env, HOME: "/tmp", KRULL_REPO: REPO, KRULL_ENV_FILE: tmpEnv },
    stdio: ["ignore", "pipe", "pipe"],
    ...dropTo(owner),
  });

  let stdoutBuf = "";
  let stdoutTail: string[] = [];
  let scriptError = "";
  let message = "Starting…";
  let stoppedBecause = "";

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuf += chunk.toString();
    let nl: number;
    while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      stdoutTail = [...stdoutTail, line].slice(-6);
      const backend = /^KRULL_BACKEND=(.*)$/.exec(line);
      if (backend && backend[1] !== "llamacpp") {
        stoppedBecause =
          `Inside the container the hardware check picked "${backend[1]}", but .env says llamacpp. ` +
          "Nothing was downloaded. Run ./krull install-model on the host.";
        child.kill("SIGTERM");
      }
      const dl = /^\[\+\] Downloading (\S+)/.exec(line);
      if (dl) {
        const n = shards.findIndex((s) => s.file === dl[1]);
        message = n >= 0 ? `Downloading file ${n + 1} of ${shards.length}` : `Downloading ${dl[1]}`;
      }
      if (/^\[\+\] \S+ complete/.test(line)) message = "Checking the model files…";
      if (line.startsWith("ERROR:")) scriptError = line.replace(/^ERROR:\s*/, "");
    }
  });
  child.stderr.on("data", () => {
    /* curl's progress meter; progress comes from the file sizes instead */
  });

  const poll = setInterval(() => void progress(message).catch(() => {}), 1000);

  // 'close' can follow 'error', so only the first of them reports.
  let finished = false;
  child.on("error", (err) => {
    if (finished) return;
    finished = true;
    clearInterval(poll);
    void removeTempEnv(owner, tmpDir);
    fail(`spawn failed: ${err.message}`);
  });

  child.on("close", async (code) => {
    if (finished) return;
    finished = true;
    clearInterval(poll);
    await removeTempEnv(owner, tmpDir);
    if (stoppedBecause) {
      fail(stoppedBecause);
      return;
    }
    if (code !== 0) {
      fail(scriptError || `install-model.sh exited ${code}: ${stdoutTail.join(" · ")}`);
      return;
    }
    const have = await shardBytesOnDisk(shards);
    if (!shards.every((s, i) => s.expectedBytes === null || have[i] === s.expectedBytes)) {
      fail("The download finished but the file sizes do not match. Click Install again to resume.");
      return;
    }
    await progress("Model files complete");

    // Start the engine the way the library restarts kiwix after a ZIM
    // lands. krull-llm only exists once ./krull start has run with the
    // cpu compose profile; otherwise that is the next step.
    if ((await getContainerState(LLM_CONTAINER)) === "missing") {
      pushEvent(job, {
        phase: "done",
        message: "Installed. Run ./krull start to start the engine.",
        timestamp: Date.now(),
      });
      return;
    }
    pushEvent(job, {
      phase: "restarting",
      message: `Starting ${LLM_CONTAINER}`,
      timestamp: Date.now(),
    });
    try {
      await restartContainer(LLM_CONTAINER);
    } catch (err) {
      fail(`Installed, but ${LLM_CONTAINER} did not start: ${(err as Error).message}`);
      return;
    }
    pushEvent(job, {
      phase: "done",
      message: "Installed. The engine is loading the model; this takes a minute or two.",
      timestamp: Date.now(),
    });
  });
}

/**
 * Open WebUI's API key. ./krull setup provisions it into .env as
 * KRULL_WEBUI_API_KEY (litellm/config.yaml reads it from the environment).
 */
async function readWebuiApiKey(): Promise<string | null> {
  const env = await readEnvFile(path.join(REPO, ".env"));
  return getValue(env, "KRULL_WEBUI_API_KEY") || null;
}

async function webuiRequest(
  apiKey: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    return await fetch(`${WEBUI_URL}/api/v1/configs/models`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Open WebUI's current default model, or null when it can't be read. */
export async function readWebuiDefaultModel(): Promise<string | null> {
  const apiKey = await readWebuiApiKey();
  if (!apiKey) return null;
  try {
    const res = await webuiRequest(apiKey, "GET");
    if (!res.ok) return null;
    const cfg = (await res.json()) as { DEFAULT_MODELS?: unknown };
    return typeof cfg.DEFAULT_MODELS === "string" ? cfg.DEFAULT_MODELS : null;
  } catch {
    return null;
  }
}

/**
 * Make `modelId` (the id the engine reports at /v1/models) the default for
 * new chats in Open WebUI. Read-modify-write, so unrelated keys
 * (PINNED_MODELS, MODEL_ORDER_LIST, …) survive. Throws on failure: this is
 * the action the user clicked.
 */
export async function setWebuiDefaultModel(modelId: string): Promise<void> {
  const apiKey = await readWebuiApiKey();
  if (!apiKey) {
    throw new Error("KRULL_WEBUI_API_KEY is not in .env; run ./krull setup first.");
  }
  // Without the current config, a POST would reset the keys it leaves out.
  let current: Record<string, unknown>;
  try {
    const res = await webuiRequest(apiKey, "GET");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    current = (await res.json()) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`could not read Open WebUI's model settings: ${(err as Error).message}`);
  }
  let res: Response;
  try {
    res = await webuiRequest(apiKey, "POST", { ...current, DEFAULT_MODELS: modelId });
  } catch (err) {
    throw new Error(`Open WebUI did not answer: ${(err as Error).message}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Open WebUI refused (${res.status}): ${text.slice(-200)}`);
  }
}
