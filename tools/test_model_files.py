#!/usr/bin/env python3
"""Checks scripts/lib/model_files.py: what a model folder's files are, which
LoRA add-ons fit and which remove refusals, and that damaged or hostile
headers get a plain answer. Small made-up files only; no model, no network.

    python3 -B tools/test_model_files.py
"""
import hashlib, importlib.util, json, os, resource, struct, subprocess, sys, tempfile, time

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts", "lib", "model_files.py")
spec = importlib.util.spec_from_file_location("model_files", SCRIPT)
mf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mf)

u32, u64 = (lambda n: struct.pack("<I", n)), (lambda n: struct.pack("<Q", n))
text = lambda s: u64(len(s.encode())) + s.encode()


def val(v):
    if isinstance(v, str): return u32(8) + text(v)
    if isinstance(v, list): return u32(9) + u32(8) + u64(len(v)) + b"".join(text(x) for x in v)
    if isinstance(v, float): return u32(6) + struct.pack("<f", v)
    return u32(4) + u32(v)


def gguf(kv, tensors=()):
    """tensors: {name: dims}, each F32 and all sharing one block of data."""
    tensors = dict(tensors)
    head = b"GGUF" + u32(3) + u64(len(tensors)) + u64(len(kv)) + b"".join(text(k) + val(v) for k, v in kv.items())
    return head + b"".join(text(n) + u32(len(d)) + b"".join(u64(x) for x in d) + u32(0) + u64(0) for n, d in tensors.items()) + bytes(64)


BASE = {"blk.0.attn_output.weight": (32, 64), "token_embd.weight": (64, 1000), "blk.0.ffn_down_exps.weight": (16, 64, 4)}
LORA = {"blk.0.attn_output.weight.lora_a": (32, 2), "blk.0.attn_output.weight.lora_b": (2, 64)}
model = lambda arch="qwen4", name="Base 8B", t=BASE: gguf({"general.architecture": arch, "general.name": name}, t)
lora = lambda t=LORA, arch="qwen4", **kv: gguf({"general.architecture": arch, "general.type": "adapter", "adapter.type": "lora", **{k.replace("__", "."): v for k, v in kv.items()}}, t)

passed = 0


def check(name, ok, got=""):
    global passed
    if not ok: sys.exit(f"FAIL {name}\n     got: {got}")
    passed += 1
    print("ok  ", name)


def folder(files):
    d = tempfile.mkdtemp(dir=TMP)
    for rel, data in files.items():
        os.makedirs(os.path.dirname(os.path.join(d, rel)), exist_ok=True)
        with open(os.path.join(d, rel), "wb") as f: f.write(data)
    return d


def one(data, name="add.gguf", base=None):
    return mf.addons(folder({"m.gguf": base or model(), name: data}), {"main": "m.gguf", "adapters": [name]})[0]


def fact(data, name="x.gguf", **more):
    return mf.facts(folder({name: data}), {"files": [{"path": name, **more}]})[name]


