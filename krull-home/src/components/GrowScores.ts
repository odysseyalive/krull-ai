/**
 * Loop step 8 on the Scoreboard: "Score this version" (the proof suite run
 * against the loaded version, server/lib/growScore.ts), plain or with the
 * approved examples in the prompt, each version's latest score for the
 * versions table (the examples score as a row of its own), and a per-proof
 * comparison of two rows. The grading method and its weakness are said on
 * the page, and so is why the examples score is the one to beat.
 */
import { toast } from "./Toast";
import type { EngineState } from "./GrowLoop";
import {
  cancelGrowScoring,
  fetchGrowScores,
  startGrowScoring,
  type GrowScores as Scores,
  type ScorePrompt,
  type ScoreVerdict,
} from "../lib/api";

const POLL_MS = 4000;

const VERDICT: Record<ScoreVerdict, [string, string]> = {
  pass: ["pass", "works"],
  fail: ["fail", "refuted"],
  unclear: ["unclear", "warn"],
  error: ["error", "warn"],
};

export function GrowScores(onChange: () => void): {
  /** The Score button, its progress, the method note and the comparison. */
  el: HTMLElement;
  /** The versions table's Score cell for a row: a version (data/models folder name), or "<version> + examples". */
  cell: (key: string) => HTMLElement;
  /** Whether a version has a score with examples in the prompt (its own row in the table). */
  hasExamples: (version: string) => boolean;
  /** The version the engine runs, as scores name it. */
  currentId: () => string | null;
  setEngine: (s: EngineState) => void;
  /** Whether any version has a score yet (the loop's step 8 detail). */
  scored: () => boolean;
} {
  const box = el("div", "grow-scores");
  let scores: Scores | Error | null = null;
  let engine: EngineState = "unknown";
  let compareA = "";
  let compareB = "";
  let timer: number | null = null;
  let busy: ScorePrompt | null = null;
  let loads = 0;

  async function load(): Promise<void> {
    try {
      scores = await fetchGrowScores();
    } catch (err) {
      scores = err as Error;
    }
    render();
    onChange();
    if (timer !== null) window.clearTimeout(timer);
    // Until the page is left (the router replaces the whole page); the first load may come before it is shown.
    loads++;
    if (!(scores instanceof Error) && scores.job.state === "running" && (box.isConnected || loads < 2)) {
      timer = window.setTimeout(() => void load(), POLL_MS);
    }
  }

  function render(): void {
    box.replaceChildren(el("h3", "grow-subhead__title", "Score this version (step 8)"));
    if (scores === null) {
      box.append(el("p", "grow-empty", "Loading scores…"));
      return;
    }
    if (scores instanceof Error) {
      box.append(el("p", "form-status", `Couldn't read the scores: ${scores.message}`));
      return;
    }
    const s = scores;
    box.append(
      el(
        "p",
        "grow-train__note",
        "Runs every proof that has a Check section against the version the engine has loaded. Krull is asked the claim and its check, with the proof's sources listed, and ends with a short answer. When the Check names an expected result on its own line (\"Expected: …\"), the answer must match it: that's an exact, trustworthy grade. Otherwise the same model grades its own answer in a fresh conversation, which is weak: a model that misreads a check usually misjudges itself the same way. Use the score to compare versions on the same proofs, not as a grade on its own.",
      ),
    );
    box.append(
      el(
        "p",
        "grow-train__note",
        "Score with examples in the prompt runs the same proofs on the same weights, but first shows Krull the approved training examples that share the most words with each proof, as worked examples. Nothing is trained. That score is the one any training run has to beat: if a trained version does no better than simply being shown the examples, the hours of training didn't earn their keep. An example made from a proof can carry its answer, and so can a version trained on it; the comparison marks those proofs.",
      ),
    );
    const row = el("div", "grow-runs__start");
    const running = s.job.state === "running";
    const go = button(busy === "plain" ? "Starting…" : "Score this version", "btn btn--primary btn--sm");
    const goEx = button(busy === "examples" ? "Starting…" : "Score with examples in the prompt", "btn btn--ghost btn--sm");
    const reason = running
      ? null
      : engine !== "running" && engine !== "unknown"
        ? "The engine is off, so there's no model to ask. Turn it on with the Engine switch in the top bar."
        : !s.proofsWithCheck
          ? s.proofsTotal
            ? `None of the ${s.proofsTotal} proofs has a Check section yet. Add a check to a proof above.`
            : "There are no proofs yet. Add a theory and a proof with a Check section above."
          : !s.current
            ? "Krull can't tell which version the engine runs."
            : null;
    const exReason = reason ?? (s.approved ? null : "There are no approved examples to show yet. Approve some in the Training set panel.");
    go.disabled = running || busy !== null || reason !== null;
    goEx.disabled = running || busy !== null || exReason !== null;
    const why = el(
      "p",
      "grow-runs__why",
      reason ??
        (running
          ? "Scoring now."
          : `${s.proofsWithCheck} proof${s.proofsWithCheck === 1 ? "" : "s"} with a check, against ${s.current?.label}${s.approved ? `; with examples, up to ${s.approved} approved ones to pick from` : ""}. Each takes a minute or more; the result is committed to your Grow documents.${exReason && !running ? ` ${exReason}` : ""}`),
    );
    why.id = "grow-score-why";
    go.setAttribute("aria-describedby", why.id);
    goEx.setAttribute("aria-describedby", why.id);
    const start = async (prompt: ScorePrompt): Promise<void> => {
      busy = prompt;
      render();
      try {
        await startGrowScoring(prompt);
      } catch (err) {
        toast(`Scoring didn't start: ${(err as Error).message}`, "error", 9000);
      }
      busy = null;
      await load();
    };
    go.addEventListener("click", () => void start("plain"));
    goEx.addEventListener("click", () => void start("examples"));
    const buttons = el("div", "env-form__actions");
    buttons.append(go, goEx);
    row.append(buttons, why);
    box.append(row);

    if (running) {
      const st = el("div", "grow-card grow-train__active");
      st.setAttribute("role", "status");
      st.append(el("p", "grow-train__facts", `Scoring ${s.job.version}${s.job.prompt === "examples" ? " with examples in the prompt" : ""}: ${s.job.done} of ${s.job.total} done${s.job.current ? ` · now: ${s.job.current}` : ""}`));
      const stop = button("Cancel scoring", "btn btn--ghost btn--sm");
      stop.addEventListener("click", async () => {
        await cancelGrowScoring().catch(() => undefined);
        await load();
      });
      st.append(stop);
      box.append(st);
    } else if (s.job.state === "failed") {
      box.append(el("p", "form-status", `The last scoring run failed: ${s.job.error ?? "unknown error"}`));
    } else if (s.job.state === "done" && s.job.file) {
      box.append(el("p", "grow-train__note", `Saved as data/grow/${s.job.file}.`));
    }

    // The comparison: two versions' latest verdicts, proof by proof.
    const ids = Object.keys(s.versions).sort();
    box.append(el("h3", "grow-subhead__title", "Compare two versions"));
    if (ids.length < 2) {
      box.append(
        el("p", "grow-empty", ids.length ? "Only one score so far. Score another version, or this one with examples in the prompt, to compare them proof by proof." : "No version has a score yet."),
      );
      return;
    }
    if (!ids.includes(compareA)) compareA = ids[0];
    if (!ids.includes(compareB) || compareB === compareA) compareB = ids.find((x) => x !== compareA) ?? ids[1];
    const pick = el("div", "grow-scores__pick");
    pick.append(select("grow-score-a", "Version A", ids, compareA, (v) => ((compareA = v), render())));
    pick.append(select("grow-score-b", "Version B", ids, compareB, (v) => ((compareB = v), render())));
    box.append(pick);
    const a = s.versions[compareA];
    const b = s.versions[compareB];
    const proofs = new Map<string, string>();
    for (const p of [...a.latest, ...b.latest]) if (!proofs.has(p.id)) proofs.set(p.id, p.title);
    const table = document.createElement("table");
    table.className = "grow-restore__table grow-scores__table";
    const head = document.createElement("tr");
    for (const h of ["Proof", compareA, compareB]) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = h;
      head.append(th);
    }
    const thead = document.createElement("thead");
    thead.append(head);
    const tbody = document.createElement("tbody");
    for (const [id, title] of proofs) {
      const tr = document.createElement("tr");
      const th = document.createElement("th");
      th.scope = "row";
      th.textContent = title;
      tr.append(th);
      for (const v of [a, b]) {
        const r = v.latest.find((x) => x.id === id);
        const td = document.createElement("td");
        if (r) {
          const [t, tone] = VERDICT[r.verdict];
          td.append(el("span", `grow-status grow-status--${tone}`, t), el("span", "grow-scores__method", r.method === "exact" ? " exact" : " self-graded"));
          if (r.fromThisProof) td.append(el("span", "grow-scores__method", " · saw an example from this proof"));
        } else td.append(el("span", "grow-empty", "not run"));
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    const wrap = el("div", "grow-restore__scroll");
    wrap.append(table);
    box.append(wrap, el("p", "grow-train__note", `Each column is that version's latest run: ${dateOf(a.runs[0]?.finishedAt)} and ${dateOf(b.runs[0]?.finishedAt)}.`));
  }

  function cell(key: string): HTMLElement {
    if (scores === null) return el("span", "grow-empty", "…");
    if (scores instanceof Error) return el("span", "grow-empty", "unknown");
    const v = scores.versions[key];
    const latest = v?.runs[0];
    if (!latest) return el("span", "grow-empty", "not scored yet");
    const td = el("span", "grow-scores__cell");
    td.append(el("strong", "", `${latest.passed}/${latest.total}`), el("span", "grow-scores__date", ` proofs · ${dateOf(latest.finishedAt)}`));
    td.title = latest.grader.methods;
    return td;
  }

  render();
  void load();
  return {
    el: box,
    cell,
    hasExamples: (version: string) => !!scores && !(scores instanceof Error) && !!scores.versions[`${version} + examples`],
    currentId: () => (scores && !(scores instanceof Error) ? scores.current?.id ?? null : null),
    setEngine(s: EngineState): void {
      if (s === engine) return;
      engine = s;
      render();
    },
    scored: () => !!scores && !(scores instanceof Error) && Object.keys(scores.versions).length > 0,
  };
}

function select(id: string, label: string, options: string[], value: string, onPick: (v: string) => void): HTMLElement {
  const f = el("div", "grow-form__field");
  const l = el("label", "env-field__label", label);
  l.setAttribute("for", id);
  const s = document.createElement("select");
  s.id = id;
  s.className = "env-field__input grow-form__select";
  for (const o of options) {
    const opt = document.createElement("option");
    opt.value = o;
    opt.textContent = o;
    s.append(opt);
  }
  s.value = value;
  s.addEventListener("change", () => onPick(s.value));
  f.append(l, s);
  return f;
}

function dateOf(iso: string | undefined): string {
  if (!iso) return "never";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { dateStyle: "medium" });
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
