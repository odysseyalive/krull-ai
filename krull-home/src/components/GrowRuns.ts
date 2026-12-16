/**
 * The Autopoiesis page's Training runs panel (loop steps 5 to 7).
 *
 * The pipeline is ./krull train (scripts/train.sh): prepare the BF16 base on
 * the host, run the LoRA (Start here, or ./krull train run), then merge and
 * quant on the host. The panel shows the host commands with a copy button,
 * a checklist computed live by the server (GET /api/grow/train), a Start
 * that stays disabled with its reason until every item passes, the run's
 * live progress from its progress file with Cancel, and the runs on disk.
 * It says plainly what has run on this machine and what never has.
 *
 * Two methods (the trainer's --method): Examples (sft) learns the approved
 * training examples; Preferences (dpo) learns the approved preference pairs,
 * leaning toward the better answer of each. A run keeps the method it started
 * with.
 */
import { toast } from "./Toast";
import type { EngineState } from "./GrowLoop";
import {
  cancelTrainRun,
  fetchTrainLog,
  fetchTrainStatus,
  startTrainRun,
  type TrainMethod,
  type TrainRun,
  type TrainStatus,
} from "../lib/api";

/** The trainer's defaults per method (train/krull_train.py DEFAULTS). */
const METHOD_DEFAULTS: Record<TrainMethod, { epochs: string; lr: string }> = {
  sft: { epochs: "3", lr: "0.0001" },
  dpo: { epochs: "1", lr: "0.000005" },
};

/** What the loop diagram needs to know about training. */
export interface TrainSummary {
  /** A run finished on this machine (an adapter was saved). */
  trained: boolean;
  /** A trained model reached data/models (merge and quant worked). */
  converted: boolean;
  running: boolean;
  runs: number;
}

const POLL_ACTIVE_MS = 5000;
const POLL_IDLE_MS = 30_000;

const STATE_LABEL: Record<TrainRun["state"], [string, string]> = {
  unprepared: ["not prepared", "warn"],
  prepared: ["ready to start", "partly"],
  running: ["running", "testing"],
  stopped: ["stopped, can resume", "warn"],
  failed: ["failed", "refuted"],
  trained: ["trained, merge next", "works"],
  merged: ["merged, quant next", "works"],
  done: ["new version made", "works"],
};

