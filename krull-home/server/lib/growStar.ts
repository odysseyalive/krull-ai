/**
 * "Self-train from proofs": STaR (Self-Taught Reasoner, Zelikman et al.
 * 2022), the model learning from its own successes. For every proof with a
 * Check section (the ones with an "Expected:" line first), the running
 * engine is asked the proof's question K times at a temperature above zero,
 * so the answers differ. Each answer goes through the grader "Score this
 * version" uses (growScore.ts gradeAnswer, not a copy), and the ones that
 * pass are added to training/waiting.jsonl as examples: source the proof,
 * method "star", the model, and grade "exact" (matched the Expected line,
 * trustworthy) or "self" (the model judged its own answer, weak). The user
 * approves or discards each one, as with every other example.
 *
 * A proof Krull never passes is reported, not forced: it is a good
 * candidate for an example the user writes by hand. Nothing is trained here.
 *
 * With pairs on (the default), a proof that got both a pass and a fail also
 * gives one preference pair for DPO (grow.ts addPreferences): the same
 * question, the passing answer as chosen and a failing one as rejected,
 * waiting in training/preferences-waiting.jsonl for the user to approve.
 * Only a clear "fail" counts as rejected, never "unclear" or an error.
 *
 * Nothing is added twice: an answer whose (proof, normalised answer) is
 * already a waiting or approved example is skipped, and so is a pair whose
 * (proof, normalised chosen, normalised rejected) is already a waiting or
 * approved pair. Running self-training again only adds what is new.
 *
 * One job at a time, in the background, cancellable, and never while
 * scoring runs (they share the engine slot in growScore.ts). Each proof's
 * passing answers are one commit, so a cancel keeps what was already saved.
 */
import { readEngineConfig } from "./models.js";
import { GrowInputError, addPreferences, addTrainingExamples, readAllPreferencePairs, readOpenExamples, type Proof } from "./grow.js";
import {
  ANSWER_TOKENS,
  ScoreError,
  answerMessages,
  claimEngineJob,
  complete,
  engine,
  gradeAnswer,
  methodOf,
  proofPrompt,
  releaseEngineJob,
  scorableProofs,
} from "./growScore.js";

export const STAR_MAX_TRIES = 8;
/** The caps PUT /api/grow/training applies. */
const CAP = { question: 4000, answer: 8000 };
const LABEL = "Self-training";

/** The question a self-trained example asks: the proof, and the instruction the scorer gives. */
export function starQuestion(p: Proof): string {
  const ask = "Carry out the check exactly as written, using what you know and the sources listed. Be brief. End with one line of the form 'ANSWER: <short answer>'.";
  const q = proofPrompt(p);
  return `${q.slice(0, CAP.question - ask.length - 2)}\n\n${ask}`;
}

export interface StarProof {
  id: string;
  title: string;
  method: "exact" | "judge";
  tries: number;
  passed: number;
  /** Passing answers added to waiting.jsonl (identical answers are kept once). */
  saved: number;
  /** Passing answers left out because the same answer to this proof is already waiting or approved. */
  known?: number;
  /** A pass-and-fail preference pair was added (pairs on, and both happened). */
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
  /** Every proof asked so far, in order. */
  proofs: StarProof[];
  /** Examples added to waiting.jsonl by this run. */
  saved: number;
  /** Preference pairs added to preferences-waiting.jsonl by this run. */
  pairs: number;
  model?: string;
}

export interface StarInput {
  k?: number;
  temperature?: number;
  /** Only proofs whose Check has an Expected line (exact grade). */
  exactOnly?: boolean;
  /** Also keep a pass-and-fail preference pair per proof (default true). */
  pairs?: boolean;
}

let job: StarJob = { state: "idle", k: 4, temperature: 0.7, done: 0, total: 0, proofs: [], saved: 0, pairs: 0 };
let abort: AbortController | null = null;

function clean(answer: string): string {
  return answer.replace(/\s+$/g, "").slice(0, CAP.answer);
}

/** Two answers that differ only in case or spacing are the same answer. */
function norm(answer: string): string {
  return answer.toLowerCase().replace(/\s+/g, " ").trim();
}

/** The keys of what is already waiting or approved, so a rerun adds only new answers and pairs. */
async function knownKeys(): Promise<{ examples: Set<string>; pairs: Set<string> }> {
  const examples = new Set<string>();
  for (const e of await readOpenExamples()) {
    if (e.source.kind !== "proof") continue;
    const a = e.messages.find((m) => m.role === "assistant")?.content;
    if (a !== undefined) examples.add(`${e.source.id}\0${norm(a)}`);
  }
  const pairs = new Set<string>();
  for (const p of await readAllPreferencePairs()) {
    if (p.source.kind === "proof") pairs.add(`${p.source.id}\0${norm(p.chosen)}\0${norm(p.rejected)}`);
  }
  return { examples, pairs };
}

