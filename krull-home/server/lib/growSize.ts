/**
 * How big a Grow proof is, against the one budget every Grow prompt shares
 * (plan part 14): an eighth of the smallest context Krull supports. Not the
 * current KRULL_CONTEXT, so a smaller context never turns existing proofs
 * into "split this proof" overnight.
 *
 * The count comes from the engine's tokenizer when it answers, and from an
 * estimate that errs high when it does not. The engine being down, slow or
 * without a tokenizer is normal, so every failure falls back to the
 * estimate and never fails the page.
 */
import crypto from "node:crypto";
import { readEngineConfig } from "./models.js";

/**
 * The smallest context Krull runs: Strata's compact pack on a 6-11 GiB GPU
 * gets 32768 (scripts/detect-backend.sh, the "-ge 6" branch). Derived from
 * there; the plan names the rule, not the number.
 */
export const MIN_SUPPORTED_CONTEXT = 32768;
export const PROOF_TOKEN_LIMIT = MIN_SUPPORTED_CONTEXT / 8;

export interface ProofSize {
  tokens: number;
  /** "tokenizer": counted by the running engine. "estimate": it did not answer. */
  method: "tokenizer" | "estimate";
  limit: number;
  over: boolean;
}

/** About 3.5 characters per token, rounded up: higher than the usual 4, so it errs toward "split". */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

const TOKENIZE_TIMEOUT_MS = 1500;
/** After a failure, skip the tokenizer for this long, so a down engine costs one timeout, not one per proof. */
const DOWN_FOR_MS = 30_000;
const CACHE_MAX = 500;

let downUntil = 0;
/** "<tokenize url>|<model>|<sha256 of text>" -> token count. */
const counts = new Map<string, number>();

/**
 * llama-server's tokenizer sits at the server root (POST /tokenize
 * {content} -> {tokens: [...]}), beside the /v1 API that UPSTREAM_URL
 * names. Null when UPSTREAM_URL is not an http(s) URL.
 */
export function tokenizeUrl(upstreamUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(upstreamUrl);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.pathname = u.pathname.replace(/\/+$/, "").replace(/\/v1$/, "") + "/tokenize";
  u.search = "";
  u.hash = "";
  return u.href;
}

async function tokenize(url: string, text: string): Promise<number | null> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // parse_special false: a proof's text is counted as plain text.
      body: JSON.stringify({ content: text, add_special: false, parse_special: false }),
      signal: AbortSignal.timeout(TOKENIZE_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { tokens?: unknown };
    return Array.isArray(body.tokens) ? body.tokens.length : null;
  } catch {
    return null;
  }
}

/** The size of each text, in order. Never throws. */
export async function measureTexts(texts: string[]): Promise<ProofSize[]> {
  let url: string | null = null;
  let model = "";
  if (texts.length && Date.now() >= downUntil) {
    try {
      const cfg = await readEngineConfig();
      url = tokenizeUrl(cfg.upstreamUrl);
      model = cfg.model;
    } catch {
      url = null;
    }
  }
  const out: ProofSize[] = [];
  for (const text of texts) {
    let tokens: number | null = null;
    if (url && Date.now() >= downUntil) {
      const key = `${url}|${model}|${crypto.createHash("sha256").update(text).digest("hex")}`;
      tokens = counts.get(key) ?? null;
      if (tokens === null) {
        tokens = await tokenize(url, text);
        if (tokens === null) {
          downUntil = Date.now() + DOWN_FOR_MS;
        } else {
          if (counts.size >= CACHE_MAX) counts.delete(counts.keys().next().value as string);
          counts.set(key, tokens);
        }
      }
    }
    const method = tokens === null ? "estimate" : "tokenizer";
    const n = tokens ?? estimateTokens(text);
    out.push({ tokens: n, method, limit: PROOF_TOKEN_LIMIT, over: n > PROOF_TOKEN_LIMIT });
  }
  return out;
}