export function GrowRuns(onSummary: (s: TrainSummary | null) => void): {
  el: HTMLElement;
  setEngine: (s: EngineState) => void;
} {
  const panel = el("section", "env-group grow-panel");
  panel.id = "grow-runs";
  panel.append(
    el("h2", "kind-panel__heading", "Training runs"),
    el(
      "p",
      "kind-panel__sub",
      "This is where a skill really sinks in. A short training run changes Krull's own weights. The pipeline is set up, but it has never run on this machine yet. Everything below says what has run and what hasn't.",
    ),
  );
  const intro = proseList([
    ["What this is", "A LoRA run. It trains a small set of extra weights (an adapter) on top of Krull's full-precision BF16 weights. Then the adapter is merged in, and halogen quant turns the result into a new .hgn version for the scoreboard below."],
    ["Two ways to train", "Examples teaches Krull to give answers like your approved examples (supervised fine-tuning). Preferences teaches it to lean toward the better of two answers, from your approved preference pairs (DPO); the untouched model is its yardstick, so no second copy of the weights is loaded. Examples work best for a new skill or format. Preferences work for things easier to judge than to write."],
    ["The score to beat", "Before training, score the current version with examples in the prompt on the Scoreboard. That's what Krull already does with no training at all; a trained version that can't beat it hasn't earned its hours."],
    ["The recipe", "Standard LoRA on the BF16 weights with PEFT and TRL on PyTorch for ROCm, not QLoRA. It trains the attention layers (both kinds) and the shared expert in every layer. Qwen4's 256 routed experts are one fused tensor per layer that ordinary LoRA can't reach; --experts on the command line tries PEFT's newer way of wrapping them, which has only run on a tiny test model."],
    ["Krull sleeps while it trains", "The engine has to be off for the whole run, because training needs the memory it holds. Chat, Open WebUI and krull-claude get no answers until you turn the engine back on with the switch in the top bar. A run takes hours."],
    ["What has been tested", "The trainer and the merge ran end to end on the CPU with a tiny random model of the same architecture (resume after a stop included). The training image builds on this machine, and its PyTorch lists this GPU (gfx1151). Nothing has run on the real 35B model or on the GPU: not a run, not the merge, not halogen quant on the result."],
  ]);
  const body = el("div", "grow-train");
  panel.append(intro, body);

  let status: TrainStatus | Error | null = null;
  let engine: EngineState = "unknown";
  let name = "";
  let nameTouched = false;
  let busy: "start" | "cancel" | null = null;
  let log: { run: string; text: string } | null = null;
  let method: TrainMethod = "sft";
  const settings = { epochs: "3", rank: "16", alpha: "32", lr: "0.0001", maxLen: "4096" };
  let timer: number | null = null;
  let settingsOpen = false;
  let loads = 0;

  async function load(): Promise<void> {
    try {
      status = await fetchTrainStatus();
    } catch (err) {
      status = err as Error;
    }
    if (!(status instanceof Error) && !nameTouched) name = defaultName(status);
    // A poll never re-renders under the user's typing; their change re-renders.
    const focused = document.activeElement;
    if (!(focused instanceof HTMLInputElement && body.contains(focused))) render();
    onSummary(status instanceof Error ? null : summarize(status));
    schedule();
  }

  function schedule(): void {
    if (timer !== null) window.clearTimeout(timer);
    // Stop once the page is gone (the router replaces the whole page); the first load may come before it is shown.
    loads++;
    if (!panel.isConnected && loads > 1) return;
    const active = status && !(status instanceof Error) && status.active;
    timer = window.setTimeout(() => void load(), active ? POLL_ACTIVE_MS : POLL_IDLE_MS);
  }

  function render(): void {
    body.replaceChildren();
    if (status === null) {
      body.append(el("p", "grow-empty", "Checking what training needs…"));
      return;
    }
    if (status instanceof Error) {
      body.append(el("p", "form-status", `Couldn't read the training state: ${status.message}`));
      return;
    }
    const st = status;
    const run = st.runs.find((r) => r.name === name) ?? null;
    // A run that already started keeps its method.
    if (run?.copied != null && run.method && run.method !== method) setMethod(run.method);

    if (st.active) body.append(activeBlock(st, st.runs.find((r) => r.name === st.active?.name) ?? null));

    // Step A: the run's name and its base, on the host.
    body.append(el("h3", "grow-subhead__title", "1. Prepare the base (on the host, once)"));
    const nameField = el("div", "grow-form__field grow-train__name");
    const label = el("label", "env-field__label", "Run name (also the new version's name)");
    label.setAttribute("for", "grow-train-name");
    const input = document.createElement("input");
    input.id = "grow-train-name";
    input.className = "env-field__input";
    input.type = "text";
    input.value = name;
    input.spellcheck = false;
    input.addEventListener("change", () => {
      name = input.value.trim();
      nameTouched = true;
      render();
    });
    nameField.append(label, input);
    body.append(nameField);
    body.append(
      el("p", "grow-train__note", "Downloads the full-precision ThinkingCap-Qwen4-35B-A3B (about 72 GB, once) and applies the same Heretic edit the model you run now has, so the trained version keeps its behaviour. Several runs share one base. It also builds the training image."),
      command(`./krull train prepare --name ${name || "NAME"}`),
    );

    // Step B: the method, the checklist and Start.
    body.append(el("h3", "grow-subhead__title", "2. Choose how, check, then start"));
    body.append(methodChoice(st, run));
    const dataCheck = method === "dpo" ? "preferences" : "examples";
    const checks = [
      {
        ok: !!run?.base && run.baseOk,
        label: `A BF16 base is prepared for ${name || "this run"}`,
        detail: !run?.base
          ? "Not yet. Run the prepare command above on the host."
          : run.baseOk
            ? `data/heretic/work/${run.base.base}${run.base.heretic ? " (with the Heretic edit)" : ""}.`
            : `data/heretic/work/${run.base.base} is missing or incomplete; run prepare again.`,
      },
      ...st.checks
        .filter((c) => (c.id !== "examples" && c.id !== "preferences") || c.id === dataCheck)
        .map((c) =>
          c.id === dataCheck && run?.copied != null
            ? { ok: true, label: c.label, detail: `This run already has its own copy of ${run.copied} ${method === "dpo" ? "pairs" : "examples"}, so it resumes with those.` }
            : c,
        ),
    ];
    const list = el("ul", "grow-train__checks");
    for (const c of checks) {
      const li = el("li", c.ok ? "grow-train__check grow-train__check--ok" : "grow-train__check");
      const mark = el("span", "grow-train__mark", c.ok ? "✓" : "✗");
      mark.setAttribute("aria-hidden", "true");
      li.append(mark, el("span", "visually-hidden", c.ok ? "Done: " : "Not yet: "));
      const text = el("div", "grow-train__check-text");
      text.append(el("strong", "", c.label), el("span", "", ` ${c.detail}`));
      li.append(text);
      list.append(li);
    }
    body.append(list);

    body.append(settingsBlock());
    const row = el("div", "grow-runs__start");
    const resumable = run?.state === "stopped" || run?.state === "failed";
    const start = button(busy === "start" ? "Starting…" : resumable ? "Resume this run" : "Start the run", "btn btn--primary btn--sm");
    const firstFail = checks.find((c) => !c.ok);
    const nameOk = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(name);
    const blocked = !nameOk
      ? "Give the run a name: letters, digits, . _ - only."
      : run?.model
        ? `data/models/${name} already exists, so this name is taken.`
        : run && ["trained", "merged"].includes(run.state)
          ? "This run is finished. Merge and convert it below."
          : firstFail
            ? `Start stays off until every item above is ticked. Not yet: "${firstFail.label}".`
            : null;
    start.disabled = blocked !== null || busy !== null;
    const why = el(
      "p",
      "grow-runs__why",
      blocked ?? "Everything is in place. Start turns training on with the engine off; Krull sleeps until the run ends and you turn the engine back on.",
    );
    why.id = "grow-runs-why";
    start.setAttribute("aria-describedby", why.id);
    start.addEventListener("click", () => void onStart());
    row.append(start, why);
    body.append(row);
    body.append(
      el("p", "grow-train__note", "Or start the same run from a shell; the panel follows it either way:"),
      command(`./krull train run --name ${name || "NAME"}${cliSettings()}`),
    );

    // Step C: after the run.
    body.append(el("h3", "grow-subhead__title", "3. Merge and convert (on the host)"));
    body.append(
      el("p", "grow-train__note", "Folds the adapter into the BF16 weights (about 70 GB of memory, engine off), then halogen quant makes the .hgn version in data/models. About 1.5 hours for the quant. The calibration text defaults to the run's own examples."),
      command(`./krull train merge --name ${name || "NAME"} && ./krull train quant --name ${name || "NAME"}`),
    );

    // History.
    body.append(el("h3", "grow-subhead__title", "Runs on this machine"));
    if (!st.runs.length) {
      body.append(el("p", "grow-empty", "No runs yet. Nothing has been trained on this machine."));
    } else {
      const ul = el("ul", "grow-list");
      for (const r of [...st.runs].reverse()) ul.append(runCard(r, st));
      body.append(ul);
    }
  }

  function activeBlock(st: TrainStatus, run: TrainRun | null): HTMLElement {
    const box = el("div", "grow-card grow-train__active");
    box.setAttribute("role", "status");
    const p = run?.progress ?? null;
    const top = el("div", "grow-card__top");
    top.append(el("h4", "grow-card__title", `Training ${st.active?.name ?? "a run"} now`), statusBadge(p?.phase ?? "starting", "testing"));
    box.append(top);
    box.append(el("p", "grow-train__note", "Krull is asleep: the engine is off while the GPU trains. Turn it back on with the Engine switch once the run has ended."));
    if (p && p.total) {
      const pct = Math.min(100, Math.round((p.step / p.total) * 100));
      const bar = el("div", "grow-train__bar");
      bar.setAttribute("role", "progressbar");
      bar.setAttribute("aria-valuemin", "0");
      bar.setAttribute("aria-valuemax", "100");
      bar.setAttribute("aria-valuenow", String(pct));
      bar.setAttribute("aria-label", "Training progress");
      const fill = el("span", "grow-train__fill");
      fill.style.width = `${pct}%`;
      bar.append(fill);
      box.append(bar);
      const facts = [`Step ${p.step} of ${p.total} (${pct}%)`];
      if (p.loss !== null) facts.push(`loss ${p.loss}`);
      if (p.eta !== null) facts.push(`about ${duration(p.eta)} left`);
      facts.push(`updated ${time(p.updated)}`);
      box.append(el("p", "grow-train__facts", facts.join(" · ")));
    } else {
      box.append(el("p", "grow-train__facts", p?.phase === "loading" ? "Loading the 35B model into GPU memory. This takes a few minutes." : "Starting the container…"));
    }
    if (st.active?.via === "page") {
      const cancel = button(busy === "cancel" ? "Cancelling…" : "Cancel the run", "btn btn--ghost btn--sm");
      cancel.disabled = busy !== null;
      cancel.addEventListener("click", () => void onCancel());
      box.append(cancel, el("p", "grow-train__note", "Cancel keeps the newest checkpoint; starting the same run again resumes from it."));
    } else {
      box.append(el("p", "grow-train__note", `Started from a shell (${st.active?.container}). Stop it there with Ctrl+C; the newest checkpoint stays.`));
    }
    return box;
  }

  function runCard(r: TrainRun, st: TrainStatus): HTMLElement {
    const li = el("li", "grow-card");
    const top = el("div", "grow-card__top");
    const [label, tone] = STATE_LABEL[r.state];
    top.append(el("h4", "grow-card__title", r.name), statusBadge(label, tone));
    li.append(top);
    const facts: string[] = [];
    if (r.base) facts.push(`base ${r.base.source}${r.base.heretic ? " + Heretic" : ""}`);
    if (r.copied !== null) facts.push(r.method === "dpo" ? `preferences: ${r.copied} pairs` : `${r.copied} examples`);
    if (r.run?.steps) facts.push(`${r.run.steps} steps`);
    if (typeof r.run?.finalLoss === "number") facts.push(`final loss ${r.run.finalLoss.toFixed(3)}`);
    if (r.run?.startedAt) facts.push(`started ${time(r.run.startedAt)}`);
    if (r.run?.finishedAt) facts.push(`finished ${time(r.run.finishedAt)}`);
    if (r.command?.startedBy) facts.push(`by ${r.command.startedBy}`);
    li.append(el("p", "grow-train__facts", facts.join(" · ") || "Prepared, not started."));
    const err = r.progress?.error ?? r.run?.error;
    if (r.state === "failed" && err) li.append(el("p", "form-status", err));
    if (r.state === "stopped" && r.progress) {
      li.append(el("p", "grow-train__note", `Stopped at step ${r.progress.step}${r.progress.total ? ` of ${r.progress.total}` : ""}. Starting it again resumes from the newest checkpoint.`));
    }
    if (["failed", "stopped"].includes(r.state) && !st.active) {
      const show = button(log?.run === r.name ? "Hide the log" : "Show the log", "btn btn--ghost btn--sm");
      show.addEventListener("click", async () => {
        if (log?.run === r.name) log = null;
        else {
          try {
            log = { run: r.name, text: (await fetchTrainLog()) || "No log kept. Runs started from a shell print theirs there." };
          } catch (e) {
            log = { run: r.name, text: `Couldn't read the log: ${(e as Error).message}` };
          }
        }
        render();
      });
      li.append(show);
      if (log?.run === r.name) li.append(el("pre", "grow-train__log", log.text));
    }
    return li;
  }

  function setMethod(m: TrainMethod): void {
    // Settings still at the old method's defaults follow the new one's.
    for (const k of ["epochs", "lr"] as const) if (settings[k] === METHOD_DEFAULTS[method][k]) settings[k] = METHOD_DEFAULTS[m][k];
    method = m;
  }

  function methodChoice(st: TrainStatus, run: TrainRun | null): HTMLElement {
    const fs = document.createElement("fieldset");
    fs.className = "grow-train__method";
    const legend = document.createElement("legend");
    legend.className = "env-field__label";
    legend.textContent = "Train on";
    fs.append(legend);
    const locked = run?.copied != null;
    const opts: Array<[TrainMethod, string, string]> = [
      ["sft", "Examples", `${st.approved} approved; at least ${st.minExamples} needed. Krull learns to answer like them.`],
      ["dpo", "Preferences", `${st.preferences} approved pairs; at least ${st.minPreferences} needed. Krull learns to lean toward the better answer of each pair. A pair says less than a whole example, so it takes more of them before the model learns what made an answer better rather than something that just happened to differ, like length.`],
    ];
    for (const [value, label, why] of opts) {
      const row = el("label", "grow-train__method-opt");
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "grow-train-method";
      input.value = value;
      input.checked = method === value;
      input.disabled = locked && run?.method !== value;
      input.addEventListener("change", () => {
        if (!input.checked) return;
        setMethod(value);
        render();
      });
      const text = el("span", "grow-train__method-text");
      text.append(el("strong", "", label), el("span", "", ` ${why}`));
      row.append(input, text);
      fs.append(row);
    }
    if (locked) fs.append(el("p", "grow-train__note", `This run started with ${run?.method === "dpo" ? "preferences" : "examples"} and keeps that method when it resumes.`));
    return fs;
  }

  function settingsBlock(): HTMLElement {
    const det = document.createElement("details");
    det.className = "grow-train__settings";
    det.open = settingsOpen;
    det.addEventListener("toggle", () => {
      settingsOpen = det.open;
    });
    det.append(el("summary", "", "Settings (the defaults are a reasonable first run)"));
    const grid = el("div", "grow-train__grid");
    const fields: Array<[keyof typeof settings, string]> = [
      ["epochs", "Epochs (passes over the examples)"],
      ["rank", "LoRA rank"],
      ["alpha", "LoRA alpha"],
      ["lr", "Learning rate"],
      ["maxLen", "Max tokens per example"],
    ];
    for (const [key, text] of fields) {
      const f = el("div", "grow-form__field");
      const l = el("label", "env-field__label", text);
      l.setAttribute("for", `grow-train-${key}`);
      const i = document.createElement("input");
      i.id = `grow-train-${key}`;
      i.className = "env-field__input";
      i.type = "text";
      i.inputMode = "decimal";
      i.value = settings[key];
      i.addEventListener("change", () => {
        settings[key] = i.value.trim();
        render();
      });
      f.append(l, i);
      grid.append(f);
    }
    det.append(grid, el("p", "grow-train__note", "A run that already started keeps its first settings when it resumes."));
    return det;
  }

  function cliSettings(): string {
    const d = METHOD_DEFAULTS[method];
    const flags: Array<[string, string, string]> = [
      ["--method", method, "sft"],
      ["--epochs", settings.epochs, d.epochs],
      ["--rank", settings.rank, "16"],
      ["--alpha", settings.alpha, "32"],
      ["--lr", settings.lr, d.lr],
      ["--max-len", settings.maxLen, "4096"],
    ];
    return flags.filter(([, v, def]) => v && v !== def).map(([f, v]) => ` ${f} ${v}`).join("");
  }

  async function onStart(): Promise<void> {
    const n = (v: string): number | undefined => (v === "" ? undefined : Number(v));
    busy = "start";
    render();
    try {
      const r = await startTrainRun({
        name,
        method,
        epochs: n(settings.epochs),
        rank: n(settings.rank),
        alpha: n(settings.alpha),
        lr: n(settings.lr),
        maxLen: n(settings.maxLen),
      });
      toast(r.resumed ? `Resuming ${name} from its newest checkpoint.` : `Training ${name} has started. Krull is asleep until it ends.`, "success", 8000);
    } catch (err) {
      toast(`The run didn't start: ${(err as Error).message}`, "error", 10_000);
    }
    busy = null;
    await load();
  }

  async function onCancel(): Promise<void> {
    busy = "cancel";
    render();
    try {
      await cancelTrainRun();
      toast("The run is stopping. Its newest checkpoint stays.", "info", 7000);
    } catch (err) {
      toast(`Couldn't cancel: ${(err as Error).message}`, "error", 8000);
    }
    busy = null;
    await load();
  }

  render();
  void load();
  return {
    el: panel,
    setEngine(s: EngineState): void {
      if (s === engine) return;
      engine = s;
      void load();
    },
  };
}