export async function startStar(input: StarInput): Promise<StarJob> {
  const k = input.k ?? 4;
  const temperature = input.temperature ?? 0.7;
  if (!Number.isInteger(k) || k < 1 || k > STAR_MAX_TRIES) throw new ScoreError(400, `k must be a whole number from 1 to ${STAR_MAX_TRIES}`);
  if (!Number.isFinite(temperature) || temperature < 0.1 || temperature > 1.5) throw new ScoreError(400, "temperature must be from 0.1 to 1.5");
  if (job.state === "running") throw new ScoreError(409, "Self-training is already running.");
  const eng = await engine(await readEngineConfig());
  const all = (await scorableProofs()).proofs;
  // Exact-graded proofs first: their passes are the trustworthy ones.
  const ordered = [...all.filter((p) => methodOf(p).method === "exact"), ...all.filter((p) => methodOf(p).method !== "exact")];
  const proofs = input.exactOnly ? ordered.filter((p) => methodOf(p).method === "exact") : ordered;
  if (!proofs.length) {
    throw new ScoreError(
      409,
      input.exactOnly
        ? "No proof's Check has an Expected line yet. Add one (\"Expected: 42\") so answers can be graded exactly, or include self-graded proofs."
        : "No proof has a Check section yet. Add a proof with a check in the Paper & theories panel.",
    );
  }
  claimEngineJob(LABEL);
  abort = new AbortController();
  const signal = abort.signal;
  const wantPairs = input.pairs !== false;
  job = { state: "running", k, temperature, done: 0, total: proofs.length, startedAt: new Date().toISOString(), proofs: [], saved: 0, pairs: 0, model: eng.model };
  void (async () => {
    try {
      const known = await knownKeys();
      for (const p of proofs) {
        const { method } = methodOf(p);
        const row: StarProof = { id: p.id, title: p.title || p.id, method, tries: 0, passed: 0, saved: 0, pair: false, errors: 0 };
        job = { ...job, proofs: [...job.proofs, row] };
        const passes: string[] = [];
        const fails: string[] = [];
        for (let i = 1; i <= k; i++) {
          job = { ...job, current: `${row.title} (try ${i} of ${k})` };
          row.tries = i;
          try {
            const answer = await complete(eng, answerMessages(p), ANSWER_TOKENS, signal, temperature);
            if (!answer.trim()) continue;
            const g = await gradeAnswer(eng, p, answer, signal);
            const a = clean(answer);
            if (g.verdict === "fail" && !fails.some((f) => norm(f) === norm(a))) fails.push(a);
            if (g.verdict !== "pass") continue;
            row.passed++;
            if (!passes.some((x) => norm(x) === norm(a))) passes.push(a);
          } catch (err) {
            if (signal.aborted) throw err;
            row.errors++;
          }
        }
        const question = starQuestion(p);
        const fresh = passes.filter((a) => !known.examples.has(`${p.id}\0${norm(a)}`));
        row.known = passes.length - fresh.length;
        if (fresh.length) {
          await addTrainingExamples(
            "krull",
            { kind: "proof", id: p.id },
            fresh.map((answer) => ({ question, answer })),
            eng.model,
            { method: "star", grade: method === "exact" ? "exact" : "self" },
          );
          for (const a of fresh) known.examples.add(`${p.id}\0${norm(a)}`);
          row.saved = fresh.length;
          job = { ...job, saved: job.saved + fresh.length };
        }
        // The first pass-and-fail combination not already waiting or approved.
        const pairKey = (c: string, r: string): string => `${p.id}\0${norm(c)}\0${norm(r)}`;
        const pick = wantPairs
          ? passes.flatMap((c) => fails.map((r) => [c, r] as const)).find(([c, r]) => !known.pairs.has(pairKey(c, r)))
          : undefined;
        if (pick) {
          await addPreferences(
            "krull",
            "waiting",
            [{
              prompt: [{ role: "user", content: question }],
              chosen: pick[0],
              rejected: pick[1],
              source: { kind: "proof", id: p.id },
              method: "star",
              grade: method === "exact" ? "exact" : "self",
            }],
            eng.model,
          );
          known.pairs.add(pairKey(pick[0], pick[1]));
          row.pair = true;
          job = { ...job, pairs: job.pairs + 1 };
        }
        job = { ...job, done: job.done + 1 };
      }
      job = { ...job, state: "done", current: undefined, finishedAt: new Date().toISOString() };
    } catch (err) {
      job = signal.aborted
        ? { ...job, state: "cancelled", current: undefined, finishedAt: new Date().toISOString() }
        : {
            ...job,
            state: "failed",
            current: undefined,
            finishedAt: new Date().toISOString(),
            error: err instanceof GrowInputError ? `Stopped: ${err.message}` : (err as Error).message.slice(0, 400),
          };
    } finally {
      abort = null;
      releaseEngineJob(LABEL);
    }
  })();
  return job;
}

export function cancelStar(): StarJob {
  abort?.abort();
  return job;
}

/** The job, and how many proofs it could ask now. */
export async function starStatus(): Promise<StarJob & { available: { exact: number; judge: number } }> {
  const proofs = (await scorableProofs()).proofs;
  const exact = proofs.filter((p) => methodOf(p).method === "exact").length;
  return { ...job, available: { exact, judge: proofs.length - exact } };
}
