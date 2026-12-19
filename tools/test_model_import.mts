/**
 * Checks krull-home/server/lib/modelImport.ts on GGUFs and on Mistral 5 Nano
 * (Crucible): which file becomes the model, which the draft, what is refused,
 * and what a switch changes. Imports into a temp folder; no network, no Docker. Run, with
 * krull-home's packages installed:
 *
 *     cd krull-home && npx tsx ../tools/test_model_import.mts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "krull-import-"));
process.on("exit", () => fs.rmSync(repo, { recursive: true, force: true }));
fs.mkdirSync(path.join(repo, "data"));
fs.writeFileSync(path.join(repo, ".env"), "");
process.env.KRULL_REPO = repo;
fs.cpSync(new URL("../scripts", import.meta.url).pathname, path.join(repo, "scripts"), { recursive: true });
const lib = await import("../krull-home/server/lib/modelImport.js");

let passed = 0;
async function check(name: string, run: () => void | Promise<void>): Promise<void> {
  await run();
  passed++;
  console.log(`ok   ${name}`);
}
const files = (o: Record<string, number>) => Object.entries(o).map(([p, bytes]) => ({ path: p, bytes }));
const refused = (o: Record<string, number>, why: RegExp) => assert.throws(() => lib.classify(files(o)), why);

await check("one GGUF: no draft", () => {
  const c = lib.classify(files({ "m-Q4_K_M.gguf": 100 }));
  assert.equal(c.main, "m-Q4_K_M.gguf");
  assert.equal(c.draft, undefined);
});
await check("the draft is never the main file, whatever the order or the name", () => {
  for (const d of ["a-draft.gguf", "A-DFlash-Q4_K.gguf", "dflash2-a.gguf", "x.drafter.gguf", "m-eagle3.gguf", "mtp-m.gguf", "m-speculator.dspark.gguf"]) {
    for (const o of [{ [d]: 5, "m.gguf": 100, "mmproj-m.gguf": 7 }, { "mmproj-m.gguf": 7, "m.gguf": 100, [d]: 5 }]) {
      const c = lib.classify(files(o));
      assert.equal(c.main, "m.gguf", d);
      assert.equal(c.draft, d);
      assert.equal(c.files.length, 3);
    }
  }
});
await check("a split model with a draft beside it", () => {
  const c = lib.classify(files({ "m-dflash.gguf": 5, "m-00002-of-00002.gguf": 50, "m-00001-of-00002.gguf": 50 }));
  assert.equal(c.main, "m-00001-of-00002.gguf");
  assert.equal(c.draft, "m-dflash.gguf");
});
await check("ordinary names are not drafts", () => {
  for (const n of ["Overdraft-7B.gguf", "Qwen3-MTP-Q4.gguf", "eagle-7b.gguf", "draftsman-8b.gguf"]) {
    assert.equal(lib.classify(files({ [n]: 100 })).main, n);
  }
});
await check("refused: a draft alone, two drafts, a draft as big as the model, two models, a bad name", () => {
  refused({ "m-dflash.gguf": 5 }, /only has a draft model/);
  refused({ "m-dflash.gguf": 5, "mmproj.gguf": 5 }, /only has a draft model/);
  refused({ "m.gguf": 100, "a-draft.gguf": 5, "b-draft.gguf": 5 }, /2 draft model files/);
  refused({ "m.gguf": 5, "big-draft.gguf": 100 }, /not smaller than the model/);
  refused({ "m.gguf": 100, "small.gguf": 5 }, /needs "draft" in its name/);
  refused({ "m.gguf": 100, "my draft.gguf": 5 }, /characters Krull cannot use/);
  refused({ "m.gguf": 100, "x-draft-$(id).gguf": 5 }, /characters Krull cannot use/);
});

const gguf = (arch: string, size: number): Buffer => {
  const text = (s: string) => {
    const n = Buffer.alloc(8);
    n.writeBigUInt64LE(BigInt(s.length));
    return Buffer.concat([n, Buffer.from(s)]);
  };
  const head = Buffer.from("GGUF\x03\0\0\0\0\0\0\0\0\0\0\0\x01\0\0\0\0\0\0\0", "latin1");
  return Buffer.concat([head, text("general.architecture"), Buffer.from([8, 0, 0, 0]), text(arch), Buffer.alloc(size)]);
};
async function importAll(name: string, content: Record<string, Buffer>): Promise<{ state: string; error: string | null; notes: string[] }> {
  const list = Object.entries(content).map(([p, b]) => ({ path: p, bytes: b.length }));
  const { id } = await lib.startImport({ name, files: list }, true);
  for (const [p, b] of Object.entries(content)) await lib.writeSlice(id!, p, 0, b.length, Readable.from([b]));
  await lib.finishImport(id!);
  for (;;) {
    const s = await lib.importStatus(id!);
    if (s.state !== "verifying") {
      if (s.state === "failed") await lib.cancelImport(id!);
      return s;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}
await check("an import writes the draft into krull-model.json", async () => {
  const s = await importAll("with-draft", { "m-dflash.gguf": gguf("dflash", 10), "m.gguf": gguf("llama", 999) });
  assert.equal(s.state, "done", s.error ?? "");
  const m = JSON.parse(fs.readFileSync(path.join(repo, "data/models/with-draft/krull-model.json"), "utf8"));
  assert.equal(m.main, "m.gguf");
  assert.equal(m.draft, "m-dflash.gguf");
});
await check("a draft model under an ordinary name is refused by its metadata", async () => {
  const s = await importAll("hidden-draft", { "innocent.gguf": gguf("dflash", 999) });
  assert.equal(s.state, "failed");
  assert.match(s.error ?? "", /is a draft model \(dflash\)/);
  assert.ok(!fs.existsSync(path.join(repo, "data/models/hidden-draft")));
});

/* ---------- What the files say about themselves ---------- */

