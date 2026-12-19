/**
 * Host hardware as krull-home can honestly report it: installed RAM plus
 * the inference engine the hardware check picked.
 *
 * Used by `/api/system/hardware` for the HardwarePill in the top nav.
 *
 * Design notes:
 *   - RAM: /proc/meminfo inside the krull-home container sees the host
 *     kernel's values directly. MemAvailable is the field to budget against;
 *     it includes page cache the engine could reclaim.
 *   - GPU: scripts/detect-backend.sh runs on the host, where it can see the
 *     GPU (nvidia-smi, sysfs, Apple silicon), and records its verdict in
 *     .env as KRULL_BACKEND. strata means it found a GPU Strata runs on;
 *     llamacpp means inference is on the CPU; vulkan means an imported GGUF
 *     on the GPU, unless the engine fell back to the CPU, which its log
 *     tells (docker.ts vulkanWarning). It records no GPU name or
 *     VRAM, so none is reported here; the container cannot see a Mac's GPU
 *     or run nvidia-smi, so it does not try.
 *   - Cache: a 10-second cache, belt-and-braces against accidental polling.
 */
import fs from "node:fs/promises";
import { vulkanWarning } from "./docker.js";
import { readEngineConfig, type Backend } from "./models.js";

export interface HardwareRam {
  totalBytes: number;
  availableBytes: number;
}

export interface HardwareEngine {
  /** null until ./krull start has run the hardware check. */
  backend: Backend | null;
  variant: string;
  /** "strata": a GPU Strata supports. "halogen": AMD Strix Halo with Halogen. "vulkan": llama.cpp on the GPU. "crucible": AMD Strix Halo with Crucible. "none": CPU. */
  gpu: "strata" | "halogen" | "vulkan" | "crucible" | "none";
  /** Set when the GPU engine is running the model on the CPU, in whole or in part. */
  warning?: string;
}

export interface Hardware {
  ram: HardwareRam;
  engine: HardwareEngine;
}

let cached: { at: number; value: Hardware } | null = null;
const CACHE_TTL_MS = 10_000;

export async function detectHardware(): Promise<Hardware> {
  const now = Date.now();
  if (cached && now - cached.at < CACHE_TTL_MS) {
    return cached.value;
  }
  const [ram, engine] = await Promise.all([detectRam(), readEngine()]);
  const value: Hardware = { ram, engine };
  cached = { at: now, value };
  return value;
}

async function readEngine(): Promise<HardwareEngine> {
  try {
    const cfg = await readEngineConfig();
    const warning = cfg.backend === "vulkan" ? await vulkanWarning() : null;
    return {
      backend: cfg.backend,
      variant: cfg.variant,
      gpu: cfg.backend === null || cfg.backend === "llamacpp" ? "none" : cfg.backend,
      ...(warning ? { warning } : {}),
    };
  } catch {
    return { backend: null, variant: "", gpu: "none" };
  }
}

async function detectRam(): Promise<HardwareRam> {
  try {
    const text = await fs.readFile("/proc/meminfo", "utf8");
    const parse = (name: string): number => {
      const m = text.match(new RegExp(`^${name}:\\s+(\\d+)\\s+kB`, "m"));
      return m ? parseInt(m[1], 10) * 1024 : 0;
    };
    return {
      totalBytes: parse("MemTotal"),
      availableBytes: parse("MemAvailable"),
    };
  } catch {
    return { totalBytes: 0, availableBytes: 0 };
  }
}
