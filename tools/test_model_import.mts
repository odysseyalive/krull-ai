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
async function importAll(name: string, content: Record<string, Buffer>): Promise<{ state: string; error: string | null }> {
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

await check("switching models replaces the vision and draft files and keeps the tuning flags", () => {
  const tail = ["--host", "0.0.0.0", "--port", "8090", "-ngl", "auto", "--spec-type", "ngram-mod", "-ub", "1024"];
  const old = ["-m", "/models/a/a.gguf", "--mmproj", "/models/a/mmproj.gguf", "--model-draft", "/models/a/d.gguf", "--spec-type", "draft-dflash", "-c", "65536", ...tail];
  const plain = lib.llamaCommand(old, { KRULL_MODEL_FILE: "b/b.gguf", KRULL_CONTEXT: "32768" });
  assert.deepEqual(plain, ["-m", "/models/b/b.gguf", "-c", "32768", ...tail]);
  const back = lib.llamaCommand(plain, { KRULL_MODEL_FILE: "a/a.gguf", KRULL_CONTEXT: "65536", KRULL_MMPROJ_FILE: "a/mmproj.gguf", KRULL_DRAFT_FILE: "a/d.gguf", KRULL_DRAFT_TYPE: "draft-dflash" });
  assert.deepEqual(back, old);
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
  fs.mkdirSync(path.join(repo, "scripts"));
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
