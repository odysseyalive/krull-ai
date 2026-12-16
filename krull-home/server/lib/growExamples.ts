/**
 * Examples in the prompt: approved training examples shown to Krull as
 * worked examples before it answers, with no training at all. The same
 * question-and-answer pairs a LoRA run would learn from are put in front of
 * the question as earlier turns (few-shot prompting), so the effect can be
 * seen and scored today, and any trained version has this to beat.
 *
 * Which examples: the ones that share the most words with the question, by
 * a small tf-idf over the approved examples (the scoring growPapers.ts uses
 * for the research shelf: (1 + log tf) * log(1 + N / df), times the number of
 * query words matched). An example that shares no word is never shown, so
 * an unrelated question gets none. They are kept under a budget of an
 * eighth of the engine's context (4 characters a token, roughly), at most
 * PER_QUESTION of them, best first.
 *
 * Where: the Autopoiesis chat (growChat.ts) when grow.json's
 * settings.promptExamples is on, and "Score this version, with examples in
 * the prompt" (growScore.ts) whatever the setting. Open WebUI and the SSE
 * proxy (Claude Code) don't use them: neither can read data/grow, which
 * would take a new mount or an API call from those containers into Krull
 * Home, and a filter on each path. Left for later.
 */
import { readApprovedExamples, readGrowSettings, type TrainingExample } from "./grow.js";
import { readEngineConfig } from "./models.js";

/** At most this many examples before one question. */
export const PER_QUESTION = 6;
/** An example longer than this is cut where it is shown (the file keeps it whole). */
const EXAMPLE_CHARS = 6000;

const STOP = new Set(
  ("the and for are but not you your with this that from have has had was were will would can could should " +
    "what when where which who whom why how all any each its it's into onto than then them they their there " +
    "these those our out over under about above after before also just only very more most some such does did " +
    "done being been one two may might must shall let use used using via per").split(" "),
);

/** Lowercased words of three or more letters or digits, without the most common English ones. */
export function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !STOP.has(w));
}

/** The budget, in characters, for examples before one question: an eighth of the context. */
export function exampleBudget(contextTokens: number): number {
  return Math.max(1000, Math.min(24_000, Math.floor((contextTokens * 4) / 8)));
}

function pair(e: TrainingExample): { question: string; answer: string } {
  const question = e.messages.find((m) => m.role === "user")?.content ?? "";
  const answer = [...e.messages].reverse().find((m) => m.role === "assistant")?.content ?? "";
  return { question: question.slice(0, EXAMPLE_CHARS), answer: answer.slice(0, EXAMPLE_CHARS) };
}

/**
 * The approved examples most relevant to `query`, best first, that fit in
 * `budget` characters together. Pure: the tests and both callers use it.
 */
export function pickExamples(query: string, examples: TrainingExample[], budget: number, max = PER_QUESTION): TrainingExample[] {
  const terms = [...new Set(words(query))];
  if (!terms.length || !examples.length) return [];
  const docs = examples.map((e) => {
    const p = pair(e);
    const tf = new Map<string, number>();
    for (const w of words(`${p.question}\n${p.answer}`)) tf.set(w, (tf.get(w) ?? 0) + 1);
    return { e, tf, size: p.question.length + p.answer.length };
  });
  const df = new Map<string, number>();
  for (const t of terms) df.set(t, docs.filter((d) => d.tf.has(t)).length);
  const scored: Array<{ score: number; d: (typeof docs)[number] }> = [];
  for (const d of docs) {
    let score = 0;
    let matched = 0;
    for (const t of terms) {
      const n = d.tf.get(t);
      if (!n) continue;
      matched++;
      score += (1 + Math.log(Math.min(n, 50))) * Math.log(1 + docs.length / (df.get(t) ?? 1));
    }
    if (score > 0) scored.push({ score: score * matched, d });
  }
  scored.sort((a, b) => b.score - a.score);
  const out: TrainingExample[] = [];
  let used = 0;
  for (const { d } of scored) {
    if (out.length >= max) break;
    if (used + d.size > budget) continue; // a smaller one further down may still fit
    used += d.size;
    out.push(d.e);
  }
  return out;
}

/** Picked examples as earlier turns: the question as the user's, the approved answer as Krull's. */
export function exampleTurns(picked: TrainingExample[]): Array<{ role: "user" | "assistant"; content: string }> {
  return picked.flatMap((e) => {
    const p = pair(e);
    return [
      { role: "user" as const, content: p.question },
      { role: "assistant" as const, content: p.answer },
    ];
  });
}

/** The line the chat's and the scorer's system prompts get when examples come first. */
export function examplesNote(n: number): string {
  return `The first ${n === 1 ? "exchange" : `${n} exchanges`} below ${n === 1 ? "is a worked example" : "are worked examples"} the user approved for how you should answer, not part of this conversation. Answer the real question the way they do: the same reasoning, citing and format, with facts from this conversation and your tools.`;
}

/** What the Training set panel shows about the setting. */
export interface PromptExamplesInfo {
  on: boolean;
  approved: number;
  perQuestion: number;
  /** The budget for examples before one question, in tokens (roughly), and the engine context it comes from. */
  budgetTokens: number;
  context: number;
}

export async function promptExamplesInfo(): Promise<PromptExamplesInfo> {
  const [settings, approved, cfg] = await Promise.all([readGrowSettings(), readApprovedExamples(), readEngineConfig()]);
  const context = cfg.context ?? 8192;
  return {
    on: !!settings.promptExamples,
    approved: approved.length,
    perQuestion: PER_QUESTION,
    budgetTokens: Math.round(exampleBudget(context) / 4),
    context,
  };
}
