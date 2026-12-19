/**
 * Checks for the research chat's "keep going past the window" helpers
 * (krull-home/server/lib/growContext.ts). Node 22.18 or newer runs the
 * TypeScript file as it is. From the repo root:
 *
 *     node tools/test_grow_context.mjs
 */
import assert from "node:assert/strict";
import { CONTINUE, compactAt, isOverflow, roughTokens, splitWork, summarize } from "../krull-home/server/lib/growContext.ts";

const u = (content) => ({ role: "user", content });
const a = (content) => ({ role: "assistant", content });
const call = { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "web_search", arguments: "{}" } }] };
const tool = { role: "tool", tool_call_id: "1", content: "found" };

assert.equal(compactAt(1048576), 786432);

// The last tool round stays whole; a single one has nothing before it to sum up.
assert.equal(splitWork([]), null);
assert.equal(splitWork([call, tool]), null);
assert.deepEqual(splitWork([call, tool, call, tool, tool]), { old: [call, tool], kept: [call, tool, tool] });

// A cut-off reply keeps its ending, word for word.
const long = "start" + "m".repeat(9000) + "the end";
const cut = splitWork([a(long), u(CONTINUE)]);
assert.equal(cut.old[0].content, long);
assert.equal(cut.kept.length, 2);
assert.ok(cut.kept[0].content.endsWith("the end") && cut.kept[0].content.length === 4000);
assert.equal(splitWork([a("short"), u(CONTINUE)]), null);

assert.ok(isOverflow("the engine answered HTTP 400: the prompt does not fit: it is 9 tokens and the context is 8"));
assert.ok(isOverflow("request (9 tokens) exceeds the available context size (8 tokens), try increasing it"));
assert.ok(!isOverflow("the engine answered HTTP 500: out of memory"));

// A history larger than one request goes through in steps, each carrying the summary so far, with nothing skipped.
const prompts = [];
const big = [u("A".repeat(9000)), a("B".repeat(9000))];
const out = await summarize(async (p) => (prompts.push(p), `summary ${prompts.length}`), "before", big, 4096);
assert.ok(prompts.length > 1);
assert.equal(out, `summary ${prompts.length}`);
assert.ok(prompts[0].includes("before") && prompts[1].includes("summary 1"));
assert.equal(prompts.join("").match(/A{5,}/g).join("").length, 9000);
assert.equal(prompts.join("").match(/B{5,}/g).join("").length, 9000);
assert.ok(prompts.every((p) => roughTokens([u(p)]) < 4096));
await assert.rejects(summarize(async () => "", "", big, 4096));

console.log("ok");
