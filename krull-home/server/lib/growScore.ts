/**
 * Loop step 8, scoring: the proof suite run against the version the engine
 * has loaded, through its OpenAI API (the way growChat.ts reaches it).
 *
 * For each proof in data/grow/docs/proofs/ whose "## Check" section is not
 * empty, two requests, each in a fresh context at temperature 0:
 *
 *   1. Answer. The model gets the claim, the check, the proof's What and Why
 *      and its Sources list, is asked to carry out the check, and to end
 *      with one line "ANSWER: <short answer>".
 *   2. Grade, one of two ways:
 *      - exact: the Check section names the expected result on a line of
 *        its own ("Expected: 42", "Expected answer: ...", "Answer: ..."). The
 *        model's ANSWER line passes when, lowercased with punctuation and
 *        extra spaces removed, it equals the expected text or holds it as
 *        whole words. No model is asked; this is the strong method.
 *      - judge: otherwise the same model, in a new conversation, is shown the
 *        claim, the check and the answer, and replies with JSON
 *        {"verdict": "pass" | "fail", "reason": "..."}. Anything else is
 *        "unclear", which does not count as a pass.
 *
 * Self-grading is weak, and the result file and the page say so: a model
 * that misunderstands a check will often misjudge its own answer the same
 * way, and judges tend to be lenient with answers that sound like theirs.
 * The score is useful for comparing two versions of the same model on the
 * same proofs, not as an absolute measure. Writing checks with an
 * "Expected:" line makes them exact. lm-evaluation-harness benchmarks are a
 * later option; nothing here runs them.
 *
 * Two ways to ask (the file's "prompt"): "plain", the proof alone, and
 * "examples", where the approved training examples closest to each proof
 * (growExamples.ts) come first as worked examples. The second is what Krull
 * can do today with no training at all, so it is the baseline a LoRA
 * version has to beat; each is its own row on the Scoreboard. An example
 * drawn from the proof being scored can carry its answer (a STaR example
 * always does), and so can a LoRA trained on it: each result counts how
 * many of the examples shown came from that proof.
 *
 * Results: data/grow/scores/<version>/<timestamp>.json, committed to the
 * Grow repo as "Krull (<model>)" like every Grow write (grow.ts), tagged
 * with the version, the model, variant and backend, and the id the engine
 * served. One run at a time, in the background; the page polls its state.
 * Self-training (growStar.ts) asks the same engine the same way and shares
 * the grader; only one of the two runs at a time (claimEngineJob).
 */
import path from "node:path";
import { readEngineConfig, probeEngine, pickEngineModelId, isUncensored, HGN_DIR, type EngineConfig } from "./models.js";
import { readEnvFile, getValue } from "./envFile.js";
import { readApprovedExamples, readGrow, readScoreFiles, saveScoreFile, type Proof, type TrainingExample } from "./grow.js";
import { exampleBudget, exampleTurns, examplesNote, pickExamples } from "./growExamples.js";

const REPO = process.env.KRULL_REPO ?? "/workspace";
/** A thinking model can reason for a long time before its answer. */
const CALL_MS = 10 * 60_000;
const CLIP = 2000;
const VERSION_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;

export class ScoreError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Verdict = "pass" | "fail" | "unclear" | "error";
/** How the proofs were asked: alone, or after the closest approved examples. */
export type ScorePrompt = "plain" | "examples";

export interface ProofResult {
  id: string;
  title: string;
  theory: string;
  method: "exact" | "judge";
  expected?: string;
  answer: string;
  verdict: Verdict;
  reason: string;
  seconds: number;
  /** With examples in the prompt: how many were shown, and how many of those came from this proof. */
  shown?: number;
  fromThisProof?: number;
}

