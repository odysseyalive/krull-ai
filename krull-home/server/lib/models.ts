/**
 * The model Krull installs (Qwen4-35B-A3B) and the state of the engine
 * that serves it.
 *
 * There is no choice to make here. scripts/detect-backend.sh runs on the
 * host (./krull start, ./krull update, ./krull install-model) and writes
 * the engine it picked into .env:
 *   KRULL_BACKEND        strata | llamacpp | vulkan | halogen | crucible
 *                        (vulkan: llama.cpp on the GPU, imported GGUFs only;
 *                        crucible: an imported Mistral 5 Nano only)
 *   KRULL_MODEL          qwen4-35b-a3b, or on crucible the id the engine
 *                        knows the chosen version by (-ablit: uncensored)
 *   KRULL_MODEL_VARIANT  Strata pack (compact|balanced|ultra) or GGUF quant
 *   KRULL_CONTEXT        context window in tokens
 *   UPSTREAM_URL         the engine's OpenAI API base (ends in /v1)
 *   KRULL_MODEL_FILE     an imported model's file (or the shipped Halogen
 *                        pack's), relative to data/models
 * KRULL_ACTIVE_MODEL (an imported model, data/models/<name>/) is written by
 * the Settings page's "Use this model" (modelImport.ts), never by the check.
 * This module only reads those keys and asks the engine whether it is up.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { readEnvFile, getValue } from "./envFile.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";
/* krull-llm, the llama.cpp llama-server container, on the compose network. */
const LLM_URL = process.env.KRULL_LLM_URL ?? "http://krull-llm:8090";
/* krull-llm-vulkan, the same server on the GPU. */
const VULKAN_URL = process.env.KRULL_VULKAN_URL ?? "http://krull-llm-vulkan:8090";
/* krull-halogen, halogen-flash-server's OpenAI API, on the compose network. */
const HALOGEN_URL = process.env.KRULL_HALOGEN_URL ?? "http://krull-halogen:8731";
/* krull-crucible, Crucible's OpenAI API. It answers only to this name and port. */
const CRUCIBLE_URL = process.env.KRULL_CRUCIBLE_URL ?? "http://krull-crucible:8790";

export const DEFAULT_MODEL = "qwen4-35b-a3b";
export const MODEL_LABEL = "Qwen4-35B-A3B";

export type Backend = "strata" | "llamacpp" | "vulkan" | "halogen" | "crucible";
const BACKENDS: readonly string[] = ["strata", "llamacpp", "vulkan", "halogen", "crucible"];

export interface EngineConfig {
  /** null until detect-backend.sh has written .env (./krull start). */
  backend: Backend | null;
  model: string;
  variant: string;
  context: number | null;
  upstreamUrl: string;
  /** An imported model (data/models/<name>/) the engine serves, or null for the shipped one. */
  activeModel: string | null;
  /** The engine's file relative to data/models, as detect-backend.sh wrote it (imported or shipped Halogen). */
  modelFile: string;
}

/**
 * The shipped Halogen pack (scripts/lib/krull-backend.sh: KRULL_HGN_DIR,
 * krull_hgn_files), which ./krull install-model downloads on a Strix Halo
 * the hardware check gave Halogen. Byte sizes are the Hugging Face listing
 * of peonist-ai/halogen-qwen4-35b-a3b-ht4 at the pinned revision 42183c63,
 * read 2026-12-14; install-model.sh checks the same listing.
 */
export const HGN_DIR = "halogen-qwen4-35b-a3b-ht4";
const HGN_PACK_BYTES: Record<string, number> = {
  "qwen4-35b-a3b-ht4.hgn": 18_395_858_880,
  "qwen4-35b-a3b-ht4-ngram.hgn": 20_480_459_136,
  "qwen4-35b-a3b-drafter-v2.hgn": 510_166_272,
  "qwen4-35b-a3b-vision.hgn": 893_196_800,
  "tokenizer/chat_template.jinja": 11_897,
  "tokenizer/generation_config.json": 201,
  "tokenizer/merges.txt": 3_600_846,
  "tokenizer/tokenizer.json": 13_305_274,
  "tokenizer/tokenizer_config.json": 8_645,
  "tokenizer/vocab.json": 6_970_804,
  LICENSE: 11_544,
};

