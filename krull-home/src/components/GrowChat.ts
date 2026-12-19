import "../styles/growChat.css";
import { toast } from "./Toast";
import {
  GrowConflict,
  addGrowPreference,
  addGrowTrainingExample,
  addGrowTrainingExamples,
  fetchGrow,
  saveGrowDiscovery,
  saveGrowPaper,
  saveGrowProject,
  saveGrowProof,
  type GrowAuthor,
  type GrowExampleSourceKind,
  type GrowPayload,
  type GrowSaveResult,
} from "../lib/api";

/**
 * The Autopoiesis page's floating research chat. It talks to POST
 * /api/grow/chat (server/lib/growChat.ts), which streams the reply with
 * the sources it found and any additions it proposes. A proposal is a card:
 * nothing is written until the user presses Accept, which calls the same
 * PUT /api/grow/* routes the page's own forms use (committed as Krull). A
 * proposed training example goes to PUT /api/grow/training, as waiting; a
 * batch to PUT /api/grow/training-batch. A paper goes to PUT
 * /api/grow/papers, which looks it up on arXiv, saves its record and then
 * downloads it; a discovery to PUT /api/grow/discovery.
 *
 * "Compare two answers" under the latest reply asks again with the same
 * conversation, shows both answers, and the user picks the better one (or
 * neither). A pick is a preference pair for DPO, saved straight to
 * training/preferences.jsonl through PUT /api/grow/preferences: choosing is
 * the approval. When the second answer wins, the conversation goes on with it.
 *
 * The conversation lasts for the browser tab: it survives leaving the page
 * and coming back, and a reload (sessionStorage), but is not kept on disk.
 */

/* ---------- The stream's events (ChatEvent in server/lib/growChat.ts) ---------- */

interface ChatSource {
  n: number;
  kind: "web" | "library" | "paper";
  title: string;
  url: string;
  book?: string;
}

type Proposal =
  | { id: string; kind: "theory"; title: string; what: string; why: string }
  | {
      id: string;
      kind: "proof";
      theory: string;
      theoryTitle: string;
      title: string;
      claim: string;
      what: string;
      why: string;
      check: string;
      requires: string[];
      sources: string[];
    }
  | { id: string; kind: "sources"; proof: string; proofTitle: string; sources: string[] }
  | { id: string; kind: "step"; stage?: string; stageTitle: string; title: string; what: string; why: string }
  | { id: string; kind: "training"; question: string; answer: string; source: ExampleSource }
  | { id: string; kind: "training-batch"; examples: Array<{ question: string; answer: string }>; source: ExampleSource }
  | {
      id: string;
      kind: "paper";
      arxiv: string;
      title: string;
      authors: string[];
      published: string;
      abs: string;
      why: string;
      theory: string;
      theoryTitle: string;
      onShelf: boolean;
    }
  | { id: string; kind: "discovery"; theory: string; theoryTitle: string; title: string; what: string; why: string; sources: string[] };

type ExampleSource = { kind: GrowExampleSourceKind; id: string; title: string };

type ChatEvent =
  | { type: "text"; delta: string }
  | { type: "status"; message: string }
  | { type: "source"; source: ChatSource }
  | { type: "proposal"; proposal: Proposal }
  | { type: "examples"; examples: ShownExample[] }
  | { type: "web"; open: boolean; note: string }
  | { type: "summary"; summary: string; kept: number }
  | { type: "error"; message: string }
  | { type: "done" };

/** An approved example shown to Krull before it answered (examples in the prompt). */
type ShownExample = { id: string; question: string; source: string };

type ProposalState = "open" | "saving" | "accepted" | "dismissed";

interface Message {
  role: "user" | "assistant";
  content: string;
  sources: ChatSource[];
  proposals: Array<{ proposal: Proposal; state: ProposalState; note?: string }>;
  /** The approved examples Krull saw first, when "Use approved examples in Krull's answers" is on. */
  examples?: ShownExample[];
  /** Library first, web fallback: whether the web was used for this reply and why, when Krull tried it. */
  web?: string;
  error?: string;
  /** Krull's summary of everything before this message, made when the context window filled; sent in its place. */
  summary?: string;
  /** "Compare two answers": a second answer to the same question, and what the user chose. */
  compare?: Compare;
}

interface Compare {
  state: "streaming" | "open" | "saving" | "saved" | "neither";
  /** The answer shown first (A) and the new one (B), as they were when compared. */
  a: string;
  b: string;
  bSources: ChatSource[];
  error?: string;
  note?: string;
}

