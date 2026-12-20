import {
  ImportApiError,
  cancelImport,
  fetchImportFormats,
  fetchImportStatus,
  fetchImported,
  finishImport,
  formatBytes,
  postImport,
  uploadSlice,
  useImportedModel,
  useStarterModel,
  type ImportFile,
  type ImportPreview,
  type ImportedModel,
} from "../lib/api";
import { toast } from "./Toast";

/**
 * "Import a model": the user picks a folder they already have (a browser
 * folder upload, nothing on the host is mounted), the server says what it
 * is, and the files are copied into data/models/<name>/ in resumable
 * slices. Then the imported list offers "Use this model" only where the
 * model's engine can run on this machine.
 */

/** Slices small enough that a dropped connection costs little and progress moves. */
const SLICE = 64 * 1024 * 1024;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}

function button(text: string, kind: "primary" | "ghost", onClick: () => void): HTMLButtonElement {
  const b = el("button", `btn btn--sm btn--${kind}`, text);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function progressBar(): { root: HTMLElement; set: (pct: number, label: string) => void } {
  const root = el("div", "krull-progress");
  const fill = el("div", "krull-progress__fill");
  const label = el("div", "krull-progress__label");
  root.append(fill, label);
  root.setAttribute("role", "progressbar");
  root.setAttribute("aria-valuemin", "0");
  root.setAttribute("aria-valuemax", "100");
  return {
    root,
    set(pct, text) {
      const p = Math.max(0, Math.min(100, Math.floor(pct)));
      fill.style.width = `${p}%`;
      label.textContent = text;
      root.setAttribute("aria-valuenow", String(p));
    },
  };
}

const FORMAT_LABEL: Record<string, string> = { gguf: "GGUF", hgn: "Halogen pack (.hgn)", crucible: "Mistral 5 Nano (safetensors)" };
const ENGINE_LABEL: Record<string, string> = { llamacpp: "llama.cpp", halogen: "Halogen", crucible: "Crucible" };

export function ModelImport(): HTMLElement {
  const wrap = el("section", "model-import");

  const head = el("div", "model-picker__head");
  head.append(
    el("p", "section__eyebrow", "Import"),
    el("h2", "section__title", "Import a model"),
    el(
      "p",
      "model-picker__sub",
      "Bring a model you already have. Choose its folder: Krull checks what it is, copies it into data/models, and tells you where it can run. Nothing is downloaded.",
    ),
  );
  wrap.append(head);

  const card = el("article", "model-card import-card");
  wrap.append(card);

  // Accepted formats, from the server so the page and the check agree.
  const formats = el("div", "import-formats");
  card.append(formats);
  void fetchImportFormats()
    .then(({ accepted, refused }) => {
      const table = el("table", "import-table");
      const cap = el("caption", "import-table__caption", "Krull accepts these model folders");
      const thead = el("thead");
      const hr = el("tr");
      const cols = ["Format", "How Krull recognises it", "Engine", "Runs on"];
      for (const c of cols) {
        const th = el("th", "", c);
        th.scope = "col";
        hr.append(th);
      }
      thead.append(hr);
      const tbody = el("tbody");
      for (const f of accepted) {
        const tr = el("tr");
        const cells = [f.format, f.recognisedBy, f.engine, f.runsOn];
        cells.forEach((text, i) => {
          const td = el(i === 0 ? "th" : "td", "", text);
          if (td instanceof HTMLTableCellElement && i === 0) (td as HTMLTableCellElement).scope = "row";
          td.dataset.label = cols[i];
          tr.append(td);
        });
        tbody.append(tr);
      }
      table.append(cap, thead, tbody);
      formats.replaceChildren(table, el("p", "model-card__best-for", refused));
    })
    .catch(() => formats.replaceChildren(el("p", "form-status", "Could not load the accepted formats.")));

  // The chooser. A real button opens the hidden folder input, so it is reachable by keyboard.
  const input = el("input", "visually-hidden");
  input.type = "file";
  input.multiple = true;
  input.setAttribute("webkitdirectory", "");
  input.tabIndex = -1;
  input.setAttribute("aria-hidden", "true");
  const choose = button("Choose a folder", "primary", () => input.click());
  const chooseRow = el("div", "import-actions");
  chooseRow.append(choose, input);
  card.append(chooseRow);

  const stage = el("div", "import-stage");
  stage.setAttribute("aria-live", "polite");
  card.append(stage);

  const listWrap = el("div", "import-list");
  card.append(listWrap);

  let files = new Map<string, File>();
  let folder = "";
  let abort: AbortController | null = null;
  let importId: string | null = null;

  input.addEventListener("change", () => {
    const list = Array.from(input.files ?? []);
    input.value = "";
    if (!list.length) return;
    files = new Map();
    let hidden = 0;
    for (const f of list) {
      const parts = (f.webkitRelativePath || f.name).split("/");
      folder = parts.length > 1 ? parts[0] : "";
      const rel = parts.length > 1 ? parts.slice(1).join("/") : parts[0];
      // Hidden folders (.cache, .git) are never sent, not even as names.
      if (rel.split("/").some((s) => s.startsWith("."))) {
        hidden++;
        continue;
      }
      files.set(rel, f);
    }
    void preview(undefined, hidden);
  });

  function showError(message: string, extra?: HTMLElement): void {
    const box = el("div", "import-message import-message--error");
    box.setAttribute("role", "alert");
    box.append(el("p", "", message));
    if (extra) box.append(extra);
    stage.replaceChildren(box);
  }

  async function preview(name: string | undefined, hidden = 0): Promise<void> {
    stage.replaceChildren(el("p", "form-status", "Checking the folder…"));
    let p: ImportPreview;
    try {
      p = await postImport({ name, folder, files }, true);
    } catch (err) {
      handleRefusal(err);
      return;
    }
    renderPreview(p, hidden);
  }

  function handleRefusal(err: unknown): void {
    if (err instanceof ImportApiError && err.body.code === "pending") {
      const pending = err.body.pending as { id: string; name: string | null };
      const discard = button("Discard it", "ghost", async () => {
        try {
          await cancelImport(pending.id);
          toast("Discarded the unfinished import.", "info");
          await preview(undefined);
        } catch (e) {
          toast(`Couldn't discard it: ${(e as Error).message}`, "error", 6000);
        }
      });
      showError(err.message, discard);
      return;
    }
    showError((err as Error).message);
  }

  function notesBox(notes: string[]): HTMLElement {
    const box = el("div", "import-message import-message--warn");
    for (const n of notes) box.append(el("p", "", n));
    return box;
  }

  function renderPreview(p: ImportPreview, hidden: number): void {
    const box = el("div", "import-preview");
    const facts = el("dl", "import-facts");
    const fact = (k: string, v: string) => {
      facts.append(el("dt", "", k), el("dd", "", v));
    };
    fact("Format", `${FORMAT_LABEL[p.format]} for ${ENGINE_LABEL[p.engine]}`);
    fact("Model file", p.main);
    if (p.draft) fact("Draft model", p.draft);
    if (p.mmproj) fact("Image support", p.mmproj);
    const uncensoring = p.loras?.find((l) => l.uncensored);
    if (p.ablate) fact("Uncensored version", "Included. You choose it after the import; the normal version is used until then.");
    if (uncensoring) {
      fact("Uncensored version", `${uncensoring.path}: ${uncensoring.evidence ?? "marked as uncensoring"}. You choose it after the import; the normal version is used until then.`);
    }
    for (const l of p.loras ?? []) {
      if (l !== uncensoring) fact("Add-on", `${l.name} (${l.path}). Off until you choose it.`);
    }
    if (p.thinking) {
      fact("Thinking limit", p.thinking.limit ? `${Number(p.thinking.limit).toLocaleString("en-US")} tokens a reply (suggested; Thinking limit on this page changes it)` : "None: the model cannot think.");
      fact(
        "Model's own sampling",
        p.thinking.sampling === "engine-defaults" ? "None given: the engine's defaults." : p.thinking.sampling.replace(/=/g, " ").replace(/,/g, ", "),
      );
    }
    fact("Size", `${formatBytes(p.totalBytes)} in ${p.files.length} file${p.files.length === 1 ? "" : "s"}`);
    fact("Free disk", `${formatBytes(p.freeBytes)} (needs ${formatBytes(p.needBytes)})`);
    box.append(facts);

    const runs = el("p", `import-message${p.verdict.runnable === "yes" ? "" : " import-message--warn"}`, p.verdict.why);
    box.append(runs);
    if (p.notes.length) box.append(notesBox(p.notes));

    const details = el("details", "import-files");
    details.append(el("summary", "", `Files to copy (${p.files.length})`));
    const ul = el("ul", "import-files__list");
    for (const f of p.files) {
      const li = el("li");
      li.append(el("code", "env-field__key", f.path), el("span", "import-files__size", formatBytes(f.bytes)));
      ul.append(li);
    }
    details.append(ul);
    box.append(details);
    const skippedCount = p.skipped.length + hidden;
    if (skippedCount) {
      const sk = el("details", "import-files");
      sk.append(el("summary", "", `Skipped, not copied (${skippedCount})`));
      const sul = el("ul", "import-files__list");
      if (hidden) sul.append(el("li", "", `${hidden} hidden file${hidden === 1 ? "" : "s"} (cache or git data)`));
      for (const s of p.skipped) {
        const li = el("li");
        li.append(el("code", "env-field__key", s.path), el("span", "import-files__size", s.reason));
        sul.append(li);
      }
      sk.append(sul);
      box.append(sk);
    }

    const nameRow = el("div", "env-field import-name");
    const label = el("label", "env-field__label", "Name in data/models");
    label.htmlFor = "import-name";
    const nameInput = el("input", "env-field__input");
    nameInput.id = "import-name";
    nameInput.value = p.name;
    nameInput.autocomplete = "off";
    nameInput.spellcheck = false;
    nameRow.append(label, el("p", "env-field__desc", "Letters, digits, dot, dash and underscore."), nameInput);
    box.append(nameRow);

    const actions = el("div", "import-actions");
    const go = button("Import", "primary", () => void begin(nameInput.value.trim()));
    const recheck = button("Check this name", "ghost", () => void preview(nameInput.value.trim(), hidden));
    actions.append(go, recheck);
    box.append(actions);
    stage.replaceChildren(box);
  }

  async function begin(name: string): Promise<void> {
    let p: ImportPreview;
    try {
      p = await postImport({ name, folder, files }, false);
    } catch (err) {
      handleRefusal(err);
      return;
    }
    importId = p.id!;
    abort = new AbortController();
    choose.disabled = true;

    const box = el("div", "import-progress");
    const overall = progressBar();
    const current = progressBar();
    const fileLabel = el("p", "model-card__best-for", "");
    const cancel = button("Cancel", "ghost", () => void doCancel());
    const actions = el("div", "import-actions");
    actions.append(cancel);
    box.append(el("p", "env-field__label", `Importing ${p.name}`), overall.root, fileLabel, current.root, actions);
    stage.replaceChildren(box);

    const total = p.totalBytes;
    const onDisk = p.onDisk ?? {};
    let done = p.files.reduce((a, f) => a + Math.min(onDisk[f.path] ?? 0, f.bytes), 0);
    const paint = (fileDone: number, f: ImportFile, extra: number) => {
      const all = done + extra;
      overall.set(total ? (all / total) * 100 : 100, `${formatBytes(all)} of ${formatBytes(total)}`);
      current.set(f.bytes ? (fileDone / f.bytes) * 100 : 100, `${formatBytes(fileDone)} of ${formatBytes(f.bytes)}`);
    };

    try {
      for (const [i, f] of p.files.entries()) {
        const file = files.get(f.path);
        if (!file) throw new Error(`${f.path} is no longer in the chosen folder.`);
        fileLabel.textContent = `File ${i + 1} of ${p.files.length}: ${f.path}`;
        let offset = Math.min(onDisk[f.path] ?? 0, f.bytes);
        paint(offset, f, 0);
        while (offset < f.bytes) {
          const end = Math.min(offset + SLICE, f.bytes);
          try {
            const r = await uploadSlice(p.id!, f.path, offset, file.slice(offset, end), (sent) => paint(offset + sent, f, sent), abort.signal);
            done += r.bytes - offset;
            offset = r.bytes;
          } catch (err) {
            // The server has a different byte count (a retry, or a restart): carry on from it.
            if (err instanceof ImportApiError && err.body.code === "offset" && typeof err.body.bytes === "number") {
              done += err.body.bytes - offset;
              offset = err.body.bytes;
              continue;
            }
            throw err;
          }
          paint(offset, f, 0);
        }
        // An empty file still has to exist on disk.
        if (f.bytes === 0 && !(f.path in onDisk)) {
          await uploadSlice(p.id!, f.path, 0, new Blob([]), () => undefined, abort.signal);
        }
      }
      fileLabel.textContent = "Checking the files…";
      current.set(0, "");
      await finishImport(p.id!);
      await waitForFinish(p.id!, current, fileLabel, cancel);
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      choose.disabled = false;
      showError(
        `The import stopped: ${(err as Error).message} Choose the same folder again to resume where it stopped, or discard it.`,
        button("Discard it", "ghost", () => void doCancel()),
      );
    }
  }

  async function waitForFinish(
    id: string,
    bar: ReturnType<typeof progressBar>,
    label: HTMLElement,
    cancel: HTMLButtonElement,
  ): Promise<void> {
    cancel.disabled = true;
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      const s = await fetchImportStatus(id);
      if (s.state === "verifying") {
        if (s.hashTotal > 0) {
          label.textContent = "Checking sha256.txt";
          bar.set((s.hashed / s.hashTotal) * 100, `${formatBytes(s.hashed)} of ${formatBytes(s.hashTotal)}`);
        }
        continue;
      }
      choose.disabled = false;
      importId = null;
      if (s.state === "done") {
        const ok = el("div", "import-message import-message--ok");
        ok.append(el("p", "", `${s.name} is imported into data/models/${s.name}.`));
        stage.replaceChildren(ok);
        if (s.notes.length) stage.append(notesBox(s.notes));
        toast(`Imported ${s.name}.`, "success");
        await refreshList();
        return;
      }
      showError(`The import failed: ${s.error ?? "unknown error"}`, button("Discard it", "ghost", () => void doCancel(id)));
      return;
    }
  }

  async function doCancel(id = importId): Promise<void> {
    abort?.abort();
    abort = null;
    if (!id) return;
    try {
      await cancelImport(id);
      toast("Import cancelled; its files were removed.", "info");
    } catch (err) {
      toast(`Couldn't remove the partial import: ${(err as Error).message}`, "error", 6000);
    }
    importId = null;
    choose.disabled = false;
    stage.replaceChildren();
  }

  let switching: string | null = null;
  const switchLine = el("p", "form-status");
  switchLine.setAttribute("role", "status");
  switchLine.hidden = true;

  async function refreshList(): Promise<void> {
    let models: ImportedModel[];
    let starter: boolean;
    try {
      ({ models, starter } = await fetchImported());
    } catch (err) {
      listWrap.replaceChildren(el("p", "form-status", `Could not list imported models: ${(err as Error).message}`));
      return;
    }
    if (!models.length) {
      listWrap.replaceChildren(el("p", "model-card__best-for", "No imported models yet."));
      return;
    }
    const ul = el("ul", "import-models");
    for (const m of models) {
      const li = el("li", "import-model");
      const top = el("div", "model-card__label-row");
      top.append(el("h3", "model-card__label", m.name), el("span", "model-card__vram", formatBytes(m.bytes)));
      const facts = el("p", "model-card__desc", `${FORMAT_LABEL[m.format]} for ${ENGINE_LABEL[m.engine]} · ${m.main}`);
      const why = el("p", `model-card__best-for${m.verdict.runnable === "yes" ? "" : " import-why--warn"}`, m.verdict.why);
      const bottom = el("div", "model-card__bottom");
      const addon = m.addons?.find((a) => a.active);
      const versions = Boolean(m.uncensored?.available || m.addons?.length);
      const badge = el(
        "span",
        `model-card__badge${m.active ? " model-card__badge--active" : m.verdict.runnable === "yes" ? "" : " model-card__badge--pending"}`,
        m.active ? (m.uncensored?.active ? "Active · uncensored" : addon ? `Active · with ${addon.name}` : "Active") : m.verdict.runnable === "yes" ? "Ready" : "Stored",
      );
      bottom.append(badge);
      const offer = (text: string, kind: "primary" | "ghost", version: { uncensored?: boolean; addon?: string } = {}): void => {
        bottom.append(useButton(text, kind, () => useImportedModel(m.name, version)));
      };
      if (m.verdict.runnable === "yes") {
        if (!m.active) offer(versions ? "Use the normal version" : "Use this model", "primary");
        else if (m.uncensored?.active || addon) offer("Switch to the normal version", "ghost");
        if (m.uncensored?.available && !m.uncensored.active) offer("Use the uncensored version", "ghost", { uncensored: true });
        for (const a of m.addons ?? []) if (!a.active) offer(`Use with ${a.name}`, "ghost", { addon: a.path });
      }
      li.append(top, facts, why);
      if (m.uncensored?.available) {
        li.append(
          el(
            "p",
            "model-card__best-for",
            m.format === "crucible"
              ? "The uncensored version has the model's refusals edited out, so it answers requests the normal one turns down."
              : "The uncensored version loads an add-on whose maker says it removes the model's refusals. Krull has not tested what it changes.",
          ),
        );
      }
      if (m.addons?.length) li.append(el("p", "model-card__best-for", "Add-ons are used one at a time, and only when you choose one."));
      li.append(bottom);
      ul.append(li);
    }
    if (starter) {
      const li = el("li", "import-model");
      const bottom = el("div", "model-card__bottom");
      bottom.append(el("span", "model-card__badge", "Ready"), useButton("Use this model", "primary", useStarterModel));
      li.append(el("h3", "model-card__label", "Qwen4-35B-A3B"), el("p", "model-card__desc", "The starter model"), bottom);
      ul.append(li);
    }
    listWrap.replaceChildren(el("h3", "import-list__title", "Imported models"), switchLine, ul);
    showSwitching(switching);
  }

  /** A button that starts a switch. The top bar's Engine switch follows it and says how it ended. */
  function useButton(text: string, kind: "primary" | "ghost", start: () => Promise<void>): HTMLButtonElement {
    const b = button(text, kind, async () => {
      showSwitching("Starting");
      try {
        await start();
        window.dispatchEvent(new CustomEvent("krull:engine-refresh"));
      } catch (err) {
        toast(`Couldn't switch: ${(err as Error).message}`, "error", 8000);
        showSwitching(null);
      }
    });
    b.classList.add("import-model__use");
    return b;
  }

  /** While a switch runs: say what it is doing, and offer no second one. */
  function showSwitching(message: string | null): void {
    switching = message;
    switchLine.hidden = message === null;
    switchLine.textContent = message === null ? "" : `Switching models: ${message}…`;
    for (const b of listWrap.querySelectorAll<HTMLButtonElement>(".import-model__use")) b.disabled = message !== null;
  }

  // The top bar's Engine switch polls the server and passes on what it learns.
  const onEngine = (e: Event): void => {
    if (!document.body.contains(wrap)) {
      window.removeEventListener("krull:engine", onEngine);
      window.removeEventListener("krull:models-changed", onChanged);
      return;
    }
    showSwitching((e as CustomEvent<{ switching: string | null }>).detail.switching);
  };
  const onChanged = (): void => void refreshList();
  window.addEventListener("krull:engine", onEngine);
  window.addEventListener("krull:models-changed", onChanged);

  void refreshList();
  return wrap;
}
