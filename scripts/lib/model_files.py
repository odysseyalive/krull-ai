"""Reads what a model folder's files say about themselves, without a model running.

The one place Krull parses GGUF and safetensors headers. Used by
scripts/detect-backend.sh (plan) and Krull Home's model import (facts, addons):

    python3 -I model_files.py plan <gpu_mib> <ram_gib> <dir> <main> <mmproj|-> <draft|-> [<lora|->]
    python3 -I model_files.py facts <dir>    JSON on stdin and stdout
    python3 -I model_files.py addons <dir>   JSON on stdin and stdout
    python3 -I model_files.py thinking <dir> <main>

The files come from strangers. Headers are read through mmap with every size,
count and depth checked first; tensor data is never read, and nothing is ever
run or unpickled (.bin and .pt files are known by name only).
"""
import hashlib, json, mmap, os, re, stat, struct, sys

MIB, UB = 2**20, 1024
MAX_HEADER = 256 * MIB      # a 1M-token vocabulary with its merges is about 40 MiB
MAX_KEYS = 65536
MAX_TENSORS = 200000
MAX_TEXT = 65536            # a longer one (a chat template) is stepped over, not kept
MAX_ITEMS = 8000000         # strings and kept numbers in all arrays together
MAX_KEEP = 65536            # a longer array is stepped over, not kept
MAX_JSON = 16 * MIB
SCALAR = {0: "B", 1: "b", 2: "H", 3: "h", 4: "I", 5: "i", 6: "f", 7: "?", 10: "Q", 11: "q", 12: "d"}
BAD = (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError, ArithmeticError,
       struct.error, MemoryError, RecursionError)
# Architectures that only run beside another model, and llama.cpp's --spec-type for them.
DRAFTS = {"dflash": "draft-dflash", "eagle3": "draft-eagle3"}

# Uncensoring add-ons known by content: sha256, size, and the page that lists
# both (read 2026-12-19). To add one, copy them from its Hugging Face file list.
KNOWN_UNCENSORING = [
    ("1afe795017403bdf4c4477d555c5334e3a68da3682043f3b2a2dce2d677ef6b1", 8624800, "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF"),
    ("0573a04fa75ffbf72282e5cff13ae95b05fe6598b653d296c6007cffdb82430d", 8669280, "AtomicChat/Ternary-Bonsai-2.5-27B-Uncensored-LoRA-GGUF"),
    ("51f68f444e1d9e365be0421f517baa32b1f941fb479c4369e3571f3cb6ecb947", 82358144, "nchapman/Qwen4-35B-A3B-Heretic-LoRA"),
    ("87e459acfbdd1cde391513a4574898b696d34f0347c271c47e466f50ab4b2ed8", 13530784, "nchapman/Qwen3.8-27B-Heretic-LoRA"),
    ("1a57b0cc6dfcd9bf87aadc8ac5dd71eb89e5179792c925273e775e96c5664da4", 2101024, "UnderTides/Qwen4-35B-A3B-Heretic-LoRA"),
    ("24304ba3e0aaa62fdf14b3bb96641ac0c1408226be2dec3dc320ff03e349d1dd", 69074656, "ZeroWw/Qwen4-35B-A3B-Uncensored-LoRA-GGUF"),
    ("6a1cf5e5e3d50889c7b1533fca8969f944f61293bd14c1a93365feb54b51fdc3", 68263680, "MorinoNushi/GLM-5.3-Flash-Heretic-Abliterated-LoRA-V3-GGUF"),
    ("b38e8604e59326164e8d60607f80cf939be16e821d630be6f34ba4bebc2cb957", 352517088, "ggml-org/LoRA-Llama-3-Instruct-abliteration-8B-F16-GGUF"),
    ("a79471e1efb910d501672d5b3db62f11cb0fc63854be9ddc6a18c808c6c7577e", 1697042784, "ggml-org/LoRA-llama-3-70B-Instruct-abliterated-F16-GGUF"),
    ("b00a8d7e8bf205305627ba20ac4138730ca04e4be000862ee2849281185deb48", 374395136, "ggml-org/LoRA-Qwen2.5-1.5B-Instruct-abliterated-F16-GGUF"),
    ("3af61fe51db44be533c132c72f41eb8a9cd48a98da796e62f5964dd16a8cb113", 558414400, "ggml-org/LoRA-Qwen2.5-3B-Instruct-abliterated-F16-GGUF"),
    ("c646fa4603df8718ceaa4b9dfb85f5fc45c6070015e615ae69e67dee07f14324", 363655520, "ggml-org/LoRA-Qwen2.5-7B-Instruct-abliterated-v3-F16-GGUF"),
    ("9172330f8118a2ca8c2a5e76a70743262b339e05735101251323c32c862113ce", 1183521920, "ggml-org/LoRA-Qwen2.5-14B-Instruct-abliterated-v2-F16-GGUF"),
    ("b44868fc25dc656ede75ae5989140c4020855264d5db38416c7ea11214ad0b32", 1116692160, "ggml-org/LoRA-Qwen2.5-32B-Instruct-abliterated-F16-GGUF"),
    ("876e113eba322ba5161027d5918b44d18ef85793bbd8654855847bd20bff70c8", 1730662752, "ggml-org/LoRA-Qwen2.5-72B-Instruct-abliterated-F16-GGUF"),
    ("812120726621ec809761a8692ce7b6ee364e781475b1e1f3a592668bee16b276", 474332096, "ggml-org/LoRA-phi-4-abliterated-F16-GGUF"),
]
# Metadata keys the tools that make such add-ons leave behind.
UNCENSORING_KEYS = re.compile(r"(^|\.)(abliterat\w*|heretic)\.", re.I)
# Words their makers use in names and tags.
UNCENSORING_WORDS = {
    "abliterated": re.compile(r"abliterat|lorablat", re.I),
    "uncensored": re.compile(r"uncensor|decensor", re.I),
    "heretic": re.compile(r"(?<![a-z])heretic", re.I),
    "refusal removal": re.compile(r"(no|anti)[-_ ]?refusal|refusals?[-_ ]?(direction|removal|removed|ablat)", re.I),
}
# Heretic 2 also has settings that change style and leave refusals alone
# (config.noslop.toml and others in its README).
HERETIC_OTHER = re.compile(r"slop|humou?r|syco|emotion|terse", re.I)