/* ---------- The conversation, kept for the tab ---------- */

const STORE_KEY = "krull.growChat.v1";
/* What a saved preference pair holds (PAIR in server/routes/grow.ts). */
const PAIR_CHARS = 8000;

let conversation: Message[] = loadConversation();
let open = false;
/** Opens the panel of the chat on the page now (the page's "Ask Krull" buttons). */
let opener: (() => void) | null = null;

/** Open the research chat, when the Autopoiesis page has one. */
export function openGrowChat(): void {
  opener?.();
}

function loadConversation(): Message[] {
  try {
    const raw = sessionStorage.getItem(STORE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as Message[]) : [];
  } catch {
    return [];
  }
}

function saveConversation(): void {
  try {
    sessionStorage.setItem(STORE_KEY, JSON.stringify(conversation));
  } catch {
    /* private window or full: the conversation still lasts until the tab closes */
  }
}

function nextSourceNumber(): number {
  let max = 0;
  for (const m of conversation) for (const s of m.sources) max = Math.max(max, s.n);
  return max + 1;
}

/* ---------- The request ---------- */

async function streamChat(
  messages: Message[],
  firstSource: number,
  onEvent: (e: ChatEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  // The whole conversation goes; what a summary already covers is left out.
  const from = Math.max(0, messages.map((m) => !!m.summary).lastIndexOf(true));
  const sent = messages.slice(from).filter((m) => m.content.trim() || m.role === "user");
  const turns = sent.map((m) => ({ role: m.role, content: m.content }));
  const summary = messages[from]?.summary;
  const res = await fetch("/api/grow/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: turns, summary, firstSource }),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text();
    let msg = text || `HTTP ${res.status}`;
    try {
      msg = (JSON.parse(text) as { error?: string }).error ?? msg;
    } catch {
      /* keep the text */
    }
    throw new Error(msg);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      for (const line of block.split("\n")) {
        if (!line.startsWith("data:")) continue;
        let ev: ChatEvent;
        try {
          ev = JSON.parse(line.slice(5)) as ChatEvent;
        } catch {
          continue; // a broken line: skip it
        }
        if (ev.type === "summary") {
          const first = sent[sent.length - ev.kept];
          if (first) first.summary = ev.summary;
        } else onEvent(ev);
      }
    }
  }
}

interface StagesBody {
  author: GrowAuthor;
  base: Record<string, string | null>;
  stages: Array<{
    id?: string;
    title: string;
    what: string;
    why: string;
    items: Array<{ id?: string; title: string; status: string; issue?: string; evidence: string[]; what: string; why: string }>;
  }>;
}

/** PUT /api/grow/stages; the page's own client has no stages save yet. */
async function saveGrowStages(body: StagesBody): Promise<GrowSaveResult> {
  const res = await fetch("/api/grow/stages", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.ok) return (await res.json()) as GrowSaveResult;
  const text = await res.text();
  let msg = text || `HTTP ${res.status}`;
  try {
    msg = (JSON.parse(text) as { error?: string }).error ?? msg;
  } catch {
    /* keep the text */
  }
  if (res.status === 409) throw new GrowConflict(msg);
  throw new Error(msg);
}

/**
 * Write one accepted proposal. It reads the documents fresh first and adds
 * to what is there now, so an edit made since the reply arrived is kept.
 */