type Dims = Record<string, number[]>;
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const u32 = (n: number) => u64(n).subarray(0, 4);
const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
/** A whole small GGUF: text and number metadata, F32 tensors that share their data. */
const real = (kv: Record<string, string | number>, tensors: Dims = {}, size = 64): Buffer =>
  Buffer.concat([
    Buffer.from("GGUF"), u32(3), u64(Object.keys(tensors).length), u64(Object.keys(kv).length),
    ...Object.entries(kv).map(([k, v]) => Buffer.concat([str(k), typeof v === "string" ? Buffer.concat([u32(8), str(v)]) : Buffer.concat([u32(4), u32(v)])])),
    ...Object.entries(tensors).map(([k, d]) => Buffer.concat([str(k), u32(d.length), ...d.map(u64), u32(0), u64(0)])),
    Buffer.alloc(size),
  ]);
const W = "blk.0.attn_output.weight";
const MODEL = real({ "general.architecture": "llama", "general.name": "Base 8B", "llama.context_length": 8192, "llama.block_count": 2, "llama.embedding_length": 64, "llama.attention.head_count": 4 }, { [W]: [64, 64] }, 9000);
const DRAFT = real({ "general.architecture": "dflash", "dflash.context_length": 8192, "dflash.block_count": 1, "dflash.embedding_length": 64, "dflash.attention.head_count": 4 });
const VISION = real({ "general.architecture": "clip", "general.type": "mmproj" });
const loraOf = (name: string, arch = "llama", width = 64) =>
  real({ "general.architecture": arch, "general.type": "adapter", "adapter.type": "lora", ...(name ? { "general.name": name } : {}) }, { [`${W}.lora_a`]: [width, 2], [`${W}.lora_b`]: [2, 64] });
/** What the page sends: the list as one JSON line, then each file's first bytes. */
const look = (name: string, content: Record<string, Buffer>, open = false, head = (b: Buffer) => b.length) => {
  const list = Object.entries(content).map(([p, b]) => ({ path: p, bytes: b.length, head: head(b) }));
  return lib.startImport(Readable.from([Buffer.from(`${JSON.stringify({ name, files: list })}\n`), ...Object.values(content).map((b) => b.subarray(0, head(b)))]), open);
};
const leftovers = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("krull-look-"));
const before = leftovers();