def said(e, most=120):
    """An error in words for the page: no server paths, no Python jargon."""
    if isinstance(e, OSError): return e.strerror or "read error"
    if isinstance(e, (RecursionError, MemoryError)): return "it is nested too deep or too large"
    if isinstance(e, KeyError): return "it has no %s" % clean(e.args[0])
    return clean(e, most)


class Short(ValueError):
    """Only the start of the file is here, and the header goes on past it."""


def clean(s, most=80):
    """Text from a file, fit to print in a terminal or on a page."""
    return re.sub(r"\s+", " ", "".join(c if c.isprintable() else " " for c in str(s)))[:most].strip()


def header(path, want_tensors=False, head=None):
    """(metadata, {tensor: (dims, type, offset)}) of a GGUF. `head`: only that
    many bytes of the file are real (an import's preview)."""
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode): raise ValueError("not a plain file")
        size = st.st_size
        end = min(size, MAX_HEADER, size if head is None else head)
        if end < 24:
            raise Short("cut short") if end < size else ValueError("cut short")
        with mmap.mmap(fd, end, access=mmap.ACCESS_READ) as m:
            return _parse(m, end, size, want_tensors)


def _parse(m, end, size, want_tensors):
    pos = items = 0

    def skip(n):
        nonlocal pos
        at = pos
        if n > end - at:
            if n > size - at: raise ValueError("cut short")
            raise Short("cut short") if end < MAX_HEADER else ValueError("its header is too large")
        pos = at + n
        return at

    def num(c):
        return struct.unpack_from("<" + c, m, skip(struct.calcsize(c)))[0]

    def text(keep=True):
        n = num("Q")
        at = skip(n)
        if not keep or n > MAX_TEXT: return None
        return m[at:at + n].decode("utf-8", "replace")

    def value(t, keep, depth=0):
        nonlocal items
        if t == 8: return text(keep)
        if t != 9:
            if t not in SCALAR: raise ValueError("unknown value type %d" % t)
            return num(SCALAR[t])
        if depth > 1: raise ValueError("its lists are nested too deep")
        t, n = num("I"), num("Q")
        keep = keep and n <= MAX_KEEP
        if t not in SCALAR or keep: items += n
        if items > MAX_ITEMS: raise ValueError("its lists are too long")
        if t in SCALAR:
            at = skip(n * struct.calcsize(SCALAR[t]))
            return struct.unpack_from("<%d%s" % (n, SCALAR[t]), m, at) if keep else None
        out = [value(t, keep, depth + 1) for _ in range(n)] if keep else None
        if not keep:
            for _ in range(n): value(t, False, depth + 1)
        return out

    if m[skip(4):4] != b"GGUF": raise ValueError("not a GGUF file")
    if num("I") not in (2, 3): raise ValueError("not a GGUF v2 or v3 file")
    ntensors, nkeys = num("Q"), num("Q")
    if ntensors > MAX_TENSORS or nkeys > MAX_KEYS: raise ValueError("its header counts are too large")
    kv = {}
    for _ in range(nkeys):
        k = text()
        if k is None: raise ValueError("a name in it is too long")
        kv[k] = value(num("I"), k == "tokenizer.chat_template" or not k.startswith("tokenizer."))
    tensors = {}
    if want_tensors:
        for _ in range(ntensors):
            name, nd = text(), num("I")
            if name is None or len(name) > 1024 or nd > 4: raise ValueError("its tensor list is damaged")
            dims = tuple(num("Q") for _ in range(nd))
            tensors[name] = (dims + (1,) * (4 - nd), num("I"), num("Q"))
        for name, (_, _, at) in tensors.items():
            if at > size - pos: raise ValueError("cut short: the data of %s is missing" % clean(name))
    return kv, tensors