async function acceptProposal(p: Proposal): Promise<GrowSaveResult> {
  const author: GrowAuthor = "krull";
  // The server checks the theory or proof is still there, under its write lock.
  if (p.kind === "training") {
    return addGrowTrainingExample({
      author,
      question: p.question,
      answer: p.answer,
      source: { kind: p.source.kind, id: p.source.id },
    });
  }
  if (p.kind === "training-batch") {
    return addGrowTrainingExamples({ author, source: { kind: p.source.kind, id: p.source.id }, examples: p.examples });
  }
  if (p.kind === "paper") {
    return saveGrowPaper({ author, arxiv: p.arxiv, why: p.why, ...(p.theory ? { theory: p.theory } : {}) });
  }
  if (p.kind === "discovery") {
    return saveGrowDiscovery({ author, theory: p.theory, title: p.title, what: p.what, why: p.why, sources: p.sources });
  }
  const d: GrowPayload = await fetchGrow();
  if (p.kind === "theory") {
    return saveGrowProject({
      author,
      base: d.versions,
      paperUrl: d.project.paperUrl,
      paperCopyPath: d.project.paperCopyPath,
      theories: [
        ...d.project.theories.map(({ proofs: _proofs, ...t }) => t),
        { title: p.title, status: "proposed", what: p.what, why: p.why },
      ],
    });
  }
  if (p.kind === "proof") {
    if (!d.project.theories.some((t) => t.id === p.theory)) throw new Error(`the theory "${p.theoryTitle}" is gone`);
    return saveGrowProof({
      author,
      base: d.versions,
      theory: p.theory,
      proof: {
        title: p.title,
        status: "proposed",
        claim: p.claim,
        what: p.what,
        why: p.why,
        check: p.check,
        requires: p.requires,
        sources: p.sources,
      },
    });
  }
  if (p.kind === "sources") {
    const proof = d.project.theories.flatMap((t) => t.proofs).find((x) => x.id === p.proof && !x.missing);
    if (!proof) throw new Error(`the proof "${p.proofTitle}" is gone`);
    const { id, theory, missing: _m, size: _s, ...fields } = proof;
    return saveGrowProof({
      author,
      base: d.versions,
      theory,
      proof: { ...fields, id, sources: [...fields.sources, ...p.sources.filter((s) => !fields.sources.includes(s))] },
    });
  }
  const item = { title: p.title, status: "proposed", evidence: [], what: p.what, why: p.why };
  const stages: StagesBody["stages"] = d.stages.map((s) => ({
    id: s.id,
    title: s.title,
    what: s.what,
    why: s.why,
    items: [...s.items.map((i) => ({ ...i })), ...(s.id === p.stage ? [item] : [])],
  }));
  if (p.stage && !d.stages.some((s) => s.id === p.stage)) throw new Error(`the stage "${p.stageTitle}" is gone`);
  if (!p.stage) stages.push({ title: p.stageTitle, what: "", why: "", items: [item] });
  return saveGrowStages({ author, base: d.versions, stages });
}

/* ---------- The panel ---------- */

/**
 * The floating button and panel. `onSaved` reloads the page after an
 * Accept; `onBusy` hears when a reply starts and ends (the loop diagram
 * lights step 1 meanwhile).
 */
