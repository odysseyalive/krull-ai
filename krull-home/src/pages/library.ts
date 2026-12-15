import { Header } from "../components/Header";
import { Nav } from "../components/Nav";
import { PackageRow } from "../components/PackageRow";
import { LibraryBackup } from "../components/LibraryBackup";
import { toast } from "../components/Toast";
import {
  deletePackage,
  fetchCatalog,
  fetchDownloadErrors,
  fetchDownloadState,
  formatBytes,
  restartDownload,
  clearQueue,
  unqueueJob,
  startBundleInstall,
  startInstall,
  streamJob,
  type Catalog,
  type CatalogBundle,
  type CatalogPackage,
  type DownloadErrorEntry,
  type ActiveDownload,
  type DownloadStateSnapshot,
  type JobEvent,
  type PackageKind,
} from "../lib/api";

const TABS: Array<{ kind: PackageKind; label: string }> = [
  { kind: "knowledge", label: "Knowledge" },
  { kind: "wikipedia", label: "Wikipedia" },
  { kind: "maps", label: "Maps" },
];

export async function LibraryPage(): Promise<HTMLElement> {
  const root = document.createElement("div");
  root.className = "page page--library";

  root.append(Nav("/library"));
  root.append(
    Header({
      image: "/images/headers/library.webp",
      eyebrow: "Library of Alexandria",
      title: "Every book, every map, every ZIM.",
      subtitle:
        "Browse, install, and curate Krull's offline knowledge collection. Knowledge survives the power-out.",
    }),
  );

  const section = document.createElement("section");
  section.className = "section section--library";
  root.append(section);

  const status = document.createElement("p");
  status.className = "form-status";
  status.textContent = "Loading catalog…";
  section.append(status);

  let catalog: Catalog;
  let downloadState: DownloadStateSnapshot = { active: null, queue: [] };
  try {
    // Fetch the catalog and the persistent download state in parallel.
    // The download state tells us whether a previous download is still
    // in progress (possibly on another tab or started from a CLI run)
    // so we can re-hydrate the row's UI and resubscribe its SSE.
    const [fetchedCatalog, fetchedState] = await Promise.all([
      fetchCatalog(),
      fetchDownloadState().catch(() => ({ active: null, queue: [] })),
    ]);
    catalog = fetchedCatalog;
    downloadState = fetchedState;
  } catch (err) {
    status.textContent = `Failed to load catalog: ${(err as Error).message}`;
    return root;
  }
  status.remove();

  // ----- Disk usage strip -----
  const summary = renderSummary(catalog);
  section.append(summary);

  // ----- Cross-tab download banner -----
  // Shown when an active download is happening on a tab OTHER than the
  // currently selected one, so the user knows the queue has something
  // running even when they can't see it in the current panel.
  const banner = document.createElement("div");
  banner.className = "library-banner";
  banner.style.display = "none";
  section.append(banner);

  // ----- Queue bar -----
  // Shown while jobs wait behind the running one: how many, and a
  // Clear queue button that empties the waiting list. The running
  // download is never part of it and keeps going.
  const queueBar = document.createElement("div");
  queueBar.className = "library-queue-bar";
  queueBar.style.display = "none";
  const queueText = document.createElement("span");
  queueText.className = "library-queue-bar__text";
  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "btn btn--ghost btn--sm library-queue-bar__clear";
  clearBtn.textContent = "Clear queue";
  queueBar.append(queueText, clearBtn);
  section.append(queueBar);
  let clearArmedUntil = 0;
  clearBtn.addEventListener("click", () => void handleClearQueue());

  // Track SSE subscriptions so a single streamJob attaches to each job
  // exactly once, even if the user re-opens the same tab.
  const activeStreams = new Map<string, () => void>();
  // Jobs this page has seen end (or has restarted). The state file can
  // name one for a poll or two after it ended; never stream it again.
  const endedJobIds = new Set<string>();

  // ----- Tab strip -----
  const tabStrip = document.createElement("div");
  tabStrip.className = "tab-strip";
  tabStrip.setAttribute("role", "tablist");

  const panel = document.createElement("div");
  panel.className = "tab-panel";
  // A queued row or bundle card's button takes it out of the queue. This
  // listens in the capture phase so the click never reaches the button's
  // own Install handler.
  panel.addEventListener(
    "click",
    (e) => {
      const button = (e.target as HTMLElement).closest<HTMLButtonElement>(
        "button[data-queued-job]",
      );
      if (!button || !panel.contains(button)) return;
      e.stopPropagation();
      e.preventDefault();
      void handleUnqueue(button.dataset.queuedJob!, button);
    },
    true,
  );

  const counts = countByKind(catalog);
  let current: PackageKind = "knowledge";

  // Active-job counter — refreshCatalog only fires when this drops to
  // zero. Without this, the first finished job would re-render the
  // panel and tear down every other queued row mid-flight.
  let activeJobs = 0;
  function jobStarted() {
    activeJobs++;
  }
  function jobEnded() {
    activeJobs = Math.max(0, activeJobs - 1);
    if (activeJobs === 0) {
      void refreshCatalog();
    }
  }

  const buttons = new Map<PackageKind, HTMLButtonElement>();
  for (const tab of TABS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tab";
    btn.setAttribute("role", "tab");
    btn.dataset.kind = tab.kind;
    const labelSpan = document.createElement("span");
    labelSpan.textContent = tab.label;
    const count = document.createElement("span");
    count.className = "tab__count";
    count.textContent = String(counts[tab.kind]);
    btn.append(labelSpan, count);
    btn.addEventListener("click", () => selectTab(tab.kind));
    tabStrip.append(btn);
    buttons.set(tab.kind, btn);
  }

  function selectTab(kind: PackageKind) {
    current = kind;
    for (const [k, b] of buttons) {
      b.setAttribute("aria-selected", k === kind ? "true" : "false");
    }
    renderPanel();
  }

  function renderPanel() {
    panel.replaceChildren(
      buildKindPanel(catalog, current, handleInstall, handleDelete, handleBundleInstall),
    );
    applyDownloadStateToPanel();
    updateBanner();
  }

  /**
   * Flip every `.pkg-row` matching one of `memberKeys` into the
   * installing/queued visual state. Used by both the optimistic path
   * in `handleBundleInstall` and the state-poll hydration path below
   * so a queued bundle lights up its member rows in the catalog list,
   * not just the rows inside the bundle card's details panel.
   * Already-installed members keep their ✓ state.
   */
  function markMemberRowsQueued(
    memberKeys: string[],
    kind: PackageKind,
    buttonLabel: string,
  ) {
    for (const key of memberKeys) {
      const row = panel.querySelector(
        `.pkg-row[data-key="${cssEscape(key)}"][data-kind="${kind}"]`,
      ) as HTMLElement | null;
      if (!row) continue;
      if (row.classList.contains("pkg-row--installed")) continue;
      row.classList.add("pkg-row--installing");
      const button = row.querySelector("button") as HTMLButtonElement | null;
      if (button) {
        button.disabled = true;
        button.textContent = buttonLabel;
      }
    }
  }

  /**
   * Mark a bundle card as installing/queued. Mirrors the inline code
   * path in `handleBundleInstall` so the state-poll hydration can
   * re-apply the same visual after a tab switch or page refresh.
   */
  function markBundleCard(bundleKey: string, buttonLabel: string) {
    const bundleCard = panel.querySelector(
      `.bundle-card[data-key="${cssEscape(bundleKey)}"]`,
    ) as HTMLElement | null;
    if (!bundleCard) return;
    bundleCard.classList.add("bundle-card--installing");
    const btn = bundleCard.querySelector("button") as HTMLButtonElement | null;
    if (btn) {
      btn.disabled = true;
      btn.textContent = buttonLabel;
    }
  }

  /**
   * Walk the current panel and mark any rows/cards that correspond to
   * the active download or queued entries. Also resubscribes SSE for
   * the active job so the button label continues to tick up. This is
   * called after every panel render (tab switch) and after every state
   * refresh (polling).
   */
  function applyDownloadStateToPanel() {
    const { active, queue } = downloadState;
    const bundleKind = `${current}-bundle`;

    // A button stops offering "remove from queue" once its job left the
    // queue (it started running, or was removed).
    // One removed without running (here or in another tab) re-renders the
    // panel, so its row shows Install again instead of a stale "Queued".
    const queuedIds = new Set(queue.map((q) => q.jobId));
    let removedElsewhere = false;
    panel.querySelectorAll<HTMLButtonElement>("button[data-queued-job]").forEach((b) => {
      const id = b.dataset.queuedJob!;
      if (queuedIds.has(id)) return;
      unmarkUnqueueable(b);
      if (active?.jobId !== id) removedElsewhere = true;
    });
    if (removedElsewhere) {
      void refreshCatalog();
      return;
    }

    // Drop the live line and Restart button from rows no longer active.
    panel.querySelectorAll<HTMLElement>(".pkg-row[data-live]").forEach((row) => {
      if (
        !active ||
        endedJobIds.has(active.jobId) ||
        row.dataset.live !== active.jobId ||
        row.dataset.key !== active.key ||
        row.dataset.kind !== active.kind
      ) {
        clearLiveStatus(row);
      }
    });

    // Active download on the current tab → hydrate the row and
    // resubscribe to its SSE stream.
    if (active && active.kind === current) {
      const row = panel.querySelector(
        `.pkg-row[data-key="${cssEscape(active.key)}"][data-kind="${active.kind}"]`,
      ) as HTMLElement | null;
      if (row && !endedJobIds.has(active.jobId)) {
        row.classList.add("pkg-row--installing");
        const button = row.querySelector("button") as HTMLButtonElement | null;
        if (button) {
          button.disabled = true;
          button.textContent =
            active.percent != null ? `${active.percent}%` : "Downloading…";
        }
        renderLiveStatus(row, active, handleRestart);
        // Resubscribe SSE if we're not already streaming this job.
        if (!activeStreams.has(active.jobId)) {
          jobStarted();
          const stop = streamJob(active.jobId, (ev) => {
            applyJobEvent(ev, row, button);
            if (ev.phase === "done" || ev.phase === "failed") {
              endedJobIds.add(active.jobId);
              activeStreams.get(active.jobId)?.();
              activeStreams.delete(active.jobId);
              jobEnded();
            }
          });
          activeStreams.set(active.jobId, stop);
        }
      }
    }

    // Active bundle on the current tab → hydrate the bundle card and
    // every member `.pkg-row` in the catalog list.
    if (active && active.kind === bundleKind) {
      const label =
        active.percent != null ? `${active.percent}%` : "Downloading…";
      markBundleCard(active.key, label);
      const bundle = catalog.bundles.find(
        (b) => b.kind === current && b.key === active.key,
      );
      if (bundle) markMemberRowsQueued(bundle.members, current, label);
    }

    // Queued entries on the current tab → show "Queued (#N)" on the
    // matching rows so the user knows they're already in line. For
    // queued bundles, also light up every member row so the whole
    // pipeline is visible at a glance.
    queue.forEach((q, idx) => {
      const position = idx + (active ? 2 : 1);
      const label = `Queued (#${position})`;
      if (q.kind === current) {
        const row = panel.querySelector(
          `.pkg-row[data-key="${cssEscape(q.key)}"][data-kind="${q.kind}"]`,
        ) as HTMLElement | null;
        if (row) {
          row.classList.add("pkg-row--installing");
          const button = row.querySelector("button") as HTMLButtonElement | null;
          if (button) {
            button.textContent = label;
            markUnqueueable(button, q.jobId, q.name);
          }
        }
        return;
      }
      if (q.kind === bundleKind) {
        markBundleCard(q.key, label);
        const bundle = catalog.bundles.find(
          (b) => b.kind === current && b.key === q.key,
        );
        if (bundle) markMemberRowsQueued(bundle.members, current, label);
        const cardBtn = panel.querySelector(
          `.bundle-card[data-key="${cssEscape(q.key)}"] > button`,
        ) as HTMLButtonElement | null;
        if (cardBtn) markUnqueueable(cardBtn, q.jobId, q.name);
      }
    });

    // Anticipatory preview: if *anything* is downloading or queued
    // (on any tab), relabel every remaining actionable row/card on
    // the current tab to "Queue" so the user can see at a glance
    // that clicking anywhere will enqueue behind the running work.
    // Buttons stay enabled — the click handler in handleInstall /
    // handleBundleInstall still performs the real enqueue, and the
    // next panel re-render (via refreshCatalog on jobEnded) resets
    // the labels to their natural Install/Resume/Redownload text.
    if (active || queue.length > 0) {
      panel
        .querySelectorAll<HTMLElement>(
          ".pkg-row:not(.pkg-row--installed):not(.pkg-row--installing)",
        )
        .forEach((row) => {
          const button = row.querySelector("button") as HTMLButtonElement | null;
          if (!button || button.disabled) return;
          button.textContent = "Queue";
        });
      panel
        .querySelectorAll<HTMLElement>(
          ".bundle-card:not(.bundle-card--installing):not(.bundle-card--installed)",
        )
        .forEach((card) => {
          const button = card.querySelector("button") as HTMLButtonElement | null;
          if (!button || button.disabled) return;
          button.textContent = "Queue";
        });
    }
  }

  /**
   * Show a top-of-section banner when an active download is running on
   * a tab other than the one currently selected. Gives the user a
   * persistent hint that clicking Install on another tab will queue.
   */
  function updateBanner() {
    updateQueueBar();
    const { active } = downloadState;
    if (active && active.kind !== current) {
      banner.style.display = "";
      const pct = active.percent != null ? `${active.percent}%` : "downloading…";
      const live = liveSummary(active);
      banner.textContent =
        `${capitalize(active.kind)} install in progress: ${active.name} (${pct}${live ? ` · ${live}` : ""}). ` +
        `New installs on this tab will be queued.`;
    } else {
      banner.style.display = "none";
      banner.textContent = "";
    }
  }

  /**
   * Poll the persistent download state every 2 seconds while the
   * library page is mounted. This is the recovery mechanism for the
   * case where the user navigated away mid-download: on return, the
   * poll hydrates the row before any SSE events arrive.
   */
  async function refreshDownloadState() {
    try {
      const fresh = await fetchDownloadState();
      downloadState = fresh;
      applyDownloadStateToPanel();
      updateBanner();
    } catch {
      /* ignore — endpoint may be momentarily unavailable */
    }
  }
  const statePollId = window.setInterval(refreshDownloadState, 2000);
  // Clean up polling when the page element is detached from the DOM.
  const disconnectObserver = new MutationObserver(() => {
    if (!document.body.contains(root)) {
      window.clearInterval(statePollId);
      for (const stop of activeStreams.values()) stop();
      activeStreams.clear();
      disconnectObserver.disconnect();
    }
  });
  disconnectObserver.observe(document.body, { childList: true, subtree: true });

  function updateQueueBar() {
    const n = downloadState.queue.length;
    if (n === 0) {
      queueBar.style.display = "none";
      return;
    }
    queueBar.style.display = "";
    const running = downloadState.active
      ? ` behind ${downloadState.active.name}, which keeps going if you clear the queue`
      : "";
    queueText.textContent = `${n} waiting in the queue${running}. Click a queued item to remove just that one.`;
    if (Date.now() < clearArmedUntil) {
      clearBtn.textContent = `Click again to remove all ${n}`;
    } else if (!clearBtn.disabled) {
      clearBtn.textContent = "Clear queue";
    }
  }

  /** Two clicks within 4 s empty the waiting list. */
  async function handleClearQueue() {
    if (Date.now() >= clearArmedUntil) {
      clearArmedUntil = Date.now() + 4000;
      clearBtn.classList.add("library-queue-bar__clear--armed");
      updateQueueBar();
      window.setTimeout(() => {
        clearBtn.classList.remove("library-queue-bar__clear--armed");
        updateQueueBar();
      }, 4000);
      return;
    }
    clearArmedUntil = 0;
    clearBtn.classList.remove("library-queue-bar__clear--armed");
    clearBtn.disabled = true;
    clearBtn.textContent = "Clearing…";
    try {
      const { removed } = await clearQueue();
      for (const id of removed) endedJobIds.add(id);
      toast(`Removed ${removed.length} waiting item${removed.length === 1 ? "" : "s"} from the queue.`, "info");
      await afterQueueChange();
    } catch (err) {
      toast((err as Error).message, "error", 6000);
    } finally {
      clearBtn.disabled = false;
      updateQueueBar();
    }
  }

  async function handleUnqueue(jobId: string, button: HTMLButtonElement) {
    const name = button.dataset.queuedName ?? "item";
    unmarkUnqueueable(button);
    button.textContent = "Removing…";
    try {
      await unqueueJob(jobId);
      endedJobIds.add(jobId);
      toast(`Removed ${name} from the queue.`, "info");
      await afterQueueChange();
    } catch (err) {
      toast((err as Error).message, "error", 6000);
      void refreshDownloadState();
    }
  }

  /** Re-read the queue, then re-render so removed rows show Install again. */
  async function afterQueueChange() {
    await refreshDownloadState();
    await refreshCatalog();
  }

  async function handleRestart(active: ActiveDownload, button: HTMLButtonElement) {
    button.disabled = true;
    button.textContent = "Restarting…";
    try {
      await restartDownload(active.jobId);
      // The stopped job's stream ends with a `restarted` failure; the
      // new job shows up on the next poll and is streamed from there.
      endedJobIds.add(active.jobId);
      toast(
        active.crawl
          ? `Restarting ${active.name}: crawling again from the beginning.`
          : `Restarting ${active.name}: resuming from the downloaded part.`,
        "info",
      );
      void refreshDownloadState();
    } catch (err) {
      toast((err as Error).message, "error", 6000);
      button.disabled = false;
      button.textContent = active.crawl ? "Restart crawl" : "Restart download";
    }
  }

  async function handleBundleInstall(bundle: CatalogBundle) {
    const card = panel.querySelector(
      `.bundle-card[data-key="${cssEscape(bundle.key)}"]`,
    ) as HTMLElement | null;
    if (!card) return;
    const button = card.querySelector("button") as HTMLButtonElement | null;
    const phase = card.querySelector(".bundle-card__phase") as HTMLElement | null;
    card.classList.add("bundle-card--installing");
    if (button) {
      button.disabled = true;
      button.textContent = "Queued…";
    }
    if (phase) phase.textContent = "Queued…";
    jobStarted();
    // Seed every non-installed member row as "queued" so users see
    // the whole pipeline lit up the moment they click install, not
    // just the first member that the script reaches. Already-installed
    // rows keep their ✓ state from the initial render.
    card.querySelectorAll<HTMLElement>(
      ".bundle-member-row:not(.bundle-member-row--installed)",
    ).forEach((row) => {
      row.className = row.className
        .split(/\s+/)
        .filter((c) => !c.startsWith("bundle-member-row--"))
        .concat("bundle-member-row--queued")
        .join(" ");
      const icon = row.querySelector(".bundle-member-row__icon") as HTMLElement | null;
      if (icon) icon.textContent = bundleMemberStatusIcon("queued");
      const label = row.querySelector(
        ".bundle-member-row__status",
      ) as HTMLElement | null;
      if (label) label.textContent = bundleMemberStatusLabel("queued", undefined);
    });
    // Also mark the matching rows in the catalog list below, so the
    // whole pipeline lights up — not just the rows inside the card.
    markMemberRowsQueued(bundle.members, bundle.kind, "Queued…");

    try {
      const { jobId } = await startBundleInstall(bundle.kind, bundle.key);
      const stop = streamJob(jobId, (ev) => {
        // Route per-member events into the details panel. Top-level
        // phase/message/percent updates still drive the summary row.
        updateBundleMemberRow(card, ev);

        if (phase && ev.message) phase.textContent = ev.message;
        if (ev.phase === "queued") {
          if (button) button.textContent = ev.message ?? "Queued";
        }
        if (typeof ev.percent === "number") {
          if (button) button.textContent = `${ev.percent}%`;
        }
        if (ev.phase === "restarting" && button) button.textContent = "Restarting…";
        if (ev.phase === "done") {
          stop();
          if (button) button.textContent = "Installed";
          toast(`Installed bundle ${bundle.name}.`, "success");
          jobEnded();
        } else if (ev.phase === "failed") {
          stop();
          if (!ev.restarted && !ev.cancelled) {
            toast(`Bundle install failed: ${ev.error ?? "unknown error"}`, "error", 6000);
          }
          jobEnded();
        }
      });
    } catch (err) {
      toast((err as Error).message, "error", 6000);
      jobEnded();
    }
  }

  async function handleInstall(pkg: CatalogPackage) {
    const row = panel.querySelector(
      `.pkg-row[data-key="${cssEscape(pkg.key)}"][data-kind="${pkg.kind}"]`,
    ) as HTMLElement | null;
    if (!row) return;
    const button = row.querySelector("button") as HTMLButtonElement | null;
    row.classList.add("pkg-row--installing");
    if (button) {
      button.disabled = true;
      button.textContent = "Queued…";
    }
    jobStarted();
    try {
      const { jobId } = await startInstall(pkg.kind, pkg.key);
      const stop = streamJob(jobId, (ev) => {
        applyJobEvent(ev, row, button);
        if (ev.phase === "done") {
          stop();
          endedJobIds.add(jobId);
          toast(`Installed ${pkg.name}.`, "success");
          jobEnded();
        } else if (ev.phase === "failed") {
          stop();
          endedJobIds.add(jobId);
          // A restart fails the old job on purpose; the new one is queued.
          if (!ev.restarted && !ev.cancelled) toast(`Install failed: ${ev.error ?? "unknown error"}`, "error", 6000);
          row.classList.remove("pkg-row--installing");
          if (button) {
            button.disabled = false;
            button.textContent = idleLabel(pkg);
          }
          jobEnded();
        }
      });
    } catch (err) {
      toast((err as Error).message, "error", 6000);
      row.classList.remove("pkg-row--installing");
      if (button) {
        button.disabled = false;
        button.textContent = idleLabel(pkg);
      }
      jobEnded();
    }
  }

  async function handleDelete(pkg: CatalogPackage) {
    if (!confirmInline(pkg)) return;
    const row = panel.querySelector(
      `.pkg-row[data-key="${cssEscape(pkg.key)}"][data-kind="${pkg.kind}"]`,
    ) as HTMLElement | null;
    const button = row?.querySelector("button") as HTMLButtonElement | null;
    if (button) {
      button.disabled = true;
      button.textContent = "Queued…";
    }
    jobStarted();
    try {
      const { jobId } = await deletePackage(pkg.kind, pkg.key);
      const stop = streamJob(jobId, (ev) => {
        if (button) {
          if (ev.phase === "queued") button.textContent = ev.message ?? "Queued";
          else if (ev.phase === "downloading") button.textContent = "Deleting…";
          else if (ev.phase === "restarting") button.textContent = "Restarting…";
        }
        if (ev.phase === "done") {
          stop();
          toast(`Deleted ${pkg.name}.`, "success");
          jobEnded();
        } else if (ev.phase === "failed") {
          stop();
          if (!ev.cancelled) toast(`Delete failed: ${ev.error ?? "unknown error"}`, "error", 6000);
          if (button) {
            button.disabled = false;
            button.textContent = "Delete";
          }
          jobEnded();
        }
      });
    } catch (err) {
      toast(`Delete failed: ${(err as Error).message}`, "error", 6000);
      if (button) {
        button.disabled = false;
        button.textContent = "Delete";
      }
      jobEnded();
    }
  }

  async function refreshCatalog() {
    try {
      const fresh = await fetchCatalog();
      catalog = fresh;
      // Update summary in place
      const oldSummary = section.querySelector(".library-summary");
      if (oldSummary) oldSummary.replaceWith(renderSummary(catalog));
      renderPanel();
    } catch {
      /* ignore */
    }
  }

  selectTab("knowledge");
  section.append(tabStrip, panel);

  // ----- Back up and restore (collapsed by default) -----
  section.append(LibraryBackup({ onImported: () => void refreshCatalog() }));

  // ----- Error log panel (collapsed by default) -----
  const errorSection = document.createElement("details");
  errorSection.className = "library-errors";
  const errorSummary = document.createElement("summary");
  errorSummary.className = "library-errors__summary";
  errorSummary.textContent = "Download errors";
  errorSection.append(errorSummary);
  const errorList = document.createElement("div");
  errorList.className = "library-errors__list";
  errorSection.append(errorList);
  section.append(errorSection);

  async function loadErrors() {
    try {
      const errors = await fetchDownloadErrors(100);
      if (errors.length === 0) {
        errorSummary.textContent = "Download errors (none)";
        errorList.textContent = "No download failures recorded.";
        return;
      }
      errorSummary.textContent = `Download errors (${errors.length})`;
      errorList.replaceChildren(...errors.map(renderErrorEntry));
    } catch (err) {
      errorList.textContent = `Failed to load error log: ${(err as Error).message}`;
    }
  }
  errorSection.addEventListener("toggle", () => {
    if (errorSection.open) void loadErrors();
  });

  return root;
}

