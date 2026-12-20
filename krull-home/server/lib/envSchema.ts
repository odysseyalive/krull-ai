/**
 * Schema describing well-known .env keys: their group, type, default, and
 * the help text shown next to the input. Pulled from .env.sample. Unknown
 * keys still appear in the editor as a "Custom" group with raw text inputs.
 *
 * The `affects` array on each field is load-bearing: on save, the env route
 * recreates exactly the union of affected containers so the running config
 * matches what the page shows. Compose passes most of these as `${VAR}`
 * interpolations baked at create-time, so a *recreate* (not a plain restart)
 * is what actually applies a changed value — see routes/env.ts.
 *
 * `readOnly` fields are written by scripts/detect-backend.sh on the host
 * (./krull start). The page shows them; the env route refuses to write them.
 */
export type EnvFieldKind = "text" | "number" | "secret";

export interface EnvField {
  key: string;
  label: string;
  description: string;
  kind: EnvFieldKind;
  default?: string;
  group: string;
  /** Container names that should be recreated when this key changes. */
  affects: string[];
  /**
   * Per-container override of the environment variable NAME this key maps to
   * inside that container, when compose renames it. Defaults to the key
   * itself. Example: OLLAMA_NUM_CTX is passed to krull-ollama as
   * OLLAMA_CONTEXT_LENGTH, so it declares { "krull-ollama": "OLLAMA_CONTEXT_LENGTH" }.
   */
  containerEnvNames?: Record<string, string>;
  /** Shown but never written from the page: the hardware check owns it. */
  readOnly?: boolean;
}

const DETECTED =
  "Set by the hardware check (scripts/detect-backend.sh) when ./krull start runs.";
const LEGACY = "Legacy (Ollama)";
const LEGACY_NOTE =
  "Deprecated Ollama path only (compose profile legacy-ollama, ./krull pull-model with KRULL_ALLOW_OLLAMA=1).";

