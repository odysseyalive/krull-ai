/**
 * Checks the GGUF side of krull-home/server/lib/modelImport.ts: which file
 * becomes the model, which the draft, what is refused, and the engine command
 * for a switch. Imports into a temp folder; no network, no Docker. Run, with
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

console.log(`All ${passed} checks passed.`);