function renderErrorEntry(entry: DownloadErrorEntry): HTMLElement {
  const row = document.createElement("div");
  row.className = "library-errors__entry";
  const head = document.createElement("div");
  head.className = "library-errors__head";
  const ts = new Date(entry.timestamp).toLocaleString();
  const status = entry.httpStatus != null ? ` HTTP ${entry.httpStatus}` : "";
  head.textContent = `${ts} — ${entry.kind}/${entry.key}${status}`;
  const url = document.createElement("code");
  url.className = "library-errors__url";
  url.textContent = entry.url || "(no url)";
  const reason = document.createElement("div");
  reason.className = "library-errors__reason";
  reason.textContent = entry.reason;
  row.append(head, url, reason);
  return row;
}

const RESTART_TIP =
  "Stops this download and starts it again. It resumes from the part already downloaded, and may switch to a faster mirror.";

const RESTART_CRAWL_TIP =
  "Stops this crawl and starts it again from the beginning. The installed copy, if any, stays until a crawl completes.";

/** "12.3 MB/s · ~1h 20m left · via host", or the stalled form. */
function liveSummary(active: ActiveDownload): string {
  const parts: string[] = [];
  if (active.crawl) {
    // A website crawl counts pages; the script-style note carries the detail.
    const c = active.crawl;
    const stage =
      c.stage === "preparing" ? "preparing" :
      c.stage === "writing" ? "writing the ZIM" :
      c.stage === "installing" ? "installing" : "crawling";
    parts.push(`${c.crawler === "e2e" ? "e2e crawl" : "zimit crawl"}: ${stage}`);
    if (active.stalled) {
      parts.push(`no new page for ${formatDuration((Date.now() - active.lastProgressAt) / 1000)}`);
      return parts.join(" · ");
    }
    if (c.stage === "crawling") {
      parts.push(c.rate != null ? `${c.rate} pages/min` : "measuring speed…");
    }
    if (active.eta != null) {
      parts.push(`~${formatDuration(active.eta)} left${c.etaExcludesWrite ? " + writing the ZIM" : ""}`);
    }
    // A first build finds the site's pages as it goes, so its total can grow.
    if (c.stage === "crawling" && c.basis === "found-so-far") parts.push("first build: the total grows as pages are found");
    return parts.join(" · ");
  }
  if (active.stalled) {
    parts.push(`Stalled: no data for ${formatDuration((Date.now() - active.lastProgressAt) / 1000)}`);
  } else if (active.speed === 0 && !active.mirror) {
    // Probing the upstream and the mirrors; no bytes yet is expected.
    parts.push("connecting…");
  } else if (active.speed != null) {
    parts.push(`${formatBytes(active.speed)}/s`);
    if (active.eta != null) parts.push(`~${formatDuration(active.eta)} left`);
  } else if (active.phase === "downloading") {
    parts.push("measuring speed…");
  }
  if (active.mirror) parts.push(`via ${active.mirror}`);
  return parts.join(" · ");
}

