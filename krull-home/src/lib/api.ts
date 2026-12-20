export type ServiceState =
  | "running"
  | "exited"
  | "restarting"
  | "missing"
  | "unknown";

export interface ServiceStatus {
  name: string;
  container: string;
  url: string;
  state: ServiceState;
}

export async function fetchServices(): Promise<ServiceStatus[]> {
  const res = await fetch("/api/services");
  if (!res.ok) throw new Error(`/api/services -> ${res.status}`);
  const data = (await res.json()) as { services: ServiceStatus[] };
  return data.services;
}

export type EnvFieldKind = "text" | "number" | "secret";
export interface EnvField {
  key: string;
  label: string;
  description: string;
  kind: EnvFieldKind;
  default?: string;
  group: string;
  affects: string[];
  readOnly?: boolean;
}
export interface EnvPayload {
  path: string;
  schema: EnvField[];
  values: Record<string, string>;
  extras: string[];
}

export async function fetchEnv(): Promise<EnvPayload> {
  const res = await fetch("/api/env");
  if (!res.ok) throw new Error(`/api/env -> ${res.status}`);
  return (await res.json()) as EnvPayload;
}

export async function saveEnv(
  values: Record<string, string>,
): Promise<{
  ok: true;
  changed: string[];
  affects: string[];
  recreated: string[];
  recreateErrors: Record<string, string>;
}> {
  const res = await fetch("/api/env", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ values }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`/api/env -> ${res.status}: ${text}`);
  }
  return (await res.json()) as {
    ok: true;
    changed: string[];
    affects: string[];
    recreated: string[];
    recreateErrors: Record<string, string>;
  };
}

export type PackageKind = "knowledge" | "wikipedia" | "maps";
export interface CatalogPackage {
  kind: PackageKind;
  key: string;
  name: string;
  description: string;
  size: string;
  file: string;
  targetDir: string;
  category?: string;
  installed?: boolean;
  installedSizeBytes?: number;
  /** Set when a file exists on disk but failed integrity inspection. */
  corrupt?: string;
  /** Bytes on disk for a corrupt/partial file, used to render Resume %. */
  partialBytes?: number;
  /** Built on this machine by crawling a website (server lib/crawler.ts). */
  crawl?: {
    crawler: "zimit" | "e2e";
    seed: string;
    scope: string;
    limit: number;
    session?: string;
  };
}
export interface CatalogBundle {
  kind: PackageKind;
  key: string;
  name: string;
  description: string;
  size: string;
  members: string[];
}
export interface Catalog {
  packages: CatalogPackage[];
  bundles: CatalogBundle[];
}

export async function fetchCatalog(): Promise<Catalog> {
  const res = await fetch("/api/library");
  if (!res.ok) throw new Error(`/api/library -> ${res.status}`);
  return (await res.json()) as Catalog;
}

export type JobPhase = "queued" | "downloading" | "restarting" | "done" | "failed";
export interface JobEvent {
  phase: JobPhase;
  percent?: number;
  bytes?: number;
  total?: number;
  message?: string;
  error?: string;
  timestamp: number;
  /** Bundle-only: which member (catalog key) this event pertains to. */
  memberKey?: string;
  /** Bundle-only: lifecycle state of the single member identified by memberKey. */
  memberStatus?: "downloading" | "installed" | "failed";
  /** On "failed": stopped by Restart download; the package is queued again. */
  restarted?: boolean;
  /** On "failed": taken out of the queue before it ran. */
  cancelled?: boolean;
}

export async function startInstall(
  kind: PackageKind,
  key: string,
): Promise<{ jobId: string; position: number }> {
  const res = await fetch("/api/library/install", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, key }),
  });
  if (!res.ok) throw new Error(`install failed: ${await res.text()}`);
  return (await res.json()) as { jobId: string; position: number };
}

export async function startBundleInstall(
  kind: PackageKind,
  key: string,
): Promise<{ jobId: string; position: number }> {
  const res = await fetch("/api/library/install-bundle", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, key }),
  });
  if (!res.ok) throw new Error(`install bundle failed: ${await res.text()}`);
  return (await res.json()) as { jobId: string; position: number };
}

export async function deletePackage(
  kind: PackageKind,
  key: string,
): Promise<{ jobId: string; position: number }> {
  const res = await fetch("/api/library/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, key }),
  });
  if (!res.ok) throw new Error(`delete failed: ${await res.text()}`);
  return (await res.json()) as { jobId: string; position: number };
}

export type Backend = "strata" | "llamacpp" | "vulkan" | "halogen" | "crucible";
export type ModelState =
  | "ready"
  | "loading"
  | "files-present"
  | "partial"
  | "not-installed"
  | "engine-down"
  | "not-detected";
export interface ModelStatus {
  key: string;
  label: string;
  backend: Backend | null;
  variant: string;
  context: number | null;
  state: ModelState;
  engineModelId?: string;
  downloadParts: Array<{ label: string; gb: number }>;
  files?: { bytes: number; total: number };
  /** True when the engine serves an imported model. */
  imported?: boolean;
}
export interface ModelsPayload {
  model: ModelStatus;
  /** Open WebUI's default model, or null when it can't be read. */
  chatDefault: string | null;
  /** A running install to re-attach to after a reload. */
  installJobId: string | null;
  /** The command to run on the host when the page can't install. */
  hostCommand: string;
}