export function GrowChat(onSaved: () => Promise<void>, onBusy?: (busy: boolean) => void): HTMLElement {
  const root = el("div", "grow-chat");

  const fab = button("Ask Krull", "grow-chat__fab");
  fab.setAttribute("aria-controls", "grow-chat-panel");
  fab.prepend(icon());

  const panel = el("section", "grow-chat__panel");
  panel.id = "grow-chat-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Research with Krull");

  const head = el("header", "grow-chat__head");
  const titles = el("div", "grow-chat__titles");
  titles.append(
    el("h2", "grow-chat__title", "Research with Krull"),
    el("p", "grow-chat__sub", "Searches your Library, the web and this page. Suggests additions; you decide what's saved."),
  );
  const reset = button("New chat", "btn btn--ghost btn--sm");
  const close = button("Close", "btn btn--ghost btn--sm");
  close.setAttribute("aria-label", "Close the research chat");
  const headActions = el("div", "grow-chat__head-actions");
  headActions.append(reset, close);
  head.append(titles, headActions);

  const log = el("div", "grow-chat__log");
  log.setAttribute("role", "log");
  log.setAttribute("aria-live", "polite");

  const form = document.createElement("form");
  form.className = "grow-chat__form";
  const input = document.createElement("textarea");
  input.className = "env-field__input grow-chat__input";
  input.rows = 2;
  input.placeholder = "Ask about the theories, or what to research next…";
  input.setAttribute("aria-label", "Message Krull");
  const send = button("Send", "btn btn--primary btn--sm");
  send.type = "submit";
  form.append(input, send);

  panel.append(head, log, form);
  root.append(panel, fab);

  let busy: AbortController | null = null;
  /** While a reply streams: its status line, and how to redraw it in place. */
  let liveStatus: string | undefined;
  let liveUpdate: (status: string) => void = () => {};

  function setOpen(next: boolean): void {
    open = next;
    root.classList.toggle("grow-chat--open", open);
    fab.setAttribute("aria-expanded", String(open));
    panel.hidden = !open;
    if (open) {
      renderLog();
      input.focus();
    } else {
      fab.focus();
    }
  }

  function setBusy(next: AbortController | null): void {
    busy = next;
    send.textContent = busy ? "Stop" : "Send";
    send.classList.toggle("btn--primary", !busy);
    send.classList.toggle("btn--ghost", !!busy);
    reset.disabled = !!busy;
    onBusy?.(!!busy);
  }

  fab.addEventListener("click", () => setOpen(!open));
  opener = () => {
    if (!open) setOpen(true);
    else input.focus();
  };
  close.addEventListener("click", () => setOpen(false));
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") setOpen(false);
  });
  reset.addEventListener("click", () => {
    conversation = [];
    saveConversation();
    renderLog();
    input.focus();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (busy) {
      busy.abort();
      return;
    }
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    void ask(text);
  });

  /** Ask the same question again for the latest reply, and show the two answers to choose from. */
  async function compareReply(m: Message): Promise<void> {
    const at = conversation.indexOf(m);
    if (at !== conversation.length - 1 || busy) return;
    const history = conversation.slice(0, at);
    const cmp: Compare = { state: "streaming", a: m.content, b: "", bSources: [] };
    m.compare = cmp;
    const ctrl = new AbortController();
    setBusy(ctrl);
    liveStatus = "Writing a second answer";
    renderLog();
    let frame = 0;
    const paint = (): void => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (liveStatus !== undefined) liveUpdate(liveStatus);
      });
    };
    try {
      await streamChat(history, nextSourceNumber(), (ev) => {
        if (ev.type === "text") cmp.b += ev.delta;
        else if (ev.type === "status") liveStatus = ev.message;
        else if (ev.type === "source") cmp.bSources.push(ev.source);
        else if (ev.type === "error") cmp.error = ev.message;
        paint();
      }, ctrl.signal);
    } catch (err) {
      cmp.error = ctrl.signal.aborted ? "Stopped." : (err as Error).message;
    }
    if (frame) cancelAnimationFrame(frame);
    liveStatus = undefined;
    cmp.b = stripThinking(cmp.b).trim();
    if (!cmp.b || cmp.error) {
      // Nothing to choose between: the reply stays as it was, and Compare can be tried again.
      toast(`No second answer: ${cmp.error ?? "nothing came back"}`, "error", 7000);
      m.compare = undefined;
    } else cmp.state = "open";
    setBusy(null);
    saveConversation();
    renderLog();
  }

  /** The user's pick: a preference pair (the conversation up to the question, better, worse). */
  async function pick(m: Message, better: "a" | "b" | "neither"): Promise<void> {
    const cmp = m.compare;
    if (!cmp || cmp.state !== "open") return;
    if (better === "neither") {
      cmp.state = "neither";
      cmp.note = "Neither was better, so nothing was saved.";
      saveConversation();
      renderLog();
      return;
    }
    const at = conversation.indexOf(m);
    let turns = conversation
      .slice(0, at)
      .filter((t) => t.content.trim())
      .slice(-12)
      .map((t) => ({ role: t.role, content: t.content.slice(0, PAIR_CHARS) }));
    while (turns.length && turns[0].role !== "user") turns = turns.slice(1);
    const chosen = (better === "a" ? cmp.a : cmp.b).slice(0, PAIR_CHARS);
    const rejected = (better === "a" ? cmp.b : cmp.a).slice(0, PAIR_CHARS);
    cmp.state = "saving";
    renderLog();
    try {
      const r = await addGrowPreference({ prompt: turns, chosen, rejected });
      cmp.state = "saved";
      cmp.note = `Saved as an approved preference pair (${better === "a" ? "the first" : "the second"} answer is better).${r.committed ? "" : " It was already there."}`;
      if (better === "b") {
        // The conversation goes on with the better answer.
        m.content = cmp.b;
        m.sources = cmp.bSources;
      }
      toast(cmp.note, "success");
      await onSaved();
    } catch (err) {
      cmp.state = "open";
      toast(`Couldn't save the pair: ${(err as Error).message}`, "error", 8000);
    }
    saveConversation();
    renderLog();
  }

  async function ask(text: string): Promise<void> {
    const firstSource = nextSourceNumber();
    conversation.push({ role: "user", content: text, sources: [], proposals: [] });
    const reply: Message = { role: "assistant", content: "", sources: [], proposals: [] };
    conversation.push(reply);
    const ctrl = new AbortController();
    setBusy(ctrl);
    liveStatus = "Starting";
    renderLog();
    let frame = 0;
    const paint = (): void => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (liveStatus !== undefined) liveUpdate(liveStatus);
      });
    };
    try {
      await streamChat(conversation.slice(0, -1), firstSource, (ev) => {
        if (ev.type === "text") reply.content += ev.delta;
        else if (ev.type === "status") liveStatus = ev.message;
        else if (ev.type === "source") reply.sources.push(ev.source);
        else if (ev.type === "proposal") reply.proposals.push({ proposal: ev.proposal, state: "open" });
        else if (ev.type === "examples") reply.examples = ev.examples;
        else if (ev.type === "web") reply.web = ev.note;
        else if (ev.type === "error") reply.error = ev.message;
        paint();
      }, ctrl.signal);
    } catch (err) {
      if (ctrl.signal.aborted) reply.error = "Stopped.";
      else reply.error = (err as Error).message;
    }
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    liveStatus = undefined;
    reply.content = stripThinking(reply.content).trim();
    if (!reply.content && !reply.error && !reply.proposals.length) reply.error = "No answer came back.";
    setBusy(null);
    saveConversation();
    renderLog();
    if (open) input.focus();
  }

  /** Redraw the conversation; while a reply streams, its view is the one liveUpdate redraws. */
  function renderLog(): void {
    const streaming = liveStatus;
    log.replaceChildren();
    if (!conversation.length) {
      const empty = el("div", "grow-chat__empty");
      empty.append(
        el("p", "", "Ask about what's been developed here, or where to take it next. For example:"),
      );
      const ideas = el("ul", "grow-chat__ideas");
      for (const idea of [
        "How do you work? Explain it with your own layers and experts.",
        "Summarise the theories and what still needs a proof.",
        "What would you need to learn a new skill from these proofs?",
      ]) {
        const b = button(idea, "grow-chat__idea");
        b.addEventListener("click", () => {
          if (!busy) void ask(idea);
        });
        const li = document.createElement("li");
        li.append(b);
        ideas.append(li);
      }
      empty.append(ideas);
      log.append(empty);
    }
    conversation.forEach((m, k) => {
      const last = k === conversation.length - 1;
      const node = m.role === "user" ? userBubble(m) : replyView(m, last ? streaming : undefined);
      log.append(node.el);
      if (last && streaming !== undefined) liveUpdate = node.update;
    });
    log.scrollTop = log.scrollHeight;
  }

  function userBubble(m: Message): { el: HTMLElement; update: (s: string) => void } {
    const node = el("div", "grow-chat__msg grow-chat__msg--user");
    if (m.summary) node.append(el("p", "grow-chat__web-note", "The context window filled up here. Krull summed up the conversation and carries on from the summary in a new session."));
    node.append(el("p", "grow-chat__user-text", m.content));
    return { el: node, update: () => {} };
  }

  function replyView(m: Message, streaming?: string): { el: HTMLElement; update: (s: string) => void } {
    const node = el("div", "grow-chat__msg grow-chat__msg--krull");
    const statusLine = el("p", "grow-chat__status");
    statusLine.setAttribute("aria-live", "off");
    const body = el("div", "grow-chat__body");
    const sources = el("div", "grow-chat__sources-wrap");
    const cards = el("div", "grow-chat__cards");
    const error = el("p", "grow-chat__error");
    const shown = el("div", "grow-chat__sources-wrap");
    const compare = el("div", "grow-chat__compare-wrap");
    const web = el("p", "grow-chat__web-note");
    node.append(statusLine, shown, body, cards, sources, web, error, compare);

    const update = (status?: string): void => {
      statusLine.hidden = status === undefined;
      statusLine.textContent = status ? `${status}…` : "";
      const byNumber = new Map(m.sources.map((s) => [s.n, s]));
      body.replaceChildren(...renderMarkdown(stripThinking(m.content), byNumber));
      sources.replaceChildren(...(m.sources.length ? [sourceList(m)] : []));
      shown.replaceChildren(...(m.examples?.length ? [examplesList(m.examples)] : []));
      cards.replaceChildren(...m.proposals.map((p) => proposalCard(p)));
      web.hidden = !m.web;
      web.textContent = m.web ?? "";
      error.hidden = !m.error;
      error.textContent = m.error ?? "";
      compare.replaceChildren(...compareView(m, status !== undefined));
      if (status !== undefined) log.scrollTop = log.scrollHeight;
    };
    update(streaming);
    return { el: node, update: (s) => update(s) };
  }

  /** Under the latest reply: the Compare button, or the two answers and the choice. */
  function compareView(m: Message, streaming: boolean): HTMLElement[] {
    const cmp = m.compare;
    const latest = conversation[conversation.length - 1] === m;
    if (!cmp) {
      if (!latest || streaming || busy || !m.content.trim() || m.error) return [];
      const b = button("Compare two answers", "btn btn--ghost btn--sm grow-chat__compare-btn");
      b.title = "Krull writes a second answer to the same question, and you pick the better one. Your pick teaches a preference training run.";
      b.addEventListener("click", () => void compareReply(m));
      return [b];
    }
    const box = el("section", "grow-chat__compare");
    box.setAttribute("aria-label", "Compare two answers");
    box.append(
      el(
        "p",
        "grow-chat__card-label",
        cmp.state === "streaming" ? "Writing a second answer to compare…" : "Which answer is better?",
      ),
    );
    const cols = el("div", "grow-chat__compare-cols");
    const col = (label: string, text: string, srcs: ChatSource[]): HTMLElement => {
      const c = el("div", "grow-chat__compare-col");
      c.append(el("p", "grow-chat__compare-label", label));
      const bodyEl = el("div", "grow-chat__body");
      bodyEl.append(...renderMarkdown(stripThinking(text), new Map(srcs.map((x) => [x.n, x]))));
      c.append(bodyEl);
      return c;
    };
    cols.append(col("First answer", cmp.a, m.sources), col("Second answer", cmp.b || "…", cmp.bSources));
    box.append(cols);
    if (cmp.state === "open" || cmp.state === "saving") {
      box.append(
        el("p", "grow-chat__compare-note", "Your pick is saved as a preference pair for preference (DPO) training, already approved, since choosing is the approval. If the second answer wins, the chat goes on with it."),
      );
      const row = el("div", "grow-chat__card-actions grow-chat__compare-actions");
      const a = button(cmp.state === "saving" ? "Saving…" : "The first is better", "btn btn--primary btn--sm");
      const b = button("The second is better", "btn btn--primary btn--sm");
      const n = button("Neither", "btn btn--ghost btn--sm");
      a.disabled = b.disabled = n.disabled = cmp.state === "saving";
      a.addEventListener("click", () => void pick(m, "a"));
      b.addEventListener("click", () => void pick(m, "b"));
      n.addEventListener("click", () => void pick(m, "neither"));
      row.append(a, b, n);
      box.append(row);
    } else if (cmp.note) {
      box.append(el("p", cmp.state === "saved" ? "grow-chat__card-note" : "grow-chat__compare-note", cmp.note));
    }
    return [box];
  }

  function examplesList(list: ShownExample[]): HTMLElement {
    const details = document.createElement("details");
    details.className = "grow-chat__sources";
    const summary = document.createElement("summary");
    summary.textContent = `Krull saw ${list.length} of your approved example${list.length === 1 ? "" : "s"} first`;
    const ol = el("ol", "grow-chat__source-list");
    for (const e of list) {
      const li = el("li", "grow-chat__source");
      li.append(el("span", "grow-chat__source-title", e.question), el("span", "grow-chat__source-kind", `from ${e.source}`));
      ol.append(li);
    }
    details.append(
      summary,
      el("p", "grow-chat__card-note", "Shown as worked examples before your question, because they share words with it. Nothing was trained; turn this off on the Training set panel."),
      ol,
    );
    return details;
  }

  function sourceList(m: Message): HTMLElement {
    const details = document.createElement("details");
    details.className = "grow-chat__sources";
    const summary = document.createElement("summary");
    summary.textContent = `Sources (${m.sources.length})`;
    const list = el("ol", "grow-chat__source-list");
    for (const s of [...m.sources].sort((a, b) => a.n - b.n)) {
      const li = el("li", "grow-chat__source");
      li.id = `grow-chat-src-${s.n}`;
      li.append(el("span", "grow-chat__source-n", `[${s.n}]`));
      const url = safeHttpUrl(s.url);
      const a = document.createElement(url ? "a" : "span");
      a.className = "grow-chat__source-title";
      a.textContent = s.title || s.url;
      if (url && a instanceof HTMLAnchorElement) {
        a.href = url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      }
      const kind =
        s.kind === "library" ? `Library${s.book ? ` · ${s.book}` : ""}` : s.kind === "paper" ? s.book ?? "arXiv" : hostOf(s.url);
      li.append(a, el("span", "grow-chat__source-kind", kind));
      list.append(li);
    }
    details.append(summary, list);
    return details;
  }

  function proposalCard(entry: Message["proposals"][number]): HTMLElement {
    const p = entry.proposal;
    const card = el("article", `grow-chat__card grow-chat__card--${entry.state}`);
    const label = {
      theory: "Proposed theory",
      proof: `Proposed proof · ${p.kind === "proof" ? p.theoryTitle : ""}`,
      sources: `Proposed sources · ${p.kind === "sources" ? p.proofTitle : ""}`,
      step: `Proposed next step · ${p.kind === "step" ? (p.stage ? p.stageTitle : `new stage: ${p.stageTitle}`) : ""}`,
      training: `Proposed training example · from ${p.kind === "training" ? p.source.title : ""}`,
      "training-batch": `Proposed training examples · ${p.kind === "training-batch" ? `${p.examples.length} from ${p.source.title}` : ""}`,
      paper: `Save to the research shelf${p.kind === "paper" && p.theoryTitle ? ` · for ${p.theoryTitle}` : ""}`,
      discovery: `Proposed discovery · ${p.kind === "discovery" ? p.theoryTitle : ""}`,
    }[p.kind];
    card.append(el("p", "grow-chat__card-label", label));
    if (p.kind !== "sources" && p.kind !== "training" && p.kind !== "training-batch") card.append(el("h3", "grow-chat__card-title", p.title));
    const rows: Array<[string, string]> = [];
    if (p.kind === "proof") rows.push(["Claim", p.claim]);
    if (p.kind === "training") {
      rows.push(
        ["Question", p.question],
        ["Answer", p.answer],
        ["Why it matters", "Accepting adds it to the training set as waiting. You approve it there before any training run can use it, and it changes Krull's weights only after a run."],
      );
    }
    if (p.kind === "training-batch") {
      p.examples.forEach((e, k) => rows.push([`Question ${k + 1}`, e.question], [`Answer ${k + 1}`, e.answer]));
      rows.push(["Why it matters", "Accepting adds them all to the training set as waiting. You approve or discard each one there."]);
    }
    if (p.kind === "paper") {
      rows.push(
        ["Authors", `${p.authors.slice(0, 6).join(", ")}${p.authors.length > 6 ? " et al." : ""}${p.published ? ` · ${p.published}` : ""}`],
        ["arXiv", `${p.arxiv} · ${p.abs}`],
        ["Why it matters", p.why],
        ["What Accept does", p.onShelf
          ? "It's already on the research shelf, so there's nothing to save."
          : "Saves its record in your Grow documents, downloads the PDF from arXiv and turns it into text Krull can search and cite offline."],
      );
    }
    if (p.kind === "discovery") rows.push(["What was found", p.what], ["Why it matters", p.why], ["Sources", p.sources.join("\n")]);
    if (p.kind === "theory" || p.kind === "proof" || p.kind === "step") rows.push(["What this is", p.what], ["Why it matters", p.why]);
    if (p.kind === "proof") {
      rows.push(["How it is checked", p.check]);
      if (p.requires.length) rows.push(["Library needed", p.requires.join(", ")]);
      if (p.sources.length) rows.push(["Sources", p.sources.join("\n")]);
    }
    if (p.kind === "sources") rows.push(["Sources", p.sources.join("\n")]);
    const dl = el("dl", "grow-prose grow-chat__card-prose");
    for (const [term, text] of rows) {
      dl.append(el("dt", "grow-prose__term", term), el("dd", "grow-prose__text", text));
    }
    card.append(dl);

    const actions = el("div", "grow-chat__card-actions");
    if (p.kind === "paper" && p.onShelf && entry.state === "open") {
      actions.append(el("span", "grow-chat__card-note", "Already on the research shelf."));
    } else if (entry.state === "accepted" || entry.state === "dismissed") {
      actions.append(el("span", "grow-chat__card-note", entry.note ?? (entry.state === "accepted" ? "Saved." : "Dismissed.")));
    } else {
      const accept = button(entry.state === "saving" ? "Saving…" : "Accept", "btn btn--primary btn--sm");
      const dismiss = button("Dismiss", "btn btn--ghost btn--sm");
      accept.disabled = dismiss.disabled = entry.state === "saving";
      accept.addEventListener("click", async () => {
        entry.state = "saving";
        renderLog();
        try {
          const result = await acceptProposal(p);
          entry.state = "accepted";
          entry.note = result.committed ? `Saved: ${result.subject ?? "changes"}` : "Already there; nothing to save.";
          toast(entry.note, "success");
          await onSaved();
        } catch (err) {
          entry.state = "open";
          entry.note = undefined;
          toast(
            err instanceof GrowConflict
              ? "The documents changed while saving. Press Accept again to add it to the latest version."
              : `Couldn't save it: ${(err as Error).message}`,
            "error",
            8000,
          );
        }
        saveConversation();
        renderLog();
      });
      dismiss.addEventListener("click", () => {
        entry.state = "dismissed";
        saveConversation();
        renderLog();
      });
      actions.append(accept, dismiss);
    }
    card.append(actions);
    return card;
  }

  panel.hidden = true;
  fab.setAttribute("aria-expanded", "false");
  if (open) setOpen(true);
  return root;
}