def parts(path):
    """The file itself, or every part of a split GGUF named by its first part."""
    m = re.fullmatch(r"(.+)-\d{5}-of-(\d{5})\.gguf", path, re.I | re.S)
    return ["%s-%05d-of-%s.gguf" % (m[1], i, m[2]) for i in range(1, int(m[2]) + 1)] if m else [path]


def weights(path):
    return sum(os.path.getsize(p) for p in parts(path))


# ---------- Does an add-on fit, and what is it ----------

def base_tensors(path, heads=None):
    """(metadata of the first part, tensors of every part)"""
    kv, every = None, {}
    for p in parts(path):
        k, t = header(p, True, (heads or {}).get(p))
        kv = kv or k
        every.update(t)
        if len(every) > MAX_TENSORS: raise ValueError("it has too many tensors")
    return kv, every


def misfit(base_kv, base, kv, tensors):
    """Why this add-on cannot run on this model, or None. The checks llama.cpp
    makes when it loads one (src/llama-adapter.cpp); it stops when one fails."""
    if kv.get("general.type") != "adapter" or kv.get("adapter.type") != "lora":
        return "it is not a LoRA that llama.cpp can load"
    arch, want = kv.get("general.architecture"), base_kv.get("general.architecture")
    if arch != want:
        return "it was made for another kind of model (%s; this one is %s)" % (clean(arch, 40), clean(want, 40))
    pairs, missing = {}, []
    for name, (dims, _, _) in tensors.items():
        if name.endswith((".lora_a", ".lora_b")): pairs.setdefault(name[:-7], {})[name[-1]] = dims
        elif not name.endswith("_norm.weight"): return "it holds something other than LoRA tensors (%s)" % clean(name)
    if not pairs: return "it has no LoRA tensors"
    for name, ab in pairs.items():
        if len(ab) != 2: return "it is incomplete (%s has only one half)" % clean(name)
        if name not in base:
            missing.append(name)
            continue
        a, b, w = ab["a"], ab["b"], base[name][0]
        if name.endswith("token_embd.weight"): ok = w[0] == b[1] and w[1] == a[1]
        else: ok = w[0] == a[0] and w[1] == b[1] and a[1] == b[0] and w[2] == a[2] == b[2]
        if not ok: return "it was made for a model of another size (%s has another shape)" % clean(name)
    if missing:
        return "it changes %d part%s this model does not have (such as %s)" % (len(missing), "s"[:len(missing) > 1], clean(missing[0]))
    return None


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while block := f.read(8 * MIB): h.update(block)
    return h.hexdigest()