export const ENV_SCHEMA: EnvField[] = [
  {
    key: "KRULL_BACKEND",
    label: "Inference engine",
    description: `strata (GPU), halogen (AMD Strix Halo GPU with 48 GiB+ unified memory, or an imported .hgn model), vulkan (an imported GGUF on the GPU, with llama.cpp), crucible (an imported Mistral 5 Nano, on an AMD Strix Halo GPU) or llamacpp (CPU). ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_MODEL",
    label: "Default model",
    description: `The model Krull installs and serves. ${DETECTED}`,
    kind: "text",
    default: "qwen4-35b-a3b",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_MODEL_VARIANT",
    label: "Model variant",
    description: `Strata pack (compact, balanced, ultra) or the llama.cpp quant (UD-IQ3_XXS). ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_CONTEXT",
    label: "Context window",
    description: `Tokens the engine holds per request. ${DETECTED}`,
    kind: "number",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_ACTIVE_MODEL",
    label: "Imported model",
    description:
      "The imported model in data/models/<name>/ the engine serves; empty means the shipped model. Set by Use this model under Import a model, and read by the hardware check.",
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_MODEL_FILE",
    label: "Model file",
    description: `The imported model's file (or the shipped Halogen pack's) relative to data/models, which the engine loads. ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_UNCENSORED",
    label: "Uncensored version",
    description:
      "1 uses the uncensored version of the active imported model, when its folder has an add-on for it; empty or 0 the normal one. The buttons under Imported models set it. Applies when you turn the engine off and on in the top bar.",
    kind: "text",
    group: "Engine",
    affects: [],
  },
  {
    key: "KRULL_ADDON",
    label: "LoRA add-on",
    description:
      "Another LoRA add-on of the active imported GGUF, by its path in the model's folder; empty for none. The buttons under Imported models set it. Applies when you turn the engine off and on in the top bar.",
    kind: "text",
    group: "Engine",
    affects: [],
  },
  {
    key: "KRULL_LORA_FILE",
    label: "LoRA add-on in use",
    description: `The add-on llama.cpp loads with the model, relative to data/models. ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_THINKING_LEVEL",
    label: "Thinking level",
    description:
      "How hard an imported GGUF with thinking levels thinks when a request does not say: low, medium, high, or another level the model has; default leaves it to the model. Empty means medium, where the model has it. Higher is slower. Applies when you turn the engine off and on in the top bar.",
    kind: "text",
    group: "Engine",
    affects: [],
  },
  {
    key: "KRULL_REASONING_EFFORT",
    label: "Thinking level in use",
    description: `The thinking level llama.cpp starts with, when the model has levels. ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_MAX_THINKING_TOKENS",
    label: "Thinking limit",
    description:
      "How many tokens a reply may think before the engine ends the thinking and the model answers; a model can loop in its thinking for an hour. Empty means the suggested limit: a quarter of the context window, 32768 at most, and none for a model that cannot think. Used by Halogen and by llama.cpp on the GPU; not by llama.cpp on the CPU, Strata or Crucible. Applies when you turn the engine off and on in the top bar.",
    kind: "number",
    group: "Engine",
    affects: [],
  },
  {
    key: "KRULL_THINKING_LIMIT",
    label: "Thinking limit in use",
    description: `Thinking tokens a reply may use; empty for a model that cannot think. ${DETECTED}`,
    kind: "number",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_THINKING_SAMPLING",
    label: "Sampling with thinking on",
    description:
      "model uses the model's own sampling when it thinks (below), which loops less; krull keeps the proxy's own, as before: temperature 0, raised only when the model repeats the same call. Empty means model. Halogen only; with thinking off Krull always keeps temperature 0. Applies when you turn the engine off and on in the top bar.",
    kind: "text",
    group: "Engine",
    affects: [],
  },
  {
    key: "KRULL_MODEL_SAMPLING",
    label: "Model's own sampling",
    description: `The sampling the model's makers give, from generation_config.json beside the model, else the GGUF's general.sampling metadata; engine-defaults when it names none. ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_SHOW_THINKING",
    label: "Show thinking in OpenCode",
    description:
      "1 shows OpenCode the model's thinking as it streams and sends it back with the next step; 0 hides it. Empty means shown, except for a model that cannot think. Applies when you turn the engine off and on in the top bar.",
    kind: "text",
    group: "Engine",
    affects: [],
  },
  {
    key: "KRULL_OPENCODE_THINKING",
    label: "Thinking shown in OpenCode",
    description: `1 when OpenCode is shown the thinking, 0 when not. ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_GGUF_CPU",
    label: "Imported GGUFs on the CPU",
    description:
      "1 keeps an imported GGUF on the CPU even when it fits the GPU; empty lets the hardware check choose. Applies when you turn the engine off and on in the top bar.",
    kind: "text",
    group: "Engine",
    affects: [],
  },
  {
    key: "KRULL_GPU_MEM_GIB",
    label: "GPU memory (GiB)",
    description:
      "How much memory the GPU has, in whole GiB, for an imported GGUF. Only needed where the driver does not report it, as on Intel Arc. Applies when you turn the engine off and on in the top bar.",
    kind: "number",
    group: "Engine",
    affects: [],
  },
  {
    key: "KRULL_DRAFT_FILE",
    label: "Draft model file",
    description: `The imported GGUF's draft model relative to data/models, used on the GPU to write faster. ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_HALOGEN_DIR",
    label: "Halogen model folder",
    description: `The one data/models folder krull-halogen mounts: the imported model's, or the shipped pack's. ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "UPSTREAM_API",
    label: "Engine API",
    description: `The API the SSE proxy speaks to the engine. ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "UPSTREAM_URL",
    label: "Engine URL",
    description: `Where the SSE proxy and Open WebUI reach the engine (OpenAI API, ends in /v1). ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "UPSTREAM_TIMEOUT_SECONDS",
    label: "Engine timeout",
    description: `SSE proxy read timeout in seconds: 3600 on llama.cpp, empty keeps the proxy's defaults. ${DETECTED}`,
    kind: "number",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "COMPOSE_PROFILES",
    label: "Compose profiles",
    description: `cpu starts the krull-llm container, vulkan krull-llm-vulkan, halogen krull-halogen, crucible krull-crucible; legacy-ollama starts Ollama. ${DETECTED}`,
    kind: "text",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_LLM_FLAGS",
    label: "llama.cpp flags",
    description:
      "llama-server tuning flags on the CPU as one string (threads, GPU layers, reasoning format). Applies when you turn the engine off and on in the top bar: the flags are part of the container's command, which a save cannot change.",
    kind: "text",
    default: "-ngl 0 -t 4 --jinja -lm mmap -lzm on --reasoning-format deepseek -np 1 -ub 2048 --cache-ram 4096",
    group: "Engine",
    affects: [],
  },
  {
    key: "KRULL_LLM_IMAGE",
    label: "llama.cpp image",
    description: "The pinned llama.cpp server image krull-llm runs. Change it in .env by hand.",
    kind: "text",
    default: "ghcr.io/ggml-org/llama.cpp:server-b13043",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_VULKAN_FLAGS",
    label: "llama.cpp GPU flags",
    description:
      "llama-server tuning flags for an imported GGUF on the GPU, as one string. Applies when you turn the engine off and on in the top bar.",
    kind: "text",
    default: "--jinja --reasoning-format deepseek -np 1 -ub 1024 --cache-ram 8192",
    group: "Engine",
    affects: [],
  },
  {
    key: "KRULL_VULKAN_IMAGE",
    label: "llama.cpp GPU image",
    description: "The pinned llama.cpp Vulkan server image krull-llm-vulkan runs. Change it in .env by hand.",
    kind: "text",
    default:
      "ghcr.io/ggml-org/llama.cpp:server-vulkan-b13499@sha256:0c0197ce4c7f9fdf6f5fb75dd5092d9826e052fa935c4e2bb6f335ef819baf5b",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_LLM_HOST_PORT",
    label: "llama.cpp host port",
    description: "Host loopback port for krull-llm or krull-llm-vulkan (scripts/krull-codex uses it). Change it in .env by hand.",
    kind: "number",
    default: "8091",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_STRATA_PORT",
    label: "Strata port",
    description: "Host port Strata serves on. Change it in .env by hand, then run ./krull start.",
    kind: "number",
    default: "8080",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  {
    key: "KRULL_STRATA_KEY",
    label: "Strata API key",
    description: "Generated by ./krull install-model on Strata machines.",
    kind: "secret",
    group: "Engine",
    affects: [],
    readOnly: true,
  },
  // NOTE: AGENT_MAX_PARALLEL, KRULL_AGENT_TOKEN_BUDGET and KRULL_AGENT_TIMEOUT_SECONDS
  // were removed — they were written to the per-session meta JSON but no consumer
  // (proxy, krull-claude launcher, or Claude Code) ever read them.
  {
    key: "WEBUI_SECRET_KEY",
    label: "Open WebUI secret key",
    description:
      "Used for session tokens. Generate a real value for any non-local deployment.",
    kind: "secret",
    default: "changeme-generate-a-real-key",
    group: "Security",
    affects: ["krull-webui"],
  },
  {
    key: "LITELLM_MASTER_KEY",
    label: "LiteLLM master key",
    description: "API key Claude Code uses to authenticate with the gateway.",
    kind: "secret",
    default: "sk-local-dev-key",
    group: "Security",
    affects: ["krull-litellm"],
  },
  {
    key: "PHOTON_COUNTRY_CODE",
    label: "Geocoding country",
    description:
      "Restrict Photon geocoding to one region: a country code or name (us, de, japan) or a continent (europe). Only regions with a prebuilt Photon index work. Leave empty for worldwide (~60 GB download).",
    kind: "text",
    default: "",
    group: "Geocoding",
    affects: ["krull-photon"],
  },
  {
    key: "FAA_EDITION",
    label: "FAA chart edition",
    description:
      "FAA VFR Sectional Chart edition date. Updates every 56 days. Check aeronav.faa.gov/visual.",
    kind: "text",
    default: "03-19-2026",
    group: "FAA charts",
    affects: ["krull-tileserver"],
  },
  // Legacy Ollama path. Ollama no longer starts by default, and nothing in
  // krull-home pulls or re-tunes Ollama models any more. OLLAMA_NUM_CTX no
  // longer reaches the SSE proxy: compose passes it KRULL_CONTEXT under that
  // name, so a save here must not recreate the proxy with the legacy value.
  {
    key: "OLLAMA_MODEL",
    label: "Ollama model",
    description: `Model ./krull pull-model pulls when given no argument. ${LEGACY_NOTE}`,
    kind: "text",
    group: LEGACY,
    affects: [],
  },
  {
    key: "OLLAMA_NUM_CTX",
    label: "Ollama context window",
    description: `Token context window Ollama loads models with. ${LEGACY_NOTE}`,
    kind: "number",
    default: "131072",
    group: LEGACY,
    affects: ["krull-ollama"],
    containerEnvNames: { "krull-ollama": "OLLAMA_CONTEXT_LENGTH" },
  },
  {
    key: "OLLAMA_PREFERRED_QUANT",
    label: "Preferred quantization",
    description: `Quantized variant ./krull pull-model tries first (e.g. q4_0). ${LEGACY_NOTE}`,
    kind: "text",
    default: "q4_0",
    group: LEGACY,
    affects: [],
  },
  {
    key: "OLLAMA_FLASH_ATTENTION",
    label: "Flash attention",
    description: `Ollama flash attention (1 = on); required for a quantized KV cache. ${LEGACY_NOTE}`,
    kind: "text",
    default: "1",
    group: LEGACY,
    affects: ["krull-ollama"],
  },
  {
    key: "OLLAMA_KV_CACHE_TYPE",
    label: "KV cache quantization",
    description: `Ollama KV cache quantization (q8_0, q4_0, f16). ${LEGACY_NOTE}`,
    kind: "text",
    default: "q8_0",
    group: LEGACY,
    affects: ["krull-ollama"],
  },
  {
    key: "OLLAMA_NUM_PARALLEL",
    label: "Parallel request slots",
    description: `Requests Ollama serves at once; each slot needs its own KV cache. ${LEGACY_NOTE}`,
    kind: "number",
    default: "1",
    group: LEGACY,
    affects: ["krull-ollama"],
  },
  {
    key: "OLLAMA_TEMPERATURE",
    label: "Temperature",
    description: `Baked into a model by ./krull pull-model. ${LEGACY_NOTE}`,
    kind: "number",
    default: "0.8",
    group: LEGACY,
    affects: [],
  },
  {
    key: "OLLAMA_TOP_P",
    label: "Top P",
    description: `Baked into a model by ./krull pull-model. ${LEGACY_NOTE}`,
    kind: "number",
    default: "0.8",
    group: LEGACY,
    affects: [],
  },
  {
    key: "OLLAMA_TOP_K",
    label: "Top K",
    description: `Baked into a model by ./krull pull-model. ${LEGACY_NOTE}`,
    kind: "number",
    default: "20",
    group: LEGACY,
    affects: [],
  },
  {
    key: "OLLAMA_PRESENCE_PENALTY",
    label: "Presence penalty",
    description: `Baked into a model by ./krull pull-model. ${LEGACY_NOTE}`,
    kind: "number",
    default: "1.5",
    group: LEGACY,
    affects: [],
  },
  {
    key: "OLLAMA_NUM_PREDICT",
    label: "Max response tokens",
    description: `Baked into a model by ./krull pull-model. ${LEGACY_NOTE}`,
    kind: "number",
    default: "4096",
    group: LEGACY,
    affects: [],
  },
  {
    key: "KRULL_ALLOW_OLLAMA",
    label: "Allow ./krull pull-model",
    description: "Set to 1 to allow the deprecated Ollama pull path from the command line.",
    kind: "text",
    group: LEGACY,
    affects: [],
  },
];

export function affectedContainersFor(changedKeys: string[]): string[] {
  const out = new Set<string>();
  for (const k of changedKeys) {
    const field = ENV_SCHEMA.find((f) => f.key === k);
    if (field) for (const c of field.affects) out.add(c);
  }
  return [...out];
}

export function isReadOnlyKey(key: string): boolean {
  return ENV_SCHEMA.some((f) => f.key === key && f.readOnly === true);
}
