import { Header } from "../components/Header";
import { Nav } from "../components/Nav";
import { toast } from "../components/Toast";
import { GrowChat, openGrowChat } from "../components/GrowChat";
import { GrowLoop, type EngineState } from "../components/GrowLoop";
import { DraftExamples, GOOD_EXAMPLE, ResearchShelf } from "../components/GrowShelf";
import { GrowRuns, type TrainSummary } from "../components/GrowRuns";
import { GrowScores } from "../components/GrowScores";
import { GrowStar } from "../components/GrowStar";
import {
  GROW_EXPORT_MAX_BYTES,
  GROW_STATUSES,
  GrowConflict,
  deleteGrowStorageItem,
  exportGrow,
  fetchGrow,
  fetchGrowHistory,
  fetchGrowStorage,
  fetchGrowTraining,
  fetchImported,
  fetchModels,
  formatBytes,
  initGrow,
  moveGrowPreference,
  moveGrowTrainingExample,
  saveGrowSettings,
  useImportedModel,
  previewGrowRestore,
  restoreGrow,
  saveGrowProject,
  saveGrowProof,
  type GrowCommit,
  type GrowItem,
  type GrowPayload,
  type GrowProof,
  type GrowProofFields,
  type GrowStage,
  type GrowSummary,
  type GrowTheory,
  type GrowTheoryDraft,
  type GrowStorage,
  type GrowStorageItem,
  type GrowPreferencePair,
  type GrowTrainingExample,
  type GrowTrainingSet,
  type ImportedModel,
  type ModelStatus,
} from "../lib/api";

/** A theory as the page holds it before a save; its proofs, if any, are not sent. */
type TheoryDraft = GrowTheoryDraft & { proofs?: GrowProof[] };

/* ---------- The engine switch's state (the top bar's EngineToggle) ---------- */

const ENGINE_STATES: EngineState[] = ["running", "stopped", "starting", "stopping", "missing"];
/** Kept across visits: the switch announces a change, not the state on every page. */
let engineState: EngineState = "unknown";
/** The page on screen now, told when the state changes. */
let onEngine: (() => void) | null = null;
window.addEventListener("krull:engine", (e) => {
  const state = (e as CustomEvent<{ state?: unknown }>).detail?.state;
  if (!ENGINE_STATES.includes(state as EngineState)) return;
  engineState = state as EngineState;
  onEngine?.();
});

/** Told when a model switch has ended, or a model was installed. */
let onModels: (() => void) | null = null;
window.addEventListener("krull:models-changed", () => onModels?.());

/** Which panel each loop step scrolls to. */
const STEP_PANEL: Record<number, string> = {
  1: "grow-ask",
  2: "grow-ask",
  3: "grow-theories",
  4: "grow-training",
  5: "grow-runs",
  6: "grow-runs",
  7: "grow-runs",
  8: "grow-versions",
  9: "grow-versions",
};

/**
 * Autopoiesis: where the user and Krull work through the self-improvement
 * project. The loop diagram comes first, with a "Start here" strip, then
 * one panel per step in loop order: asking and gathering, the paper and
 * theories, stages, the training set, training runs, the scoreboard and
 * versions, then storage, the git history of data/grow, and save and
 * restore. Every block says what it is and why it matters inline, and the
 * steps that are not set up yet say so.
 */