/**
 * Live line under an active row: size so far (the catalog's partialBytes
 * dates from page load, which is why a row once read "2.3 GB / ~119 GB"
 * at 11% of a 13.9 GB partial), speed, time left, mirror, a Stalled flag
 * with the script's retry note, and a Restart download button.
 */
function renderLiveStatus(
  row: HTMLElement,
  active: ActiveDownload,
  onRestart: (active: ActiveDownload, button: HTMLButtonElement) => void,
) {
  row.dataset.live = active.jobId;

  const size = row.querySelector(".pkg-row__size") as HTMLElement | null;
  if (size && active.crawl) {
    const c = active.crawl;
    const of = Math.max(c.total, c.expected ?? 0);
    size.textContent = `${c.pages} / ${of ? (c.basis === "last-build" && c.expected === of ? `~${of}` : of) : "?"} pages`;
  } else if (size && (active.bytes > 0 || active.total > 0)) {
    size.textContent =
      active.total > 0
        ? `${formatBytes(active.bytes)} / ${formatBytes(active.total)}`
        : formatBytes(active.bytes);
  }

  const info = row.querySelector(".pkg-row__info") as HTMLElement | null;
  let live = row.querySelector(".pkg-row__live") as HTMLElement | null;
  if (!live && info) {
    live = document.createElement("p");
    live.className = "pkg-row__live";
    live.setAttribute("aria-live", "polite");
    info.append(live);
  }
  if (live) {
    live.classList.toggle("pkg-row__live--stalled", active.stalled);
    const stats = document.createElement("span");
    stats.className = "pkg-row__live-stats";
    stats.textContent = liveSummary(active);
    const children: HTMLElement[] = [stats];
    if (active.message) {
      const note = document.createElement("span");
      note.className = "pkg-row__live-note";
      note.textContent = active.message;
      children.push(note);
    }
    live.replaceChildren(...children);
  }
  renderProgressBar(info, active);

  // A terminal-started download has no krull-home process to restart.
  const canRestart = active.phase === "downloading" && !active.jobId.startsWith("cli-");
  const actions = row.querySelector(".pkg-row__actions") as HTMLElement | null;
  let restart = row.querySelector(".pkg-row__restart") as HTMLButtonElement | null;
  if (!canRestart) {
    restart?.remove();
    return;
  }
  if (!restart && actions) {
    restart = document.createElement("button");
    restart.type = "button";
    restart.className = "btn btn--ghost btn--sm pkg-row__restart";
    const tip = active.crawl ? RESTART_CRAWL_TIP : RESTART_TIP;
    restart.textContent = active.crawl ? "Restart crawl" : "Restart download";
    restart.title = tip;
    restart.setAttribute("aria-label", `${restart.textContent}. ${tip}`);
    // Appended after the main button, which stays the row's first button.
    actions.append(restart);
  }
  if (restart) {
    restart.classList.toggle("pkg-row__restart--urgent", active.stalled);
    // Read the job id at click time: the row is re-hydrated every poll.
    restart.onclick = () => onRestart(active, restart!);
  }
}

