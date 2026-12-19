/**
 * Switching models and starting the engine, from the page alone.
 *
 * scripts/switch-engine.sh does the work, and needs `docker compose` with the
 * repo at its path on the host (compose hands the relative binds to the host's
 * daemon). This image has neither, so the script runs in a container of its
 * own, from the krull-updater image, which has compose. The container's name is
 * the lock: Docker refuses a second one. It runs as the repo owner, whose
 * files the script writes, plus the Docker socket's group.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { docker } from "./docker.js";
import { DOCKER_SOCK, ownerWrite, repoOwner } from "./repoOwner.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";
const STATUS = path.join(REPO, "data", ".engine-status");
const HELPER = "krull-engine-switch";

/** The switch cannot start now; the message says why. */
export class SwitchError extends Error {}

export interface SwitchStatus {
  phase: "idle" | "running" | "complete" | "failed";
  message: string;
  timestamp?: string;
}

async function writeStatus(phase: SwitchStatus["phase"], message: string): Promise<void> {
  await ownerWrite(STATUS, JSON.stringify({ phase, message, timestamp: new Date().toISOString() }), "replace");
}

async function readStatus(): Promise<SwitchStatus> {
  try {
    return JSON.parse(await fs.readFile(STATUS, "utf8")) as SwitchStatus;
  } catch {
    return { phase: "idle", message: "" };
  }
}

async function helperExists(): Promise<boolean> {
  try {
    await docker.getContainer(HELPER).inspect();
    return true;
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return false;
    throw err;
  }
}

let starting = false;

export async function switchStatus(): Promise<SwitchStatus> {
  const s = await readStatus();
  if (s.phase !== "running" || starting || (await helperExists().catch(() => true))) return s;
  // The script ends its status before its container goes, so read it again.
  const last = await readStatus();
  return last.phase === "running" ? { ...last, phase: "failed", message: "The switch was interrupted. Try it again." } : last;
}

/** Run scripts/switch-engine.sh with `args`; returns once it is under way. */
export async function startSwitch(args: string[]): Promise<void> {
  if (starting) throw new SwitchError("Krull is already switching models.");
  starting = true;
  try {
    const updater = await docker.getContainer("krull-updater").inspect();
    const hostDir = updater.Config.Labels["com.docker.compose.project.working_dir"];
    const project = updater.Config.Labels["com.docker.compose.project"];
    // Compose fills ${HOME} into the proxy's mounts, so it must be the host's.
    const proxy = await docker.getContainer("krull-sse-proxy").inspect();
    const home = proxy.Config.Env.find((e) => e.startsWith("KRULL_HOST_HOME="))?.slice("KRULL_HOST_HOME=".length);
    if (!hostDir || !project || !home) throw new Error("the Krull containers do not say where Krull is on this computer");
    const owner = await repoOwner();
    const sock = await fs.stat(DOCKER_SOCK);

    let helper;
    try {
      helper = await docker.createContainer({
        name: HELPER,
        Image: updater.Image,
        Entrypoint: ["bash", `${hostDir}/scripts/switch-engine.sh`],
        Cmd: args,
        User: `${owner.uid}:${owner.gid}`,
        WorkingDir: hostDir,
        Env: [`HOME=${home}`, `COMPOSE_PROJECT_NAME=${project}`, "DOCKER_CONFIG=/tmp/.docker"],
        HostConfig: {
          AutoRemove: true,
          Binds: [`${hostDir}:${hostDir}`, `${DOCKER_SOCK}:${DOCKER_SOCK}`],
          GroupAdd: [String(sock.gid)],
        },
      });
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 409) throw new SwitchError("Krull is already switching models.");
      throw err;
    }
    await writeStatus("running", "Starting");
    try {
      await helper.start();
    } catch (err) {
      await helper.remove({ force: true }).catch(() => undefined);
      await writeStatus("failed", `The switch did not start: ${(err as Error).message}`);
      throw err;
    }
  } finally {
    starting = false;
  }
}
