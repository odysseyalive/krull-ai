/**
 * The loop at the top of the Autopoiesis page: the nine steps by which
 * Krull turns what it learns into a new version of itself, and back to the
 * start. Row one runs 1 to 4 left to right, row two 5 to 9 right to left,
 * and an arrow from 9 goes up to 1 for the next round. Steps 5 to 7 sit in
 * a dashed amber zone: the model is unloaded and the GPU trains. On a
 * phone the steps stack in order.
 *
 * Plain HTML and CSS (a grid; the arrows are pseudo-elements), so each step
 * is a real button: it scrolls to that step's panel. Each one says whether
 * it partly works, is ready to try, or is not set up yet, from the page's real state (a step that
 * works shows no chip: Krull is in beta, so working is the default)
 * where there is one, and the step Krull is on is marked.
 */

/** What the engine switch in the top bar reports (its `krull:engine` event), or unknown until it does. */
export type EngineState = "running" | "stopped" | "starting" | "stopping" | "missing" | "unknown";

export interface LoopState {
  theories: number;
  /** Papers on the research shelf; null or absent while unknown. */
  papers?: number | null;
  /** null while the training set loads or when it can't be read. */
  training: { waiting: number; approved: number; used: number } | null;
  /** Approved examples are shown to Krull before it answers (no training). */
  promptExamples?: boolean;
  engine: EngineState;
  /** Versions on disk to switch between; null while loading. */
  versions: number | null;
  /** The step Krull is on, or null. */
  current: number | null;
  /** Training runs on this machine (GrowRuns.ts); null while loading or unreadable. */
  train: { trained: boolean; converted: boolean; running: boolean; runs: number } | null;
  /** Whether any version has a proof-suite score; null while loading. */
  scored: boolean | null;
}

/** "ready": set up and can be tried, but has never run on this machine. */
type Works = "works" | "partly" | "ready" | "not-yet" | "unknown";

interface Step {
  n: number;
  title: string;
  tools: string;
  /** Desktop column and row, phone row. */
  col: number;
  row: number;
  arrow: "right" | "left" | "none";
}

const STEPS: Step[] = [
  { n: 1, title: "Ask & discover", tools: "Talk with Krull · SearXNG, web reader", col: 1, row: 1, arrow: "right" },
  { n: 2, title: "Gather sources", tools: "Library (Kiwix), arXiv · PDF → text", col: 2, row: 1, arrow: "right" },
  { n: 3, title: "Theories & proofs", tools: "Grow documents in git · Krull tests each proof", col: 3, row: 1, arrow: "right" },
  { n: 4, title: "Build a training set", tools: "Findings → examples · STaR from proofs · or shown in the prompt", col: 4, row: 1, arrow: "none" },
  { n: 5, title: "Unload Krull", tools: "Engine stop · frees memory", col: 5, row: 3, arrow: "left" },
  { n: 6, title: "Train a LoRA", tools: "PEFT, TRL · from examples (SFT) or preferences (DPO)", col: 4, row: 3, arrow: "left" },
  { n: 7, title: "Merge & convert", tools: "PEFT merge · halogen quant → .hgn", col: 3, row: 3, arrow: "left" },
  { n: 8, title: "Wake & score", tools: "New version loaded · proofs, lm-eval", col: 2, row: 3, arrow: "left" },
  { n: 9, title: "Keep or roll back", tools: "You decide · versions kept on disk", col: 1, row: 3, arrow: "none" },
];

const WORKS_LABEL: Record<Works, string> = {
  works: "",
  partly: "partly works",
  ready: "ready to try",
  "not-yet": "not set up yet",
  unknown: "unknown",
};