/**
 * The bar under an active row's text: the same percent the row's button
 * shows (a crawl's never moves backwards), hidden while it is unknown.
 */
function renderProgressBar(info: HTMLElement | null, active: ActiveDownload) {
  if (!info) return;
  let bar = info.querySelector(".pkg-row__bar") as HTMLElement | null;
  if (active.percent == null || active.phase !== "downloading") {
    bar?.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "pkg-row__bar";
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    const fill = document.createElement("span");
    fill.className = "pkg-row__bar-fill";
    bar.append(fill);
    info.append(bar);
  }
  const pct = Math.max(0, Math.min(100, active.percent));
  bar.setAttribute("aria-valuenow", String(pct));
  bar.setAttribute("aria-label", `${active.name}: ${pct}%`);
  bar.classList.toggle("pkg-row__bar--stalled", active.stalled);
  (bar.firstElementChild as HTMLElement).style.width = `${pct}%`;
}

/** Let a queued item's button take it out of the queue on click. */
function markUnqueueable(button: HTMLButtonElement, jobId: string, name: string) {
  button.disabled = false;
  button.dataset.queuedJob = jobId;
  button.dataset.queuedName = name;
  button.classList.add("btn--unqueue");
  button.title = `Click to remove ${name} from the queue`;
  button.setAttribute("aria-label", `${button.textContent ?? "Queued"}. Click to remove ${name} from the queue.`);
}

