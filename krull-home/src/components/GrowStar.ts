/**
 * "Self-train from proofs" on the Training set panel (server/lib/growStar.ts):
 * STaR, the model learning from its own successes. Krull answers each proof
 * with a check several times; the answers that pass the scorer's grader land
 * in the waiting list for the user to approve. The panel says plainly which
 * passes are trustworthy (exact grade) and which aren't (self-graded), and
 * lists the proofs Krull never got right.
 */
import { toast } from "./Toast";
import type { EngineState } from "./GrowLoop";
import { cancelStar, fetchStar, startStar, type StarJob } from "../lib/api";

const POLL_MS = 3000;

type Status = StarJob & { available: { exact: number; judge: number } };

export function GrowStar(onSaved: () => void): { el: HTMLElement; setEngine: (s: EngineState) => void } {
  const box = el("div", "grow-card grow-training__star");
  let status: Status | Error | null = null;
  let engine: EngineState = "unknown";
  let busy = false;
  let k = "4";
  let temperature = "0.7";
  let exactOnly: boolean | null = null;
  let pairs = true;
  let timer: number | null = null;
  let loads = 0;
  let savedSeen = -1;

  async function load(): Promise<void> {
    try {
      status = await fetchStar();
    } catch (err) {
      status = err as Error;
    }
    if (!(status instanceof Error)) {
      if (exactOnly === null) exactOnly = status.available.exact > 0;
      // New examples reached the waiting list: the panel reloads to show them.
      const made = status.saved + status.pairs;
      if (savedSeen >= 0 && made > savedSeen) onSaved();
      savedSeen = made;
    }
    const focused = document.activeElement;
    if (!(focused instanceof HTMLInputElement && box.contains(focused))) render();
    if (timer !== null) window.clearTimeout(timer);
    loads++;
    if (!(status instanceof Error) && status.state === "running" && (box.isConnected || loads < 2)) {
      timer = window.setTimeout(() => void load(), POLL_MS);
    }
  }

  function render(): void {
    box.replaceChildren(el("h3", "grow-subhead__title", "Self-train from proofs (STaR)"));
    box.append(
      proseList([
        ["What this is", "Krull learning from its own successes. It answers each of your proofs with a check several times, a little differently each time. The answers that pass the same check \"Score this version\" uses are added to the waiting list below, as examples of reasoning that worked."],
        ["Which passes to trust", "Only a proof whose Check names the expected result (\"Expected: 42\") gives an exact grade, and only those passes are trustworthy. Without one, Krull grades its own answer, which is weak: it can approve its own mistakes. Each example says which it got, and you approve or discard every one."],
        ["When it gets one wrong every time", "That proof is listed when the run ends. It's a good candidate for an example you write by hand."],
        ["Preference pairs too", "When a proof gets both a right and a wrong answer, the two can be kept as a pair: the right one preferred over the wrong one. Pairs are what a preference (DPO) training run learns from, and they wait for your approval like examples do."],
      ]),
    );
    if (status === null) {
      box.append(el("p", "grow-empty", "Loading…"));
      return;
    }
    if (status instanceof Error) {
      box.append(el("p", "form-status", `Couldn't read self-training: ${status.message}`));
      return;
    }
    const s = status;
    const running = s.state === "running";
    const { exact, judge } = s.available;

    if (!running) {
      const grid = el("div", "grow-train__grid");
      grid.append(
        field("grow-star-k", "Tries per proof", k, (v) => ((k = v), render())),
        field("grow-star-temp", "Temperature (how different the tries are)", temperature, (v) => ((temperature = v), render())),
      );
      box.append(grid);
      const only = el("label", "grow-training__switch");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !!exactOnly;
      cb.disabled = !exact;
      cb.addEventListener("change", () => {
        exactOnly = cb.checked;
        render();
      });
      only.append(cb, el("span", "", `Only proofs with an Expected line (${exact} of ${exact + judge})`));
      box.append(only);
      const pl = el("label", "grow-training__switch");
      const pc = document.createElement("input");
      pc.type = "checkbox";
      pc.checked = pairs;
      pc.addEventListener("change", () => {
        pairs = pc.checked;
      });
      pl.append(pc, el("span", "", "Also keep a right-vs-wrong pair per proof, for preference training"));
      box.append(pl);
    }

    const total = exactOnly ? exact : exact + judge;
    const tries = Number(k);
    const reason = running
      ? null
      : engine !== "running" && engine !== "unknown"
        ? "The engine is off, so there's no model to ask. Turn it on with the Engine switch in the top bar."
        : !total
          ? exactOnly
            ? "No proof's Check has an Expected line yet. Add one to a proof, or untick the box to include self-graded proofs."
            : "No proof has a Check section yet. Add a check to a proof above."
          : !Number.isInteger(tries) || tries < 1 || tries > 8
            ? "Tries per proof is a whole number from 1 to 8."
            : null;
    const row = el("div", "grow-runs__start");
    const go = button(busy ? "Starting…" : "Self-train from proofs", "btn btn--primary btn--sm");
    go.disabled = running || busy || reason !== null;
    const why = el(
      "p",
      "grow-runs__why",
      reason ??
        (running
          ? "Running now."
          : `${total} proof${total === 1 ? "" : "s"} × ${k} tries = ${total * tries} answers, each graded. Several minutes or more; it can't run while scoring does.`),
    );
    why.id = "grow-star-why";
    go.setAttribute("aria-describedby", why.id);
    go.addEventListener("click", () => void onStart());
    row.append(go, why);
    box.append(row);

    if (running) {
      const st = el("div", "grow-card grow-train__active");
      st.setAttribute("role", "status");
      st.append(el("p", "grow-train__facts", `Self-training: ${s.done} of ${s.total} proofs done · ${s.saved} passing answer${s.saved === 1 ? "" : "s"} saved${s.pairs ? ` · ${s.pairs} pair${s.pairs === 1 ? "" : "s"}` : ""}${s.current ? ` · now: ${s.current}` : ""}`));
      const stop = button("Cancel self-training", "btn btn--ghost btn--sm");
      stop.addEventListener("click", async () => {
        await cancelStar().catch(() => undefined);
        await load();
      });
      st.append(stop, el("p", "grow-train__note", "Answers already saved stay in the waiting list."));
      box.append(st);
    } else if (s.state === "failed") {
      box.append(el("p", "form-status", `The last self-training run failed: ${s.error ?? "unknown error"}`));
    }

    if (s.proofs.length && s.state !== "idle") {
      const finished = s.proofs.filter((p) => p.tries >= s.k || !running);
      const good = finished.filter((p) => p.saved > 0);
      const never = finished.filter((p) => p.passed === 0 && p.errors < p.tries);
      const broken = finished.filter((p) => p.errors >= p.tries && p.tries > 0);
      box.append(
        el(
          "p",
          "grow-train__note",
          `${running ? "So far" : s.state === "cancelled" ? "Before it was cancelled" : "Last run"}: ${s.saved} passing answer${s.saved === 1 ? "" : "s"} from ${good.length} proof${good.length === 1 ? "" : "s"} added to the waiting list${s.pairs ? `, and ${s.pairs} preference pair${s.pairs === 1 ? "" : "s"}` : ""} (${s.k} tries each, temperature ${s.temperature}).`,
        ),
      );
      if (never.length) {
        box.append(el("p", "grow-train__note", "Krull got these wrong every time: good candidates for a hand-written example."));
        const ul = el("ul", "grow-training__never");
        for (const p of never) ul.append(el("li", "", `${p.title}${p.method === "exact" ? "" : " (self-graded)"}`));
        box.append(ul);
      }
      if (broken.length) {
        box.append(el("p", "form-status", `The engine didn't answer for ${broken.map((p) => p.title).join(", ")}.`));
      }
    }
  }

  async function onStart(): Promise<void> {
    busy = true;
    render();
    try {
      await startStar({ k: Number(k), temperature: Number(temperature), exactOnly: !!exactOnly, pairs });
      savedSeen = 0;
    } catch (err) {
      toast(`Self-training didn't start: ${(err as Error).message}`, "error", 9000);
    }
    busy = false;
    await load();
  }

  render();
  void load();
  return {
    el: box,
    setEngine(s: EngineState): void {
      if (s === engine) return;
      engine = s;
      render();
    },
  };
}

function field(id: string, label: string, value: string, onChange: (v: string) => void): HTMLElement {
  const f = el("div", "grow-form__field");
  const l = el("label", "env-field__label", label);
  l.setAttribute("for", id);
  const i = document.createElement("input");
  i.id = id;
  i.className = "env-field__input";
  i.type = "text";
  i.inputMode = "decimal";
  i.value = value;
  i.addEventListener("change", () => onChange(i.value.trim()));
  f.append(l, i);
  return f;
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

function proseList(rows: Array<[string, string]>): HTMLElement {
  const dl = el("dl", "grow-prose");
  for (const [term, text] of rows) dl.append(el("dt", "grow-prose__term", term), el("dd", "grow-prose__text", text));
  return dl;
}