export async function GrowPage(): Promise<HTMLElement> {
  const root = document.createElement("div");
  root.className = "page page--grow";
  root.append(Nav("/autopoiesis"));
  root.append(
    Header({
      image: "/images/headers/library.webp",
      eyebrow: "Autopoiesis",
      title: "Krull grows itself.",
      subtitle:
        "Whatever model it runs on, Krull keeps building its own knowledge right here, offline. It tests theories against its library, edits its own documents, and commits what it learns along with the sources it pulled from. You get to watch it happen, and see why.",
    }),
  );

  const section = document.createElement("section");
  section.className = "section section--grow";
  root.append(section);

  const loop = GrowLoop(goToStep);
  const loopBox = el("section", "grow-loop-box");
  loopBox.setAttribute("aria-labelledby", "grow-loop-title");
  const loopTitle = el("h2", "kind-panel__heading", "How Krull grows: the loop");
  loopTitle.id = "grow-loop-title";
  loopBox.append(
    loopTitle,
    el(
      "p",
      "kind-panel__sub",
      "This is the whole cycle, one round at a time. Krull learns something, writes it down, turns it into practice, trains on it, and you decide whether the new version stays. Some steps work today and some aren't set up yet; each one says which. Click a step to jump to it.",
    ),
    loop.el,
    startHere(),
  );
  section.append(loopBox);

  const now = document.createElement("div");
  now.className = "grow-now";
  now.setAttribute("role", "status");
  const nowDot = el("span", "grow-now__dot");
  nowDot.setAttribute("aria-hidden", "true");
  const nowMessage = el("span", "grow-now__message", "Loading…");
  now.append(nowDot, el("span", "grow-now__label", "What Krull is doing now"), nowMessage);
  section.append(now);

  const body = el("div", "grow-panels");
  section.append(body);

  let data: GrowPayload | null = null;
  let history: GrowCommit[] = [];
  /* Loaded after the main documents, each into its own panel, so a slow one never holds up the page. */
  let training: GrowTrainingSet | Error | null = null;
  let versions: { shipped: ModelStatus | null; imported: ImportedModel[] } | Error | null = null;
  let storage: GrowStorage | Error | null = null;
  /** The storage item waiting for the user's confirm, and the one being deleted. */
  let confirmDelete: string | null = null;
  let deleting: string | null = null;
  /** A training example being approved or discarded. */
  let movingExample: string | null = null;
  /** "Use approved examples in Krull's answers" is being saved. */
  let savingSetting = false;
  /** A chat reply is streaming: Krull is on step 1. */
  let chatBusy = false;
  /* Steps 5 to 8 run their own panels (components/GrowRuns.ts, GrowScores.ts). */
  let trainSummary: TrainSummary | null = null;
  const runs = GrowRuns((s) => {
    trainSummary = s;
    updateLoop();
  });
  const scores = GrowScores(() => {
    renderVersions();
    updateLoop();
  });
  scores.setEngine(engineState);
  /* Self-training (STaR) on the Training set panel; new passes reload the list. */
  const star = GrowStar(() => void loadTraining());
  star.setEngine(engineState);

  /* Panels refilled on their own; render() puts the same nodes back in place. */
  const shelf = ResearchShelf(load);
  const trainingSlot = el("div", "grow-slot");
  const runsSlot = el("div", "grow-slot");
  const versionsSlot = el("div", "grow-slot");
  const storageSlot = el("div", "grow-slot");
  /** Theory id being edited, "new" for the add form, or null. */
  let editing: string | null = null;
  /** Proof id being edited, "new:<theory id>" for that theory's add form, or null. */
  let editingProof: string | null = null;

  /** A checked export file waiting for the user to confirm the restore, or null. */
  let pendingRestore: { file: File; incoming: GrowSummary; current: GrowSummary } | null = null;

  /** Asked for once per page: a GET never creates data/grow, so the page does. */
  let initAsked = false;

  async function load(): Promise<void> {
    void loadTraining();
    try {
      [data, history] = await Promise.all([fetchGrow(), fetchGrowHistory()]);
      if (!data.repo && !initAsked) {
        initAsked = true;
        await initGrow();
        [data, history] = await Promise.all([fetchGrow(), fetchGrowHistory()]);
      }
    } catch (err) {
      nowMessage.textContent = "Unavailable";
      body.replaceChildren(el("p", "form-status", `Couldn't load the Grow documents: ${(err as Error).message}`));
      return;
    }
    render();
  }

  function render(): void {
    if (!data) return;
    now.dataset.state = data.activity.state;
    nowMessage.textContent = data.activity.message;
    renderTraining();
    renderRuns();
    renderVersions();
    renderStorage();
    shelf.update(data);
    body.replaceChildren(
      askPanel(),
      paperPanel(data),
      stagesPanel(data.stages),
      trainingSlot,
      runsSlot,
      versionsSlot,
      storageSlot,
      changesPanel(history),
      backupPanel(),
    );
    updateLoop();
  }

  /* ---------- The loop and the "Start here" strip ---------- */

  function updateLoop(): void {
    const t = training instanceof Error ? null : training;
    const v = versions instanceof Error ? null : versions;
    const s = storage instanceof Error ? null : storage;
    // The Storage panel counts the model folders on disk; the versions list is the fallback.
    const onDisk = s
      ? s.items.filter((i) => i.group === "models" && i.bytes !== null).length
      : v
        ? v.imported.length + (v.shipped && !v.shipped.imported && isInstalled(v.shipped) ? 1 : 0)
        : null;
    loop.update({
      theories: data?.project.theories.length ?? 0,
      papers: data?.project.papers?.length ?? null,
      training: t ? t.counts : null,
      promptExamples: !!t?.prompt?.on,
      engine: engineState,
      versions: onDisk,
      current: data?.activity.step ?? (trainSummary?.running ? 6 : null) ?? (chatBusy ? 1 : null),
      train: trainSummary,
      scored: scores.scored(),
    });
  }

  function goToStep(n: number): void {
    scrollToPanel(STEP_PANEL[n] ?? "grow-ask");
  }

  function scrollToPanel(id: string): void {
    const panel = document.getElementById(id);
    if (!panel) return;
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    panel.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
    const heading = panel.querySelector<HTMLElement>(".kind-panel__heading");
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }

  function startHere(): HTMLElement {
    const box = el("div", "grow-start");
    box.append(el("h3", "grow-start__title", "New here? Start with these"));
    const list = el("ol", "grow-start__list");
    const item = (label: string, why: string, act: () => void): void => {
      const li = el("li", "grow-start__item");
      const b = button(label, "btn btn--ghost btn--sm");
      b.addEventListener("click", act);
      li.append(b, el("p", "grow-start__why", why));
      list.append(li);
    };
    item("Ask Krull a question", "Open the chat and ask it anything about this project, or how it works inside. It answers from your Library and the web, and shows its sources.", () => openGrowChat());
    item("Add a theory", "A theory is one claim you'd like Krull to test. Writing one down is how every round of the loop starts.", () => {
      editing = "new";
      render();
      scrollToPanel("grow-theories");
      document.getElementById("grow-theory-title")?.focus({ preventScroll: true });
    });
    item("Look at the storage panel", "See what's taking up the drive, what each folder is for, and what could be downloaded again if you deleted it.", () => scrollToPanel("grow-storage"));
    box.append(list);
    return box;
  }

  /* ---------- Steps 1 and 2: ask, discover, gather sources ---------- */

  function askPanel(): HTMLElement {
    const panel = panelShell(
      "Ask & gather sources",
      "Every round starts with a question. You ask Krull something, it looks in your Library and on the web, and together you decide what's worth keeping.",
    );
    panel.id = "grow-ask";
    const list = el("ul", "grow-list");
    const ask = el("li", "grow-card");
    const askTop = el("div", "grow-card__top");
    askTop.append(el("h3", "grow-card__title", "1 · Ask & discover"));
    const open = button("Ask Krull", "btn btn--primary btn--sm grow-card__action");
    open.addEventListener("click", () => openGrowChat());
    askTop.append(open);
    ask.append(
      askTop,
      proseList([
        ["What this is", "The chat in the corner. Krull looks in your Library and saved papers first, searches the web through SearXNG and arXiv when those come back thin or the question is about something recent, reads pages with the web reader, and suggests theories, proofs, papers, discoveries and training examples as cards you can accept."],
        ["Why it matters", "It's how new ideas and papers get in. Krull keeps up with what's being published and brings you what's worth testing."],
      ]),
    );
    const gather = el("li", "grow-card");
    gather.id = "grow-gather";
    const gatherTop = el("div", "grow-card__top");
    gatherTop.append(el("h3", "grow-card__title", "2 · Gather sources"));
    const lib = document.createElement("a");
    lib.href = "/library";
    lib.className = "btn btn--ghost btn--sm grow-card__action";
    lib.textContent = "Open the Library";
    gatherTop.append(lib);
    gather.append(
      gatherTop,
      proseList([
        ["What this is", "The Library (Kiwix books you install, readable offline) and papers from arXiv. A paper you save is downloaded and turned into text on this machine, with no network, so Krull can search it and cite the page. Krull cites what it reads, so every claim can be checked."],
        ["Why it matters", "Knowledge in the Library and on the shelf is usable right away, with no training at all. It's the fastest way Krull gets smarter."],
      ]),
      shelf.el,
    );
    list.append(ask, gather);
    panel.append(list);
    return panel;
  }

  /* ---------- Step 4: the training set ---------- */

  async function loadTraining(): Promise<void> {
    try {
      training = await fetchGrowTraining();
    } catch (err) {
      training = err as Error;
    }
    renderTraining();
    updateLoop();
  }

  function renderTraining(): void {
    const panel = panelShell(
      "Training set",
      "These are the examples Krull would learn from: a question, and the answer it should give, each drawn from one of your theories, proofs or discoveries. They live in your Grow documents, in training/, so every change is a commit you can look back on.",
    );
    panel.id = "grow-training";
    trainingSlot.replaceChildren(panel);
    if (training === null) {
      panel.append(el("p", "grow-empty", "Loading…"));
      return;
    }
    if (training instanceof Error) {
      panel.append(el("p", "form-status", `Couldn't read the training set: ${training.message}`));
      return;
    }
    const t = training;
    const tiles = el("div", "grow-counts");
    const tile = (n: number, label: string, why: string): void => {
      const d = el("div", "grow-count");
      d.append(el("span", "grow-count__n", String(n)), el("span", "grow-count__label", label), el("span", "grow-count__why", why));
      tiles.append(d);
    };
    tile(t.counts.waiting, "Waiting", "for you to look at");
    tile(t.counts.approved, "Approved", "ready for the next run");
    tile(t.counts.used, "Used", "already trained on");
    panel.append(tiles);
    if (t.unreadable) {
      panel.append(
        el("p", "grow-empty", `${t.unreadable} line${t.unreadable === 1 ? "" : "s"} in training/ ${t.unreadable === 1 ? "isn't an example" : "aren't examples"} this page can read. ${t.unreadable === 1 ? "It's" : "They're"} kept as ${t.unreadable === 1 ? "it is" : "they are"}.`),
      );
    }
    const bytes = t.bytes?.waiting ?? 0;
    if (t.max && bytes > t.max * 0.8) {
      const cap = el("p", "form-status grow-training__cap", `The waiting list is ${formatBytes(bytes)} of the ${formatBytes(t.max)} this page can read. Approve or discard some examples before adding more; past that, new ones are refused.`);
      cap.setAttribute("role", "note");
      panel.append(cap);
    }
    const guide = proseList([
      ["What makes a good example", GOOD_EXAMPLE],
      ["Where they come from", "Krull proposes them in the chat, writes a few on its own when you press Draft examples on a supported proof or a discovery, or keeps its own passing answers when you press Self-train from proofs below. Each one waits here until you approve or discard it."],
    ]);
    guide.classList.add("grow-training__guide");
    panel.append(guide);
    if (t.prompt) panel.append(promptExamplesBlock(t.prompt));
    panel.append(star.el);
    const total = t.counts.waiting + t.counts.approved + t.counts.used;
    if (!total) {
      panel.append(
        proseList([
          ["What goes here", "When Krull finds something worth learning as a skill, not just a fact, it offers an example in the chat, or drafts some from a supported proof or a discovery. They land here, waiting for your approval."],
          ["Why it matters", "Facts go in the Library and help right away. Skills, like how to reason through a kind of problem, only stick when they're trained in. A training run reads the approved examples from here."],
        ]),
      );
      panel.append(preferencesBlock(t));
      return;
    }
    const waiting = t.examples.filter((e) => e.status === "waiting");
    const approved = t.examples.filter((e) => e.status === "approved");
    if (waiting.length) {
      panel.append(el("h3", "grow-subhead__title", "Waiting for you"));
      const list = el("ul", "grow-list");
      for (const e of waiting) list.append(exampleCard(e, true));
      panel.append(list);
    }
    if (approved.length) {
      const details = document.createElement("details");
      details.className = "grow-details";
      const summary = document.createElement("summary");
      summary.textContent = `Approved (${t.counts.approved})`;
      const list = el("ul", "grow-list");
      for (const e of approved) list.append(exampleCard(e, false));
      details.append(summary, list);
      panel.append(details);
    }
    panel.append(preferencesBlock(t));
  }

  /** Preference pairs for a DPO run: what they are, the waiting ones to approve, the approved ones. */
  function preferencesBlock(t: GrowTrainingSet): HTMLElement {
    const box = el("div", "grow-training__prefs");
    box.append(el("h3", "grow-subhead__title", "Preference pairs (for preference training)"));
    const p = t.preferences ?? { counts: { waiting: 0, approved: 0 }, pairs: [], unreadable: 0, bytes: { waiting: 0, approved: 0 } };
    box.append(
      proseList([
        ["What this is", "Two answers to the same question, and which one is better. A preference run (DPO) trains Krull to lean toward the better kind of answer, instead of copying one answer word for word. It suits things that are easier to judge than to write: tone, how much to say, when to admit it doesn't know."],
        ["Where they come from", "In the chat, press Compare two answers under a reply: Krull writes a second one and you pick the better. Your pick is the approval, so it goes straight to the approved pairs. Self-training also offers a right-vs-wrong pair for each proof that got both; those wait here for you."],
      ]),
    );
    const tiles = el("div", "grow-counts");
    for (const [n, label, why] of [
      [p.counts.waiting, "Waiting", "pairs Krull made, for you to check"],
      [p.counts.approved, "Approved", "ready for a preference run"],
    ] as Array<[number, string, string]>) {
      const d = el("div", "grow-count");
      d.append(el("span", "grow-count__n", String(n)), el("span", "grow-count__label", label), el("span", "grow-count__why", why));
      tiles.append(d);
    }
    box.append(tiles);
    if (p.unreadable) box.append(el("p", "grow-empty", `${p.unreadable} line${p.unreadable === 1 ? "" : "s"} in the preference files can't be read here; kept as they are.`));
    const waiting = p.pairs.filter((x) => x.status === "waiting");
    const approved = p.pairs.filter((x) => x.status === "approved");
    if (waiting.length) {
      const list = el("ul", "grow-list");
      for (const x of waiting) list.append(pairCard(x, true));
      box.append(list);
    }
    if (approved.length) {
      const details = document.createElement("details");
      details.className = "grow-details";
      const summary = document.createElement("summary");
      summary.textContent = `Approved pairs (${p.counts.approved})`;
      const list = el("ul", "grow-list");
      for (const x of approved) list.append(pairCard(x, false));
      details.append(summary, list);
      box.append(details);
    }
    return box;
  }

  function pairCard(x: GrowPreferencePair, actions: boolean): HTMLElement {
    const li = el("li", "grow-card");
    const q = x.prompt[x.prompt.length - 1]?.content ?? "";
    const rows: Array<[string, string]> = [
      ["Question", q],
      ["Better answer", x.chosen],
      ["Worse answer", x.rejected],
      [
        "Who chose",
        x.method === "compare"
          ? `You, comparing two of Krull's answers in the chat · ${formatDate(x.added)}`
          : x.grade === "exact"
            ? `The proof's check: the better answer matched its expected result and the worse one didn't · ${formatDate(x.added)}`
            : `Krull grading itself (self-graded, weak), on ${x.source.title || "a proof"} · ${formatDate(x.added)}`,
      ],
    ];
    if (x.prompt.length > 1) rows.splice(1, 0, ["Earlier in the conversation", `${x.prompt.length - 1} turn${x.prompt.length === 2 ? "" : "s"} before this question are kept with the pair.`]);
    li.append(proseList(rows));
    if (actions) {
      const row = el("div", "env-form__actions");
      const busy = movingExample === x.id;
      const approve = button(busy ? "Saving…" : "Approve", "btn btn--primary btn--sm");
      const discard = button("Discard", "btn btn--ghost btn--sm");
      approve.disabled = discard.disabled = movingExample !== null;
      approve.setAttribute("aria-label", `Approve pair: ${q.slice(0, 80)}`);
      discard.setAttribute("aria-label", `Discard pair: ${q.slice(0, 80)}`);
      const move = async (action: "approve" | "discard"): Promise<void> => {
        movingExample = x.id;
        renderTraining();
        try {
          const r = await moveGrowPreference(x.id, action);
          toast(r.committed ? `Saved: ${r.subject ?? "changes"}` : "No changes to save.", r.committed ? "success" : "info");
        } catch (err) {
          toast(`Couldn't save it: ${(err as Error).message}`, "error", 7000);
        }
        movingExample = null;
        await load();
      };
      approve.addEventListener("click", () => void move("approve"));
      discard.addEventListener("click", () => void move("discard"));
      row.append(approve, discard);
      li.append(row);
    }
    return li;
  }

  /** The switch for examples in the prompt: approved examples shown to Krull before it answers, no training. */
  function promptExamplesBlock(p: NonNullable<GrowTrainingSet["prompt"]>): HTMLElement {
    const box = el("div", "grow-card grow-training__prompt");
    box.append(el("h3", "grow-subhead__title", "Examples in the prompt (no training)"));
    const label = el("label", "grow-training__switch");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.id = "grow-prompt-examples";
    input.checked = p.on;
    input.disabled = savingSetting || !data;
    label.append(input, el("span", "", savingSetting ? "Saving…" : "Use approved examples in Krull's answers"));
    box.append(label);
    const n = Math.min(p.perQuestion, p.approved);
    const how = el(
      "p",
      "grow-train__note",
      p.approved
        ? `${p.approved} approved example${p.approved === 1 ? "" : "s"} to pick from. Before each answer, up to ${n} of them, the ones that share the most words with your question, are shown to Krull as worked examples, within about ${p.budgetTokens.toLocaleString()} tokens of its ${p.context.toLocaleString()}-token context. A question they don't touch gets none.`
        : "No approved examples yet, so there's nothing to show. Approve some below first.",
    );
    how.id = "grow-prompt-examples-how";
    input.setAttribute("aria-describedby", how.id);
    box.append(
      how,
      proseList([
        ["Why it matters", "It's the quickest way to see whether your examples help. Krull answers in their style right away, with no training run and nothing changed in its weights. Turn it off and it answers as before. The Scoreboard can score a version this way too, and that score is the one a training run has to beat."],
        ["Where it works", "In the research chat on this page, in krull-claude and OpenCode, and in Open WebUI chats. Each one shows them only when this switch is on."],
        ["Kept with your documents", "The switch is saved in grow.json, so turning it on or off is a commit like any other change."],
      ]),
    );
    input.addEventListener("change", async () => {
      if (!data) return;
      savingSetting = true;
      renderTraining();
      try {
        const r = await saveGrowSettings({ base: { "grow.json": data.versions["grow.json"] ?? null }, promptExamples: input.checked });
        toast(r.committed ? `Saved: ${r.subject ?? "changes"}` : "No changes to save.", r.committed ? "success" : "info");
      } catch (err) {
        toast(
          err instanceof GrowConflict
            ? "Your documents changed since the page loaded them. The page has reloaded; flip the switch again."
            : `Couldn't save it: ${(err as Error).message}`,
          "error",
          8000,
        );
      }
      savingSetting = false;
      await load();
    });
    return box;
  }

  function exampleCard(e: GrowTrainingExample, actions: boolean): HTMLElement {
    const li = el("li", "grow-card");
    const q = e.messages.find((m) => m.role === "user")?.content ?? "";
    const a = e.messages.find((m) => m.role === "assistant")?.content ?? "";
    li.append(
      proseList([
        ["Question", q],
        ["Answer", a],
        ["From", `${{ theory: "Theory", proof: "Proof", discovery: "Discovery" }[e.source.kind]}: ${e.source.title || e.source.id}`],
        ["Added", `${e.author === "krull" ? `Krull${e.model ? ` (${e.model})` : ""}` : "You"} · ${formatDate(e.added)}`],
        ...(e.method === "star"
          ? [[
              "How it was made",
              e.grade === "exact"
                ? "Self-trained: one of Krull's own answers that matched the proof's expected result. An exact grade, so it can be trusted."
                : "Self-trained, self-graded: Krull judged its own answer right, which is weak evidence. Read it before approving.",
            ] as [string, string]]
          : []),
      ]),
    );
    if (actions) {
      const row = el("div", "env-form__actions");
      const busy = movingExample === e.id;
      const approve = button(busy ? "Saving…" : "Approve", "btn btn--primary btn--sm");
      const discard = button("Discard", "btn btn--ghost btn--sm");
      approve.disabled = discard.disabled = movingExample !== null;
      approve.setAttribute("aria-label", `Approve: ${q.slice(0, 80)}`);
      discard.setAttribute("aria-label", `Discard: ${q.slice(0, 80)}`);
      const move = async (action: "approve" | "discard"): Promise<void> => {
        movingExample = e.id;
        renderTraining();
        try {
          const r = await moveGrowTrainingExample(e.id, action);
          toast(r.committed ? `Saved: ${r.subject ?? "changes"}` : "No changes to save.", r.committed ? "success" : "info");
        } catch (err) {
          toast(`Couldn't save it: ${(err as Error).message}`, "error", 7000);
        }
        movingExample = null;
        await load();
      };
      approve.addEventListener("click", () => void move("approve"));
      discard.addEventListener("click", () => void move("discard"));
      row.append(approve, discard);
      li.append(row);
    }
    return li;
  }

  /* ---------- Steps 5 to 7: training runs ---------- */

  function renderRuns(): void {
    runs.setEngine(engineState);
    runsSlot.replaceChildren(runs.el);
  }

  /* ---------- Steps 8 and 9: scoreboard and versions ---------- */

  async function loadVersions(): Promise<void> {
    try {
      const [models, imported] = await Promise.all([fetchModels().catch(() => null), fetchImported()]);
      versions = { shipped: models?.model ?? null, imported: imported.models };
    } catch (err) {
      versions = err as Error;
    }
    renderVersions();
    updateLoop();
  }

  function renderVersions(): void {
    const panel = panelShell(
      "Scoreboard & versions",
      "Every version of Krull on this machine. A new one from a training run would land here with its scores next to the others, and you decide whether it stays. Switching back takes one click, because the old versions stay on disk.",
    );
    panel.id = "grow-versions";
    versionsSlot.replaceChildren(panel);
    if (versions === null) {
      panel.append(el("p", "grow-empty", "Loading…"));
      return;
    }
    if (versions instanceof Error) {
      panel.append(el("p", "form-status", `Couldn't list the versions: ${versions.message}`));
      return;
    }
    const v = versions;
    const table = document.createElement("table");
    table.className = "grow-restore__table grow-versions__table";
    const head = document.createElement("tr");
    for (const h of ["Version", "Kind", "Size", "Score", ""]) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = h;
      head.append(th);
    }
    const thead = document.createElement("thead");
    thead.append(head);
    const tbody = document.createElement("tbody");
    const row = (name: string, kind: string, size: string, active: boolean, action: HTMLElement, scoreId = name): void => {
      const tr = document.createElement("tr");
      if (active) tr.className = "grow-versions__active";
      const th = document.createElement("th");
      th.scope = "row";
      th.append(document.createTextNode(name));
      if (active) th.append(" ", el("span", "grow-status grow-status--works", "running now"));
      const score = document.createElement("td");
      score.append(scores.cell(scoreId));
      tr.append(th, el("td", "", kind), el("td", "", size), score);
      const td = document.createElement("td");
      td.append(action);
      tr.append(td);
      tbody.append(tr);
      // The same weights asked with the approved examples first: the score a trained version has to beat.
      if (scores.hasExamples(scoreId)) {
        const sub = document.createElement("tr");
        sub.className = "grow-versions__variant";
        const sth = document.createElement("th");
        sth.scope = "row";
        sth.textContent = `↳ ${name}, with examples in the prompt`;
        const sscore = document.createElement("td");
        sscore.append(scores.cell(`${scoreId} + examples`));
        sub.append(sth, el("td", "", "Same weights, nothing trained"), el("td", "", ""), sscore, el("td", "grow-empty", "The score to beat"));
        tbody.append(sub);
      }
    };
    const engines: Record<string, string> = { llamacpp: "llama.cpp", halogen: "Halogen", strata: "Strata", crucible: "Crucible" };
    // /api/models describes the shipped model only while no import is active.
    if (v.shipped && !v.shipped.imported && isInstalled(v.shipped)) {
      row(
        v.shipped.label,
        `Shipped · ${engines[v.shipped.backend ?? ""] ?? "engine not set"}`,
        v.shipped.files?.bytes ? formatBytes(v.shipped.files.bytes) : "",
        true,
        el("span", "grow-empty", "This is the one running."),
        // Scores name the version the engine runs; that is the shipped one only while no import is active.
        (!v.imported.some((m) => m.active) && scores.currentId()) || `shipped:${v.shipped.label}`,
      );
    }
    for (const m of v.imported) {
      let action: HTMLElement;
      if (m.active) action = el("span", "grow-empty", "This is the one running.");
      else if (m.verdict.runnable !== "yes") action = disabledAction(`grow-use-${m.name}`, m.verdict.why);
      else {
        const use = button("Use this version", "btn btn--ghost btn--sm");
        use.setAttribute("aria-label", `Use this version: ${m.name}`);
        use.addEventListener("click", async () => {
          use.disabled = true;
          use.textContent = "Switching…";
          try {
            // The top bar's Engine switch follows it and says how it ended.
            await useImportedModel(m.name);
            window.dispatchEvent(new CustomEvent("krull:engine-refresh"));
          } catch (err) {
            toast(`Couldn't switch: ${(err as Error).message}`, "error", 8000);
            await loadVersions();
          }
        });
        action = use;
      }
      const format = { hgn: "Halogen (.hgn)", gguf: "GGUF", crucible: "Mistral 5 Nano" }[m.format];
      const uncensored = m.uncensored?.active ?? false;
      // Scored apart: the server names the uncensored version's scores <name>-ablit (growScore.ts versionOf).
      row(m.name, `${format} · ${engines[m.engine] ?? m.engine}${uncensored ? " · uncensored" : ""}`, formatBytes(m.bytes), m.active, action, uncensored ? `${m.name}-ablit` : m.name);
    }
    if (!tbody.children.length) {
      panel.append(el("p", "grow-empty", "No versions on disk yet. ./krull install-model downloads the shipped one."), scores.el);
      return;
    }
    table.append(thead, tbody);
    const wrap = el("div", "grow-restore__scroll");
    wrap.append(table);
    panel.append(wrap);
    if (v.imported.some((m) => m.active)) {
      panel.append(
        el("p", "grow-empty", "To go back to the shipped model, choose it on the Settings page. It is listed there when it is on this machine."),
      );
    }
    panel.append(scores.el);
  }

  /** A disabled "Use this version" with its reason next to it. */
  function disabledAction(id: string, reason: string): HTMLElement {
    const wrap = el("div", "grow-versions__action");
    const b = button("Use this version", "btn btn--ghost btn--sm");
    b.disabled = true;
    const why = el("p", "grow-versions__why", reason);
    why.id = id.replace(/[^A-Za-z0-9_-]/g, "-");
    b.setAttribute("aria-describedby", why.id);
    wrap.append(b, why);
    return wrap;
  }

  /* ---------- Storage: what's on disk for training, and deleting it ---------- */

  async function loadStorage(fresh: boolean): Promise<void> {
    if (fresh || storage instanceof Error) {
      storage = null;
      renderStorage();
    }
    try {
      storage = await fetchGrowStorage(fresh);
    } catch (err) {
      storage = err as Error;
    }
    renderStorage();
    updateLoop();
  }

  function renderStorage(): void {
    const panel = panelShell(
      "Storage",
      "Everything Krull keeps on disk for making new versions of itself: models, downloads and work in progress. Some of it is very big. See what's taking up space and why, and delete what you don't need.",
    );
    panel.id = "grow-storage";
    storageSlot.replaceChildren(panel);
    panel.append(
      proseList([
        ["Why keep downloads", "Because they may not be there later. A model can be taken off Hugging Face, and a tool's project can stop. Anything kept here, Krull can rebuild from without the internet."],
      ]),
    );
    if (storage === null) {
      panel.append(el("p", "grow-empty", "Measuring the folders… This can take a moment when they're large."));
      return;
    }
    if (storage instanceof Error) {
      panel.append(el("p", "form-status", `Couldn't measure storage: ${storage.message}`));
      const retry = button("Try again", "btn btn--ghost btn--sm");
      retry.addEventListener("click", () => void loadStorage(true));
      panel.append(retry);
      return;
    }
    const st = storage;
    const summary = el("div", "grow-storage__summary");
    const facts = el("p", "grow-storage__facts");
    facts.append(
      el("strong", "", formatBytes(st.total)),
      document.createTextNode(" in these folders · "),
      el("strong", "", formatBytes(st.free)),
      document.createTextNode(` free on this disk · measured ${formatDate(st.measuredAt)}`),
    );
    const again = button("Measure again", "btn btn--ghost btn--sm");
    again.addEventListener("click", () => void loadStorage(true));
    summary.append(facts, again);
    panel.append(summary);
    for (const w of st.warnings) panel.append(el("p", "form-status", w));

    const groups: Array<[GrowStorageItem["group"], string, string]> = [
      ["models", "Models (data/models)", "No models on disk yet."],
      ["heretic", "Heretic work (data/heretic)", "Nothing from ./krull heretic yet."],
      ["training", "Training (data/train, data/grow/training)", "No training runs or examples yet."],
      ["papers", "Research shelf (data/grow-papers)", "No papers downloaded yet."],
    ];
    for (const [group, title, empty] of groups) {
      panel.append(el("h3", "grow-subhead__title", title));
      const items = st.items.filter((i) => i.group === group);
      if (!items.length) {
        panel.append(el("p", "grow-empty", empty));
        continue;
      }
      const list = el("ul", "grow-list");
      for (const i of items) list.append(storageCard(i));
      panel.append(list);
    }
  }

  function storageCard(i: GrowStorageItem): HTMLElement {
    const li = el("li", "grow-card grow-storage__item");
    const top = el("div", "grow-card__top");
    top.append(el("h4", "grow-card__title", i.label));
    top.append(el("span", "grow-storage__size", i.bytes === null ? "size unknown" : `${i.partial ? "at least " : ""}${formatBytes(i.bytes)}`));
    top.append(statusBadge(i.again.can ? "can download again" : "can't download again", i.again.can ? "works" : "warn"));
    li.append(top, el("code", "pkg-row__key grow-storage__path", i.path));
    li.append(
      proseList([
        ["What this is", i.what],
        ["Why it's kept", i.why],
        ["Download again", i.again.how],
      ]),
    );
    if (i.shared > 0) {
      li.append(el("p", "grow-empty", `${formatBytes(i.shared)} of this is shared with another folder (hard links), so deleting it alone frees less.`));
    }
    const row = el("div", "grow-storage__actions");
    if (!i.deletable) {
      const b = button("Delete", "btn btn--ghost btn--sm");
      b.disabled = true;
      const why = el("p", "grow-versions__why", i.keep ?? "This can't be deleted from here.");
      why.id = `grow-keep-${i.id.replace(/[^A-Za-z0-9_-]/g, "-")}`;
      b.setAttribute("aria-describedby", why.id);
      row.append(b, why);
    } else if (confirmDelete === i.id) {
      row.append(deleteConfirm(i));
    } else {
      const b = button("Delete", "btn btn--ghost btn--sm");
      b.setAttribute("aria-label", `Delete ${i.path}`);
      b.disabled = deleting !== null;
      b.addEventListener("click", () => {
        confirmDelete = i.id;
        renderStorage();
        document.getElementById("grow-delete-title")?.focus();
      });
      row.append(b);
    }
    li.append(row);
    return li;
  }

  function deleteConfirm(i: GrowStorageItem): HTMLElement {
    const box = el("div", "grow-card grow-restore grow-storage__confirm");
    box.setAttribute("role", "group");
    box.setAttribute("aria-labelledby", "grow-delete-title");
    const title = el("h5", "grow-item__title", `Delete ${i.path}${i.bytes ? ` (${formatBytes(i.bytes)})` : ""}?`);
    title.id = "grow-delete-title";
    title.tabIndex = -1;
    const notes = el("ul", "grow-restore__notes");
    notes.append(
      el("li", "", "This can't be undone. The folder and everything in it is gone for good."),
      el("li", "", `Can it be downloaded again? ${i.again.how}`),
    );
    const actions = el("div", "env-form__actions");
    const busy = deleting === i.id;
    const yes = button(busy ? "Deleting…" : "Delete for good", "btn btn--sm grow-restore__confirm");
    const no = button("Cancel", "btn btn--ghost btn--sm");
    yes.disabled = no.disabled = busy;
    no.addEventListener("click", () => {
      confirmDelete = null;
      renderStorage();
    });
    yes.addEventListener("click", async () => {
      deleting = i.id;
      renderStorage();
      try {
        const r = await deleteGrowStorageItem(i.id);
        toast(r.removed ? `Deleted ${r.path}.` : `${r.path} was already gone.`, "success", 7000);
        confirmDelete = null;
      } catch (err) {
        toast(`Nothing was deleted: ${(err as Error).message}`, "error", 9000);
      }
      deleting = null;
      await loadStorage(true);
      if (i.group === "models") void loadVersions();
    });
    actions.append(yes, no);
    box.append(title, notes, actions);
    return box;
  }

  async function save(theories: TheoryDraft[], paperUrl: string): Promise<boolean> {
    if (!data) return false;
    try {
      const result = await saveGrowProject({
        author: "user",
        base: data.versions,
        paperUrl,
        paperCopyPath: data.project.paperCopyPath,
        // The server keeps each theory's proofs; sending them would only grow the body.
        theories: theories.map(({ proofs: _proofs, ...t }) => t),
      });
      toast(result.committed ? `Saved: ${result.subject ?? "changes"}` : "No changes to save.", result.committed ? "success" : "info");
      editing = null;
      await load();
      return true;
    } catch (err) {
      if (err instanceof GrowConflict) {
        toast("Someone else changed these files after the page loaded. Here's the latest version. Your edit wasn't saved, so you may want to make it again.", "error", 8000);
        editing = null;
        await load();
      } else {
        toast(`Save failed: ${(err as Error).message}`, "error", 7000);
      }
      return false;
    }
  }

  async function saveProof(theory: string, proof: GrowProofFields & { id?: string }): Promise<void> {
    if (!data) return;
    try {
      const result = await saveGrowProof({ author: "user", base: data.versions, theory, proof });
      toast(result.committed ? `Saved: ${result.subject ?? "changes"}` : "No changes to save.", result.committed ? "success" : "info");
      editingProof = null;
      await load();
    } catch (err) {
      if (err instanceof GrowConflict) {
        toast("Someone else changed these files after the page loaded. Here's the latest version. Your edit wasn't saved, so you may want to make it again.", "error", 8000);
        editingProof = null;
        await load();
      } else {
        toast(`Save failed: ${(err as Error).message}`, "error", 7000);
      }
    }
  }

  /* ---------- Paper & theories ---------- */

  function paperPanel(d: GrowPayload): HTMLElement {
    const panel = panelShell(
      "Paper & theories",
      "The paper is the working document behind all of this. Each theory is one claim the paper makes, something Krull can actually test against its library.",
    );
    panel.id = "grow-theories";

    const paper = el("div", "grow-paper");
    const label = el("label", "env-field__label", "Paper link");
    label.setAttribute("for", "grow-paper-url");
    const current = el("p", "grow-paper__current");
    const safe = safeHttpUrl(d.project.paperUrl);
    if (safe) {
      const a = document.createElement("a");
      a.href = safe;
      a.textContent = safe;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      current.append(a);
    } else {
      current.classList.add("grow-empty");
      current.textContent = "No paper linked yet";
    }
    const wrap = el("div", "env-field__input-wrap");
    const input = document.createElement("input");
    input.id = "grow-paper-url";
    input.type = "url";
    input.className = "env-field__input";
    input.placeholder = "https://…";
    input.value = d.project.paperUrl;
    input.autocomplete = "off";
    const btn = button("Save link", "btn btn--primary btn--sm");
    btn.addEventListener("click", async () => {
      const value = input.value.trim();
      if (value && !safeHttpUrl(value)) {
        toast("The paper link must start with http:// or https://.", "error");
        return;
      }
      btn.disabled = true;
      await save(d.project.theories, value);
      btn.disabled = false;
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") btn.click();
    });
    wrap.append(input, btn);
    paper.append(label, current, wrap);
    panel.append(paper);

    const head = el("div", "grow-subhead");
    head.append(el("h3", "grow-subhead__title", "Theories"));
    if (editing !== "new") {
      const add = button("Add theory", "btn btn--ghost btn--sm");
      add.addEventListener("click", () => {
        editing = "new";
        render();
        document.getElementById("grow-theory-title")?.focus();
      });
      head.append(add);
    }
    panel.append(head);

    const list = el("ul", "grow-list");
    for (const t of d.project.theories) {
      list.append(editing === t.id ? theoryForm(d, t) : theoryCard(t));
    }
    if (editing === "new") list.append(theoryForm(d, null));
    if (list.children.length) panel.append(list);
    else panel.append(el("p", "grow-empty", "No theories yet. What's the first claim you'd like Krull to test?"));
    return panel;
  }

  function theoryCard(t: GrowTheory): HTMLElement {
    const li = el("li", "grow-card");
    const top = el("div", "grow-card__top");
    top.append(el("h4", "grow-card__title", t.title), statusBadge(t.status));
    if (t.paperAnchor) top.append(el("code", "pkg-row__key", `§ ${t.paperAnchor}`));
    const edit = button("Edit", "btn btn--ghost btn--sm grow-card__action");
    edit.setAttribute("aria-label", `Edit theory: ${t.title}`);
    edit.addEventListener("click", () => {
      editing = t.id;
      render();
      document.getElementById("grow-theory-title")?.focus();
    });
    top.append(edit);
    li.append(top, proseList([["What this is", t.what], ["Why it matters", t.why]]), proofsBlock(t));
    return li;
  }

  /* ---------- Proofs, as cards under their theory ---------- */

  function proofsBlock(t: GrowTheory): HTMLElement {
    const wrap = el("div", "grow-proofs");
    const head = el("div", "grow-subhead grow-proofs__head");
    head.append(el("h5", "grow-proofs__title", `Proofs (${t.proofs.length})`));
    const adding = editingProof === `new:${t.id}`;
    if (!adding) {
      const add = button("Add proof", "btn btn--ghost btn--sm");
      add.setAttribute("aria-label", `Add a proof to: ${t.title}`);
      add.addEventListener("click", () => {
        editingProof = `new:${t.id}`;
        render();
        document.getElementById("grow-proof-title")?.focus();
      });
      head.append(add);
    }
    wrap.append(head);
    const list = el("ul", "grow-items grow-proofs__list");
    for (const p of t.proofs) list.append(editingProof === p.id ? proofForm(t, p) : proofCard(p));
    if (adding) list.append(proofForm(t, null));
    if (list.children.length) wrap.append(list);
    else wrap.append(el("p", "grow-empty", "No proofs yet. Think of a proof as one small claim Krull can check in a single run."));
    return wrap;
  }

  function proofCard(p: GrowProof): HTMLElement {
    const li = el("li", p.size?.over ? "grow-item grow-proof grow-proof--over" : "grow-item grow-proof");
    const top = el("div", "grow-card__top");
    top.append(el("h6", "grow-item__title", p.title || p.id), statusBadge(p.status));
    if (p.size) {
      const est = p.size.method === "estimate";
      const chip = el(
        "span",
        p.size.over ? "grow-proof__size grow-proof__size--over" : "grow-proof__size",
        `${est ? "~" : ""}${p.size.tokens.toLocaleString()} / ${p.size.limit.toLocaleString()} tokens`,
      );
      chip.title = est
        ? "Estimated: the engine's tokenizer didn't answer."
        : "Counted by the running engine's tokenizer.";
      top.append(chip);
    }
    if (p.paperAnchor) top.append(el("code", "pkg-row__key", `§ ${p.paperAnchor}`));
    if (p.subject) top.append(el("code", "pkg-row__key", p.subject));
    if (!p.missing) {
      const edit = button("Edit", "btn btn--ghost btn--sm grow-card__action");
      edit.setAttribute("aria-label", `Edit proof: ${p.title}`);
      edit.addEventListener("click", () => {
        editingProof = p.id;
        render();
        document.getElementById("grow-proof-title")?.focus();
      });
      top.append(edit);
    }
    li.append(top);
    if (p.missing) {
      li.append(el("p", "grow-empty", `docs/proofs/${p.id}.md is missing on disk.`));
      return li;
    }
    if (p.size?.over) {
      const note = el("p", "grow-proof__split");
      note.setAttribute("role", "note");
      note.append(
        el("strong", "grow-proof__split-label", "split this proof"),
        document.createTextNode(
          ` It's ${p.size.method === "estimate" ? "about " : ""}${p.size.tokens.toLocaleString()} tokens, over the ${p.size.limit.toLocaleString()}-token limit. That limit is an eighth of the smallest context Krull supports, so every check fits on any model.`,
        ),
      );
      li.append(note);
    }
    if (p.claim) li.append(el("p", "grow-proof__claim", p.claim));
    li.append(
      proseList([
        ["What this is", p.what],
        ["Why it matters", p.why],
        ["How it is checked", p.check],
        ["Library needed", p.requires.join(", "), "None listed."],
        ["Sources", p.sources.join("\n"), "None yet. These get added once it's been run."],
      ]),
    );
    if (p.status === "supported") li.append(DraftExamples("proof", p.id, p.title || p.id, load));
    return li;
  }

  function proofForm(t: GrowTheory, p: GrowProof | null): HTMLElement {
    const li = el("li", "grow-item grow-proof grow-card--editing");
    const form = document.createElement("form");
    form.className = "grow-form";
    form.noValidate = true;
    form.setAttribute("aria-label", p ? `Edit proof: ${p.title}` : `Add a proof to: ${t.title}`);

    const title = field("grow-proof-title", "Title", "input");
    title.input.value = p?.title ?? "";
    title.input.maxLength = 200;
    const claim = field("grow-proof-claim", "Claim (one or two sentences)", "textarea");
    claim.input.value = p?.claim ?? "";
    claim.input.maxLength = 1000;
    const status = statusField("grow-proof-status", p?.status ?? "proposed");
    const anchor = field("grow-proof-anchor", "Paper anchor (optional)", "input");
    anchor.input.value = p?.paperAnchor ?? "";
    anchor.input.maxLength = 200;
    const subject = field("grow-proof-subject", "Subject (optional)", "input");
    subject.input.value = p?.subject ?? "";
    subject.input.maxLength = 100;
    const what = field("grow-proof-what", "What this is", "textarea");
    what.input.value = p?.what ?? "";
    what.input.maxLength = 4000;
    const why = field("grow-proof-why", "Why it matters", "textarea");
    why.input.value = p?.why ?? "";
    why.input.maxLength = 4000;
    const check = field("grow-proof-check", "How it is checked (the prompt, and what counts as passing)", "textarea");
    check.input.value = p?.check ?? "";
    check.input.maxLength = 4000;
    const requires = field("grow-proof-requires", "Library packages needed (comma-separated)", "input");
    requires.input.value = (p?.requires ?? []).join(", ");
    const sources = field("grow-proof-sources", "Sources (one per line)", "textarea");
    sources.input.value = (p?.sources ?? []).join("\n");

    const row = el("div", "grow-form__row grow-form__row--three");
    row.append(status.wrap, anchor.wrap, subject.wrap);

    const actions = el("div", "env-form__actions");
    const saveBtn = button(p ? "Save proof" : "Add proof", "btn btn--primary btn--sm");
    saveBtn.type = "submit";
    const cancel = button("Cancel", "btn btn--ghost btn--sm");
    cancel.addEventListener("click", () => {
      editingProof = null;
      render();
    });
    actions.append(saveBtn, cancel);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!title.input.value.trim() || !claim.input.value.trim()) {
        toast("A proof needs a title and a claim.", "error");
        (title.input.value.trim() ? claim.input : title.input).focus();
        return;
      }
      const lines = (v: string, sep: RegExp): string[] => v.split(sep).map((x) => x.trim()).filter(Boolean);
      saveBtn.disabled = true;
      await saveProof(t.id, {
        ...(p ? { id: p.id } : {}),
        title: title.input.value.trim(),
        status: status.select.value as GrowProof["status"],
        claim: claim.input.value,
        what: what.input.value,
        why: why.input.value,
        check: check.input.value,
        requires: lines(requires.input.value, /,/),
        sources: lines(sources.input.value, /\n/),
        paperAnchor: anchor.input.value.trim() || undefined,
        subject: subject.input.value.trim() || undefined,
      });
      saveBtn.disabled = false;
    });

    form.append(title.wrap, claim.wrap, row, what.wrap, why.wrap, check.wrap, requires.wrap, sources.wrap, actions);
    li.append(form);
    return li;
  }

  function theoryForm(d: GrowPayload, t: GrowTheory | null): HTMLElement {
    const li = el("li", "grow-card grow-card--editing");
    const form = document.createElement("form");
    form.className = "grow-form";
    form.noValidate = true;
    form.setAttribute("aria-label", t ? `Edit theory: ${t.title}` : "Add a theory");

    const title = field("grow-theory-title", "Title", "input");
    title.input.value = t?.title ?? "";
    title.input.maxLength = 200;

    const { wrap: statusWrap, select } = statusField("grow-theory-status", t?.status ?? "proposed");

    const anchor = field("grow-theory-anchor", "Paper anchor (optional)", "input");
    anchor.input.value = t?.paperAnchor ?? "";
    anchor.input.maxLength = 200;
    const what = field("grow-theory-what", "What this is", "textarea");
    what.input.value = t?.what ?? "";
    what.input.maxLength = 4000;
    const why = field("grow-theory-why", "Why it matters", "textarea");
    why.input.value = t?.why ?? "";
    why.input.maxLength = 4000;

    const row = el("div", "grow-form__row");
    row.append(statusWrap, anchor.wrap);

    const actions = el("div", "env-form__actions");
    const saveBtn = button(t ? "Save theory" : "Add theory", "btn btn--primary btn--sm");
    saveBtn.type = "submit";
    const cancel = button("Cancel", "btn btn--ghost btn--sm");
    cancel.addEventListener("click", () => {
      editing = null;
      render();
    });
    actions.append(saveBtn, cancel);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!title.input.value.trim()) {
        toast("A theory needs a title.", "error");
        title.input.focus();
        return;
      }
      const next = {
        ...(t ? { id: t.id } : {}),
        title: title.input.value.trim(),
        status: select.value as GrowTheory["status"],
        paperAnchor: anchor.input.value.trim() || undefined,
        what: what.input.value,
        why: why.input.value,
      };
      const theories: TheoryDraft[] = t
        ? d.project.theories.map((x) => (x.id === t.id ? { ...x, ...next } : x))
        : [...d.project.theories, next];
      saveBtn.disabled = true;
      await save(theories, d.project.paperUrl);
      saveBtn.disabled = false;
    });

    form.append(title.wrap, row, what.wrap, why.wrap, actions);
    li.append(form);
    return li;
  }

  // The research chat floats over this page only; an Accept there reloads it.
  root.append(
    GrowChat(load, (busy) => {
      chatBusy = busy;
      updateLoop();
    }),
  );
  onEngine = () => {
    // Only while this page is the one on screen.
    if (!root.isConnected) return;
    renderRuns();
    scores.setEngine(engineState);
    star.setEngine(engineState);
    updateLoop();
  };
  onModels = () => {
    if (!root.isConnected) return;
    void loadVersions();
    void loadStorage(false);
  };

  /* ---------- Save and restore (an export zip of data/grow) ---------- */

  function backupPanel(): HTMLElement {
    const panel = panelShell(
      "Save and restore",
      "These documents belong to you. They live in data/grow on this machine and never go into Krull's own commits. Download a copy with the whole history, keep it somewhere safe or carry it to another machine, and restore it here whenever you like.",
    );
    panel.classList.add("grow-backup");

    const actions = el("div", "grow-backup__actions");
    const download = button("Download a copy", "btn btn--primary btn--sm");
    download.addEventListener("click", async () => {
      download.disabled = true;
      download.textContent = "Preparing…";
      try {
        const { blob, filename, uncommitted } = await exportGrow();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        // Detached, so the SPA router's document click handler (lib/router.ts) never
        // sees it and tries to navigate to the blob: URL instead of downloading it.
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        if (uncommitted) {
          toast(
            `Saved ${filename}. ${uncommitted} file${uncommitted === 1 ? " has" : "s have"} changes that were never committed, so ${uncommitted === 1 ? "it isn't" : "they aren't"} in it.`,
            "info",
            8000,
          );
        } else {
          toast(`Saved ${filename}.`, "success");
        }
      } catch (err) {
        toast(`Couldn't make the copy: ${(err as Error).message}`, "error", 7000);
      } finally {
        download.disabled = false;
        download.textContent = "Download a copy";
      }
    });

    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,application/zip";
    input.className = "grow-backup__file";
    input.id = "grow-restore-file";
    input.tabIndex = -1;
    input.setAttribute("aria-hidden", "true");
    const choose = button("Restore from a file…", "btn btn--ghost btn--sm");
    choose.addEventListener("click", () => input.click());
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      input.value = "";
      if (!file) return;
      if (file.size > GROW_EXPORT_MAX_BYTES) {
        toast(`That file is larger than ${GROW_EXPORT_MAX_BYTES / 1024 / 1024} MB, so it isn't a Grow export.`, "error", 7000);
        return;
      }
      choose.disabled = true;
      choose.textContent = "Checking the file…";
      try {
        const { incoming, current } = await previewGrowRestore(file);
        pendingRestore = { file, incoming, current };
        render();
        document.getElementById("grow-restore-title")?.focus();
      } catch (err) {
        toast(`That file can't be restored: ${(err as Error).message}`, "error", 9000);
        choose.disabled = false;
        choose.textContent = "Restore from a file…";
      }
    });
    actions.append(download, choose, input);
    panel.append(actions);

    if (pendingRestore) panel.append(restoreConfirm(pendingRestore));
    return panel;
  }

  function restoreConfirm(p: { file: File; incoming: GrowSummary; current: GrowSummary }): HTMLElement {
    const box = el("div", "grow-card grow-restore");
    box.setAttribute("role", "group");
    box.setAttribute("aria-labelledby", "grow-restore-title");
    const title = el("h3", "grow-subhead__title", "Replace your Grow documents with this copy?");
    title.id = "grow-restore-title";
    title.tabIndex = -1;
    box.append(title);

    const table = document.createElement("table");
    table.className = "grow-restore__table";
    const head = document.createElement("tr");
    for (const h of ["", "Here now (will be replaced)", `In ${p.file.name}`]) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = h;
      head.append(th);
    }
    const thead = document.createElement("thead");
    thead.append(head);
    const tbody = document.createElement("tbody");
    const last = (s: GrowSummary): string =>
      s.lastChange ? `${s.lastChange.subject} (${formatDate(s.lastChange.date)})` : "None";
    const rows: Array<[string, string, string]> = [
      ["Theories", String(p.current.theories), String(p.incoming.theories)],
      ["Proofs", String(p.current.proofs), String(p.incoming.proofs)],
      ["Stages", String(p.current.stages), String(p.incoming.stages)],
      ["Files", String(p.current.files), String(p.incoming.files)],
      ["Changes", String(p.current.commits), String(p.incoming.commits)],
      ["Last change", last(p.current), last(p.incoming)],
      ["Copy made", "", p.incoming.exported ? formatDate(p.incoming.exported) : "Unknown"],
    ];
    for (const [term, now, file] of rows) {
      const tr = document.createElement("tr");
      const th = document.createElement("th");
      th.scope = "row";
      th.textContent = term;
      tr.append(th, el("td", "", now), el("td", "", file));
      tbody.append(tr);
    }
    table.append(thead, tbody);
    const wrap = el("div", "grow-restore__scroll");
    wrap.append(table);
    box.append(wrap);

    const notes = el("ul", "grow-restore__notes");
    if (p.current.exists) {
      notes.append(
        el(
          "li",
          "",
          "Nothing gets deleted. What's here now moves to data/grow.bak-<date>-<time> first, so you can always go back to it.",
        ),
      );
    } else {
      notes.append(el("li", "", "There are no Grow documents here yet, so nothing gets replaced."));
    }
    if (p.current.uncommitted) {
      notes.append(
        el(
          "li",
          "",
          `${p.current.uncommitted} file${p.current.uncommitted === 1 ? " here has" : "s here have"} changes that were never committed. They go into that backup too.`,
        ),
      );
    }
    box.append(notes);

    const actions = el("div", "env-form__actions");
    const yes = button("Replace with this copy", "btn btn--sm grow-restore__confirm");
    const no = button("Cancel", "btn btn--ghost btn--sm");
    no.addEventListener("click", () => {
      pendingRestore = null;
      render();
    });
    yes.addEventListener("click", async () => {
      yes.disabled = true;
      no.disabled = true;
      yes.textContent = "Restoring…";
      try {
        const r = await restoreGrow(p.file, p.current.head ?? "none");
        pendingRestore = null;
        editing = null;
        editingProof = null;
        toast(
          r.backup ? `Restored. Your previous documents are in ${r.backup}.` : "Restored.",
          "success",
          9000,
        );
        await load();
      } catch (err) {
        if (err instanceof GrowConflict) {
          pendingRestore = null;
          toast("The documents changed after you chose the file, so nothing was replaced. Choose the file again to see the latest comparison.", "error", 9000);
          await load();
        } else {
          toast(`Restore failed, and nothing was replaced: ${(err as Error).message}`, "error", 9000);
          yes.disabled = false;
          no.disabled = false;
          yes.textContent = "Replace with this copy";
        }
      }
    });
    actions.append(yes, no);
    box.append(actions);
    return box;
  }

  await load();
  void loadVersions();
  void loadStorage(false);
  return root;
}