export async function fetchModels(): Promise<ModelsPayload> {
  const res = await fetch("/api/models");
  if (!res.ok) throw new Error(`/api/models -> ${res.status}`);
  return (await res.json()) as ModelsPayload;
}

export interface HardwareRam {
  totalBytes: number;
  availableBytes: number;
}
export interface HardwareEngine {
  backend: Backend | null;
  variant: string;
  gpu: "strata" | "halogen" | "vulkan" | "crucible" | "none";
  /** The GPU engine is running the model on the CPU, in whole or in part. */
  warning?: string;
}
export interface Hardware {
  ram: HardwareRam;
  engine: HardwareEngine;
}

export async function fetchHardware(): Promise<{ hardware: Hardware }> {
  const res = await fetch("/api/system/hardware");
  if (!res.ok) throw new Error(`/api/system/hardware -> ${res.status}`);
  return (await res.json()) as { hardware: Hardware };
}

export async function installModel(): Promise<{ jobId: string }> {
  const res = await fetch("/api/models/install", { method: "POST" });
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as { jobId: string };
}

export async function setChatDefault(): Promise<{ modelId: string }> {
  const res = await fetch("/api/models/chat-default", { method: "POST" });
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as { modelId: string };
}

/* ---------- Import a model (server/lib/modelImport.ts) ---------- */

export interface ImportFormat {
  format: string;
  recognisedBy: string;
  engine: string;
  runsOn: string;
}
export interface ImportFile {
  path: string;
  bytes: number;
}
export interface ImportVerdict {
  runnable: "yes" | "no" | "unknown";
  why: string;
}
export interface ImportLora {
  path: string;
  name: string;
  uncensored: boolean;
  evidence?: string;
}
export interface ImportPreview {
  name: string;
  format: "gguf" | "hgn" | "crucible";
  engine: "llamacpp" | "halogen" | "crucible";
  main: string;
  draft?: string;
  ablate?: string;
  mmproj?: string;
  loras?: ImportLora[];
  /** What was left out or will not be used, and why. */
  notes: string[];
  files: ImportFile[];
  skipped: Array<{ path: string; reason: string }>;
  totalBytes: number;
  freeBytes: number;
  needBytes: number;
  verdict: ImportVerdict;
  /** What the engine setup suggests for it, when this machine runs it: detect-backend.sh's KRULL_THINKING_LIMIT and KRULL_MODEL_SAMPLING. */
  thinking?: { limit: string; sampling: string };
  id?: string;
  onDisk?: Record<string, number>;
}
export interface ImportStatus {
  id: string;
  name: string;
  state: "uploading" | "verifying" | "done" | "failed";
  hashed: number;
  hashTotal: number;
  error: string | null;
  notes: string[];
  onDisk: Record<string, number>;
}
export interface ImportedModel {
  name: string;
  format: "gguf" | "hgn" | "crucible";
  engine: "llamacpp" | "halogen" | "crucible";
  main: string;
  bytes: number;
  importedAt: string | null;
  active: boolean;
  verdict: ImportVerdict;
  /** Set when the model has versions: whether the uncensored one can be chosen, and whether it is the one in use. */
  uncensored?: { available: boolean; active: boolean };
  /** Other LoRA add-ons, used one at a time and only when chosen. */
  addons?: Array<{ path: string; name: string; active: boolean }>;
}

/** A refusal from the import API: the server's message plus its fields (code, pending, bytes…). */
export class ImportApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown>,
  ) {
    super(message);
  }
}

async function importJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  if (!res.ok) throw new ImportApiError(res.status, String(body.error ?? (text || `HTTP ${res.status}`)), body);
  return body as T;
}

export async function fetchImportFormats(): Promise<{ accepted: ImportFormat[]; refused: string }> {
  return importJson(await fetch("/api/models/import/formats"));
}

const MIB = 1024 * 1024;

/** How much of a file's start the server needs to see what it is, or 0 (modelImport.ts inspect). */
function headSize(path: string, bytes: number): number {
  const base = path.split("/").pop()!;
  let want = 0;
  if (path.split("/").length > 2) want = 0;
  else if (/\.gguf$/i.test(base)) want = /-(?!00001)\d{5}-of-\d{5}\.gguf$/i.test(base) ? MIB : 32 * MIB;
  else if (/^adapter_config\.json$/i.test(base) || (/\.safetensors$/i.test(base) && /lora|adapter/i.test(path))) want = MIB;
  // The chat template and the makers' sampling, for the thinking limit and sampling.
  else if (/^(generation_config\.json|tokenizer_config\.json|chat_template\.jinja)$/i.test(base)) want = MIB;
  return Math.min(want, bytes);
}

/**
 * preview: check only; otherwise open (or resume) the import. The body is one
 * JSON line with the file list, then the first bytes of the files that have a
 * head, in list order: enough to read what each file is before it is copied.
 */