function summarize(st: TrainStatus): TrainSummary {
  return {
    trained: st.runs.some((r) => r.run?.status === "done" || ["trained", "merged", "done"].includes(r.state)),
    converted: st.runs.some((r) => r.state === "done"),
    running: st.active !== null,
    runs: st.runs.length,
  };
}

/** The newest run that isn't finished, else a fresh dated name. */
function defaultName(st: TrainStatus): string {
  const open = [...st.runs].reverse().find((r) => !["done", "merged", "trained"].includes(r.state));
  if (open) return open.name;
  const d = new Date();
  const p = (x: number): string => String(x).padStart(2, "0");
  return `krull-lora-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/** A shell command with a copy button. */
function command(text: string): HTMLElement {
  const row = el("div", "grow-train__cmd");
  const code = el("code", "grow-train__code", text);
  const copy = button("Copy", "btn btn--ghost btn--sm");
  copy.setAttribute("aria-label", `Copy the command: ${text}`);
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast("Copied. Paste it in a terminal on this machine, in the krull-ai folder.", "success", 5000);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      toast("Couldn't reach the clipboard; the command is selected, so copy it with Ctrl+C.", "info", 6000);
    }
  });
  row.append(code, copy);
  return row;
}

function duration(s: number): string {
  if (s < 90) return `${Math.max(1, Math.round(s))} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600);
  return `${h} h ${Math.round((s - h * 3600) / 60)} min`;
}

function time(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label: string, className: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = className;
  b.textContent = label;
  return b;
}

function statusBadge(text: string, tone: string): HTMLElement {
  return el("span", `grow-status grow-status--${tone}`, text);
}

function proseList(rows: Array<[string, string]>): HTMLElement {
  const dl = el("dl", "grow-prose");
  for (const [term, text] of rows) dl.append(el("dt", "grow-prose__term", term), el("dd", "grow-prose__text", text));
  return dl;
}