export interface ScoreFile {
  version: string;
  label: string;
  model: string;
  variant: string;
  backend: string;
  servedModel: string;
  /** Absent in files written before there was a choice: "plain". */
  prompt?: ScorePrompt;
  /** With examples in the prompt: how many were approved when the run started. */
  examples?: { approved: number; note: string };
  startedAt: string;
  finishedAt: string;
  grader: { methods: string; note: string };
  passed: number;
  total: number;
  proofs: ProofResult[];
}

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

/* ---------- The version the engine runs ---------- */

/** What the engine runs now: the active import, or the shipped model of its backend. */
export function versionOf(cfg: EngineConfig): { id: string; label: string } | null {
  if (cfg.activeModel) {
    const [id, label] = isUncensored(cfg) ? [`${cfg.activeModel}-ablit`, `${cfg.activeModel} (uncensored)`] : [cfg.activeModel, cfg.activeModel];
    return { id, label };
  }
  if (cfg.backend === "halogen") return { id: HGN_DIR, label: HGN_DIR };
  if (cfg.backend === "llamacpp" || cfg.backend === "strata") {
    const id = `${cfg.model}${cfg.variant ? `-${cfg.variant}` : ""}`;
    return VERSION_RE.test(id) ? { id, label: `${cfg.model} ${cfg.variant}`.trim() } : null;
  }
  return null;
}

export interface Engine {
  url: string;
  headers: Record<string, string>;
  model: string;
  context: number;
}