/** Whether the shipped model is on disk (the Settings page's model card states). */
function isInstalled(m: ModelStatus): boolean {
  return m.imported === true || m.state === "ready" || m.state === "loading" || m.state === "files-present" || m.state === "engine-down";
}

/* ---------- Stages (read-only in Section A) ---------- */

function stagesPanel(stages: GrowStage[]): HTMLElement {
  const panel = panelShell(
    "Stages",
    "Autopoiesis means a system that makes and maintains itself. Think of a forest that reseeds its own clearings. Nobody plants the new growth; the forest does it with what's already there. That's the idea here. Krull keeps growing its own knowledge from the architecture it already has, without needing more copies of itself to do it. It edits its own documents, commits each discovery with its sources, re-tests its theories on whatever model it runs, and compiles what it learns into its library. That's what drives this. Each stage below says what it is and why it's there, so you can follow what's happening.",
  );
  if (stages.length === 0) {
    panel.append(el("p", "grow-empty", "Stages load from the paper's blueprint"));
    return panel;
  }
  const list = el("ol", "grow-list grow-list--stages");
  for (const s of stages) {
    const li = el("li", "grow-card");
    const top = el("div", "grow-card__top");
    top.append(el("h4", "grow-card__title", s.title));
    li.append(top, proseList([["What this is", s.what], ["Why it matters", s.why]]));
    if (s.items.length) {
      const items = el("ul", "grow-items");
      for (const item of s.items) items.append(itemRow(item));
      li.append(items);
    }
    list.append(li);
  }
  panel.append(list);
  return panel;
}

