import {
  fetchModels,
  installModel,
  setChatDefault,
  setEngine,
  streamJob,
  type ModelsPayload,
  type ModelStatus,
} from "../lib/api";
import { toast } from "./Toast";

/**
 * The model card. Krull runs an imported model, or the starter model
 * Qwen4-35B-A3B when none is imported, on the engine the hardware check
 * picked when ./krull start ran (Halogen on an AMD Strix Halo with
 * 48 GiB+ unified memory, Strata on another supported GPU, llama.cpp on
 * the CPU; an imported GGUF on llama.cpp, GPU or CPU). There is no engine chooser: the card states the
 * facts from .env and offers the one action that fits.
 *
 *   llama.cpp, not installed  → Install (runs scripts/install-model.sh here)
 *   Halogen pack not installed,
 *   Strata, or not detected   → the host command, with a Copy button
 *   ready                     → Set as chat default (Open WebUI)
 *
 * The Halogen pack downloads on the host, as Strata installs there: the
 * in-container installer (modelInstaller.ts) tracks llama.cpp's two shards
 * and restarts krull-llm, so it accepts llamacpp only.
 */

const STATE_BADGE: Record<ModelStatus["state"], string> = {
  ready: "Ready",
  loading: "Loading",
  "files-present": "Installed",
  partial: "Partly downloaded",
  "not-installed": "Not installed",
  "engine-down": "Not running",
  "not-detected": "Not detected",
};

const PACK_LABEL: Record<string, string> = {
  compact: "Compact pack",
  balanced: "Balanced pack",
  ultra: "Ultra pack",
};

function engineFacts(m: ModelStatus): string {
  const parts: string[] = [];
  if (m.backend === "llamacpp") {
    parts.push("llama.cpp (CPU)");
    if (m.variant && !m.imported) parts.push(m.variant.startsWith("UD-IQ3") ? `Unsloth 3-bit ${m.variant}` : m.variant);
  } else if (m.backend === "strata") {
    parts.push("Strata (GPU)");
    if (m.variant) parts.push(PACK_LABEL[m.variant] ?? m.variant);
  } else if (m.backend === "vulkan") {
    parts.push("llama.cpp (GPU)");
  } else if (m.backend === "halogen") {
    parts.push("Halogen (AMD Strix Halo GPU)");
  } else if (m.backend === "crucible") {
    parts.push("Crucible (AMD Strix Halo GPU)");
  }
  if (m.imported) parts.push("imported");
  if (m.context) parts.push(`${Math.round(m.context / 1024)}K context`);
  return `Runs on: ${parts.join(" · ")}`;
}

/** Decimal GB, the way the download sizes are published. */
function gb(n: number): string {
  return `${n.toFixed(2)} GB`;
}

function sizeChip(m: ModelStatus): string {
  if (m.downloadParts.length === 0) return "";
  return m.downloadParts.map((p) => gb(p.gb)).join(" + ");
}

function sizeLine(m: ModelStatus): string {
  if (m.downloadParts.length === 0) return "";
  return `Download: ${m.downloadParts.map((p) => `${gb(p.gb)} ${p.label}`).join(" + ")}.`;
}

async function copyText(text: string, source: HTMLElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // No clipboard API over plain http on a LAN address: select and copy.
    const range = document.createRange();
    range.selectNodeContents(source);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    const ok = document.execCommand("copy");
    sel?.removeAllRanges();
    return ok;
  }
}