/** The engine's chat endpoint when it is serving, else a 409 saying why. Same reach as growChat.ts. */
export async function engine(cfg: EngineConfig): Promise<Engine> {
  if (!cfg.backend || !/^https?:\/\//.test(cfg.upstreamUrl)) throw new ScoreError(409, "No engine is set up yet. Run ./krull start on the host.");
  const key = cfg.backend === "strata"
    ? getValue(await readEnvFile(path.join(REPO, ".env")), "KRULL_STRATA_KEY") || undefined
    : undefined;
  const probe = await probeEngine(cfg, key);
  if (probe.status === "loading") throw new ScoreError(409, "The engine is still loading the model. Try again in a minute.");
  const model = pickEngineModelId(probe.modelIds, cfg);
  if (probe.status !== "ready" || !model) throw new ScoreError(409, "The engine isn't running. Turn it on with the Engine switch in the top bar.");
  return {
    url: `${cfg.upstreamUrl.replace(/\/+$/, "")}/chat/completions`,
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    model,
    context: cfg.context ?? 8192,
  };
}

type Msg = { role: "system" | "user" | "assistant"; content: string };

/**
 * One completion, not streamed, with the reasoning removed. No max_tokens:
 * the engine then allows the rest of KRULL_CONTEXT (docker-compose.yml).
 */
export async function complete(eng: Engine, messages: Msg[], signal: AbortSignal, temperature = 0): Promise<string> {
  const res = await fetch(eng.url, {
    method: "POST",
    headers: eng.headers,
    body: JSON.stringify({
      model: eng.model,
      messages,
      temperature,
      stream: false,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_MS)]),
  });
  if (!res.ok) throw new Error(`the engine answered HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  const body = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
  const content = body.choices?.[0]?.message?.content;
  return typeof content === "string" ? content.replace(/<think>[\s\S]*?<\/think>/g, "").trim() : "";
}

/* ---------- Grading ---------- */

/** The expected result a Check section names on a line of its own, or null. */
export function expectedOf(check: string): string | null {
  for (const line of check.split("\n")) {
    const m = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:expected(?:\s+(?:answer|result|output))?|answer)(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+?)\s*$/i.exec(line);
    if (m && m[1].replace(/[`*]/g, "").trim()) return m[1].replace(/[`*]/g, "").trim();
  }
  return null;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}.]+/gu, " ").replace(/\.(?!\d)/g, " ").replace(/\s+/g, " ").trim();
}

/** The model's last "ANSWER:" line, or its last non-empty line. */
export function answerLine(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const tagged = [...lines].reverse().find((l) => /^(?:\*\*)?answer(?:\*\*)?\s*:/i.test(l));
  return (tagged ?? lines.at(-1) ?? "").replace(/^(?:\*\*)?answer(?:\*\*)?\s*:\s*/i, "").replace(/\*\*/g, "").trim();
}

/** Exact match: equal after normalising, or the expected text as whole words of the answer. */
export function exactMatch(expected: string, answer: string): boolean {
  const e = norm(expected);
  const a = norm(answer);
  if (!e) return false;
  return a === e || ` ${a} `.includes(` ${e} `);
}

export const ANSWER_SYSTEM =
  "You are being tested on one claim from your own research notes. Carry out the check exactly as written, " +
  "using what you know and the sources listed. Be brief. End with one line of the form 'ANSWER: <short answer>'.";
const JUDGE_SYSTEM =
  "You grade one answer against a check. Decide whether the answer carries out the check and reaches the result " +
  'the check expects. Reply with JSON only: {"verdict": "pass" or "fail", "reason": "<one sentence>"}.';

export function proofPrompt(p: Proof): string {
  const parts = [`Claim: ${p.claim || p.title}`, `Check: ${p.check}`];
  if (p.what) parts.push(`What it means: ${p.what}`);
  if (p.why) parts.push(`Why it matters: ${p.why}`);
  if (p.sources.length) parts.push(`Sources:\n${p.sources.map((s) => `- ${s}`).join("\n")}`);
  return parts.join("\n\n");
}

export interface Grade {
  method: ProofResult["method"];
  expected?: string;
  verdict: Verdict;
  reason: string;
}

/** The grading method a proof gets: exact when its Check names an expected result. */
export function methodOf(p: Proof): { method: ProofResult["method"]; expected?: string } {
  const expected = expectedOf(p.check);
  return expected ? { method: "exact", expected } : { method: "judge" };
}

/**
 * Grade one answer to a proof: exact match against its Expected line, or the
 * same model as judge in a fresh conversation. Self-training (growStar.ts)
 * keeps only the answers this passes.
 */
export async function gradeAnswer(eng: Engine, p: Proof, answer: string, signal: AbortSignal): Promise<Grade> {
  const m0 = methodOf(p);
  if (m0.expected) {
    const line = answerLine(answer);
    const ok = exactMatch(m0.expected, line);
    return { ...m0, verdict: ok ? "pass" : "fail", reason: ok ? "The ANSWER line matches the expected result." : `The ANSWER line ("${line.slice(0, 120)}") doesn't match "${m0.expected}".` };
  }
  const judged = await complete(
    eng,
    [
      { role: "system", content: JUDGE_SYSTEM },
      { role: "user", content: `Claim: ${p.claim || p.title}\n\nCheck: ${p.check}\n\nAnswer to grade:\n${answer.slice(0, 6000)}` },
    ],
    signal,
  );
  const m = /\{[\s\S]*\}/.exec(judged);
  let verdict: Verdict = "unclear";
  let reason = "The grader's reply wasn't the JSON it was asked for.";
  if (m) {
    try {
      const j = JSON.parse(m[0]) as { verdict?: unknown; reason?: unknown };
      if (j.verdict === "pass" || j.verdict === "fail") verdict = j.verdict;
      if (typeof j.reason === "string" && j.reason.trim()) reason = j.reason.trim().slice(0, 400);
    } catch {
      /* unclear */
    }
  }
  return { ...m0, verdict, reason };
}

/** The messages that ask one proof, with any worked examples first. */
export function answerMessages(p: Proof, examples: TrainingExample[] = []): Msg[] {
  const system = examples.length ? `${ANSWER_SYSTEM}\n\n${examplesNote(examples.length)}` : ANSWER_SYSTEM;
  return [{ role: "system", content: system }, ...exampleTurns(examples), { role: "user", content: proofPrompt(p) }];
}