export async function postImport(
  body: { name?: string; folder: string; files: Map<string, File> },
  preview: boolean,
): Promise<ImportPreview> {
  let budget = 512 * MIB;
  const heads: Blob[] = [];
  const files = [...body.files].map(([path, f]) => {
    const head = headSize(path, f.size);
    if (!head || head > budget) return { path, bytes: f.size };
    budget -= head;
    heads.push(f.slice(0, head));
    return { path, bytes: f.size, head };
  });
  return importJson(
    await fetch(`/api/models/import${preview ? "?preview=1" : ""}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Blob([`${JSON.stringify({ name: body.name, folder: body.folder, files })}\n`, ...heads]),
    }),
  );
}

export async function fetchImportStatus(id: string): Promise<ImportStatus> {
  return importJson(await fetch(`/api/models/import/${encodeURIComponent(id)}`));
}

/**
 * One slice of one file. XHR, not fetch: fetch reports no upload progress.
 * Sent as application/octet-stream so nothing on the way parses it.
 */
export function uploadSlice(
  id: string,
  filePath: string,
  offset: number,
  blob: Blob,
  onProgress: (sent: number) => void,
  signal: AbortSignal,
): Promise<{ bytes: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const q = `path=${encodeURIComponent(filePath)}&offset=${offset}`;
    xhr.open("PUT", `/api/models/import/${encodeURIComponent(id)}/file?${q}`);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(xhr.responseText) as Record<string, unknown>;
      } catch {
        /* not JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as { bytes: number });
      else reject(new ImportApiError(xhr.status, String(body.error ?? `HTTP ${xhr.status}`), body));
    };
    xhr.onerror = () => reject(new Error("The upload was interrupted."));
    xhr.onabort = () => reject(new DOMException("cancelled", "AbortError"));
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

export async function finishImport(id: string): Promise<void> {
  await importJson(await fetch(`/api/models/import/${encodeURIComponent(id)}/finish`, { method: "POST" }));
}

export async function cancelImport(id: string): Promise<void> {
  await importJson(await fetch(`/api/models/import/${encodeURIComponent(id)}`, { method: "DELETE" }));
}

export async function fetchImported(): Promise<{ models: ImportedModel[]; starter: boolean }> {
  return importJson(await fetch("/api/models/imported"));
}

/** Start switching back to the starter model. */
export async function useStarterModel(): Promise<void> {
  await importJson(await fetch("/api/models/starter/use", { method: "POST" }));
}

/** Start switching to one version of an imported model: the normal one, the uncensored one, or with one LoRA add-on. */
export async function useImportedModel(name: string, version: { uncensored?: boolean; addon?: string } = {}): Promise<void> {
  const q = version.uncensored ? "?uncensored=1" : version.addon ? `?addon=${encodeURIComponent(version.addon)}` : "";
  await importJson(await fetch(`/api/models/imported/${encodeURIComponent(name)}/use${q}`, { method: "POST" }));
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text();
  try {
    return (JSON.parse(text) as { error?: string }).error ?? text;
  } catch {
    return text || `HTTP ${res.status}`;
  }
}

export interface VersionInfo {
  commit: string;
  shortCommit: string;
  branch: string | null;
}
export type UpdatePhase = "idle" | "running" | "complete" | "failed";
export interface UpdateStatus {
  phase: UpdatePhase;
  timestamp?: string;
  message?: string;
}

export async function fetchVersion(signal?: AbortSignal): Promise<VersionInfo> {
  const res = await fetch("/api/version", { signal });
  if (!res.ok) throw new Error(`/api/version -> ${res.status}`);
  return (await res.json()) as VersionInfo;
}

export async function triggerUpdate(): Promise<{ requestedAt: string }> {
  const res = await fetch("/api/update", { method: "POST" });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`/api/update -> ${res.status}: ${text}`);
  }
  return (await res.json()) as { ok: true; requestedAt: string };
}

export async function fetchUpdateStatus(signal?: AbortSignal): Promise<UpdateStatus> {
  const res = await fetch("/api/update/status", { signal });
  if (!res.ok) throw new Error(`/api/update/status -> ${res.status}`);
  return (await res.json()) as UpdateStatus;
}

export interface DownloadManifestEntry {
  path: string;
  expectedBytes: number;
}
export interface ActiveDownload {
  jobId: string;
  kind: string;
  key: string;
  name: string;
  phase: JobPhase;
  startedAt: number;
  updatedAt: number;
  manifest: DownloadManifestEntry[];
  bytes: number;
  total: number;
  percent: number | null;
  message?: string;
  /** Bytes per second over the last ~20 s; null until known. */
  speed: number | null;
  /** Seconds left at that speed; null when unknown. */
  eta: number | null;
  /** Downloading, but no new bytes for a minute or more. */
  stalled: boolean;
  /** When the byte count last grew (ms epoch). */
  lastProgressAt: number;
  /** Host the file is coming from. */
  mirror?: string;
  attempt?: number;
  maxAttempts?: number;
  /** A website crawl: bytes/total then count pages, not bytes. */
  crawl?: {
    crawler: "zimit" | "e2e";
    stage: "preparing" | "crawling" | "writing" | "installing";
    pages: number;
    total: number;
    failed: number;
    /** Pages the last successful build had; the bar measures against it. */
    expected?: number;
    /** last-build: the size is known; found-so-far: a first build, still discovering pages. */
    basis?: "last-build" | "found-so-far";
    /** Pages a minute over the last few minutes. */
    rate?: number | null;
    /** True when `eta` covers the crawl only, not writing the ZIM. */
    etaExcludesWrite?: boolean;
  };
}
export interface QueuedDownload {
  jobId: string;
  kind: string;
  key: string;
  name: string;
  queuedAt: number;
}
export interface DownloadStateSnapshot {
  active: ActiveDownload | null;
  queue: QueuedDownload[];
}

export async function fetchDownloadState(): Promise<DownloadStateSnapshot> {
  const res = await fetch("/api/library/downloads/state");
  if (!res.ok) throw new Error(`/api/library/downloads/state -> ${res.status}`);
  return (await res.json()) as DownloadStateSnapshot;
}

export interface DownloadErrorEntry {
  timestamp: string;
  kind: string;
  key: string;
  file: string;
  url: string;
  httpStatus: number | null;
  curlExit: number | null;
  reason: string;
  source: string;
}

/**
 * Stop the running download and queue it again at the front; it resumes
 * from the partial file, picking the fastest mirror again.
 */
export async function restartDownload(
  jobId: string,
): Promise<{ jobId: string; previousJobId: string; position: number }> {
  const res = await fetch("/api/library/restart", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jobId }),
  });
  if (!res.ok) {
    let msg = `restart failed (${res.status})`;
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg;
    } catch {
      /* keep the status line */
    }
    throw new Error(msg);
  }
  return (await res.json()) as { jobId: string; previousJobId: string; position: number };
}

async function postQueue<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) {
    let msg = `${path} failed (${res.status})`;
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg;
    } catch {
      /* keep the status line */
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

/** Take one waiting job out of the download queue. */
export function unqueueJob(jobId: string): Promise<{ removed: string[] }> {
  return postQueue("/api/library/unqueue", { jobId });
}

/** Remove every waiting job; the running download keeps going. */
export function clearQueue(): Promise<{ removed: string[]; running: string | null }> {
  return postQueue("/api/library/queue/clear");
}

export async function fetchDownloadErrors(
  limit = 200,
): Promise<DownloadErrorEntry[]> {
  const res = await fetch(`/api/library/downloads/errors?limit=${limit}`);
  if (!res.ok) throw new Error(`/api/library/downloads/errors -> ${res.status}`);
  const data = (await res.json()) as { entries: DownloadErrorEntry[] };
  return data.entries;
}

export function streamJob(jobId: string, onEvent: (ev: JobEvent) => void): () => void {
  const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/stream`);
  es.onmessage = (msg) => {
    try {
      onEvent(JSON.parse(msg.data) as JobEvent);
    } catch {
      /* ignore parse errors */
    }
  };
  es.onerror = () => {
    // EventSource auto-retries — close on terminal phase from caller side.
  };
  return () => es.close();
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let val = bytes / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(val < 10 ? 1 : 0)} ${units[i]}`;
}

export async function restartContainer(
  name: string,
): Promise<{ ok: true; container: string }> {
  const res = await fetch(`/api/restart/${encodeURIComponent(name)}`, {
    method: "POST",
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`/api/restart -> ${res.status}: ${text}`);
  }
  return (await res.json()) as { ok: true; container: string };
}

/* ---------- Grow page (server/routes/grow.ts) ---------- */

export type GrowStatus = "proposed" | "testing" | "supported" | "refuted";
export const GROW_STATUSES: GrowStatus[] = ["proposed", "testing", "supported", "refuted"];
export type GrowAuthor = "user" | "krull";

export interface GrowProofSize {
  tokens: number;
  /** "tokenizer": counted by the running engine; "estimate": it did not answer. */
  method: "tokenizer" | "estimate";
  limit: number;
  over: boolean;
}
/** The fields a proof is saved with. */
export interface GrowProofFields {
  title: string;
  status: GrowStatus;
  claim: string;
  what: string;
  why: string;
  check: string;
  requires: string[];
  sources: string[];
  paperAnchor?: string;
  subject?: string;
}
export interface GrowProof extends GrowProofFields {
  id: string;
  theory: string;
  missing?: boolean;
  size?: GrowProofSize;
}
export interface GrowTheory {
  id: string;
  title: string;
  status: GrowStatus;
  paperAnchor?: string;
  what: string;
  why: string;
  proofs: GrowProof[];
  /** Something new found while researching it (docs/discoveries/<id>.md). */
  discoveries?: GrowDiscovery[];
}
export interface GrowDiscovery {
  id: string;
  theory: string;
  title: string;
  what: string;
  why: string;
  sources: string[];
  added: string;
  missing?: boolean;
}
/** A paper on the research shelf (docs/papers/<id>.md; its PDF and text are in data/grow-papers/<id>/). */
export interface GrowPaper {
  id: string;
  arxiv: string;
  title: string;
  authors: string[];
  published: string;
  abs: string;
  pdf: string;
  theory: string;
  why: string;
  abstract: string;
  saved: string;
  missing?: boolean;
}
/** A theory as a project save sends it: no proofs or discoveries (the server keeps those), and no id when new. */
export type GrowTheoryDraft = Omit<GrowTheory, "id" | "proofs" | "discoveries"> & { id?: string };
export interface GrowItem {
  id: string;
  title: string;
  status: GrowStatus;
  issue?: string;
  evidence: string[];
  what: string;
  why: string;
}
export interface GrowStage {
  id: string;
  title: string;
  what: string;
  why: string;
  items: GrowItem[];
}
export interface GrowPayload {
  project: { paperUrl: string; paperCopyPath?: string; theories: GrowTheory[]; papers?: GrowPaper[] };
  stages: GrowStage[];
  /** sha256 of each file the state was read from; sent back on save. */
  versions: Record<string, string | null>;
  /** What Krull is doing; `step` (1-9) names the loop step it is on, when it is on one. */
  activity: { state: "idle" | "running"; message: string; step?: number };
  /** False until data/grow is a git repo; the page then calls initGrow(). */
  repo: boolean;
}
export interface GrowSaveResult {
  ok: true;
  committed: boolean;
  commit?: string;
  subject?: string;
  paths: string[];
}
export interface GrowCommit {
  hash: string;
  author: string;
  date: string;
  subject: string;
  files: string[];
}

/** Thrown when the files changed on disk since the page read them (HTTP 409). */
export class GrowConflict extends Error {}

export async function fetchGrow(): Promise<GrowPayload> {
  const res = await fetch("/api/grow");
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as GrowPayload;
}

/** Make data/grow's repo (a write; GET /api/grow never creates it). */
export async function initGrow(): Promise<{ ok: true; created: boolean }> {
  const res = await fetch("/api/grow/init", { method: "POST" });
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as { ok: true; created: boolean };
}

export async function saveGrowProject(body: {
  author: GrowAuthor;
  base: Record<string, string | null>;
  paperUrl: string;
  paperCopyPath?: string;
  theories: GrowTheoryDraft[];
}): Promise<GrowSaveResult> {
  const res = await fetch("/api/grow/project", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 409) throw new GrowConflict(await errorText(res));
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as GrowSaveResult;
}

/** Add a proof (no id) or edit one, under `theory`. One commit. */
export async function saveGrowProof(body: {
  author: GrowAuthor;
  base: Record<string, string | null>;
  theory: string;
  proof: GrowProofFields & { id?: string };
}): Promise<GrowSaveResult & { id: string }> {
  const res = await fetch("/api/grow/proof", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 409) throw new GrowConflict(await errorText(res));
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as GrowSaveResult & { id: string };
}

export async function fetchGrowHistory(): Promise<GrowCommit[]> {
  const res = await fetch("/api/grow/history");
  if (!res.ok) throw new Error(await errorText(res));
  return ((await res.json()) as { commits: GrowCommit[] }).commits;
}

/* ---------- Grow training set and storage (server/lib/grow.ts, growStorage.ts) ---------- */

export type GrowTrainingStatus = "waiting" | "approved" | "used";
export type GrowExampleSourceKind = "theory" | "proof" | "discovery";
export interface GrowTrainingExample {
  id: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  source: { kind: GrowExampleSourceKind; id: string; title: string };
  author: GrowAuthor;
  /** For an example Krull wrote: the model that wrote it. */
  model?: string;
  /** "star": self-trained from a proof; grade says how its answer was judged right. */
  method?: "star";
  grade?: "exact" | "self";
  added: string;
  status: GrowTrainingStatus;
}
export interface GrowPreferencePair {
  id: string;
  prompt: Array<{ role: "user" | "assistant"; content: string }>;
  chosen: string;
  rejected: string;
  source: { kind: "chat" | "proof"; id: string; title: string };
  author: GrowAuthor;
  model?: string;
  method: "compare" | "star";
  grade?: "exact" | "self";
  added: string;
  status: "waiting" | "approved";
}
export interface GrowTrainingSet {
  /** Preference pairs for a DPO run (training/preferences*.jsonl). */
  preferences?: {
    counts: { waiting: number; approved: number };
    pairs: GrowPreferencePair[];
    unreadable: number;
    bytes: { waiting: number; approved: number };
  };
  counts: Record<GrowTrainingStatus, number>;
  /** Waiting and approved examples, newest first (the server caps each list). */
  examples: GrowTrainingExample[];
  unreadable: number;
  /** Each file's size, and the most the server reads of one (it warns near that). */
  bytes?: Record<GrowTrainingStatus, number>;
  max?: number;
  /** "Use approved examples in Krull's answers" (server/lib/growExamples.ts). */
  prompt?: { on: boolean; approved: number; perQuestion: number; budgetTokens: number; context: number };
}

export async function fetchGrowTraining(): Promise<GrowTrainingSet> {
  const res = await fetch("/api/grow/training");
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as GrowTrainingSet;
}

/** Add one example to training/waiting.jsonl. One commit. */
export async function addGrowTrainingExample(body: {
  author: GrowAuthor;
  question: string;
  answer: string;
  source: { kind: GrowExampleSourceKind; id: string };
}): Promise<GrowSaveResult & { id: string }> {
  const res = await fetch("/api/grow/training", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 409) throw new GrowConflict(await errorText(res));
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as GrowSaveResult & { id: string };
}

/** Approve (move to approved.jsonl) or discard one waiting example. One commit. */
export async function moveGrowTrainingExample(id: string, action: "approve" | "discard"): Promise<GrowSaveResult> {
  const res = await fetch(`/api/grow/training/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ author: "user", action }),
  });
  if (res.status === 409) throw new GrowConflict(await errorText(res));
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as GrowSaveResult;
}