function itemRow(item: GrowItem): HTMLElement {
  const li = el("li", "grow-item");
  const top = el("div", "grow-card__top");
  top.append(el("h5", "grow-item__title", item.title), statusBadge(item.status));
  if (item.issue) top.append(el("code", "pkg-row__key", item.issue));
  li.append(top, proseList([["What this is", item.what], ["Why it matters", item.why]]));
  if (item.evidence.length) {
    const ev = el("p", "grow-item__evidence");
    ev.append(el("span", "grow-prose__term", "Evidence"), document.createTextNode(` ${item.evidence.join(", ")}`));
    li.append(ev);
  }
  return li;
}

/* ---------- Changes (git log of data/grow) ---------- */

function changesPanel(commits: GrowCommit[]): HTMLElement {
  const panel = panelShell(
    "Changes",
    "Every edit to these documents becomes a commit, whether it came from this page, from Krull or from a Claude session. That way we can always look back and see how it grew.",
  );
  if (commits.length === 0) {
    panel.append(el("p", "grow-empty", "No changes yet."));
    return panel;
  }
  const list = el("ul", "grow-changes");
  for (const c of commits) {
    const li = el("li", "grow-change");
    li.append(el("span", "grow-change__subject", c.subject));
    const meta = el("span", "grow-change__meta");
    meta.textContent = `${c.author} · ${formatDate(c.date)} · `;
    meta.append(el("code", "grow-change__hash", c.hash.slice(0, 7)));
    li.append(meta);
    if (c.files.length) li.append(el("span", "grow-change__files", c.files.join("  ")));
    list.append(li);
  }
  panel.append(list);
  return panel;
}