function unmarkUnqueueable(button: HTMLButtonElement) {
  delete button.dataset.queuedJob;
  delete button.dataset.queuedName;
  button.classList.remove("btn--unqueue");
  button.removeAttribute("title");
  button.removeAttribute("aria-label");
  button.disabled = true;
}

function clearLiveStatus(row: HTMLElement) {
  delete row.dataset.live;
  row.querySelector(".pkg-row__live")?.remove();
  row.querySelector(".pkg-row__restart")?.remove();
}

/** 4800 -> "1h 20m"; 90 -> "2m"; 30 -> "<1m"; 3 days -> "3d 0h". */
function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return "<1m";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function applyJobEvent(
  ev: JobEvent,
  _row: HTMLElement,
  button: HTMLButtonElement | null,
) {
  if (!button) return;
  switch (ev.phase) {
    case "queued":
      // The queue worker emits queued events with messages like
      // "Up next…" or "Queued (#3)". Show those verbatim so the user
      // knows where they are in line.
      button.textContent = ev.message ?? "Queued";
      break;
    case "downloading":
      button.textContent = ev.percent != null ? `${ev.percent}%` : "Downloading";
      break;
    case "restarting":
      button.textContent = "Restarting";
      break;
    case "done":
      button.textContent = "Installed";
      break;
    case "failed":
      button.textContent = ev.restarted ? "Restarting…" : ev.cancelled ? "Install" : "Failed";
      break;
  }
}