/** The user's pick in the chat's "Compare two answers": straight to training/preferences.jsonl. One commit. */
export async function addGrowPreference(body: {
  prompt: Array<{ role: "user" | "assistant"; content: string }>;
  chosen: string;
  rejected: string;
}): Promise<GrowSaveResult & { id: string }> {
  const res = await fetch("/api/grow/preferences", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ author: "user", ...body }),
  });
  if (res.status === 409) throw new GrowConflict(await errorText(res));
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as GrowSaveResult & { id: string };
}

/** Approve or discard one waiting preference pair (from self-training). One commit. */
export async function moveGrowPreference(id: string, action: "approve" | "discard"): Promise<GrowSaveResult> {
  const res = await fetch(`/api/grow/preferences/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ author: "user", action }),
  });
  if (res.status === 409) throw new GrowConflict(await errorText(res));
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as GrowSaveResult;
}

/** Turn "Use approved examples in Krull's answers" on or off: grow.json's settings, one commit. */
export async function saveGrowSettings(body: {
  base: Record<string, string | null>;
  promptExamples: boolean;
}): Promise<GrowSaveResult> {
  const res = await fetch("/api/grow/settings", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ author: "user", ...body }),
  });
  if (res.status === 409) throw new GrowConflict(await errorText(res));
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as GrowSaveResult;
}

/* ---------- Grow research shelf, discoveries, drafted examples (server/routes/growResearch.ts) ---------- */

/** A paper's files on disk and any download running (server/lib/growPapers.ts). */
export interface GrowPaperFiles {
  pdf: number | null;
  text: number | null;
  pages?: number;
  textChars?: number;
  converter?: string;
  error?: string;
  stage?: "queued" | "fetching" | "converting";
}
export type GrowShelfPaper = GrowPaper & { theoryTitle: string; files: GrowPaperFiles };

async function sendJson<T>(url: string, method: "PUT" | "POST", body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (res.status === 409) throw new GrowConflict(await errorText(res));
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as T;
}

export async function fetchGrowShelf(): Promise<GrowShelfPaper[]> {
  const res = await fetch("/api/grow/shelf");
  if (!res.ok) throw new Error(await errorText(res));
  return ((await res.json()) as { papers: GrowShelfPaper[] }).papers;
}

/** Save an arXiv paper to the shelf (the server looks it up on arXiv), then download and convert it. */
export function saveGrowPaper(body: { author: GrowAuthor; arxiv: string; why: string; theory?: string }): Promise<GrowSaveResult & { id: string }> {
  return sendJson("/api/grow/papers", "PUT", body);
}

/** Download a shelf paper's PDF again and turn it into text. */
export function refetchGrowPaper(id: string): Promise<{ ok: true; started: boolean }> {
  return sendJson(`/api/grow/papers/${encodeURIComponent(id)}/fetch`, "POST", {});
}

export function saveGrowDiscovery(body: {
  author: GrowAuthor;
  theory: string;
  title: string;
  what: string;
  why: string;
  sources: string[];
}): Promise<GrowSaveResult & { id: string }> {
  return sendJson("/api/grow/discovery", "PUT", body);
}

/** Several examples from one source, one commit to training/waiting.jsonl. */
export function addGrowTrainingExamples(body: {
  author: GrowAuthor;
  source: { kind: GrowExampleSourceKind; id: string };
  examples: Array<{ question: string; answer: string }>;
}): Promise<GrowSaveResult & { ids: string[] }> {
  return sendJson("/api/grow/training-batch", "PUT", body);
}

/** The running model drafts `n` examples from a supported proof or a discovery; they land as waiting. */
export function draftGrowExamples(
  body: { kind: "proof" | "discovery"; id: string; n: number },
  signal?: AbortSignal,
): Promise<GrowSaveResult & { ids: string[]; asked: number }> {
  return sendJson("/api/grow/draft", "POST", body, signal);
}

export interface GrowStorageItem {
  id: string;
  group: "models" | "heretic" | "training" | "papers";
  label: string;
  path: string;
  what: string;
  why: string;
  bytes: number | null;
  shared: number;
  partial?: boolean;
  again: { can: boolean; how: string };
  deletable: boolean;
  keep?: string;
}
export interface GrowStorage {
  items: GrowStorageItem[];
  total: number;
  free: number;
  measuredAt: string;
  warnings: string[];
}

/** Every training-related folder with its size; `fresh` measures again instead of using the last walk. */
export async function fetchGrowStorage(fresh = false): Promise<GrowStorage> {
  const res = await fetch(`/api/grow/storage${fresh ? "?fresh=1" : ""}`);
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as GrowStorage;
}

/** Delete one listed folder by its id (never a path). */
export async function deleteGrowStorageItem(id: string): Promise<{ ok: true; removed: boolean; path: string }> {
  const res = await fetch(`/api/grow/storage/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as { ok: true; removed: boolean; path: string };
}

/* ---------- Grow export and restore (server/lib/growBackup.ts) ---------- */

/** The largest export file the server takes back (server/lib/growArchive.ts). */
export const GROW_EXPORT_MAX_BYTES = 64 * 1024 * 1024;

/** One side of the restore question: what is here now, or what the file holds. */
export interface GrowSummary {
  exists: boolean;
  head: string | null;
  commits: number;
  lastChange: { date: string; subject: string } | null;
  theories: number;
  proofs: number;
  stages: number;
  files: number;
  /** Paths with uncommitted changes (current side only). */
  uncommitted: number;
  /** When the export was made (file side only). */
  exported?: string;
}

/** The whole of data/grow, history included, as a zip to save. */
export async function exportGrow(): Promise<{ blob: Blob; filename: string; uncommitted: number }> {
  const res = await fetch("/api/grow/export");
  if (!res.ok) throw new Error(await errorText(res));
  const m = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "");
  return {
    blob: await res.blob(),
    filename: m?.[1] ?? "krull-grow.zip",
    uncommitted: Number(res.headers.get("x-grow-uncommitted") ?? 0) || 0,
  };
}