const ENGINE_LABEL: Record<EngineState, string> = {
  running: "Engine on",
  stopped: "Engine off: unloaded",
  starting: "Engine starting",
  stopping: "Engine stopping",
  missing: "No engine container",
  unknown: "Engine state unknown",
};

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Each step's state and its one-line detail, from the page's state. */
function stateOf(n: number, s: LoopState): { works: Works; detail: string } {
  switch (n) {
    case 1:
      return { works: "works", detail: "Open the chat and ask" };
    case 2:
      return { works: "works", detail: s.papers ? `${plural(s.papers, "paper")} on the research shelf` : "Library, arXiv, research shelf" };
    case 3:
      return { works: "works", detail: s.theories ? plural(s.theories, "theory", "theories") : "No theories yet" };
    case 4: {
      if (!s.training) return { works: "works", detail: "Krull drafts or self-trains, you approve" };
      const total = s.training.waiting + s.training.approved + s.training.used;
      const prompt = s.promptExamples ? " · shown in its answers" : "";
      return {
        works: "works",
        detail: total ? `${s.training.waiting} waiting · ${s.training.approved} approved${prompt}` : "No examples yet · Krull drafts or self-trains, you approve",
      };
    }
    case 5:
      return {
        works: s.engine === "unknown" ? "unknown" : "works",
        detail: `${ENGINE_LABEL[s.engine]} · use the Engine switch in the top bar`,
      };
    case 6:
      if (s.train?.running) return { works: s.train.trained ? "works" : "ready", detail: "Training now; Krull is asleep" };
      return s.train?.trained
        ? { works: "works", detail: "A run finished on this machine" }
        : { works: "ready", detail: "Examples or preferences · set up, never run on this machine" };
    case 7:
      if (s.train?.converted) return { works: "works", detail: "A trained version reached data/models" };
      return { works: "ready", detail: s.train?.trained ? "Merge & quant are next" : "Set up; never run on this machine" };
    case 8:
      return { works: "works", detail: s.scored ? "Proof scores below" : "No scores yet" };
    default:
      return {
        works: "works",
        detail: s.versions === null ? "Switch versions below" : `${plural(s.versions, "version")} on disk`,
      };
  }
}

export function GrowLoop(onPick: (step: number) => void): { el: HTMLElement; update: (s: LoopState) => void } {
  const wrap = el("div", "grow-loop");
  const grid = el("div", "grow-loop__grid");
  grid.setAttribute("role", "list");
  grid.setAttribute("aria-label", "The Autopoiesis loop, nine steps");

  const zone = el("div", "grow-loop__zone");
  zone.setAttribute("aria-hidden", "true");
  zone.append(el("span", "grow-loop__zone-label", "Model unloaded · the GPU trains"));
  grid.append(zone);

  const nodes = new Map<number, { cell: HTMLElement; btn: HTMLButtonElement; chip: HTMLElement; detail: HTMLElement; here: HTMLElement }>();
  for (const s of STEPS) {
    const cell = el("div", "grow-loop__cell");
    cell.setAttribute("role", "listitem");
    cell.style.setProperty("--d-col", String(s.col));
    cell.style.setProperty("--d-row", String(s.row));
    cell.style.setProperty("--m-row", String(s.n));
    cell.dataset.arrow = s.arrow;
    if (s.n === 9) cell.dataset.last = "true";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = s.n === 9 ? "grow-loop__step grow-loop__step--decision" : "grow-loop__step";
    const head = el("span", "grow-loop__head");
    head.append(el("span", "grow-loop__num", String(s.n)), el("span", "grow-loop__title", s.title));
    const here = el("span", "grow-loop__here", "Krull is here");
    here.hidden = true;
    const chip = el("span", "grow-loop__chip");
    const detail = el("span", "grow-loop__detail");
    btn.append(head, el("span", "grow-loop__tools", s.tools));
    if (s.n >= 5 && s.n <= 7) btn.append(el("span", "visually-hidden", "(the model is unloaded and the GPU trains)"));
    if (s.n === 9) btn.append(el("span", "grow-loop__yours", "Your decision"));
    btn.append(chip, detail, here);
    btn.addEventListener("click", () => onPick(s.n));
    cell.append(btn);
    grid.append(cell);
    nodes.set(s.n, { cell, btn, chip, detail, here });
  }

  // The turn from 4 down to 5, and the way back from 9 up to 1.
  const turn = el("div", "grow-loop__turn");
  turn.setAttribute("aria-hidden", "true");
  const down = el("div", "grow-loop__down");
  down.setAttribute("aria-hidden", "true");
  const back = el("div", "grow-loop__back");
  back.setAttribute("aria-hidden", "true");
  back.append(el("span", "grow-loop__back-label", "next round"));
  const again = el("p", "grow-loop__again", "↑ Then back to step 1, for the next round.");
  grid.append(turn, down, back, again);
  wrap.append(grid);

  function update(s: LoopState): void {
    for (const step of STEPS) {
      const node = nodes.get(step.n)!;
      const { works, detail } = stateOf(step.n, s);
      node.btn.dataset.works = works;
      node.chip.textContent = WORKS_LABEL[works];
      node.chip.hidden = !WORKS_LABEL[works];
      node.detail.textContent = detail;
      const on = s.current === step.n;
      node.cell.classList.toggle("grow-loop__cell--current", on);
      node.here.hidden = !on;
      if (on) node.btn.setAttribute("aria-current", "step");
      else node.btn.removeAttribute("aria-current");
    }
  }

  return { el: wrap, update };
}

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