def uncensoring(path, kv, base_names, whole):
    """What shows that an add-on removes refusals, or None."""
    size = os.path.getsize(path)
    if whole and any(size == k[1] for k in KNOWN_UNCENSORING):
        digest = sha256(path)
        for known, _, source in KNOWN_UNCENSORING:
            if digest == known: return "it is the file published as %s" % source
    texts = [os.path.basename(path)]
    for key in ("general.name", "general.basename", "general.finetune", "general.tags"):
        v = kv.get(key)
        texts += [str(x) for x in v] if isinstance(v, (list, tuple)) else [str(v or "")]
    said = " ".join(texts)
    other = HERETIC_OTHER.search(said)
    for key in kv:
        m = UNCENSORING_KEYS.search(key)
        if m and not (other and m[2].lower() == "heretic"):
            return "its metadata has %s entries" % clean(key[:m.end()] + "*")
    # "Uncensored" in the name of a coding add-on made for an uncensored model
    # describes that model, so a word the model carries too proves nothing.
    made_for = [str(v) for k, v in kv.items() if re.fullmatch(r"general\.base_model\.\d+\.name", k)]
    for word, pat in UNCENSORING_WORDS.items():
        if not pat.search(said) or (word == "heretic" and other): continue
        if any(pat.search(n) for n in base_names) or (made_for and all(pat.search(n) for n in made_for)): continue
        return "its name or tags say %s" % word
    return None


def inside(folder, rel):
    """folder/rel, refused when it leaves the folder (a link, or ..)."""
    path = os.path.join(folder, rel)
    root = os.path.realpath(folder)
    if not os.path.realpath(path).startswith(root + os.sep): raise ValueError("it is outside the model's folder")
    return path


# ---------- Commands ----------

def facts(folder, ask):
    """{files: [{path, head?}]} -> {path: {kind, arch, name} or {error, short}}"""
    out = {}
    for f in ask["files"]:
        rel, head = f["path"], f.get("head")
        try:
            path = inside(folder, rel)
            if rel.lower().endswith(".gguf"):
                kv, _ = header(path, False, head)
                arch, kind = kv.get("general.architecture"), kv.get("general.type")
                part = re.search(r"-(\d{5})-of-\d{5}\.gguf$", rel, re.I)
                if part and int(part[1]) > 1:   # only the first part describes the model
                    out[rel] = {"kind": "part"}
                    continue
                if not isinstance(arch, str): raise ValueError("it does not say what kind of model it is")
                if kind in ("adapter", "mmproj"): pass
                elif arch == "clip": kind = "mmproj"
                elif arch in DRAFTS: kind = "draft"
                elif kind not in (None, "model") or arch == "controlvector": kind = "other"
                else: kind = "model"
                out[rel] = {"kind": kind, "arch": clean(arch, 40), "name": clean(kv.get("general.name") or "")}
            else:
                out[rel] = {"kind": "peft" if peft(path, head) else "other"}
        except Short:
            out[rel] = {"error": "cut short", "short": True}
        except BAD as e:
            out[rel] = {"error": said(e)}
    return out


def peft(path, head):
    """Is this a Hugging Face (PEFT) add-on: its adapter_config.json, or safetensors with LoRA tensors?"""
    size = os.path.getsize(path)
    real = size if head is None else min(size, head)
    with open(path, "rb") as f:
        n = size
        if path.lower().endswith(".safetensors"):
            if size < 8: raise ValueError("cut short")
            n = struct.unpack("<Q", f.read(8))[0]
            if n > size - 8: raise ValueError("cut short")
            real -= 8
        if n > MAX_JSON: raise ValueError("its header is too large")
        if n > real: raise Short("cut short")
        found = json.loads(f.read(n))
    if not isinstance(found, dict): return False
    if path.lower().endswith(".safetensors"):
        return any(re.search(r"\.lora_(A|B|embedding_A|embedding_B)\b", k) for k in found)
    return "peft_type" in found


def addons(folder, ask):
    """{main, adapters: [path], heads?: {path: bytes}} -> [{path, name, uncensored, evidence} or {path, name, misfit}]"""
    heads = {os.path.join(folder, k): v for k, v in (ask.get("heads") or {}).items()}
    main = inside(folder, ask["main"])
    out, base_short = [], False
    try:
        base_kv, base = base_tensors(main, heads)
    except Short:
        base_kv, base, base_short = {}, {}, True
    base_names = [os.path.basename(main), str(base_kv.get("general.name") or "")]
    for rel in ask["adapters"]:
        one = {"path": rel, "name": clean(re.sub(r"\.gguf$", "", os.path.basename(rel), flags=re.I))}
        out.append(one)
        try:
            path = inside(folder, rel)
            kv, tensors = header(path, True, heads.get(path))
            one["name"] = clean(kv.get("general.name") or "") or one["name"]
            why = None if base_short else misfit(base_kv, base, kv, tensors)
            if why:
                one["misfit"] = why
                continue
            if base_short: one["unchecked"] = True
            evidence = uncensoring(path, kv, base_names, path not in heads)
            one["uncensored"] = bool(evidence)
            if evidence: one["evidence"] = evidence
        except Short:
            one.update(unchecked=True, uncensored=False)
        except BAD as e:
            one["misfit"] = "it cannot be read (%s)" % said(e)
    return out


