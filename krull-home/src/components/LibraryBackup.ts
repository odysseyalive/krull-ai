import { toast } from "./Toast";
import {
  ImportApiError,
  cancelLibraryImport,
  checkLibraryImport,
  fetchLibraryFiles,
  finishLibraryImport,
  formatBytes,
  libraryFileUrl,
  openLibraryImport,
  streamJob,
  uploadLibrarySlice,
  type LibraryFile,
  type LibraryImportMatch,
} from "../lib/api";

/** Slices of this size go up one at a time; a failed one is sent again from where the disk says. */
const SLICE = 64 * 1024 * 1024;

/**
 * The Library's "Back up and restore" panel. Back up lists every library
 * file on disk with its size and package, each downloadable on its own
 * (resumable): one archive of 100+ GB could not resume. Import takes ZIM
 * and map files from a backup, one after another; the server says which
 * package each is (by name, or for a renamed ZIM by its metadata) and
 * refuses anything else. Replacing an installed package is asked first.
 */
export function LibraryBackup(opts: { onImported: () => void }): HTMLElement {
  const wrap = document.createElement("details");
  wrap.className = "library-backup";
  const summary = document.createElement("summary");
  summary.className = "library-backup__summary";
  summary.textContent = "Back up and restore";
  wrap.append(summary);

  /* ----- Back up ----- */
  const backup = document.createElement("div");
  backup.className = "library-backup__part";
  const bh = document.createElement("h3");
  bh.className = "library-backup__title";
  bh.textContent = "Back up";
  const bp = document.createElement("p");
  bp.className = "library-backup__hint";
  bp.textContent =
    "Every library file on disk, largest first. Download the ones you want to keep; a download that stops resumes where it left off. " +
    "For everything at once, copying the zim/ and data/tiles/ folders of your Krull folder to the backup disk is faster than downloading.";
  const list = document.createElement("div");
  list.className = "library-backup__files";
  backup.append(bh, bp, list);

  async function loadFiles() {
    list.textContent = "Listing files…";
    try {
      const { files, totalBytes } = await fetchLibraryFiles();
      if (files.length === 0) {
        list.textContent = "Nothing is installed yet.";
        return;
      }
      const total = document.createElement("p");
      total.className = "library-backup__total";
      total.textContent = `${files.length} file${files.length === 1 ? "" : "s"}, ${formatBytes(totalBytes)} in all.`;
      const table = document.createElement("table");
      table.className = "library-backup__table";
      const head = table.createTHead().insertRow();
      for (const h of ["File", "Belongs to", "Size", ""]) {
        const th = document.createElement("th");
        th.textContent = h;
        head.append(th);
      }
      const body = table.createTBody();
      for (const f of files) body.append(fileRow(f));
      list.replaceChildren(total, table);
    } catch (err) {
      list.textContent = `Could not list the files: ${(err as Error).message}`;
    }
  }

  /* ----- Import ----- */
  const imp = document.createElement("div");
  imp.className = "library-backup__part";
  const ih = document.createElement("h3");
  ih.className = "library-backup__title";
  ih.textContent = "Import from a backup";
  const ip = document.createElement("p");
  ip.className = "library-backup__hint";
  ip.textContent =
    "Pick ZIM files (.zim) or map files (.pmtiles, .mbtiles) saved from a Krull Library. Each is matched to its package by its name, " +
    "and a renamed ZIM by the name inside it. Files that are not Library packages are refused and not kept.";
  const pick = document.createElement("label");
  pick.className = "btn btn--primary btn--sm library-backup__pick";
  pick.textContent = "Choose files…";
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.className = "library-backup__input";
  pick.append(input);
  const items = document.createElement("ul");
  items.className = "library-backup__items";
  imp.append(ih, ip, pick, items);

  let running = Promise.resolve();
  input.addEventListener("change", () => {
    const files = [...(input.files ?? [])];
    input.value = "";
    for (const file of files) {
      const item = importItem(file);
      items.append(item.el);
      // One at a time: each import's upload uses the disk and the queue in turn.
      running = running.then(() => runImport(file, item));
    }
  });

  wrap.append(backup, imp);
  wrap.addEventListener("toggle", () => {
    if (wrap.open) void loadFiles();
  });

  async function runImport(file: File, item: ImportItem): Promise<void> {
    let id: string | null = null;
    const abort = new AbortController();
    item.onCancel(() => abort.abort());
    try {
      item.status("Reading…");
      const head = toHex(new Uint8Array(await file.slice(0, 64).arrayBuffer()));
      const opened = await openLibraryImport({ name: file.name, bytes: file.size, head });
      id = opened.id;
      let confirmed: string | null = null;
      if (opened.match?.installed) {
        if (!(await item.ask(replaceQuestion(opened.match)))) {
          await cancelLibraryImport(id).catch(() => undefined);
          item.end("Skipped; nothing was changed.", "skipped");
          return;
        }
        confirmed = matchId(opened.match);
      }

      let offset = 0;
      let retries = 0;
      while (offset < file.size) {
        const end = Math.min(file.size, offset + SLICE);
        const at = offset;
        try {
          const r = await uploadLibrarySlice(
            id,
            at,
            file.slice(at, end),
            (sent) => item.status(`Uploading ${pct(at + sent, file.size)} of ${formatBytes(file.size)}`, cancelable),
            abort.signal,
          );
          offset = r.bytes;
          retries = 0;
        } catch (err) {
          if (abort.signal.aborted) throw err;
          // Only a dropped connection or an offset conflict is worth sending again.
          if (err instanceof ImportApiError && err.body.code !== "offset") throw err;
          const bytes = err instanceof ImportApiError ? Number(err.body.bytes) : NaN;
          if (++retries > 5) throw err;
          // Resume from what reached the disk.
          if (Number.isFinite(bytes)) offset = bytes;
          await new Promise((r) => setTimeout(r, 1000 * retries));
        }
      }

      item.status("Checking the file…");
      const checking = id;
      // A refused file (422) is already deleted on the server.
      id = null;
      const match = await checkLibraryImport(checking).catch((err: unknown) => {
        if (!(err instanceof ImportApiError && err.status === 422)) id = checking;
        throw err;
      });
      id = checking;
      let replace = confirmed === matchId(match);
      if (match.installed && !replace) {
        if (!(await item.ask(replaceQuestion(match)))) {
          await cancelLibraryImport(id).catch(() => undefined);
          item.end("Skipped; nothing was changed.", "skipped");
          return;
        }
        replace = true;
      }
      const { jobId } = await finishLibraryImport(id, replace);
      id = null;
      item.status(`Recognised as ${describe(match)}. Waiting in the queue…`);
      await new Promise<void>((resolve) => {
        const stop = streamJob(jobId, (ev) => {
          if (ev.phase === "queued") item.status(`Recognised as ${describe(match)}. ${ev.message ?? "Queued"}`);
          else if (ev.phase === "downloading") item.status(`Putting ${match.file} in place…`);
          else if (ev.phase === "restarting") item.status(ev.message ?? "Restarting…");
          else if (ev.phase === "done" || ev.phase === "failed") {
            stop();
            if (ev.phase === "done") {
              item.end(`Imported as ${describe(match)}.${match.older ? OLDER_NOTE : ""}`, "done");
              toast(`Imported ${match.name}.`, "success");
            } else {
              item.end(`Failed: ${ev.error ?? "unknown error"}`, "failed");
            }
            opts.onImported();
            if (wrap.open) void loadFiles();
            resolve();
          }
        });
      });
    } catch (err) {
      if (id) await cancelLibraryImport(id).catch(() => undefined);
      if (abort.signal.aborted) item.end("Cancelled; the partial upload was deleted.", "skipped");
      else item.end((err as Error).message, "failed");
    }
  }

  return wrap;
}