await check("preview: misnamed draft and vision files, a LoRA in a subfolder, and what the machine will do", async () => {
  const p = await look("seen", { "big.gguf": MODEL, "fast.gguf": DRAFT, "eyes.gguf": VISION, "more/a.gguf": loraOf("Base 8B Abliterated LoRA"), "style.gguf": loraOf("Pirate talk") });
  assert.deepEqual([p.main, p.draft, p.mmproj], ["big.gguf", "fast.gguf", "eyes.gguf"]);
  assert.deepEqual(p.loras!.map((l) => [l.path, l.name, l.uncensored]).sort(), [["more/a.gguf", "Base 8B Abliterated LoRA", true], ["style.gguf", "Pirate talk", false]]);
  assert.match(p.verdict.why, /^Runs (on your [CG]PU )?with llama\.cpp.* Found: draft model, image support, uncensored add-on, 1 other add-on\.$/);
  assert.ok(!fs.existsSync(path.join(repo, "data/models/seen")));
});
await check("preview: a LoRA for another model, of another size, or damaged is left out with the reason, and not copied", async () => {
  for (const [bad, why] of [[loraOf("x", "qwen4"), /another kind of model \(qwen4; this one is llama\)/], [loraOf("x", "llama", 48), /another size/], [loraOf("x").subarray(0, 90), /cannot be read/]] as const) {
    const p = await look("unfit", { "m.gguf": MODEL, "x-lora.gguf": bad });
    assert.equal(p.main, "m.gguf");
    assert.ok(!p.loras?.length);
    assert.match(p.notes.join(" "), why);
    assert.deepEqual(p.files.map((f) => f.path), ["m.gguf"]);
  }
});
await check("preview: a PEFT add-on is named and explained; alone, or a LoRA alone, is refused", async () => {
  const peft = { "lora/adapter_model.safetensors": Buffer.from("x"), "lora/adapter_config.json": Buffer.from('{"peft_type":"LORA"}') };
  const p = await look("peft", { "m.gguf": MODEL, ...peft });
  assert.match(p.notes.join(" "), /adapter_model\.safetensors is a LoRA add-on in Hugging Face \(PEFT\) format.*GGUF/);
  assert.ok(!p.files.some((f) => f.path.endsWith(".safetensors")));
  await assert.rejects(look("peft", peft), /\(PEFT\) format, not a model/);
  await assert.rejects(look("alone", { "innocent.gguf": loraOf("x") }), /only has a LoRA add-on \(innocent\.gguf\)/);
  refused({ "adapter_model.bin": 5, "adapter_config.json": 5 }, /\(PEFT\) format, not a model/);
});
await check("preview: damaged model headers and wrong bodies are refused plainly, and nothing is left behind", async () => {
  await assert.rejects(look("bad", { "m.gguf": MODEL.subarray(0, 60) }), /"m\.gguf" cannot be read as a GGUF file: cut short/);
  await assert.rejects(look("bad", { "m.gguf": Buffer.alloc(900) }), /not a GGUF file/);
  const raw = (line: string, ...rest: string[]) => lib.startImport(Readable.from([line, ...rest].map((x) => Buffer.from(x))), false);
  await assert.rejects(raw("{"), /file list is missing/);
  await assert.rejects(raw("nonsense\n"), /not JSON/);
  await assert.rejects(raw('{"name":"x","files":[{"path":"m.gguf","bytes":9,"head":99}]}\n'), /wrong head size/);
  await assert.rejects(raw('{"name":"x","files":[{"path":"m.gguf","bytes":9,"head":9}]}\n', "GG"), /cut short/);
  await assert.rejects(raw('{"name":"x","files":[{"path":"../m.gguf","bytes":9,"head":9}]}\n', "GGUFGGUFG"), /not a plain path/);
  await assert.rejects(raw('{"name":"../x","files":[{"path":"m.gguf","bytes":9,"head":9}]}\n', "GGUFGGUFG"), /The name may use/);
  assert.deepEqual(leftovers(), before);
});
await check("preview: a header longer than the part sent is said to be checked later, not refused", async () => {
  const p = await look("long", { "m.gguf": MODEL }, false, (b) => Math.min(b.length, 80));
  assert.equal(p.main, "m.gguf");
  assert.match(p.notes.join(" "), /could not be worked out before the copy/);
});
await check("an import records the vision file and the LoRAs that fit, from the copied files", async () => {
  const content = { "big.gguf": MODEL, "fast.gguf": DRAFT, "eyes.gguf": VISION, "more/a.gguf": loraOf("", "llama"), "more/uncensored-b.gguf": loraOf("") };
  const { id } = await look("whole", content, true);
  for (const [p, b] of Object.entries(content)) await lib.writeSlice(id!, p, 0, b.length, Readable.from([b]));
  await lib.finishImport(id!);
  let s = await lib.importStatus(id!);
  while (s.state === "verifying") {
    await new Promise((r) => setTimeout(r, 50));
    s = await lib.importStatus(id!);
  }
  assert.equal(s.state, "done", s.error ?? "");
  const m = JSON.parse(fs.readFileSync(path.join(repo, "data/models/whole/krull-model.json"), "utf8"));
  assert.deepEqual([m.main, m.draft, m.mmproj], ["big.gguf", "fast.gguf", "eyes.gguf"]);
  assert.deepEqual(m.loras.map((l: { path: string; uncensored: boolean }) => [l.path, l.uncensored]), [["more/a.gguf", false], ["more/uncensored-b.gguf", true]]);
});
await check("a LoRA that turns out not to fit after the copy is kept out of the manifest, and said so", async () => {
  const s = await importAll("late", { "m.gguf": MODEL, "x-lora.gguf": loraOf("x", "qwen4") });
  assert.equal(s.state, "done", s.error ?? "");
  assert.match(s.notes.join(" "), /another kind of model/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, "data/models/late/krull-model.json"), "utf8")).loras, undefined);
});
await check("LoRAs beside a Halogen pack or Mistral 5 Nano are left out; more than one folder down too", () => {
  const h = lib.classify(files({ "m.hgn": 9, "tokenizer/t.json": 1, "x-lora.gguf": 2 }));
  assert.equal(h.format, "hgn");
  assert.match(h.notes.join(" "), /Halogen cannot use/);
  assert.ok(!h.files.some((f) => f.path === "x-lora.gguf"));
  const g = lib.classify(files({ "m.gguf": 9, "a/b/x-lora.gguf": 2, "a/y lora.gguf": 2 }));
  assert.equal(g.adapters, undefined);
  assert.match(g.notes.join(" "), /rename it.*more than one folder down/);
});