/* ---------- Markdown, a small safe subset ---------- */

/** Engines that inline their reasoning wrap it in <think>; it is not shown. */
function stripThinking(s: string): string {
  return s.replace(/<think>[\s\S]*?(<\/think>|$)/g, "");
}

/**
 * Paragraphs, headings, lists, code blocks, **bold**, *italic*, `code`,
 * [text](http link) and [n] citations. Built as DOM nodes from text, so
 * nothing in a reply is ever parsed as HTML.
 */
function renderMarkdown(src: string, sources: Map<number, ChatSource>): Node[] {
  const out: Node[] = [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let k = 0;
  while (k < lines.length) {
    const line = lines[k];
    if (/^\s*```/.test(line)) {
      const code: string[] = [];
      k++;
      while (k < lines.length && !/^\s*```/.test(lines[k])) code.push(lines[k++]);
      k++;
      const pre = el("pre", "grow-chat__code");
      pre.append(el("code", "", code.join("\n")));
      out.push(pre);
      continue;
    }
    if (!line.trim()) {
      k++;
      continue;
    }
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      const h = el("p", "grow-chat__heading");
      h.append(...inline(heading[1], sources));
      out.push(h);
      k++;
      continue;
    }
    const bullet = /^\s*([-*+]|\d+[.)])\s+/;
    if (bullet.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const list = el(ordered ? "ol" : "ul", "grow-chat__list");
      while (k < lines.length && bullet.test(lines[k])) {
        const li = document.createElement("li");
        li.append(...inline(lines[k].replace(bullet, ""), sources));
        list.append(li);
        k++;
      }
      out.push(list);
      continue;
    }
    const para: string[] = [];
    while (k < lines.length && lines[k].trim() && !bullet.test(lines[k]) && !/^\s*(```|#{1,6}\s)/.test(lines[k])) {
      para.push(lines[k++]);
    }
    const p = el("p", "grow-chat__para");
    p.append(...inline(para.join("\n"), sources));
    out.push(p);
  }
  return out;
}

function inline(text: string, sources: Map<number, ChatSource>): Node[] {
  const out: Node[] = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*\s][^*]*)\*|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|\[(\d{1,5})\]/g;
  let at = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > at) out.push(document.createTextNode(text.slice(at, m.index)));
    at = m.index! + m[0].length;
    if (m[1] !== undefined) out.push(el("code", "grow-chat__inline-code", m[1]));
    else if (m[2] !== undefined) out.push(el("strong", "", m[2]));
    else if (m[3] !== undefined) out.push(el("em", "", m[3]));
    else if (m[4] !== undefined) {
      const url = safeHttpUrl(m[5]);
      if (url) {
        const a = document.createElement("a");
        a.href = url;
        a.textContent = m[4];
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        out.push(a);
      } else out.push(document.createTextNode(m[0]));
    } else {
      const src = sources.get(Number(m[6]));
      const url = src ? safeHttpUrl(src.url) : null;
      if (src && url) {
        const a = document.createElement("a");
        a.className = "grow-chat__cite";
        a.href = url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.title = src.title;
        a.textContent = `[${src.n}]`;
        out.push(a);
      } else out.push(document.createTextNode(m[0]));
    }
  }
  if (at < text.length) out.push(document.createTextNode(text.slice(at)));
  return out;
}

/* ---------- Small builders ---------- */

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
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

function icon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("grow-chat__icon");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M4 5h16v11H9l-5 4z");
  svg.append(path);
  return svg;
}

function safeHttpUrl(value: string): string | null {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "web";
  }
}