/** Check an export file and say what restoring it would replace. Changes nothing. */
export async function previewGrowRestore(file: Blob): Promise<{ incoming: GrowSummary; current: GrowSummary }> {
  const res = await fetch("/api/grow/restore/preview", {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: file,
  });
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as { incoming: GrowSummary; current: GrowSummary };
}

/**
 * Replace data/grow with an export. `expect` is current.head from the
 * preview ("none" when null); a 409 means data/grow changed since.
 */
export async function restoreGrow(
  file: Blob,
  expect: string,
): Promise<{ ok: true; backup: string | null; restored: GrowSummary }> {
  const res = await fetch(`/api/grow/restore?expect=${encodeURIComponent(expect)}`, {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: file,
  });
  if (res.status === 409) throw new GrowConflict(await errorText(res));
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as { ok: true; backup: string | null; restored: GrowSummary };
}

/* ---------- Library back up and import ---------- */

export type LibraryDir = "zim" | "tiles";

export interface LibraryFile {
  dir: LibraryDir;
  name: string;
  bytes: number;
  package?: { kind: PackageKind; key: string; name: string; installed: boolean };
  extra?: string;
}

export async function fetchLibraryFiles(): Promise<{ files: LibraryFile[]; totalBytes: number; repo: string }> {
  return importJson(await fetch("/api/library/files"));
}