const OLDER_NOTE =
  " It is an older edition than the one the Library lists, so kiwix serves it but the package still offers Install for the newer one.";

const cancelable = true;

function matchId(m: LibraryImportMatch): string {
  return `${m.dir}/${m.file}`;
}

function describe(m: LibraryImportMatch): string {
  const how = m.how === "metadata" ? " (recognised by the name inside the file)" : "";
  const groups = m.bundles.length ? `, part of ${m.bundles.join(", ")}` : "";
  return `${m.name}${m.kind ? ` [${m.kind}]` : ""}${groups}${how}`;
}

function replaceQuestion(m: LibraryImportMatch): string {
  const what = m.replaces.length ? ` (${m.replaces.join(", ")})` : "";
  return `${m.name} is installed already${what}. Replace it with this file (${m.file})?`;
}

function pct(done: number, total: number): string {
  return `${Math.min(100, Math.floor((done / Math.max(1, total)) * 100))}%`;
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fileRow(f: LibraryFile): HTMLTableRowElement {
  const tr = document.createElement("tr");
  const name = document.createElement("td");
  const code = document.createElement("code");
  code.textContent = `${f.dir === "zim" ? "zim" : "data/tiles"}/${f.name}`;
  name.append(code);
  const owner = document.createElement("td");
  owner.textContent = f.package
    ? `${f.package.name}${f.package.installed ? "" : " (other edition)"}`
    : f.extra ?? "Not a Library package";
  const size = document.createElement("td");
  size.className = "library-backup__size";
  size.textContent = formatBytes(f.bytes);
  const act = document.createElement("td");
  const a = document.createElement("a");
  a.className = "btn btn--ghost btn--sm";
  a.href = libraryFileUrl(f.dir, f.name);
  a.download = f.name;
  a.textContent = "Download";
  act.append(a);
  tr.append(name, owner, size, act);
  return tr;
}

interface ImportItem {
  el: HTMLLIElement;
  status(text: string, cancelable?: boolean): void;
  ask(question: string): Promise<boolean>;
  end(text: string, state: "done" | "failed" | "skipped"): void;
  onCancel(fn: () => void): void;
}

function importItem(file: File): ImportItem {
  const el = document.createElement("li");
  el.className = "library-backup__item";
  const name = document.createElement("span");
  name.className = "library-backup__item-name";
  name.textContent = `${file.name} (${formatBytes(file.size)})`;
  const text = document.createElement("span");
  text.className = "library-backup__item-status";
  text.textContent = "Waiting…";
  const actions = document.createElement("span");
  actions.className = "library-backup__item-actions";
  el.append(name, text, actions);
  let cancel: (() => void) | null = null;
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn--ghost btn--sm";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", () => cancel?.());
  return {
    el,
    status(t, canCancel) {
      text.textContent = t;
      if (canCancel && !actions.contains(cancelBtn)) actions.replaceChildren(cancelBtn);
      if (!canCancel) actions.replaceChildren();
    },
    ask(question) {
      text.textContent = question;
      el.classList.add("library-backup__item--ask");
      return new Promise((resolve) => {
        const yes = document.createElement("button");
        yes.type = "button";
        yes.className = "btn btn--primary btn--sm";
        yes.textContent = "Replace";
        const no = document.createElement("button");
        no.type = "button";
        no.className = "btn btn--ghost btn--sm";
        no.textContent = "Skip";
        const done = (v: boolean) => {
          el.classList.remove("library-backup__item--ask");
          actions.replaceChildren();
          resolve(v);
        };
        yes.addEventListener("click", () => done(true));
        no.addEventListener("click", () => done(false));
        actions.replaceChildren(yes, no);
      });
    },
    end(t, state) {
      text.textContent = t;
      actions.replaceChildren();
      el.classList.add(`library-backup__item--${state}`);
    },
    onCancel(fn) {
      cancel = fn;
    },
  };
}
