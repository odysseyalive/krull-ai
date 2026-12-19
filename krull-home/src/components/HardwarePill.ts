import { fetchHardware, type Hardware } from "../lib/api";
import { toast } from "./Toast";

/**
 * Compact hardware indicator that lives in the top nav beside the
 * Update button. Tells the user at a glance whether inference will
 * run on GPU or CPU, and how much memory they have left to play
 * with — so they can spot OOM risk before it bites them.
 *
 * Visual:
 *   [GPU gauge] 12.4 GB free
 *   [CPU gauge] 22.1 GB free
 *
 * The gauge is a tiny SVG ring that fills clockwise as memory gets
 * used, colored amber when healthy, shifting toward red as free
 * memory drops below 30% / 15% of total.
 *
 * GPU or CPU comes from the engine the hardware check picked (.env
 * KRULL_BACKEND): strata, halogen, crucible and vulkan mean GPU, llamacpp CPU. A
 * vulkan engine that fell back to the CPU says so, once as a toast too. The
 * gauge is always system RAM. The pill polls /api/system/hardware on mount and
 * then every 15 s so the gauge stays roughly current as the engine
 * loads the model. The server-side detector caches for 10 s so this is
 * cheap.
 */

const POLL_MS = 15_000;

function formatGb(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1);
}

interface GaugeInput {
  used: number;
  total: number;
}

function gaugeColor(freeFraction: number): string {
  // Healthy: amber. Warning (<30% free): soft red. Critical (<15% free): danger.
  if (freeFraction < 0.15) return "var(--danger)";
  if (freeFraction < 0.3) return "#e28c5c";
  return "var(--accent)";
}

function renderGauge({ used, total }: GaugeInput): SVGElement {
  const svgNs = "http://www.w3.org/2000/svg";
  const size = 22;
  const stroke = 2.6;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const usedFraction = total > 0 ? Math.min(1, Math.max(0, used / total)) : 0;
  const freeFraction = 1 - usedFraction;
  const dash = usedFraction * c;
  const color = gaugeColor(freeFraction);

  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("class", "hardware-pill__gauge");

  const track = document.createElementNS(svgNs, "circle");
  track.setAttribute("cx", String(size / 2));
  track.setAttribute("cy", String(size / 2));
  track.setAttribute("r", String(r));
  track.setAttribute("fill", "none");
  track.setAttribute("stroke", "rgba(255,255,255,0.09)");
  track.setAttribute("stroke-width", String(stroke));

  const fill = document.createElementNS(svgNs, "circle");
  fill.setAttribute("cx", String(size / 2));
  fill.setAttribute("cy", String(size / 2));
  fill.setAttribute("r", String(r));
  fill.setAttribute("fill", "none");
  fill.setAttribute("stroke", color);
  fill.setAttribute("stroke-width", String(stroke));
  fill.setAttribute("stroke-linecap", "round");
  fill.setAttribute("stroke-dasharray", `${dash} ${c}`);
  // Start the stroke at 12 o'clock and run clockwise as usage grows.
  fill.setAttribute(
    "transform",
    `rotate(-90 ${size / 2} ${size / 2})`,
  );

  svg.append(track, fill);
  return svg;
}

export function HardwarePill(): HTMLElement {
  const el = document.createElement("div");
  el.className = "hardware-pill";
  el.setAttribute("role", "status");
  el.setAttribute("aria-label", "Hardware status");

  const label = document.createElement("span");
  label.className = "hardware-pill__label";
  label.textContent = "…";

  const detail = document.createElement("span");
  detail.className = "hardware-pill__detail";
  detail.textContent = "";

  // Placeholder ring that will be replaced on first fetch.
  const gaugeSlot = document.createElement("span");
  gaugeSlot.className = "hardware-pill__gauge-slot";
  gaugeSlot.append(renderGauge({ used: 0, total: 1 }));

  el.append(gaugeSlot, label, detail);

  // The last CPU-fallback warning shown, so a poll doesn't repeat it.
  let warned: string | undefined;

  function paint(hw: Hardware) {
    el.classList.remove("hardware-pill--gpu", "hardware-pill--cpu", "hardware-pill--err", "hardware-pill--warn");
    const total = hw.ram.totalBytes;
    const avail = hw.ram.availableBytes;
    const ramLine = `${formatGb(avail)} GB available of ${formatGb(total)} GB RAM`;
    gaugeSlot.replaceChildren(renderGauge({ used: total - avail, total }));
    detail.textContent = `${formatGb(avail)} GB free`;
    if (hw.engine.gpu === "strata") {
      // The hardware check found a GPU Strata runs on. It records no GPU
      // name or VRAM, so the gauge stays on system RAM.
      el.classList.add("hardware-pill--gpu");
      el.title = `GPU inference with Strata${hw.engine.variant ? ` (${hw.engine.variant} pack)` : ""} — ${ramLine}`;
      label.textContent = "GPU";
      return;
    }
    if (hw.engine.gpu === "halogen" || hw.engine.gpu === "crucible") {
      // Halogen (the shipped pack or an imported model) or Crucible on the AMD Strix Halo GPU (unified memory).
      el.classList.add("hardware-pill--gpu");
      el.title = `GPU inference with ${hw.engine.gpu === "crucible" ? "Crucible" : "Halogen"} on AMD Strix Halo — ${ramLine}`;
      label.textContent = "GPU";
      return;
    }
    if (hw.engine.gpu === "vulkan") {
      // An imported GGUF on llama.cpp's Vulkan build, which falls back to the CPU without an error.
      const warning = hw.engine.warning;
      el.classList.add(warning ? "hardware-pill--warn" : "hardware-pill--gpu");
      el.title = `${warning ?? "GPU inference with llama.cpp (Vulkan)"} — ${ramLine}`;
      label.textContent = warning ? "GPU not in use" : "GPU";
      if (warning && warning !== warned) toast(warning, "error", 12_000);
      warned = warning;
      return;
    }
    el.classList.add("hardware-pill--cpu");
    el.title = hw.engine.backend
      ? `CPU inference with llama.cpp — ${ramLine}`
      : `Engine not detected yet (run ./krull start) — ${ramLine}`;
    label.textContent = "CPU";
  }

  async function refresh(): Promise<void> {
    try {
      const { hardware } = await fetchHardware();
      paint(hardware);
    } catch {
      label.textContent = "—";
      detail.textContent = "detection failed";
      el.classList.add("hardware-pill--err");
    }
  }

  void refresh();
  // Background poll so the gauge tracks the engine loading the model.
  const timer = window.setInterval(() => void refresh(), POLL_MS);
  // When the host element is removed (page transitions, etc.), drop
  // the timer to avoid a leaked poll.
  const observer = new MutationObserver(() => {
    if (!document.body.contains(el)) {
      window.clearInterval(timer);
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  return el;
}
