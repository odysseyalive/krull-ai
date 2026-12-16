import "../styles/growShelf.css";
import { toast } from "./Toast";
import {
  draftGrowExamples,
  fetchGrowShelf,
  formatBytes,
  refetchGrowPaper,
  type GrowDiscovery,
  type GrowPayload,
  type GrowShelfPaper,
} from "../lib/api";

/**
 * Step 2's research shelf and step 4's "Draft examples", for the
 * Autopoiesis page (server/routes/growResearch.ts).
 *
 * The shelf lists the papers saved from the research chat (each with why it
 * was saved, its theory, its size and whether its text is ready to search),
 * and the discoveries recorded under each theory. A paper is downloaded and
 * turned into text in the background after Accept, so the list checks again
 * every few seconds while one is in progress.
 *
 * "Draft examples" asks the running model to write a few training examples
 * from a supported proof or a discovery; they wait in the Training set panel
 * until the user approves or discards each one.
 */

const POLL_MS = 3000;

/* ---------- Draft examples: one control per proof or discovery ---------- */

/** Drafts running now, by "<kind>:<id>", so a re-render keeps showing them. */
const drafting = new Map<string, AbortController>();

/** What makes a good example, said wherever examples are made. */
export const GOOD_EXAMPLE =
  "A good example teaches a skill: reasoning from the evidence, citing the sources, answering in the proof format, saying what isn't known. It isn't a fact to memorize; facts belong in the Library, where Krull can use them right away.";

/**
 * A "Draft examples" button with how many to write. `onDone` reloads the
 * page's training set when examples were added.
 */
export function DraftExamples(
  kind: "proof" | "discovery",
  id: string,
  title: string,
  onDone: () => Promise<void> | void,
): HTMLElement {
  const key = `${kind}:${id}`;
  const box = el("div", "grow-draft");
  const select = document.createElement("select");
  select.className = "env-field__input grow-draft__count";
  select.setAttribute("aria-label", `How many examples to draft from: ${title}`);
  for (const n of [2, 4, 6, 8]) {
    const opt = document.createElement("option");
    opt.value = String(n);
    opt.textContent = `${n} examples`;
    select.append(opt);
  }
  select.value = "4";
  const busy = drafting.has(key);
  const go = button(busy ? "Drafting…" : "Draft examples", "btn btn--ghost btn--sm");
  go.setAttribute("aria-label", `Draft training examples from: ${title}`);
  go.title = "Krull writes these with the running model. They wait in the Training set for you to approve.";
  go.disabled = select.disabled = busy;
  const note = el("p", "grow-draft__note", busy ? "Krull is writing them with the running model. On the CPU engine this can take several minutes." : "");
  note.hidden = !busy;
  note.setAttribute("aria-live", "polite");
  go.addEventListener("click", async () => {
    const ctrl = new AbortController();
    drafting.set(key, ctrl);
    go.disabled = select.disabled = true;
    go.textContent = "Drafting…";
    note.hidden = false;
    note.textContent = "Krull is writing them with the running model. On the CPU engine this can take several minutes.";
    try {
      const r = await draftGrowExamples({ kind, id, n: Number(select.value) }, ctrl.signal);
      const n = r.ids.length;
      toast(`Added ${n} example${n === 1 ? "" : "s"} to the training set, waiting for you.`, "success", 6000);
    } catch (err) {
      toast(`Couldn't draft examples: ${(err as Error).message}`, "error", 9000);
    }
    drafting.delete(key);
    await onDone();
  });
  box.append(select, go, note);
  return box;
}

/* ---------- The shelf ---------- */

const STAGE: Record<NonNullable<GrowShelfPaper["files"]["stage"]>, string> = {
  queued: "waiting to download",
  fetching: "downloading the PDF",
  converting: "turning it into text",
};

/**
 * The research shelf, kept across page renders: `update` gives it the
 * documents just loaded (discoveries come with them) and reads the shelf.
 */