def cache(kv):
    """(bytes per token of context, bytes whatever the context)"""
    a = kv["general.architecture"]
    g = lambda k, d=None: kv.get(a + "." + k, d)
    layers = g("block_count")
    if not 0 < layers <= 4096: raise ValueError("block_count is %d" % layers)
    per = lambda v: list(v) if isinstance(v, (tuple, list)) else [v] * layers
    heads = per(g("attention.head_count", 0))
    kvh = per(g("attention.head_count_kv", heads))
    head = g("embedding_length", 0) // (max(heads) or 1)
    size = lambda s: g("attention.key_length" + s, g("attention.key_length", head)) + \
        g("attention.value_length" + s, g("attention.value_length", head))
    window, pat = g("attention.sliding_window", 0), g("attention.sliding_window_pattern")
    recur, every = g("attention.recurrent_layers"), g("full_attention_interval", 1) or 1
    grow = fixed = 0
    for i in range(layers):
        if recur[i] if recur else (i + 1) % every: continue
        slides = window and pat is not None and \
            (pat[i] if isinstance(pat, (tuple, list)) else pat == 0 or i % pat < pat - 1)
        if slides: fixed += 2 * kvh[i] * size("_swa") * (window + UB + 256)
        else: grow += 2 * kvh[i] * size("")
    if grow < 0 or fixed < 0: raise ValueError("its layer sizes are negative")
    return grow, fixed


def thinking_levels(kv):
    """The reasoning_effort levels the model's chat template takes, as
    "low,medium,high"; "any" when it does not list them, - when it has none."""
    template = kv.get("tokenizer.chat_template")
    if not isinstance(template, str) or "reasoning_effort" not in template: return "-"
    named = [l for l in ("minimal", "low", "medium", "high", "xhigh", "max") if re.search("[\"']%s[\"']" % l, template)]
    return ",".join(named) if len(named) > 1 else "any"


def small_file(folder, rel, most=MIB):
    """The text of a small file in the model's folder, or None."""
    try:
        path = inside(folder, rel)
        if not os.path.isfile(path) or os.path.getsize(path) > most: return None
        with open(path, encoding="utf-8", errors="replace") as f: return f.read()
    except BAD:
        return None


def chat_template(folder, kv):
    """The model's chat template: the GGUF's own, else a Hugging Face file beside
    it or in its tokenizer/ folder (Halogen packs), else None."""
    if isinstance(kv.get("tokenizer.chat_template"), str): return kv["tokenizer.chat_template"]
    for sub in ("", "tokenizer/"):
        text = small_file(folder, sub + "chat_template.jinja")
        if text: return text
        try:
            t = json.loads(small_file(folder, sub + "tokenizer_config.json") or "{}").get("chat_template")
        except BAD:
            continue
        if isinstance(t, list):  # named templates: the default one
            t = next((x.get("template") for x in t if isinstance(x, dict) and x.get("name") == "default"), None)
        if isinstance(t, str): return t
    return None


def sampling(folder, kv):
    """The sampling the model's makers give, as "temperature=1.0,top_p=0.95,top_k=20"
    with where it was found: generation_config.json beside the model or in its
    tokenizer/ folder (where Halogen reads it), else the GGUF's
    general.sampling.* keys. ("", "") when neither has any."""
    keys = (("temperature", "temp"), ("top_p", "top_p"), ("top_k", "top_k"))
    def listed(get):
        out = []
        for name, _ in keys:
            v = get(name)
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v < 1e6: continue
            out.append("%s=%s" % (name, v if isinstance(v, int) else round(v, 4)))
        return ",".join(out)
    for sub in ("", "tokenizer/"):
        try:
            found = json.loads(small_file(folder, sub + "generation_config.json") or "null")
        except BAD:
            continue
        if isinstance(found, dict) and listed(found.get): return listed(found.get), sub + "generation_config.json"
    meta = dict((name, kv.get("general.sampling." + key)) for name, key in keys)
    if listed(meta.get): return listed(meta.get), "the GGUF's general.sampling metadata"
    return "", ""