/** Where a library file downloads from (Range-capable, so it resumes). */
export function libraryFileUrl(dir: LibraryDir, name: string): string {
  return `/api/library/file/${dir}/${encodeURIComponent(name)}`;
}

/** The folder of a package's file, as libraryFileUrl names it. */
export function libraryDirOf(pkg: CatalogPackage): LibraryDir {
  return pkg.targetDir === "zim" ? "zim" : "tiles";
}

export interface LibraryImportMatch {
  how: "name" | "metadata";
  file: string;
  dir: LibraryDir;
  kind?: PackageKind;
  key?: string;
  name: string;
  bundles: string[];
  installed: boolean;
  replaces: string[];
  older: boolean;
  title?: string;
}

/** Open an import: the server reads `head` (the file's first bytes) to tell what it is. */
export async function openLibraryImport(body: {
  name: string;
  bytes: number;
  head: string;
}): Promise<{ id: string; type: string; dir: string; match: LibraryImportMatch | null }> {
  return importJson(
    await fetch("/api/library/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

/** One slice of an import at `offset` (XHR for upload progress). */
export function uploadLibrarySlice(
  id: string,
  offset: number,
  blob: Blob,
  onProgress: (sent: number) => void,
  signal: AbortSignal,
): Promise<{ bytes: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `/api/library/import/${encodeURIComponent(id)}?offset=${offset}`);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(xhr.responseText) as Record<string, unknown>;
      } catch {
        /* not JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as { bytes: number });
      else reject(new ImportApiError(xhr.status, String(body.error ?? `HTTP ${xhr.status}`), body));
    };
    xhr.onerror = () => reject(new Error("The upload was interrupted."));
    xhr.onabort = () => reject(new DOMException("cancelled", "AbortError"));
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

export async function checkLibraryImport(id: string): Promise<LibraryImportMatch> {
  return importJson(await fetch(`/api/library/import/${encodeURIComponent(id)}/check`, { method: "POST" }));
}

/** Queue the placing; 409 with code "confirm" when it would replace an installed package. */
export async function finishLibraryImport(
  id: string,
  replace: boolean,
): Promise<{ jobId: string; position: number; match: LibraryImportMatch }> {
  return importJson(
    await fetch(`/api/library/import/${encodeURIComponent(id)}/finish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ replace }),
    }),
  );
}

export async function cancelLibraryImport(id: string): Promise<void> {
  await importJson(await fetch(`/api/library/import/${encodeURIComponent(id)}`, { method: "DELETE" }));
}

/* ---------- Autopoiesis: training runs and scores (routes/autopoiesis.ts) ---------- */

export interface TrainProgress {
  phase: string;
  step: number;
  total: number | null;
  loss: number | null;
  /** Seconds left at the pace so far. */
  eta: number | null;
  epoch: number | null;
  updated: string;
  error?: string;
}

export interface TrainRun {
  name: string;
  base: { base: string; source: string; heretic: boolean; preparedAt: string } | null;
  baseOk: boolean;
  progress: TrainProgress | null;
  run: {
    status?: string;
    examples?: number;
    finalLoss?: number | null;
    steps?: number;
    startedAt?: string;
    finishedAt?: string;
    error?: string;
    args?: Record<string, unknown>;
  } | null;
  command: { args: string[]; startedBy?: string; at?: string } | null;
  /** The method of the run's first start (sft: examples, dpo: preference pairs), or null before it. */
  method: TrainMethod | null;
  copied: number | null;
  adapter: boolean;
  merged: boolean;
  model: boolean;
  state: "prepared" | "running" | "stopped" | "failed" | "trained" | "merged" | "done" | "unprepared";
}

export interface TrainCheck {
  id: string;
  ok: boolean;
  label: string;
  detail: string;
}

export type TrainMethod = "sft" | "dpo";

export interface TrainStatus {
  checks: TrainCheck[];
  approved: number;
  minExamples: number;
  preferences: number;
  minPreferences: number;
  image: { name: string; built: boolean };
  engine: { backend: string | null; state: string };
  free: number;
  active: { name: string | null; container: string; startedAt: string | null; via: "page" | "cli" } | null;
  runs: TrainRun[];
}

export interface TrainStartInput {
  name: string;
  method?: TrainMethod;
  epochs?: number;
  rank?: number;
  alpha?: number;
  lr?: number;
  maxLen?: number;
}

export async function fetchTrainStatus(): Promise<TrainStatus> {
  const res = await fetch("/api/grow/train");
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as TrainStatus;
}

export async function startTrainRun(input: TrainStartInput): Promise<{ ok: true; container: string; resumed: boolean }> {
  const res = await fetch("/api/grow/train/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as { ok: true; container: string; resumed: boolean };
}

export async function cancelTrainRun(): Promise<{ ok: true; stopped: boolean }> {
  const res = await fetch("/api/grow/train/cancel", { method: "POST" });
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as { ok: true; stopped: boolean };
}

export async function fetchTrainLog(): Promise<string> {
  const res = await fetch("/api/grow/train/log");
  if (!res.ok) throw new Error(await errorText(res));
  return ((await res.json()) as { log: string }).log;
}

export type ScoreVerdict = "pass" | "fail" | "unclear" | "error";

export type ScorePrompt = "plain" | "examples";

export interface ScoreJob {
  state: "idle" | "running" | "done" | "failed" | "cancelled";
  version?: string;
  prompt?: ScorePrompt;
  done: number;
  total: number;
  current?: string;
  startedAt?: string;
  error?: string;
  file?: string;
}

export interface ScoreRun {
  file: string;
  version: string;
  label: string;
  model: string;
  variant: string;
  backend: string;
  servedModel: string;
  prompt: ScorePrompt;
  examples?: { approved: number; note: string };
  startedAt: string;
  finishedAt: string;
  grader: { methods: string; note: string };
  passed: number;
  total: number;
}

export interface GrowScores {
  job: ScoreJob;
  current: { id: string; label: string } | null;
  proofsWithCheck: number;
  proofsTotal: number;
  approved: number;
  /** Keyed "<version>" (plain) or "<version> + examples". */
  versions: Record<
    string,
    {
      version: string;
      prompt: ScorePrompt;
      runs: ScoreRun[];
      latest: Array<{ id: string; title: string; verdict: ScoreVerdict; method: "exact" | "judge"; fromThisProof?: number }>;
    }
  >;
}

export async function fetchGrowScores(): Promise<GrowScores> {
  const res = await fetch("/api/grow/scores");
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as GrowScores;
}

export async function startGrowScoring(prompt: ScorePrompt = "plain"): Promise<ScoreJob> {
  const res = await fetch("/api/grow/scores/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt }),
  });
  if (!res.ok) throw new Error(await errorText(res));
  return ((await res.json()) as { job: ScoreJob }).job;
}

export async function cancelGrowScoring(): Promise<ScoreJob> {
  const res = await fetch("/api/grow/scores/cancel", { method: "POST" });
  if (!res.ok) throw new Error(await errorText(res));
  return ((await res.json()) as { job: ScoreJob }).job;
}

/* ---------- Self-training from proofs (server/lib/growStar.ts) ---------- */

export interface StarProof {
  id: string;
  title: string;
  method: "exact" | "judge";
  tries: number;
  passed: number;
  saved: number;
  pair: boolean;
  errors: number;
}

export interface StarJob {
  state: "idle" | "running" | "done" | "failed" | "cancelled";
  k: number;
  temperature: number;
  done: number;
  total: number;
  current?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  proofs: StarProof[];
  saved: number;
  pairs: number;
  model?: string;
}

export async function fetchStar(): Promise<StarJob & { available: { exact: number; judge: number } }> {
  const res = await fetch("/api/grow/star");
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as StarJob & { available: { exact: number; judge: number } };
}

export async function startStar(input: { k: number; temperature: number; exactOnly: boolean; pairs: boolean }): Promise<StarJob> {
  const res = await fetch("/api/grow/star/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(await errorText(res));
  return ((await res.json()) as { job: StarJob }).job;
}

export async function cancelStar(): Promise<StarJob> {
  const res = await fetch("/api/grow/star/cancel", { method: "POST" });
  if (!res.ok) throw new Error(await errorText(res));
  return ((await res.json()) as { job: StarJob }).job;
}

/* ---------- Model engine switch (top bar) ---------- */

/** "external": Strata, on the host, has no switch here. "starting"/"stopping": a change is under way. */
export type EngineState = "running" | "stopped" | "starting" | "stopping" | "missing" | "external" | "unknown";

export interface EngineStatus {
  backend: string | null;
  container: string | null;
  state: EngineState;
  /** Docker's health check while running: "starting" while the model loads, then "healthy". */
  health: string | null;
  /** The model switch or engine start under way, or how the last one ended. */
  switch: { phase: "idle" | "running" | "complete" | "failed"; message: string };
}

export async function fetchEngine(): Promise<EngineStatus> {
  const res = await fetch("/api/engine");
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as EngineStatus;
}

export async function setEngine(action: "start" | "stop"): Promise<EngineStatus> {
  const res = await fetch(`/api/engine/${action}`, { method: "POST" });
  if (!res.ok) throw new Error(await errorText(res));
  return (await res.json()) as EngineStatus;
}