export function ModelPicker(): HTMLElement {
  const wrap = document.createElement("section");
  wrap.className = "model-picker";

  const head = document.createElement("div");
  head.className = "model-picker__head";
  const eyebrow = document.createElement("p");
  eyebrow.className = "section__eyebrow";
  eyebrow.textContent = "Model";
  const title = document.createElement("h2");
  title.className = "section__title";
  title.textContent = "The brain";
  const sub = document.createElement("p");
  sub.className = "model-picker__sub";
  sub.textContent =
    "Krull runs the model you choose, so import yours below. Until you do, it uses the starter model, Qwen4-35B-A3B, on the engine it picked from your hardware when ./krull start ran.";
  head.append(eyebrow, title, sub);
  wrap.append(head);

  const grid = document.createElement("div");
  grid.className = "model-grid model-grid--single";
  wrap.append(grid);

  const loading = document.createElement("p");
  loading.className = "form-status";
  loading.textContent = "Loading the model…";
  grid.append(loading);

  let stopStream: (() => void) | null = null;
  const onChange = (): void => {
    if (document.body.contains(wrap)) void refresh();
    else window.removeEventListener("krull:models-changed", onChange);
  };
  window.addEventListener("krull:models-changed", onChange);
  void refresh();

  async function refresh() {
    try {
      const data = await fetchModels();
      grid.replaceChildren(renderCard(data));
    } catch (err) {
      const msg = document.createElement("p");
      msg.className = "form-status";
      msg.textContent = `Failed to load the model: ${(err as Error).message}`;
      grid.replaceChildren(msg);
    }
  }

  function renderCard(data: ModelsPayload): HTMLElement {
    const m = data.model;
    const isChatDefault = !!m.engineModelId && data.chatDefault === m.engineModelId;
    const card = document.createElement("article");
    const stateClass = isChatDefault
      ? "model-card--active"
      : m.state === "ready" || m.state === "files-present" || m.state === "loading"
        ? "model-card--installed"
        : "model-card--available";
    card.className = `model-card ${stateClass}`;
    card.dataset.key = m.key;

    const top = document.createElement("div");
    top.className = "model-card__top";
    const labelRow = document.createElement("div");
    labelRow.className = "model-card__label-row";
    const label = document.createElement("h3");
    label.className = "model-card__label";
    label.textContent = m.label;
    labelRow.append(label);
    const chip = sizeChip(m);
    if (chip) {
      const size = document.createElement("span");
      size.className = "model-card__vram";
      size.textContent = chip;
      labelRow.append(size);
    }
    const facts = document.createElement("p");
    facts.className = "model-card__desc";
    facts.textContent = m.backend
      ? engineFacts(m)
      : "No engine detected yet. Run ./krull start on the host; it checks the hardware and picks the engine.";
    top.append(labelRow, facts);
    const size = sizeLine(m);
    if (size) {
      const sizeEl = document.createElement("p");
      sizeEl.className = "model-card__best-for";
      sizeEl.textContent = size;
      top.append(sizeEl);
    }
    if (m.state === "partial" && m.files && m.files.total > 0) {
      const part = document.createElement("p");
      part.className = "model-card__best-for";
      part.textContent = `${gb(m.files.bytes / 1e9)} of ${gb(m.files.total / 1e9)} on disk. Install resumes where it stopped.`;
      top.append(part);
    }

    const progress = document.createElement("div");
    progress.className = "krull-progress model-card__progress";
    const fill = document.createElement("div");
    fill.className = "krull-progress__fill";
    const pLabel = document.createElement("div");
    pLabel.className = "krull-progress__label";
    progress.append(fill, pLabel);

    const status = document.createElement("div");
    status.className = "model-card__status";
    const badge = document.createElement("span");
    const healthy = m.state === "ready" || m.state === "loading" || m.state === "files-present";
    badge.className = `model-card__badge${
      isChatDefault ? " model-card__badge--active" : healthy ? "" : " model-card__badge--pending"
    }`;
    badge.textContent = isChatDefault ? "Chat default" : STATE_BADGE[m.state];
    status.append(badge);

    const bottom = document.createElement("div");
    bottom.className = "model-card__bottom";
    bottom.append(status);

    const missing = m.state === "not-installed" || m.state === "partial";
    const canInstallHere = m.backend === "llamacpp" && missing;
    if (m.state === "ready") {
      const action = document.createElement("button");
      action.type = "button";
      action.className = `btn btn--sm ${isChatDefault ? "btn--ghost" : "btn--primary"}`;
      action.textContent = isChatDefault ? "Chat default" : "Set as chat default";
      action.disabled = isChatDefault;
      action.title = `Open WebUI starts new chats on ${m.engineModelId ?? m.label}.`;
      action.addEventListener("click", () => void handleChatDefault(action));
      bottom.append(action);
    } else if (canInstallHere) {
      const action = document.createElement("button");
      action.type = "button";
      action.className = "btn btn--sm btn--primary";
      action.textContent = m.state === "partial" ? "Resume install" : "Install";
      action.addEventListener("click", () => void handleInstall(card, action));
      bottom.append(action);
      if (data.installJobId) attach(data.installJobId, card, action);
    } else if (
      m.backend === "strata" ||
      (m.backend === "halogen" && missing) ||
      m.state === "not-detected"
    ) {
      // Strata and the Halogen pack install on the host.
      bottom.append(commandRow(data.hostCommand));
    } else if (m.state === "files-present") {
      const action = document.createElement("button");
      action.type = "button";
      action.className = "btn btn--sm btn--primary";
      action.textContent = "Load the model";
      action.addEventListener("click", () => void handleStart(action));
      bottom.append(action);
    }

    card.append(top, progress, bottom);
    return card;
  }

  function commandRow(text: string): HTMLElement {
    const row = document.createElement("div");
    row.className = "model-card__command";
    const hint = document.createElement("span");
    hint.className = "model-card__command-hint";
    hint.textContent = "On the host:";
    const code = document.createElement("code");
    code.className = "env-field__key";
    code.textContent = text;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "btn btn--ghost btn--sm";
    copy.textContent = "Copy";
    copy.setAttribute("aria-label", `Copy ${text}`);
    copy.addEventListener("click", async () => {
      const ok = await copyText(text, code);
      toast(ok ? `Copied ${text}` : "Copy failed; select the command and copy it.", ok ? "success" : "error");
    });
    row.append(hint, code, copy);
    return row;
  }

  async function handleChatDefault(button: HTMLButtonElement) {
    button.disabled = true;
    button.textContent = "Setting…";
    try {
      const { modelId } = await setChatDefault();
      toast(`Open WebUI now starts chats on ${modelId}.`, "success");
      await refresh();
    } catch (err) {
      toast(`Couldn't set the chat default: ${(err as Error).message}`, "error", 6000);
      button.disabled = false;
      button.textContent = "Set as chat default";
    }
  }

  /** The top bar's Engine switch follows the start and says how it ended. */
  async function handleStart(button: HTMLButtonElement) {
    button.disabled = true;
    button.textContent = "Loading…";
    try {
      await setEngine("start");
      window.dispatchEvent(new CustomEvent("krull:engine-refresh"));
    } catch (err) {
      toast(`Couldn't load the model: ${(err as Error).message}`, "error", 8000);
      await refresh();
    }
  }

  async function handleInstall(card: HTMLElement, button: HTMLButtonElement) {
    button.disabled = true;
    button.textContent = "Starting…";
    try {
      const { jobId } = await installModel();
      attach(jobId, card, button);
    } catch (err) {
      toast(`Install failed: ${(err as Error).message}`, "error", 6000);
      button.disabled = false;
      button.textContent = "Install";
    }
  }

  /** Stream an install job into the card's progress strip. */
  function attach(jobId: string, card: HTMLElement, button: HTMLButtonElement) {
    const pLabel = card.querySelector(".krull-progress__label") as HTMLElement | null;
    const pFill = card.querySelector(".krull-progress__fill") as HTMLElement | null;
    card.classList.add("model-card--pulling", "model-card--pulling-determinate");
    button.disabled = true;
    stopStream?.();
    const stop = streamJob(jobId, async (ev) => {
      if (ev.phase === "downloading" || ev.phase === "queued") {
        if (typeof ev.percent === "number") {
          if (pFill) pFill.style.width = `${ev.percent}%`;
          button.textContent = `Installing ${ev.percent}%`;
        }
        if (pLabel && typeof ev.bytes === "number" && ev.total) {
          pLabel.textContent = `${ev.message ? `${ev.message} · ` : ""}${gb(ev.bytes / 1e9)} / ${gb(ev.total / 1e9)}`;
        } else if (pLabel && ev.message) {
          pLabel.textContent = ev.message;
        }
      } else if (ev.phase === "restarting") {
        if (pLabel) pLabel.textContent = ev.message ?? "Starting the engine…";
      } else if (ev.phase === "done" || ev.phase === "failed") {
        stop();
        stopStream = null;
        card.classList.remove("model-card--pulling", "model-card--pulling-determinate");
        if (ev.phase === "done") toast(ev.message ?? "Installed.", "success", 7000);
        else toast(`Install failed: ${ev.error ?? "unknown error"}`, "error", 8000);
        window.dispatchEvent(new CustomEvent("krull:models-changed"));
      }
    });
    stopStream = stop;
  }

  return wrap;
}
