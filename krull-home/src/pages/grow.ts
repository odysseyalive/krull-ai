import { Header } from "../components/Header";
import { Nav } from "../components/Nav";
import { toast } from "../components/Toast";
import { GrowChat } from "../components/GrowChat";
import {
  GROW_EXPORT_MAX_BYTES,
  GROW_STATUSES,
  GrowConflict,
  exportGrow,
  fetchGrow,
  fetchGrowHistory,
  initGrow,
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
} from "../lib/api";

/** A theory as the page holds it before a save; its proofs, if any, are not sent. */
type TheoryDraft = GrowTheoryDraft & { proofs?: GrowProof[] };

/**
 * Grow: where the user and Krull work through the self-improvement project.
 * Section A: the paper link, theories (editable), build stages (read-only),
 * the git history of data/grow, and an "Idle" activity strip. Every theory,
 * stage and item shows what it is and why it matters inline.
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
  /** Theory id being edited, "new" for the add form, or null. */
  let editing: string | null = null;
  /** Proof id being edited, "new:<theory id>" for that theory's add form, or null. */
  let editingProof: string | null = null;

  /** A checked export file waiting for the user to confirm the restore, or null. */
  let pendingRestore: { file: File; incoming: GrowSummary; current: GrowSummary } | null = null;

  /** Asked for once per page: a GET never creates data/grow, so the page does. */
  let initAsked = false;

  async function load(): Promise<void> {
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
    body.replaceChildren(paperPanel(data), stagesPanel(data.stages), changesPanel(history), backupPanel());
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
      "The paper is the living document behind all of this. Each theory is one claim the paper makes, something Krull can actually test against its library.",
    );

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
  root.append(GrowChat(load));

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
  return root;
}

/* ---------- Stages (read-only in Section A) ---------- */

function stagesPanel(stages: GrowStage[]): HTMLElement {
  const panel = panelShell(
    "Stages",
    "Autopoiesis means a system that makes and maintains itself. Think of a forest that reseeds its own clearings. Nobody plants the new growth; the forest does it with what's already there. That's the idea here. Krull keeps growing its own knowledge from the architecture it already has, without needing more copies of itself to do it. It edits its own documents, commits each discovery with its sources, re-tests its theories on whatever model it runs, and compiles what it learns into its library. Those mechanisms steer this work. Each stage below says what it is and why it's there, so you're never left guessing why something is happening.",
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

function statusBadge(status: string): HTMLElement {
  return el("span", `grow-status grow-status--${status}`, status);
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