/** True when the engine serves an imported model: KRULL_MODEL_FILE lies in data/models/<KRULL_ACTIVE_MODEL>/. */
export function isImported(engine: EngineConfig): boolean {
  return (
    !!engine.activeModel &&
    engine.backend !== "strata" &&
    engine.modelFile.startsWith(`${engine.activeModel}/`)
  );
}

/** True when the engine serves Mistral 5 Nano and its uncensored version is the one chosen. */
export function isUncensored(engine: EngineConfig): boolean {
  return engine.backend === "crucible" && engine.model.endsWith("-ablit");
}

/**
 * The llama.cpp GGUF shards, named the way scripts/lib/krull-backend.sh
 * (krull_gguf_shards) names them. Byte sizes are the Hugging Face listing of
 * unsloth/Qwen4-35B-A3B-GGUF, read 2026-12-07; install-model.sh checks the
 * same listing when it downloads.
 */
const GGUF_SHARD_BYTES: Record<string, [number, number]> = {
  "UD-IQ3_XXS": [17_214_963_808, 11_520_258_240],
};

/** Strata pack sizes in GB (decimal), each downloaded with the lookup table. */
const STRATA_PACK_GB: Record<string, number> = {
  compact: 11.49,
  balanced: 22.64,
  ultra: 28.08,
};
const STRATA_LOOKUP_TABLE_GB = 11.52;

/* .env values end up in a file path, so only plain names are accepted. */
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

export async function readEngineConfig(): Promise<EngineConfig> {
  const env = await readEnvFile(path.join(REPO, ".env"));
  const rawBackend = getValue(env, "KRULL_BACKEND");
  const backend = rawBackend && BACKENDS.includes(rawBackend) ? (rawBackend as Backend) : null;
  const model = getValue(env, "KRULL_MODEL") ?? "";
  const variant = getValue(env, "KRULL_MODEL_VARIANT") ?? "";
  const context = parseInt(getValue(env, "KRULL_CONTEXT") ?? "", 10);
  const active = getValue(env, "KRULL_ACTIVE_MODEL") ?? "";
  const modelFile = getValue(env, "KRULL_MODEL_FILE") ?? "";
  return {
    backend,
    model: SAFE_NAME.test(model) ? model : DEFAULT_MODEL,
    variant: SAFE_NAME.test(variant) ? variant : "",
    context: Number.isFinite(context) && context > 0 ? context : null,
    upstreamUrl: getValue(env, "UPSTREAM_URL") ?? "",
    activeModel: SAFE_NAME.test(active) && !active.startsWith(".") ? active : null,
    modelFile: /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(modelFile) ? modelFile : "",
  };
}

export interface ShardFile {
  file: string;
  path: string;
  /** Expected size, or null for a variant whose listing we do not carry. */
  expectedBytes: number | null;
}

export function ggufShards(engine: EngineConfig): ShardFile[] {
  const sizes = GGUF_SHARD_BYTES[engine.variant];
  return [1, 2].map((n, i) => {
    const file = `Qwen4-35B-A3B-${engine.variant}-0000${n}-of-00002.gguf`;
    return {
      file,
      path: path.join(REPO, "data", "models", engine.model, file),
      expectedBytes: sizes ? sizes[i] : null,
    };
  });
}

/** The GGUF Krull installs, whatever engine is in use now. */
export function starterShards(): ShardFile[] {
  return Object.entries(GGUF_SHARD_BYTES).flatMap(([variant, sizes]) =>
    sizes.map((bytes, i) => {
      const file = `Qwen4-35B-A3B-${variant}-0000${i + 1}-of-00002.gguf`;
      return { file, path: path.join(REPO, "data", "models", DEFAULT_MODEL, file), expectedBytes: bytes };
    }),
  );
}