with tempfile.TemporaryDirectory() as TMP:
    # What a file is
    check("a model, a draft, a vision file and a LoRA are told apart by their headers",
          [fact(x)["kind"] for x in (model(), model("dflash"), model("clip"), lora(), gguf({"general.architecture": "controlvector"}))]
          == ["model", "draft", "mmproj", "adapter", "other"])
    check("a later part of a split model has no architecture of its own", fact(gguf({"split.no": 1}), "m-00002-of-00002.gguf") == {"kind": "part"})
    st = lambda h: u64(len(json.dumps(h))) + json.dumps(h).encode()
    check("a PEFT add-on is known by its tensors or its config",
          [fact(st({"base_model.model.layers.0.q_proj.lora_A.weight": {}}), "a.safetensors"), fact(b'{"peft_type": "LORA"}', "adapter_config.json"), fact(st({"layers.0.weight": {}}), "b.safetensors")]
          == [{"kind": "peft"}, {"kind": "peft"}, {"kind": "other"}])
    check("control characters in a name never reach the page", fact(model(name="a\x1b[31m\nb"))["name"] == "a [31m b", fact(model(name="a\x1b[31m\nb")))

    # Does it fit
    check("a matching LoRA fits", "misfit" not in one(lora()), one(lora()))
    for what, data, why in (
        ("another architecture", lora(arch="llama"), "another kind of model (llama; this one is qwen4)"),
        ("another width", lora({**LORA, "blk.0.attn_output.weight.lora_a": (48, 2)}), "another size"),
        ("a missing half", lora({"blk.0.attn_output.weight.lora_a": (32, 2)}), "only one half"),
        ("ranks that differ", lora({**LORA, "blk.0.attn_output.weight.lora_b": (3, 64)}), "another size"),
        ("a layer the model lacks", lora({k.replace("blk.0", "blk.9"): v for k, v in LORA.items()}), "does not have"),
        ("a foreign tensor", lora({**LORA, "blk.0.attn_output.weight": (32, 64)}), "other than LoRA"),
        ("no tensors", lora({}), "no LoRA tensors"),
        ("a plain model", model(), "not a LoRA"),
    ):
        got = one(data)
        check(f"left out: {what}", why in got.get("misfit", ""), got)
    check("the embedding's halves are the other way round, as llama.cpp has them",
          "misfit" not in one(lora({"token_embd.weight.lora_a": (1, 1000), "token_embd.weight.lora_b": (1, 64)})))
    check("expert tensors need the same third dimension",
          "misfit" not in one(lora({"blk.0.ffn_down_exps.weight.lora_a": (16, 2, 4), "blk.0.ffn_down_exps.weight.lora_b": (2, 64, 4)}))
          and "misfit" in one(lora({"blk.0.ffn_down_exps.weight.lora_a": (16, 2), "blk.0.ffn_down_exps.weight.lora_b": (2, 64)})))
    check("norm tensors beside the LoRA ones are accepted", "misfit" not in one(lora({**LORA, "blk.0.attn_norm.weight": (64,)})))
    d = folder({"m-00001-of-00002.gguf": model(t={}), "m-00002-of-00002.gguf": gguf({"split.no": 1}, BASE), "a.gguf": lora()})
    got = mf.addons(d, {"main": "m-00001-of-00002.gguf", "adapters": ["a.gguf"]})[0]
    check("a split model's tensors are found in every part", "misfit" not in got, got)
    os.symlink("/etc/passwd", os.path.join(d, "out.gguf"))
    got = [mf.addons(d, {"main": "m-00001-of-00002.gguf", "adapters": [p]})[0].get("misfit", "") for p in ("out.gguf", "../x.gguf")]
    check("an add-on outside the model's folder is never opened", all("outside" in g for g in got), got)

    # Does it remove refusals
    yes = lambda *a, **k: one(*a, **k).get("uncensored")
    for label, got in {
        "general.name": yes(lora(general__name="LoRA Qwen2.5 7B Instruct Abliterated v3")),
        "a tag": yes(lora(general__tags=["lora", "decensored"])),
        "the tool's own metadata": yes(lora(**{"adapter.heretic.score.keyword_rate": 0.1})),
        "the file name alone": yes(lora(), "qwen4-heretic-lora.gguf"),
        "a refusal word": yes(lora(), "no-refusals-v2.gguf"),
    }.items(): check(f"uncensoring by {label}", got is True, got)
    for label, got in {
        "nothing said": yes(lora(general__name="Pirate talk")),
        "heretic used for another end": yes(lora(**{"adapter.heretic.score.x": 0.1}), "heretic-noslop.gguf"),
        "a coding add-on for an uncensored model": yes(lora(general__name="Pi coding"), "m-uncensored-pi.gguf", model(name="M Uncensored")),
        "a base model named so": yes(lora(**{"general.base_model.0.name": "M Abliterated"}), "m-abliterated-sql.gguf"),
    }.items(): check(f"not uncensoring: {label}", got is False, got)
    plain = lora()
    mf.KNOWN_UNCENSORING.append((hashlib.sha256(plain).hexdigest(), len(plain), "someone/known"))
    check("uncensoring by sha256, whatever it is called", "someone/known" in one(plain).get("evidence", ""), one(plain))
    check("a file of the same size with other content is not the known one", one(plain[:-1] + b"\1").get("uncensored") is False)
    mf.KNOWN_UNCENSORING.pop()
    check("every known entry is a sha256, a size and its source", all(len(h) == 64 and set(h) <= set("0123456789abcdef") and n > 0 and "/" in s for h, n, s in mf.KNOWN_UNCENSORING)
          and len({h for h, _, _ in mf.KNOWN_UNCENSORING}) == len(mf.KNOWN_UNCENSORING))

    # Damaged and hostile files, in a child with 1 GiB of address space and 20 s
    whole = model()
    head = b"GGUF" + u32(3)
    bad = {
        "empty": b"", "no magic": b"PK\3\4" + bytes(60), "version 1": b"GGUF" + u32(1) + bytes(60), "cut in the header": whole[:70],
        "2^60 tensors": head + u64(2**60) + u64(0) + bytes(64), "2^60 keys": head + u64(0) + u64(2**60) + bytes(64),
        "a key of 2^63 bytes": head + u64(0) + u64(1) + u64(2**63) + bytes(64),
        "a text of 2^40 bytes": head + u64(0) + u64(1) + text("a") + u32(8) + u64(2**40) + bytes(64),
        "a list of 2^61 numbers": head + u64(0) + u64(1) + text("a") + u32(9) + u32(4) + u64(2**61) + bytes(64),
        "a list of 2^40 texts": head + u64(0) + u64(1) + text("a") + u32(9) + u32(8) + u64(2**40) + bytes(64),
        "lists in lists": head + u64(0) + u64(1) + text("a") + u32(9) + (u32(9) + u64(1)) * 5000 + bytes(64),
        "9 million empty texts": head + u64(0) + u64(1) + text("a") + u32(9) + u32(8) + u64(9000000) + bytes(8 * 9000000 + 64),
        "an unknown value type": head + u64(0) + u64(1) + text("a") + u32(77) + bytes(64), "no architecture": gguf({"general.name": "x"}),
    }
    files = {f"{i}.gguf": data for i, data in enumerate(bad.values())}
    files["deep.safetensors"] = u64(200000) + b"[" * 200000
    files["long.safetensors"] = u64(2**62) + b"{}"
    d = folder(files)
    os.mkfifo(os.path.join(d, "pipe.gguf"))
    ask = {"files": [{"path": p} for p in [*files, "pipe.gguf", "missing.gguf"]]}
    began = time.time()
    r = subprocess.run([sys.executable, "-I", "-B", SCRIPT, "facts", d], input=json.dumps(ask), capture_output=True, text=True, timeout=60,
                       preexec_fn=lambda: resource.setrlimit(resource.RLIMIT_AS, (2**30, 2**30)))
    check("hostile headers: no crash, no traceback", r.returncode == 0 and not r.stderr, r.stderr[-300:])
    got = json.loads(r.stdout)
    for label, name in [*zip(bad, files), ("deeply nested JSON", "deep.safetensors"), ("a 2^62 byte JSON header", "long.safetensors"), ("a pipe", "pipe.gguf"), ("no file", "missing.gguf")]:
        check(f"refused: {label} ({got[name].get('error')})", bool(got[name].get("error")), got[name])
    check("and quickly", time.time() - began < 20, time.time() - began)
    check("a LoRA whose data is missing is left out", "cannot be read" in one(lora()[:60]).get("misfit", ""))
    check("only the start of a file: said to be short, not damaged", fact(whole, head=40).get("short") is True and fact(whole, head=len(whole)).get("kind") == "model")

    # Thinking and sampling (detect-backend.sh: KRULL_THINKING_LIMIT, KRULL_MODEL_SAMPLING)
    def thinking(files, main="m.gguf"):
        r = subprocess.run([sys.executable, "-I", "-B", SCRIPT, "thinking", folder(files), main], capture_output=True, text=True, timeout=60)
        return r.stdout.strip() if r.returncode == 0 and not r.stderr else r.stderr
    think = lambda t, **kv: gguf({"general.architecture": "qwen4", "tokenizer.chat_template": t, **kv})
    check("a GGUF with a thinking switch thinks; its general.sampling keys are its sampling",
          thinking({"m.gguf": think("{% if enable_thinking %}", **{"general.sampling.temp": 0.6, "general.sampling.top_k": 40})})
          == "yes temperature=0.6,top_k=40 the GGUF's general.sampling metadata", thinking({"m.gguf": think("x")}))
    check("generation_config.json beside it comes first",
          thinking({"m.gguf": think("<think>", **{"general.sampling.temp": 0.6}), "generation_config.json": b'{"temperature": 1.0, "top_p": 0.95, "top_k": 20, "do_sample": true}'})
          == "yes temperature=1.0,top_p=0.95,top_k=20 generation_config.json")
    check("a template without a switch cannot think, and no sampling is engine defaults", thinking({"m.gguf": think("{{ messages }}")}) == "no - -")
    check("a Halogen pack: template and sampling from its tokenizer folder",
          thinking({"m.hgn": b"", "tokenizer/tokenizer_config.json": json.dumps({"chat_template": [{"name": "default", "template": "{{ reasoning_effort }}"}]}).encode(),
                    "tokenizer/generation_config.json": b'{"temperature": 0.7, "top_k": true, "top_p": "high"}'}, "m.hgn")
          == "yes temperature=0.7 tokenizer/generation_config.json")
    check("no template found: not known", thinking({"m.hgn": b""}, "m.hgn") == "- - -")
    d = folder({"m.hgn": b""})
    os.symlink("/etc/hostname", os.path.join(d, "chat_template.jinja"))
    check("a link out of the folder is not read", mf.chat_template(d, {}) is None)
    check("damaged files are not found, not a crash",
          thinking({"m.gguf": b"GGUF junk", "generation_config.json": b"{", "tokenizer_config.json": b"[1]"}) == "- - -")

print(f"All {passed} checks passed.")