await check("switching models replaces the vision and draft files and keeps the tuning flags", () => {
  const tail = ["--host", "0.0.0.0", "--port", "8090", "-ngl", "auto", "--spec-type", "ngram-mod", "-ub", "1024"];
  const old = ["-m", "/models/a/a.gguf", "--mmproj", "/models/a/mmproj.gguf", "--model-draft", "/models/a/d.gguf", "--spec-type", "draft-dflash", "-c", "65536", ...tail];
  const plain = lib.llamaCommand(old, { KRULL_MODEL_FILE: "b/b.gguf", KRULL_CONTEXT: "32768" });
  assert.deepEqual(plain, ["-m", "/models/b/b.gguf", "-c", "32768", ...tail]);
  const back = lib.llamaCommand(plain, { KRULL_MODEL_FILE: "a/a.gguf", KRULL_CONTEXT: "65536", KRULL_MMPROJ_FILE: "a/mmproj.gguf", KRULL_DRAFT_FILE: "a/d.gguf", KRULL_DRAFT_TYPE: "draft-dflash" });
  assert.deepEqual(back, old);
  const lora = lib.llamaCommand(old, { KRULL_MODEL_FILE: "b/b.gguf", KRULL_CONTEXT: "1", KRULL_LORA_FILE: "b/x.gguf", KRULL_DRAFT_FILE: "b/d.gguf", KRULL_DRAFT_TYPE: "draft-dflash", KRULL_DRAFT_N_MAX: "6", KRULL_REASONING_EFFORT: "medium" });
  assert.deepEqual(lora, ["-m", "/models/b/b.gguf", "--lora", "/models/b/x.gguf", "--reasoning-effort", "medium", "--model-draft", "/models/b/d.gguf", "--spec-type", "draft-dflash", "--spec-draft-n-max", "6", "-c", "1", ...tail]);
  assert.deepEqual(lib.llamaCommand(lora, { KRULL_MODEL_FILE: "b/b.gguf", KRULL_CONTEXT: "1" }), ["-m", "/models/b/b.gguf", "-c", "1", ...tail]);
});