/** A row's button text when nothing is running for it. */
function idleLabel(pkg: CatalogPackage): string {
  if (!pkg.crawl) return "Install";
  return pkg.installed ? "Rebuild" : "Build";
}

function confirmInline(pkg: CatalogPackage): boolean {
  // Lightweight confirm. Replaced with a popover in Phase 7's polish pass.
  // We avoid window.confirm because it blocks the event loop and trips Playwright.
  const ok = window.prompt(`Type "delete" to remove ${pkg.name}`);
  return ok === "delete";
}

function cssEscape(s: string): string {
  // Minimal — covers our key format (alnum + dash).
  return s.replace(/"/g, '\\"');
}

function capitalize(s: string): string {
  return s.length > 0 ? s[0].toUpperCase() + s.slice(1) : s;
}

function countByKind(catalog: Catalog): Record<PackageKind, number> {
  const counts: Record<PackageKind, number> = {
    knowledge: 0,
    wikipedia: 0,
    maps: 0,
  };
  for (const pkg of catalog.packages) counts[pkg.kind]++;
  return counts;
}

function renderSummary(catalog: Catalog): HTMLElement {
  const installed = catalog.packages.filter((p) => p.installed);
  const totalBytes = installed.reduce(
    (a, p) => a + (p.installedSizeBytes ?? 0),
    0,
  );
  const wrap = document.createElement("div");
  wrap.className = "library-summary";

  const stats: Array<[string, string]> = [
    ["Installed", String(installed.length)],
    ["Total size", formatBytesCompact(totalBytes)],
    ["Available", String(catalog.packages.length)],
  ];

  for (const [label, value] of stats) {
    const stat = document.createElement("div");
    stat.className = "library-summary__stat";
    const v = document.createElement("div");
    v.className = "library-summary__value";
    v.textContent = value;
    const l = document.createElement("div");
    l.className = "library-summary__label";
    l.textContent = label;
    stat.append(v, l);
    wrap.append(stat);
  }
  return wrap;
}

function formatBytesCompact(bytes: number): string {
  if (bytes === 0) return "0";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(val < 10 ? 1 : 0)} ${units[i]}`;
}

function buildKindPanel(
  catalog: Catalog,
  kind: PackageKind,
  onInstall: (pkg: CatalogPackage) => void,
  onDelete: (pkg: CatalogPackage) => void,
  onBundleInstall: (bundle: CatalogBundle) => void,
): HTMLElement {
  const panel = document.createElement("div");
  panel.className = "kind-panel";

  // Bundles section (knowledge only — wikipedia/maps don't have bundles yet).
  //
  // We split into two rendered sections when any oxford-* bundles exist:
  //   1. Standard curated bundles (dev-essentials, gutenberg-*, etc.)
  //   2. Oxford University — Graduate Programme Bundles
  // The Oxford collection is large enough (~35 bundles) that mixing it
  // with the standard bundles would dominate the grid; a separate
  // section gives it a named home and frames it as academic content.
  const bundles = catalog.bundles.filter((b) => b.kind === kind);
  if (bundles.length) {
    // Build the package lookup once; both bundle sections reuse it.
    const packagesByKey = new Map(
      catalog.packages.map((p) => [p.key, p] as const),
    );

    const oxfordBundles = bundles.filter((b) => b.key.startsWith("oxford-"));
    const standardBundles = bundles.filter((b) => !b.key.startsWith("oxford-"));

    const renderBundleSection = (
      heading: string,
      subtitle: string,
      items: CatalogBundle[],
      extraClass?: string,
    ) => {
      if (!items.length) return;
      const section = document.createElement("section");
      section.className = `kind-panel__section${extraClass ? ` ${extraClass}` : ""}`;
      const h = document.createElement("h3");
      h.className = "kind-panel__heading";
      h.textContent = heading;
      const sub = document.createElement("p");
      sub.className = "kind-panel__sub";
      sub.textContent = subtitle;
      section.append(h, sub);

      const grid = document.createElement("div");
      grid.className = "bundle-grid";
      for (const bundle of items) {
        grid.append(renderBundleCard(bundle, packagesByKey, onBundleInstall));
      }
      section.append(grid);
      panel.append(section);
    };

    renderBundleSection(
      "Bundles",
      "Curated package collections — installs everything in one click.",
      standardBundles,
    );
    renderBundleSection(
      "Oxford University — Graduate Programme Bundles",
      "One bundle per Oxford graduate subject, built by the oxford-bundles pipeline. Members are selectable individually under their categories below.",
      oxfordBundles,
      "kind-panel__section--oxford",
    );
  }

  // Group packages by category
  const packages = catalog.packages.filter((p) => p.kind === kind);
  const groups = new Map<string, CatalogPackage[]>();
  for (const pkg of packages) {
    const cat = pkg.category ?? "Other";
    const list = groups.get(cat) ?? [];
    list.push(pkg);
    groups.set(cat, list);
  }

  for (const [category, list] of groups) {
    const cat = document.createElement("section");
    cat.className = "kind-panel__section";
    const h = document.createElement("h3");
    h.className = "kind-panel__heading";
    h.textContent = category;
    cat.append(h);
    const rows = document.createElement("div");
    rows.className = "pkg-list";
    for (const pkg of list) {
      rows.append(PackageRow({ pkg, onInstall, onDelete }));
    }
    cat.append(rows);
    panel.append(cat);
  }

  return panel;
}

function renderBundleCard(
  bundle: CatalogBundle,
  packagesByKey: Map<string, CatalogPackage>,
  onInstall: (bundle: CatalogBundle) => void,
): HTMLElement {
  const total = bundle.members.length;

  // Walk every member and classify it — this drives both the card
  // summary line and the action button label.
  let installedCount = 0;
  let truncatedCount = 0;
  let unrecoverableCount = 0;
  let partialBytes = 0;
  let expectedBytes = 0;
  for (const key of bundle.members) {
    const pkg = packagesByKey.get(key);
    if (!pkg) continue;
    const exp = parseBundleMemberSize(pkg.size);
    expectedBytes += exp;
    if (pkg.installed) {
      installedCount++;
      partialBytes += pkg.installedSizeBytes ?? exp;
    } else if (pkg.corrupt === "truncated" && pkg.partialBytes) {
      truncatedCount++;
      partialBytes += pkg.partialBytes;
    } else if (pkg.corrupt) {
      unrecoverableCount++;
    }
  }
  const allInstalled = installedCount === total;
  const someInstalled = installedCount > 0 && !allInstalled;
  const hasPartials = truncatedCount > 0;

  const card = document.createElement("article");
  card.className = `bundle-card${allInstalled ? " bundle-card--installed" : ""}`;
  card.dataset.key = bundle.key;

  const title = document.createElement("h4");
  title.className = "bundle-card__title";
  title.textContent = bundle.name;

  const desc = document.createElement("p");
  desc.className = "bundle-card__desc";
  desc.textContent = bundle.description;

  const meta = document.createElement("div");
  meta.className = "bundle-card__meta";
  const size = document.createElement("span");
  size.textContent = bundle.size;
  const count = document.createElement("span");
  if (allInstalled) {
    count.textContent = `${total} packages`;
  } else if (someInstalled && hasPartials) {
    count.textContent = `${installedCount} installed, ${truncatedCount} partial, ${total} total`;
  } else if (someInstalled) {
    count.textContent = `${installedCount} of ${total} installed`;
  } else if (hasPartials) {
    count.textContent = `${truncatedCount} partial, ${total} total`;
  } else {
    count.textContent = `${total} packages`;
  }
  meta.append(size, count);

  // Live status line — populated during install
  const phase = document.createElement("p");
  phase.className = "bundle-card__phase";

  // ---- Collapsible per-member details panel ----
  //
  // Each member becomes a row showing its current state so the user can
  // see at a glance which pieces are done, which are partial, which are
  // corrupt, and (once install starts) which is actively downloading.
  // The state here is seeded from the static catalog, then updated live
  // by handleBundleInstall's SSE handler via updateBundleMemberRow().
  const details = document.createElement("details");
  details.className = "bundle-card__details";
  const summary = document.createElement("summary");
  summary.className = "bundle-card__details-summary";
  summary.textContent = `Show ${total} members`;
  details.append(summary);

  const memberList = document.createElement("ul");
  memberList.className = "bundle-member-list";
  for (const key of bundle.members) {
    const pkg = packagesByKey.get(key);
    let initial: BundleMemberStatus;
    if (!pkg) initial = "missing";
    else if (pkg.installed) initial = "installed";
    else if (pkg.corrupt === "truncated" && pkg.partialBytes) initial = "partial";
    else if (pkg.corrupt) initial = "corrupt";
    else initial = "pending";
    memberList.append(renderBundleMemberRow(key, pkg, initial));
  }
  details.append(memberList);

  if (allInstalled) {
    // Already complete — show a badge in place of the action button.
    const badge = document.createElement("span");
    badge.className = "bundle-card__installed-badge";
    badge.textContent = "Installed";
    card.append(title, desc, meta, phase, details, badge);
  } else {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn--primary btn--sm";

    // Button label reflects the worst-case state of the bundle:
    //   - any partial member   → "Resume (X%)"  + accent styling
    //   - all missing          → "Install all"
    //   - some fully installed → "Install N missing"
    if (hasPartials && expectedBytes > 0) {
      const pct = Math.min(99, Math.round((partialBytes / expectedBytes) * 100));
      btn.textContent = `Resume (${pct}%)`;
      btn.classList.add("btn--resume");
    } else if (someInstalled) {
      btn.textContent = `Install ${total - installedCount} missing`;
    } else {
      btn.textContent = "Install all";
    }
    if (unrecoverableCount > 0) {
      btn.title = `${unrecoverableCount} member file${unrecoverableCount === 1 ? "" : "s"} corrupt and will be re-downloaded from scratch.`;
    }

    btn.addEventListener("click", () => onInstall(bundle));
    card.append(title, desc, meta, phase, details, btn);
  }
  return card;
}

type BundleMemberStatus =
  | "installed"     // ✓ fully on disk and valid
  | "partial"       // ⟳ truncated, resumable
  | "corrupt"       // ✗ corrupt, will be wiped
  | "pending"       // ○ not yet attempted
  | "queued"        // … next in line (set when install starts)
  | "downloading"   // ⏳ active
  | "failed"        // ✗ failed this session
  | "missing";      // ? not in catalog (shouldn't happen)

function bundleMemberStatusIcon(s: BundleMemberStatus): string {
  switch (s) {
    case "installed": return "✓";
    case "partial": return "⟳";
    case "corrupt": return "✗";
    case "pending": return "○";
    case "queued": return "…";
    case "downloading": return "⏳";
    case "failed": return "✗";
    case "missing": return "?";
  }
}

function bundleMemberStatusLabel(
  s: BundleMemberStatus,
  pkg: CatalogPackage | undefined,
): string {
  switch (s) {
    case "installed": return "Installed";
    case "partial": {
      // Show a resume percent if we can compute one.
      const exp = parseBundleMemberSize(pkg?.size);
      if (pkg?.partialBytes && exp > 0) {
        const pct = Math.min(99, Math.round((pkg.partialBytes / exp) * 100));
        return `Resume (${pct}%)`;
      }
      return "Partial";
    }
    case "corrupt": return `Corrupt (${pkg?.corrupt ?? "unknown"})`;
    case "pending": return "Not installed";
    case "queued": return "Queued";
    case "downloading": return "Downloading";
    case "failed": return "Failed";
    case "missing": return "Missing from catalog";
  }
}

function renderBundleMemberRow(
  key: string,
  pkg: CatalogPackage | undefined,
  status: BundleMemberStatus,
): HTMLLIElement {
  const li = document.createElement("li");
  li.className = `bundle-member-row bundle-member-row--${status}`;
  li.dataset.memberKey = key;

  const icon = document.createElement("span");
  icon.className = "bundle-member-row__icon";
  icon.textContent = bundleMemberStatusIcon(status);

  const name = document.createElement("span");
  name.className = "bundle-member-row__name";
  // Strip the common "Brand — " prefix from the display name. Inside a
  // bundle card whose title is already "Gutenberg — All English",
  // seeing "Gutenberg — Fiction" / "Gutenberg — Philosophy" wastes
  // every row's first 12 characters on the same redundant prefix.
  // Full name is retained in the tooltip so nothing is lost.
  const fullName = pkg?.name ?? key;
  const shortName = fullName.includes(" — ")
    ? fullName.slice(fullName.indexOf(" — ") + 3)
    : fullName;
  name.textContent = shortName;
  name.title = `${fullName}${pkg?.size ? ` — ${pkg.size}` : ""}`;

  const label = document.createElement("span");
  label.className = "bundle-member-row__status";
  label.textContent = bundleMemberStatusLabel(status, pkg);

  // Thin progress bar used while this member is `downloading`. We set
  // width=0 by default; handleBundleInstall updates it via CSS var.
  const bar = document.createElement("span");
  bar.className = "bundle-member-row__bar";
  const barFill = document.createElement("span");
  barFill.className = "bundle-member-row__bar-fill";
  bar.append(barFill);

  li.append(icon, name, label, bar);
  return li;
}

/**
 * Apply a streaming JobEvent to a bundle card's per-member rows. Called
 * from handleBundleInstall whenever an event arrives for the active
 * bundle. Idempotent: running out-of-order events won't corrupt state,
 * because events carry both `memberKey` and `memberStatus` and we only
 * mutate the row they target.
 *
 * Side effect: if memberStatus is "downloading", we also update the
 * per-row progress bar from ev.percent.
 */
function updateBundleMemberRow(card: HTMLElement, ev: JobEvent): void {
  if (!ev.memberKey) return;
  const row = card.querySelector(
    `.bundle-member-row[data-member-key="${cssEscape(ev.memberKey)}"]`,
  ) as HTMLElement | null;
  if (!row) return;

  const newStatus: BundleMemberStatus | null =
    ev.memberStatus === "installed" ? "installed" :
    ev.memberStatus === "downloading" ? "downloading" :
    ev.memberStatus === "failed" ? "failed" :
    null;
  if (!newStatus) return;

  // Strip any previous status class and re-apply the new one.
  row.className = row.className
    .split(/\s+/)
    .filter((c) => !c.startsWith("bundle-member-row--"))
    .concat(`bundle-member-row--${newStatus}`)
    .join(" ");

  const icon = row.querySelector(".bundle-member-row__icon") as HTMLElement | null;
  if (icon) icon.textContent = bundleMemberStatusIcon(newStatus);

  const label = row.querySelector(".bundle-member-row__status") as HTMLElement | null;
  if (label) label.textContent = bundleMemberStatusLabel(newStatus, undefined);

  const barFill = row.querySelector(
    ".bundle-member-row__bar-fill",
  ) as HTMLElement | null;
  if (barFill) {
    if (newStatus === "downloading" && typeof ev.percent === "number") {
      barFill.style.width = `${Math.max(0, Math.min(100, ev.percent))}%`;
    } else if (newStatus === "installed") {
      barFill.style.width = "100%";
    } else if (newStatus === "failed") {
      barFill.style.width = "0%";
    }
  }
}

/** parseBundleMemberSize mirrors dl_parse_size / parseSizeBytes. */
function parseBundleMemberSize(s: string | undefined): number {
  if (!s) return 0;
  const m = s.match(/^\s*~?\s*([\d.]+)\s*([KMGT]?)B?/i);
  if (!m) return 0;
  const v = parseFloat(m[1]);
  const u = (m[2] || "").toUpperCase();
  const mult =
    u === "T" ? 1024 ** 4 :
    u === "G" ? 1024 ** 3 :
    u === "M" ? 1024 ** 2 :
    u === "K" ? 1024 : 1;
  return Math.round(v * mult);
}
