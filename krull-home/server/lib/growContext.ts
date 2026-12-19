/**
 * Keeping the research chat (growChat.ts) inside the engine's window, and
 * going past it: when a conversation fills 3/4 of KRULL_CONTEXT, the model
 * gets the whole of it once more with SUM_UP, and a new session starts from
 * that summary and the last question. The last quarter is room for the reply.
 *
 * No imports, so tools/test_grow_context.mjs can load this file as it is.
 */

export interface EngineMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

/** Sent after a reply that ran out of room, so the next one carries on from its last word. */
export const CONTINUE =
  "Your reply was cut off there because it ran out of room. Continue from exactly where it stopped: no apology, no recap, and don't repeat what you already wrote.";
/** The same, when it was still thinking and had written nothing. */
export const CONTINUE_EMPTY =
  "You ran out of room while thinking, before you wrote any answer. Answer now, with less thinking first.";

const KEEP =
  "Keep what the user asked for and decided, the findings with their source numbers like [3] and their links, ids of theories, proofs and papers, what was tried and failed, and what is still open. " +
  "Be specific and invent nothing. At most 1,500 words, as plain notes, with no introduction.";
/** Added after the whole conversation, to get the summary the new session starts from. */
export const SUM_UP =
  "This session has filled its context window, so a new one takes over from here and sees only what you write now. " +
  `Don't answer the question or call tools: sum up everything above so the new session can carry on. ${KEEP}`;

/** How much of a cut-off reply's ending stays word for word when the rest is summed up. */
const TAIL_CHARS = 4000;
/** One summary request reads at most this many tokens; a longer history is summed up in steps. */
const STEP_TOKENS = 100_000;

/** Rough tokens, about 4 characters each, with the overhead of a message. */
export function roughTokens(messages: EngineMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += (m.content ?? "").length + 16;
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  return Math.ceil(chars / 4);
}

/** The size at which the conversation is summed up and a new session starts. */
export function compactAt(context: number): number {
  return Math.floor((context * 3) / 4);
}

/** Whether an engine error says the prompt is larger than the window (Halogen, llama.cpp). */
export function isOverflow(message: string): boolean {
  return /does not fit|too long|exceeds (?:the available )?context/i.test(message);
}

/**
 * Split this reply's own work (tool rounds, or a cut-off reply) into what is
 * summed up and what stays: the last tool round whole, or the ending of a
 * reply that was cut off. Null when there is nothing to sum up.
 */
export function splitWork(work: EngineMessage[]): { old: EngineMessage[]; kept: EngineMessage[] } | null {
  const last = work.at(-1);
  if (!last) return null;
  if (last.role === "user") {
    const reply = work.at(-2);
    const text = reply?.role === "assistant" && !reply.tool_calls ? (reply.content ?? "") : "";
    if (work.length <= 2 && text.length <= TAIL_CHARS) return null;
    const tail: EngineMessage[] = text ? [{ role: "assistant", content: text.slice(-TAIL_CHARS) }] : [];
    return { old: work.slice(0, -1), kept: [...tail, last] };
  }
  const at = work.map((m) => m.role).lastIndexOf("assistant");
  return at > 0 ? { old: work.slice(0, at), kept: work.slice(at) } : null;
}

function transcript(messages: EngineMessage[]): string {
  return messages
    .map((m) => {
      const calls = (m.tool_calls ?? []).map((c) => `\n[called ${c.function.name} ${c.function.arguments}]`).join("");
      const who = m.role === "user" ? "User" : m.role === "tool" ? "Tool result" : "Krull";
      return `${who}: ${m.content ?? ""}${calls}`;
    })
    .join("\n\n");
}

/**
 * The fallback when the conversation no longer fits in one request with
 * SUM_UP: its text goes through in steps, each adding to the summary so far,
 * starting from `previous`. `ask` sends one prompt and returns the answer.
 */
export async function summarize(
  ask: (prompt: string) => Promise<string>,
  previous: string,
  messages: EngineMessage[],
  context: number,
): Promise<string> {
  const text = transcript(messages);
  const step = Math.min(STEP_TOKENS, Math.floor(context / 2)) * 4;
  let summary = previous;
  for (let at = 0; at < text.length; at += step) {
    const next = await ask(
      `Sum up this part of a research conversation between a user and Krull, so Krull can carry on without it. ${KEEP}\n\n` +
        (summary ? `Summary so far (carry it forward):\n${summary}\n\n` : "") +
        `The conversation:\n${text.slice(at, at + step)}`,
    );
    if (!next) throw new Error("the model returned an empty summary of the earlier conversation");
    summary = next;
  }
  return summary;
}