const PARTS = { "consolidated-00001-of-00002.safetensors": 90, "consolidated-00002-of-00002.safetensors": 10 };
const NANO = { ...PARTS, "consolidated.safetensors.index.json": 5, "params.json": 5, "tekken.json": 5 };
const ABLATE = "ablation/abliteration_edit.safetensors";
await check("Mistral 5 Nano: its index is the main file, the add-on is kept, junk is not", () => {
  const c = lib.classify(files({ ...NANO, [ABLATE]: 3, "README.md": 1, "logo.png": 1, "other/extra.safetensors": 9, ".cache/x": 1 }));
  assert.deepEqual([c.format, c.engine, c.main, c.ablate, c.draft], ["crucible", "crucible", "consolidated.safetensors.index.json", ABLATE, undefined]);
  assert.deepEqual(c.files.map((f) => f.path).sort(), [...Object.keys(NANO), ABLATE, "README.md"].sort());
  assert.equal(lib.classify(files(NANO)).ablate, undefined);
});
await check("refused: Mistral 5 Nano with parts missing or beside a GGUF, and other safetensors folders", () => {
  const { "consolidated-00002-of-00002.safetensors": _, ...cut } = NANO;
  refused(cut, /incomplete: it has 1 of 2 .*missing 2/);
  refused({ ...NANO, "consolidated-00001-of-00003.safetensors": 1 }, /incomplete/);
  refused({ "consolidated.safetensors.index.json": 5, "params.json": 5, "tekken.json": 5 }, /incomplete/);
  refused({ ...NANO, "m.gguf": 5 }, /Mistral 5 Nano and another model/);
  refused({ "model-00001-of-00002.safetensors": 5, "config.json": 1 }, /Hugging Face safetensors folder/);
});
const nanoFiles = (params: object): Record<string, Buffer> => ({
  ...Object.fromEntries([...Object.keys(NANO), ABLATE].map((f) => [f, Buffer.from("x")])),
  "params.json": Buffer.from(JSON.stringify(params)),
});
await check("another Mistral model in the same file layout is refused by its params.json", async () => {
  const s = await importAll("other-mistral", nanoFiles({ dim: 4096, n_layers: 32 }));
  assert.equal(s.state, "failed");
  assert.match(s.error ?? "", /not Mistral 5 Nano/);
});
const envFile = path.join(repo, ".env");
const env = () => fs.readFileSync(envFile, "utf8");
await check("both versions can be chosen, normal unless asked", async () => {
  const s = await importAll("nano", nanoFiles({ dim: 3072, n_layers: 72, moe: { num_experts: 512 } }));
  assert.equal(s.state, "done", s.error ?? "");
  // A stand-in for the hardware check: the real one is tested by tools/test_detect_backend.sh.
  const detect = (file: string, note: string) =>
    fs.writeFileSync(path.join(repo, "scripts/detect-backend.sh"), `echo KRULL_BACKEND=crucible; echo KRULL_MODEL_FILE=${file}; echo "# ${note}" >&2\n`);
  detect("nano/consolidated.safetensors.index.json", "");
  // Crucible already in use, so no container is touched.
  fs.writeFileSync(envFile, "KRULL_BACKEND=crucible\n");
  const listed = async () => (await lib.listImported()).models.find((m) => m.name === "nano")!;
  assert.deepEqual((await listed()).uncensored, { available: true, active: false });

  const normal = await lib.useImported("nano");
  assert.match(normal.message, /the normal version.*\.\/krull start/);
  assert.match(env(), /^KRULL_ACTIVE_MODEL=nano$/m);
  assert.match(env(), /^KRULL_UNCENSORED=0$/m);

  const un = await lib.useImported("nano", true);
  assert.match(un.message, /the uncensored version.*\.\/krull start/);
  assert.match(env(), /^KRULL_UNCENSORED=1$/m);
  assert.deepEqual((await listed()).uncensored, { available: true, active: true });

  detect("", "imported model nano needs 80 GiB of unified memory on Crucible and this machine has 62; using the engine picked above");
  assert.match((await lib.useImported("nano")).message, /did not pick it: .*needs 80 GiB/);
  await assert.rejects(lib.useImported("with-draft", true), /no uncensored version/);
});
await check("a GGUF's versions: normal, uncensored, or one other add-on, never two", async () => {
  const listed = async (n = "whole") => (await lib.listImported()).models.find((m) => m.name === n)!;
  // The stand-in answers as the real check would; the engine in .env is another one, so no container is touched.
  fs.writeFileSync(path.join(repo, "scripts/detect-backend.sh"), `. "${envFile}"; echo KRULL_BACKEND=vulkan; echo KRULL_MODEL_FILE=whole/big.gguf
if [ "$KRULL_UNCENSORED" = 1 ]; then echo KRULL_LORA_FILE=whole/more/uncensored-b.gguf; elif [ -n "$KRULL_ADDON" ]; then echo KRULL_LORA_FILE=whole/$KRULL_ADDON; fi\n`);
  fs.writeFileSync(envFile, "KRULL_BACKEND=\n");
  assert.deepEqual((await listed()).uncensored, { available: true, active: false });
  assert.deepEqual((await listed()).addons, [{ path: "more/a.gguf", name: "a", active: false }]);
  await lib.useImported("whole", true);
  assert.match(env(), /^KRULL_UNCENSORED=1$/m);
  assert.deepEqual((await listed()).uncensored, { available: true, active: true });
  await lib.useImported("whole", false, "more/a.gguf");
  assert.match(env(), /^KRULL_UNCENSORED=0$/m);
  assert.match(env(), /^KRULL_ADDON=more\/a\.gguf$/m);
  assert.equal((await listed()).addons![0].active, true);
  assert.equal((await listed()).uncensored!.active, false);
  await lib.useImported("whole");
  assert.match(env(), /^KRULL_ADDON=$/m);
  for (const bad of ["nosuch.gguf", "../whole/more/a.gguf", "$(id)"]) await assert.rejects(lib.useImported("whole", false, bad), /no such add-on/);
  // An old manifest has no versions and no new fields.
  const old = await listed("with-draft");
  assert.deepEqual([old.uncensored, old.addons], [undefined, undefined]);
});
await check("Crucible only where a Strix Halo is, with the reason elsewhere", () => {
  const here = { backend: "strata", strixHalo: false, activeModel: null, uncensored: false } as const;
  assert.equal(lib.verdict("crucible", here).runnable, "no");
  assert.match(lib.verdict("crucible", here).why, /needs an AMD Strix Halo GPU/);
  assert.equal(lib.verdict("crucible", { ...here, strixHalo: true }).runnable, "yes");
});
await check("chat gets the chosen version's id, never the first listed", async () => {
  const { pickEngineModelId } = await import("../krull-home/server/lib/models.js");
  const ids = ["nano-95b", "nano-95b-ablit"];
  const cfg = { backend: "crucible", model: "nano-95b", variant: "", context: 65536, upstreamUrl: "", activeModel: "nano", modelFile: "" } as const;
  assert.equal(pickEngineModelId(ids, cfg), "nano-95b");
  assert.equal(pickEngineModelId(ids, { ...cfg, model: "nano-95b-ablit" }), "nano-95b-ablit");
  assert.equal(pickEngineModelId(["nano-95b"], { ...cfg, model: "nano-95b-ablit" }), undefined);
  assert.equal(pickEngineModelId(["x", "Qwen4-a.gguf"], { ...cfg, backend: "llamacpp" }), "Qwen4-a.gguf");
});

console.log(`All ${passed} checks passed.`);