/* ---------- Small builders ---------- */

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

function panelShell(title: string, sub: string): HTMLElement {
  const panel = el("section", "env-group grow-panel");
  panel.append(el("h2", "kind-panel__heading", title), el("p", "kind-panel__sub", sub));
  return panel;
}

/** A status pill; `tone` picks the colour when the text is not a Grow status. */
function statusBadge(status: string, tone: string = status): HTMLElement {
  return el("span", `grow-status grow-status--${tone}`, status);
}

/** Term and text rows ("What this is", "Why it matters", ...), shown inline; [term, text, text when empty]. */
function proseList(rows: Array<[string, string, string?]>): HTMLElement {
  const dl = el("dl", "grow-prose");
  for (const [term, text, empty] of rows) {
    dl.append(el("dt", "grow-prose__term", term));
    const dd = el("dd", text ? "grow-prose__text" : "grow-prose__text grow-empty", text || empty || "Not written yet.");
    dl.append(dd);
  }
  return dl;
}

function statusField(id: string, value: string): { wrap: HTMLElement; select: HTMLSelectElement } {
  const wrap = el("div", "grow-form__field");
  const label = el("label", "env-field__label", "Status");
  label.setAttribute("for", id);
  const select = document.createElement("select");
  select.id = id;
  select.className = "env-field__input grow-form__select";
  for (const s of GROW_STATUSES) {
    const opt = document.createElement("option");
    opt.value = s;
    opt.textContent = s;
    select.append(opt);
  }
  select.value = value;
  wrap.append(label, select);
  return { wrap, select };
}

function field(
  id: string,
  label: string,
  kind: "input" | "textarea",
): { wrap: HTMLElement; input: HTMLInputElement | HTMLTextAreaElement } {
  const wrap = el("div", "grow-form__field");
  const l = el("label", "env-field__label", label);
  l.setAttribute("for", id);
  const input = document.createElement(kind);
  input.id = id;
  input.className = kind === "textarea" ? "env-field__input grow-form__textarea" : "env-field__input";
  if (input instanceof HTMLTextAreaElement) input.rows = 3;
  else input.type = "text";
  wrap.append(l, input);
  return { wrap, input };
}

/** The URL, normalized, only when it is http(s); otherwise null. */
function safeHttpUrl(value: string): string | null {
  if (!value) return null;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
