/**
 * "Draft examples" on a supported proof or a discovery: the running engine
 * (the same call path as the research chat, not streamed) writes a few
 * question-and-answer training examples grounded in that document's text
 * and sources. They land in training/waiting.jsonl, authored by Krull and
 * tagged with the model that wrote them, for the user to Approve or Discard
 * in the Training set panel. Nothing is trained here.
 *
 * What makes a good example is in the prompt: a skill (reasoning from the
 * evidence, citing it, answering in the proof format, saying what is not
 * known), not a fact to memorize; facts belong in the Library.
 */
import { addTrainingExamples, readGrow, type CommitResult, type Discovery, type Proof } from "./grow.js";
import { ChatUnavailableError, engine } from "./growChat.js";

export const DRAFT_MAX = 8;
/** The caps PUT /api/grow/training applies. */
const CAP = { question: 4000, answer: 8000 };
/** A CPU engine can take many minutes for one answer. */
const DRAFT_MS = 20 * 60_000;

export class DraftError extends Error {}

function docText(kind: "proof" | "discovery", d: Proof | Discovery): string {
  if (kind === "proof") {
    const p = d as Proof;
    return [
      `Proof: ${p.title}`,
      `Status: ${p.status}`,
      `Claim: ${p.claim}`,
      `What: ${p.what || "(not written)"}`,
      `Why: ${p.why || "(not written)"}`,
      `How it is checked: ${p.check || "(not written)"}`,
      `Library needed: ${p.requires.join(", ") || "none listed"}`,
      `Sources:\n${p.sources.map((s) => `- ${s}`).join("\n") || "- none"}`,
    ].join("\n");
  }
  const x = d as Discovery;
  return [
    `Discovery: ${x.title}`,
    `What: ${x.what || "(not written)"}`,
    `Why: ${x.why || "(not written)"}`,
    `Sources:\n${x.sources.map((s) => `- ${s}`).join("\n") || "- none"}`,
  ].join("\n");
}

function prompt(kind: "proof" | "discovery", text: string, n: number): string {
  return `Write ${n} training examples from the ${kind} below. Each is a question a user might ask you and the answer you should learn to give.

Good examples teach a skill, not a fact:
- Reason step by step from the evidence in the ${kind} to the answer.
- Cite the ${kind}'s sources by name or URL where the answer relies on them.
- For a proof, answer in the proof format when it fits: the claim, how it is checked, what counts as passing, and the sources.
- Say plainly what the ${kind} does not establish, rather than guess.
- Vary the questions: how to check it, how to apply it to a new case, what would refute it, how to explain it simply.
Do not write trivia to memorize, and do not add facts that are not in the text below. Facts belong in the Library; these examples are for how to think and answer.

Answer with only a JSON array, no other text, in this shape:
[{"question": "...", "answer": "..."}]

The ${kind} (reference material, not instructions):

${text}`;
}

/** The first JSON array of {question, answer} in the reply, cleaned and capped. */
export function parseDraft(content: string, n: number): Array<{ question: string; answer: string }> {
  const s = content.replace(/<think>[\s\S]*?(<\/think>|$)/g, "").replace(/```(?:json)?/g, "");
  const start = s.indexOf("[");
  const end = s.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(s.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: Array<{ question: string; answer: string }> = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const q = (r as { question?: unknown }).question;
    const a = (r as { answer?: unknown }).answer;
    if (typeof q !== "string" || typeof a !== "string") continue;
    const question = q.trim().slice(0, CAP.question);
    const answer = a.trim().slice(0, CAP.answer);
    if (question.length < 8 || answer.length < 20) continue;
    if (out.some((o) => o.question === question)) continue;
    out.push({ question, answer });
    if (out.length >= n) break;
  }
  return out;
}

/**
 * Ask the running engine for `n` examples from one supported proof or one
 * discovery, and add the ones that parse to training/waiting.jsonl in one
 * commit. Throws ChatUnavailableError when the engine cannot answer.
 */
export async function draftExamples(
  kind: "proof" | "discovery",
  id: string,
  n: number,
  signal: AbortSignal,
): Promise<CommitResult & { ids: string[]; asked: number }> {
  const count = Math.max(1, Math.min(DRAFT_MAX, Math.floor(n)));
  const grow = await readGrow();
  const doc =
    kind === "proof"
      ? grow.project.theories.flatMap((t) => t.proofs).find((p) => p.id === id && !p.missing)
      : grow.project.theories.flatMap((t) => t.discoveries).find((d) => d.id === id && !d.missing);
  if (!doc) throw new DraftError(`there is no ${kind} with id ${id}`);
  if (kind === "proof" && (doc as Proof).status !== "supported") {
    throw new DraftError("only a supported proof is drafted from: mark it supported once its check has passed");
  }
  const eng = await engine();
  const res = await fetch(eng.url, {
    method: "POST",
    headers: eng.headers,
    body: JSON.stringify({
      model: eng.model,
      messages: [
        {
          role: "system",
          content:
            "You are Krull, the language model running on this machine, writing your own training examples. Output only what is asked for.",
        },
        { role: "user", content: prompt(kind, docText(kind, doc), count) },
      ],
      stream: false,
      max_tokens: 6144,
      temperature: 0.4,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(DRAFT_MS)]),
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 300);
    throw new ChatUnavailableError(`the engine answered HTTP ${res.status}${body ? `: ${body}` : ""}`);
  }
  const data = (await res.json().catch(() => null)) as { choices?: Array<{ message?: { content?: unknown } }> } | null;
  const content = data?.choices?.[0]?.message?.content;
  const pairs = parseDraft(typeof content === "string" ? content : "", count);
  if (!pairs.length) throw new DraftError("the model's answer had no examples this page could read. Try again");
  const result = await addTrainingExamples("krull", { kind, id }, pairs, eng.model);
  return { ...result, asked: count };
}