async function scoreProof(eng: Engine, p: Proof, signal: AbortSignal, approved: TrainingExample[] | null): Promise<ProofResult> {
  const t0 = Date.now();
  const m0 = methodOf(p);
  const shown = approved ? pickExamples(proofPrompt(p), approved, exampleBudget(eng.context)) : [];
  const base = {
    id: p.id,
    title: p.title || p.id,
    theory: p.theory,
    ...m0,
    ...(approved ? { shown: shown.length, fromThisProof: shown.filter((e) => e.source.kind === "proof" && e.source.id === p.id).length } : {}),
  };
  let answer = "";
  try {
    answer = await complete(eng, answerMessages(p, shown), signal);
    const g = await gradeAnswer(eng, p, answer, signal);
    return { ...base, answer: answer.slice(0, CLIP), verdict: g.verdict, reason: g.reason, seconds: Math.round((Date.now() - t0) / 1000) };
  } catch (err) {
    if (signal.aborted) throw err;
    return { ...base, answer: answer.slice(0, CLIP), verdict: "error", reason: (err as Error).message.slice(0, 300), seconds: Math.round((Date.now() - t0) / 1000) };
  }
}

/* ---------- One engine job at a time: scoring here, or self-training (growStar.ts) ---------- */

let engineJob: string | null = null;

/** Take the engine for a long job, or a 409 naming the one that has it. */
export function claimEngineJob(label: string): void {
  if (engineJob) throw new ScoreError(409, `${engineJob} is running. Wait for it to finish, or cancel it.`);
  engineJob = label;
}

export function releaseEngineJob(label: string): void {
  if (engineJob === label) engineJob = null;
}

/* ---------- The run, in the background ---------- */

let job: ScoreJob = { state: "idle", done: 0, total: 0 };
let abort: AbortController | null = null;

/** Proofs that can be scored: present on disk with a Check section. */
export async function scorableProofs(): Promise<{ proofs: Proof[]; all: number }> {
  const grow = await readGrow();
  const all = grow.project.theories.flatMap((t) => t.proofs).filter((p) => !p.missing);
  return { proofs: all.filter((p) => p.check.trim()), all: all.length };
}

function stamp(d: Date): string {
  return d.toISOString().replace(/\.\d+Z$/, "Z").replace(/:/g, "-");
}

const LABEL = "Scoring";

/**
 * Start scoring the loaded version, plain or with examples in the prompt.
 * Refused (409) while it or self-training runs, with no engine, with no
 * proof to run, or (examples) with no approved example.
 */
export async function startScoring(prompt: ScorePrompt = "plain"): Promise<ScoreJob> {
  if (job.state === "running") throw new ScoreError(409, "A scoring run is already going.");
  const cfg = await readEngineConfig();
  const version = versionOf(cfg);
  if (!version) throw new ScoreError(409, "Krull can't tell which version the engine runs (KRULL_ACTIVE_MODEL, KRULL_BACKEND in .env).");
  const eng = await engine(cfg);
  const { proofs } = await scorableProofs();
  if (!proofs.length) throw new ScoreError(409, "No proof has a Check section yet. Add a proof with a check in the Paper & theories panel.");
  const approved = prompt === "examples" ? await readApprovedExamples() : null;
  if (approved && !approved.length) throw new ScoreError(409, "There are no approved examples to show yet. Approve some in the Training set panel first.");
  claimEngineJob(LABEL);
  abort = new AbortController();
  const signal = abort.signal;
  const started = new Date();
  job = { state: "running", version: version.id, prompt, done: 0, total: proofs.length, startedAt: started.toISOString() };
  void (async () => {
    const results: ProofResult[] = [];
    try {
      for (const p of proofs) {
        job = { ...job, current: p.title || p.id };
        results.push(await scoreProof(eng, p, signal, approved));
        job = { ...job, done: results.length };
      }
      const passed = results.filter((r) => r.verdict === "pass").length;
      const exact = results.filter((r) => r.method === "exact").length;
      const file: ScoreFile = {
        version: version.id,
        label: version.label,
        model: cfg.model,
        variant: cfg.variant,
        backend: cfg.backend ?? "",
        servedModel: eng.model,
        prompt,
        ...(approved
          ? {
              examples: {
                approved: approved.length,
                note: "Before each proof, the approved training examples that share the most words with it were shown as worked examples. No weights changed: this is the baseline a trained version has to beat. An example drawn from the proof itself can carry its answer; fromThisProof counts those.",
              },
            }
          : {}),
        startedAt: started.toISOString(),
        finishedAt: new Date().toISOString(),
        grader: {
          methods: `${exact} exact match, ${results.length - exact} judged by the same model`,
          note: "Judged proofs are self-graded by the model under test, which is weak evidence; compare versions on the same proofs rather than reading the number on its own.",
        },
        passed,
        total: results.length,
        proofs: results,
      };
      const rel = `scores/${version.id}/${stamp(started)}.json`;
      await saveScoreFile(rel, JSON.stringify(file, null, 2) + "\n", `${version.id}${approved ? " with examples" : ""} ${passed}/${results.length} proofs`);
      job = { ...job, state: "done", current: undefined, file: rel };
    } catch (err) {
      job = signal.aborted
        ? { ...job, state: "cancelled", current: undefined }
        : { ...job, state: "failed", current: undefined, error: (err as Error).message.slice(0, 400) };
    } finally {
      abort = null;
      releaseEngineJob(LABEL);
    }
  })();
  return job;
}