export function hgnPackFiles(): ShardFile[] {
  return Object.entries(HGN_PACK_BYTES).map(([file, bytes]) => ({
    file,
    path: path.join(REPO, "data", "models", HGN_DIR, file),
    expectedBytes: bytes,
  }));
}

/** Bytes on disk for each shard (0 when absent). */
export async function shardBytesOnDisk(shards: ShardFile[]): Promise<number[]> {
  return Promise.all(
    shards.map(async (s) => {
      try {
        return (await fs.stat(s.path)).size;
      } catch {
        return 0;
      }
    }),
  );
}

/** What gets downloaded, in decimal GB, for the card's size line. */
export function downloadParts(engine: EngineConfig): Array<{ label: string; gb: number }> {
  if (engine.backend === "llamacpp") {
    const sizes = GGUF_SHARD_BYTES[engine.variant];
    if (!sizes) return [];
    return [
      { label: "weights", gb: sizes[0] / 1e9 },
      { label: "lookup table", gb: sizes[1] / 1e9 },
    ];
  }
  if (engine.backend === "halogen") {
    const b = HGN_PACK_BYTES;
    const rest = Object.entries(b)
      .filter(([f]) => !f.endsWith("-ht4.hgn") && !f.endsWith("-ngram.hgn"))
      .reduce((a, [, n]) => a + n, 0);
    return [
      { label: "checkpoint", gb: b["qwen4-35b-a3b-ht4.hgn"] / 1e9 },
      { label: "n-gram table", gb: b["qwen4-35b-a3b-ht4-ngram.hgn"] / 1e9 },
      { label: "draft head, vision, tokenizer", gb: rest / 1e9 },
    ];
  }
  if (engine.backend === "strata") {
    const pack = STRATA_PACK_GB[engine.variant];
    if (pack === undefined) return [];
    return [
      { label: "pack", gb: pack },
      { label: "lookup table", gb: STRATA_LOOKUP_TABLE_GB },
    ];
  }
  return [];
}