export function ResearchShelf(onChanged: () => Promise<void>): { el: HTMLElement; update: (d: GrowPayload) => void } {
  const root = el("div", "grow-shelf");
  root.id = "grow-shelf";
  let data: GrowPayload | null = null;
  let papers: GrowShelfPaper[] | Error | null = null;
  let timer = 0;
  let loading = false;

  async function load(): Promise<void> {
    if (loading) return;
    loading = true;
    try {
      papers = await fetchGrowShelf();
    } catch (err) {
      papers = err as Error;
    }
    loading = false;
    render();
    window.clearTimeout(timer);
    if (Array.isArray(papers) && papers.some((p) => p.files.stage) && root.isConnected) {
      timer = window.setTimeout(() => void load(), POLL_MS);
    }
  }

  function render(): void {
    root.replaceChildren(el("h4", "grow-shelf__title", "Research shelf"));
    root.append(
      el(
        "p",
        "grow-shelf__sub",
        "Papers Krull found and you saved, kept on this machine as PDF and text so Krull can search and cite them offline, and discoveries it recorded under a theory. Ask Krull in the chat to look for papers; it suggests each one as a card.",
      ),
    );
    root.append(paperList(), discoveryList());
  }

  function paperList(): HTMLElement {
    const wrap = el("div", "grow-shelf__group");
    wrap.append(el("h5", "grow-shelf__group-title", "Papers"));
    if (papers === null) {
      wrap.append(el("p", "grow-empty", "Loading…"));
      return wrap;
    }
    if (papers instanceof Error) {
      wrap.append(el("p", "form-status", `Couldn't read the shelf: ${papers.message}`));
      return wrap;
    }
    if (!papers.length) {
      wrap.append(el("p", "grow-empty", "No papers yet. Ask Krull to search arXiv for something a theory needs."));
      return wrap;
    }
    const list = el("ul", "grow-list");
    for (const p of papers) list.append(paperCard(p));
    wrap.append(list);
    return wrap;
  }

  function paperCard(p: GrowShelfPaper): HTMLElement {
    const li = el("li", "grow-card grow-shelf__paper");
    const top = el("div", "grow-card__top");
    const h = el("h6", "grow-item__title");
    const url = safeHttpUrl(p.abs);
    if (url) {
      const a = document.createElement("a");
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = p.title || p.arxiv || p.id;
      h.append(a);
    } else h.textContent = p.title || p.id;
    top.append(h);
    const f = p.files;
    if (f.stage) top.append(badge(STAGE[f.stage], "partly"));
    else if (f.text !== null && !f.error) top.append(badge("text ready", "works"));
    else if (f.error) top.append(badge("needs attention", "warn"));
    else if (f.pdf === null) top.append(badge("not downloaded", "warn"));
    else top.append(badge("no text yet", "warn"));
    li.append(top);
    if (p.missing) {
      li.append(el("p", "grow-empty", `docs/papers/${p.id}.md is missing on disk.`));
      return li;
    }
    const by = p.authors.length > 4 ? `${p.authors.slice(0, 4).join(", ")} et al.` : p.authors.join(", ");
    li.append(el("p", "grow-shelf__meta", [by, p.published, p.arxiv ? `arXiv ${p.arxiv}` : ""].filter(Boolean).join(" · ")));
    const size =
      [
        f.pdf !== null ? `PDF ${formatBytes(f.pdf)}` : "",
        f.text !== null ? `text ${formatBytes(f.text)}` : "",
        f.pages ? `${f.pages} page${f.pages === 1 ? "" : "s"}` : "",
      ]
        .filter(Boolean)
        .join(" · ") || "Nothing on disk yet";
    li.append(
      proseList([
        ["Why it was saved", p.why],
        ["Theory", p.theoryTitle || (p.theory ? p.theory : ""), "Not tied to a theory."],
        ["On disk", `${size} (data/grow-papers/${p.id})`],
      ]),
    );
    if (f.error) li.append(el("p", "form-status", f.error));
    if (!f.stage && (f.text === null || f.error)) {
      const again = button("Download again", "btn btn--ghost btn--sm");
      again.setAttribute("aria-label", `Download again: ${p.title}`);
      again.addEventListener("click", async () => {
        again.disabled = true;
        try {
          await refetchGrowPaper(p.id);
          toast("Downloading it again.", "info");
        } catch (err) {
          toast(`Couldn't start the download: ${(err as Error).message}`, "error", 7000);
        }
        await load();
      });
      const row = el("div", "env-form__actions");
      row.append(again);
      li.append(row);
    }
    return li;
  }

  function discoveryList(): HTMLElement {
    const wrap = el("div", "grow-shelf__group");
    wrap.append(el("h5", "grow-shelf__group-title", "Discoveries"));
    const theories = (data?.project.theories ?? []).filter((t) => t.discoveries?.length);
    if (!theories.length) {
      wrap.append(
        el("p", "grow-empty", "No discoveries yet. When Krull finds something new to the project while researching a theory, it suggests recording it here, with its sources."),
      );
      return wrap;
    }
    for (const t of theories) {
      wrap.append(el("p", "grow-shelf__theory", `Theory: ${t.title}`));
      const list = el("ul", "grow-list");
      for (const d of t.discoveries ?? []) list.append(discoveryCard(d));
      wrap.append(list);
    }
    return wrap;
  }

  function discoveryCard(d: GrowDiscovery): HTMLElement {
    const li = el("li", "grow-card grow-shelf__discovery");
    const top = el("div", "grow-card__top");
    top.append(el("h6", "grow-item__title", d.title || d.id));
    li.append(top);
    if (d.missing) {
      li.append(el("p", "grow-empty", `docs/discoveries/${d.id}.md is missing on disk.`));
      return li;
    }
    li.append(
      proseList([
        ["What was found", d.what],
        ["Why it matters", d.why],
        ["Sources", d.sources.join("\n"), "None listed."],
      ]),
      DraftExamples("discovery", d.id, d.title, onChanged),
    );
    return li;
  }

  /** A re-render of the page passes the same documents: the shelf is read again only for new ones. */
  function update(d: GrowPayload): void {
    const fresh = d !== data;
    data = d;
    render();
    if (fresh) void load();
  }

  render();
  return { el: root, update };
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

function badge(text: string, tone: string): HTMLElement {
  return el("span", `grow-status grow-status--${tone}`, text);
}

function proseList(rows: Array<[string, string, string?]>): HTMLElement {
  const dl = el("dl", "grow-prose");
  for (const [term, text, empty] of rows) {
    dl.append(el("dt", "grow-prose__term", term));
    dl.append(el("dd", text ? "grow-prose__text" : "grow-prose__text grow-empty", text || empty || "Not written yet."));
  }
  return dl;
}

function safeHttpUrl(value: string): string | null {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}