export function cancelScoring(): ScoreJob {
  abort?.abort();
  return job;
}

/* ---------- What the Scoreboard shows ---------- */

export interface VersionScores {
  /** The version (data/models folder name) and how it was asked; the key is "<version>" or "<version> + examples". */
  version: string;
  prompt: ScorePrompt;
  /** Newest first. */
  runs: Array<Omit<ScoreFile, "proofs"> & { file: string }>;
  /** The newest run's per-proof verdicts, for the comparison. */
  latest: Array<Pick<ProofResult, "id" | "title" | "verdict" | "method" | "fromThisProof">>;
}

export interface ScoresPayload {
  job: ScoreJob;
  current: { id: string; label: string } | null;
  proofsWithCheck: number;
  proofsTotal: number;
  /** Approved examples now: "with examples in the prompt" needs at least one. */
  approved: number;
  versions: Record<string, VersionScores>;
}

function parseScore(text: string): ScoreFile | null {
  try {
    const v = JSON.parse(text) as ScoreFile;
    if (typeof v.version !== "string" || !Array.isArray(v.proofs) || typeof v.finishedAt !== "string") return null;
    return v;
  } catch {
    return null;
  }
}

export async function readScores(): Promise<ScoresPayload> {
  const [cfg, files, proofs] = await Promise.all([readEngineConfig(), readScoreFiles(), scorableProofs()]);
  const versions: Record<string, VersionScores & { latestAt: string }> = {};
  for (const [rel, text] of Object.entries(files)) {
    const s = parseScore(text);
    const dir = rel.split("/")[1];
    if (!s || s.version !== dir) continue;
    const { proofs: results, ...summary } = s;
    const prompt: ScorePrompt = summary.prompt === "examples" ? "examples" : "plain";
    const key = prompt === "examples" ? `${dir} + examples` : dir;
    const v = (versions[key] ??= { version: dir, prompt, runs: [], latest: [], latestAt: "" });
    v.runs.push({ ...summary, prompt, file: rel });
    if (summary.finishedAt >= v.latestAt) {
      v.latestAt = summary.finishedAt;
      v.latest = results.map((r) => ({
        id: r.id,
        title: r.title,
        verdict: r.verdict,
        method: r.method,
        ...(r.fromThisProof ? { fromThisProof: r.fromThisProof } : {}),
      }));
    }
  }
  for (const v of Object.values(versions)) v.runs.sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
  const approved = (await readApprovedExamples()).length;
  return { job, current: versionOf(cfg), proofsWithCheck: proofs.proofs.length, proofsTotal: proofs.all, approved, versions };
}