async function fetchWithTimeout(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 3000,
): Promise<{ status: number; body: unknown } | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function modelIdsOf(body: unknown): string[] {
  const data = (body as { data?: Array<{ id?: unknown }> } | null)?.data;
  if (!Array.isArray(data)) return [];
  return data
    .map((m) => m.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

export interface EngineProbe {
  /** loading = llama-server is up but still reading the weights (503). */
  status: "ready" | "loading" | "down";
  /** Model ids the engine lists at /v1/models, as the engine names them. */
  modelIds: string[];
}

/**
 * Ask the engine whether it serves. llama.cpp: /health returns ok and
 * /v1/models lists a model. Strata: {UPSTREAM_URL}/models answers 200 to
 * the API key. The key is sent only to an http(s) UPSTREAM_URL.
 */
export async function probeEngine(
  engine: EngineConfig,
  strataKey: string | undefined,
): Promise<EngineProbe> {
  if (engine.backend === "llamacpp" || engine.backend === "vulkan") {
    const base = engine.backend === "vulkan" ? VULKAN_URL : LLM_URL;
    const health = await fetchWithTimeout(`${base}/health`);
    if (!health) return { status: "down", modelIds: [] };
    if (health.status === 503) return { status: "loading", modelIds: [] };
    const ok = (health.body as { status?: unknown } | null)?.status === "ok";
    if (health.status !== 200 || !ok) return { status: "down", modelIds: [] };
    const models = await fetchWithTimeout(`${base}/v1/models`);
    const modelIds = models?.status === 200 ? modelIdsOf(models.body) : [];
    return { status: modelIds.length > 0 ? "ready" : "loading", modelIds };
  }
  if (engine.backend === "halogen" || engine.backend === "crucible") {
    // Until the model is loaded the API does not answer /v1/models.
    const res = await fetchWithTimeout(`${engine.backend === "crucible" ? CRUCIBLE_URL : HALOGEN_URL}/v1/models`);
    if (res?.status === 200) {
      const modelIds = modelIdsOf(res.body);
      return { status: modelIds.length > 0 ? "ready" : "loading", modelIds };
    }
    return { status: res ? "loading" : "down", modelIds: [] };
  }
  if (engine.backend === "strata") {
    if (!/^https?:\/\//.test(engine.upstreamUrl)) return { status: "down", modelIds: [] };
    const headers: Record<string, string> = strataKey
      ? { Authorization: `Bearer ${strataKey}` }
      : {};
    const res = await fetchWithTimeout(
      `${engine.upstreamUrl.replace(/\/+$/, "")}/models`,
      headers,
    );
    if (res?.status === 200) return { status: "ready", modelIds: modelIdsOf(res.body) };
    return { status: "down", modelIds: [] };
  }
  return { status: "down", modelIds: [] };
}

/**
 * The id to hand Open WebUI: the one the engine itself reports. llama-server
 * names the model after its file, so prefer an id that mentions the model.
 * Crucible lists the normal and the uncensored version, and only the one
 * chosen in Krull (KRULL_MODEL) is right.
 */
export function pickEngineModelId(modelIds: string[], engine: EngineConfig): string | undefined {
  if (engine.backend === "crucible") return modelIds.find((id) => id === engine.model);
  return (
    modelIds.find((id) => /qwen4/i.test(id)) ??
    modelIds.find((id) => id.toLowerCase().includes(DEFAULT_MODEL)) ??
    modelIds[0]
  );
}

export type ModelState =
  | "ready"
  | "loading"
  | "files-present"
  | "partial"
  | "not-installed"
  | "engine-down"
  | "not-detected";

export interface ModelStatus {
  key: string;
  label: string;
  backend: Backend | null;
  variant: string;
  context: number | null;
  state: ModelState;
  engineModelId?: string;
  downloadParts: Array<{ label: string; gb: number }>;
  /** llama.cpp and the shipped Halogen pack: bytes on disk vs. expected. */
  files?: { bytes: number; total: number };
  /** True when the engine serves an imported model (KRULL_ACTIVE_MODEL). */
  imported: boolean;
}

export async function modelStatus(
  engine: EngineConfig,
  strataKey: string | undefined,
): Promise<ModelStatus> {
  // An imported model the check picked up: no shipped download applies.
  const imported = isImported(engine);
  const base = {
    key: imported ? engine.activeModel! : engine.model,
    label: imported ? `${engine.activeModel!}${isUncensored(engine) ? " (uncensored)" : ""}` : MODEL_LABEL,
    backend: engine.backend,
    variant: engine.variant,
    context: engine.context,
    downloadParts: imported ? [] : downloadParts(engine),
    imported,
  };
  if (!engine.backend) return { ...base, state: "not-detected" };

  const probe = await probeEngine(engine, strataKey);
  if (probe.status === "ready") {
    return { ...base, state: "ready", engineModelId: pickEngineModelId(probe.modelIds, engine) };
  }
  if (engine.backend === "strata") return { ...base, state: "engine-down" };
  if (imported) {
    // The import is on disk (finish checked it); the engine is what is missing.
    return { ...base, state: probe.status === "loading" ? "loading" : "files-present" };
  }

  // The engine is not serving: fall back to what is on disk (the shipped
  // Halogen pack, or llama.cpp's GGUF shards).
  const shards = engine.backend === "halogen" ? hgnPackFiles() : ggufShards(engine);
  const have = await shardBytesOnDisk(shards);
  const bytes = have.reduce((a, b) => a + b, 0);
  const known = shards.every((s) => s.expectedBytes !== null);
  const total = known ? shards.reduce((a, s) => a + (s.expectedBytes ?? 0), 0) : 0;
  const complete = known
    ? shards.every((s, i) => have[i] === s.expectedBytes)
    : have.every((n) => n > 0);
  const files = { bytes, total };
  if (complete) {
    return { ...base, state: probe.status === "loading" ? "loading" : "files-present", files };
  }
  return { ...base, state: bytes > 0 ? "partial" : "not-installed", files };
}