def thinking(folder, main):
    """Prints "<thinks> <sampling> <where>": thinks is yes when the chat template
    has a thinking switch (<think>, enable_thinking or reasoning_effort), no when
    it has none, - when no template was found; sampling and where as sampling(),
    - for none. A file that cannot be read counts as not found."""
    kv = {}
    if main.lower().endswith(".gguf"):
        try: kv, _ = header(inside(folder, main))
        except BAD: pass
    template = chat_template(folder, kv)
    thinks = "-" if template is None else \
        "yes" if any(s in template for s in ("<think>", "enable_thinking", "reasoning_effort")) else "no"
    values, where = sampling(folder, kv)
    print(thinks, values or "-", where or "-")
    return 0


def plan(gpu, ram, folder, main, mmproj, draft, lora="-"):
    """See gguf_plan in detect-backend.sh. Returns the exit status."""
    gpu, ram = int(gpu), int(ram)
    main, mmproj, draft = (n if n == "-" else os.path.join(folder, n) for n in (main, mmproj, draft))
    try:
        kv, _ = header(main)
        arch = kv["general.architecture"]
        if arch in DRAFTS:
            print("it is a draft model (%s), not a model that runs on its own" % arch); return 3
        if arch == "clip" or kv.get("general.type") in ("adapter", "mmproj"):
            print("it is an add-on, not a model that runs on its own"); return 3
        limit = int(kv[arch + ".context_length"])
        if limit < 1: raise ValueError("context_length is %d" % limit)
        w, (grow, fixed) = weights(main), cache(kv)
    except BAD as e:
        print("its GGUF metadata cannot be read (%s)" % said(e)); return 1
    with_lora, why = "-", ""
    if lora != "-":
        try:
            path = inside(folder, lora)
            why = misfit(*base_tensors(main), *header(path, True)) or ""
            if not why: w += os.path.getsize(path)
        except BAD as e:
            why = "it cannot be read (%s)" % said(e)
        with_lora = "misfit" if why else "ok"
    w_gpu = w + (os.path.getsize(mmproj) + 1024 * MIB if mmproj != "-" else 0)
    kind, extra = "-", (0, 0, 0)
    if draft != "-":
        try:
            d, _ = header(draft)
            a = d["general.architecture"]
            dgrow, dfixed = cache(d)
            extra = (os.path.getsize(draft) + 1024 * MIB, dgrow, dfixed)
            kind = DRAFTS.get(a) or ("draft-mtp" if d.get(a + ".nextn_predict_layers") else "draft-simple")
        except BAD:
            kind = "unreadable"
    def need(ctx):
        return int((w_gpu + extra[0]) * 1.05 + (ctx * (grow + extra[1]) + fixed + extra[2]) * 1.1 + 1024 * MIB + ctx * 4 * UB)
    def longest(top, fits):
        top = min(limit, top)
        floor = min(top, 32768)
        for c in [top] + list(range(top // 8192 * 8192, floor - 1, -8192)):
            if fits(c): return c
        return 0
    g = longest(1 << 20, lambda c: need(c) <= gpu * MIB)
    if not g and kind.startswith("draft-"):
        with_draft, extra = extra, (0, 0, 0)
        g = longest(1 << 20, lambda c: need(c) <= gpu * MIB)
        if g: kind = "nofit"
        else: extra = with_draft
    c = longest(65536, lambda c: (c * grow + fixed) * 1.1 <= (ram - 8) * 2**30) or min(limit, 32768)
    on_cpu = int(w_gpu * 1.05 + (c * grow + fixed) * 1.1)
    print(g, c, need(g or min(limit, 32768)) // MIB, kind, with_lora, on_cpu // MIB, thinking_levels(kv))
    if why: print(why)
    return 0


def main(argv):
    if argv[:1] == ["plan"] and len(argv) in (7, 8): return plan(*argv[1:])
    if argv[:1] == ["thinking"] and len(argv) == 3: return thinking(*argv[1:])
    if len(argv) == 2 and argv[0] in ("facts", "addons"):
        ask = json.loads(sys.stdin.read(64 * MIB))
        json.dump({"facts": facts, "addons": addons}[argv[0]](argv[1], ask), sys.stdout)
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
