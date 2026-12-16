#!/usr/bin/env python3
"""Krull's LoRA trainer: the code inside the krull-train image.

Run by scripts/train.sh (./krull train run|merge) through the compose
services train-gpu and train, and by Krull Home's Training runs panel
(krull-home/server/lib/train.ts), always as the repo owner, with no network
and the Hugging Face libraries offline. Everything it reads is local.

  train --run DIR --base DIR [--method sft|dpo] [options]
      Standard LoRA (PEFT) on full-precision BF16 weights, one of two ways:
        sft (default)  TRL's SFTTrainer on DIR/data/approved.jsonl, the Grow
                       training set: learn to give these answers.
        dpo            TRL's DPOTrainer on DIR/data/preferences.jsonl, the
                       Grow preference pairs: learn to prefer the chosen
                       answer over the rejected one. The reference model is
                       the base with the adapter disabled (the trainer gets
                       the LoRA config, not a wrapped model), so no second
                       copy of the weights is loaded.
      The file is copied in by whoever started the run, so the run can be
      repeated. Writes checkpoints to DIR/checkpoints/ (the same command
      resumes from the newest one), the adapter to DIR/adapter/,
      DIR/progress.json (phase, step, total, loss, eta) for the page, and
      DIR/run.json (the recipe and the result).
  merge --base DIR --adapter DIR --out DIR
      PEFT merge_and_unload: the adapter folded into the BF16 weights, saved
      as BF16 safetensors that `halogen quant` reads. Then the saved tensor
      names are checked against the base's, so a renamed or re-split tensor
      stops here and not inside halogen quant.

Target modules (Qwen4-35B-A3B, transformers' qwen4_moe): the attention
projections of both layer kinds (full attention q/k/v/o_proj; the linear
attention (Gated DeltaNet) in_proj_qkv, in_proj_z and out_proj) and the shared
expert (gate/up/down_proj) of every decoder layer, never the vision tower.
Qwen4's 256 routed experts are one fused tensor per layer
(mlp.experts.gate_up_proj and mlp.experts.down_proj, nn.Parameter, not
nn.Linear), which plain target_modules cannot reach. This is the same open
question as ./krull heretic run. PEFT 0.17+ can wrap such a parameter
(target_parameters); --experts turns that on. It is off by default because it
has only run on a tiny synthetic model on the CPU, never on the real one.
"""
from __future__ import annotations

import argparse
import datetime
import glob
import hashlib
import json
import os
import shutil
import signal
import stat
import sys
import time

# The attention projections of both layer kinds and the shared expert, in
# decoder layers only (never the vision tower, never the MTP head). PEFT
# full-matches a string target_modules as a regex against each module name.
TARGET_REGEX = (
    r"^(?!.*(?:visual|vision|mtp)).*\.layers\.\d+\."
    r"(?:self_attn\.(?:q_proj|k_proj|v_proj|o_proj)"
    r"|linear_attn\.(?:in_proj_qkv|in_proj_z|out_proj)"
    r"|mlp\.shared_expert\.(?:gate_proj|up_proj|down_proj))$"
)
EXPERT_PARAMS = ["mlp.experts.gate_up_proj", "mlp.experts.down_proj"]


def now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def write_json(path: str, obj: dict) -> None:
    """Atomic, and never through a symlink: a temp file renamed over it."""
    d = os.path.dirname(path)
    tmp = os.path.join(d, ".%s.%d.tmp" % (os.path.basename(path), os.getpid()))
    try:
        os.unlink(tmp)
    except FileNotFoundError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, "w") as f:
        json.dump(obj, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def read_json(path: str) -> dict | None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    with os.fdopen(fd) as f:
        if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
            return None
        try:
            v = json.load(f)
        except ValueError:
            return None
    return v if isinstance(v, dict) else None


def read_examples(path: str) -> tuple[list[dict], str]:
    """Grow training lines as TRL prompt/completion pairs, and the file's sha256.

    Every message before the last assistant answer is the prompt, the last
    answer the completion, so the loss is on the answer only.
    """
    with open(path, "rb") as f:
        raw = f.read()
    rows = []
    for line in raw.decode("utf-8").splitlines():
        if not line.strip():
            continue
        try:
            ex = json.loads(line)
        except ValueError:
            continue
        msgs = [m for m in ex.get("messages", []) if isinstance(m, dict)
                and m.get("role") in ("system", "user", "assistant") and isinstance(m.get("content"), str)]
        if len(msgs) < 2 or msgs[-1]["role"] != "assistant":
            continue
        rows.append({"prompt": msgs[:-1], "completion": [msgs[-1]]})
    return rows, hashlib.sha256(raw).hexdigest()


def read_preferences(path: str) -> tuple[list[dict], str]:
    """Grow preference pairs as TRL's conversational preference rows, and the file's sha256.

    The prompt is the conversation up to the question (ending with the
    user's turn); chosen and rejected are one assistant message each.
    """
    with open(path, "rb") as f:
        raw = f.read()
    rows = []
    for line in raw.decode("utf-8").splitlines():
        if not line.strip():
            continue
        try:
            ex = json.loads(line)
        except ValueError:
            continue
        msgs = [m for m in ex.get("prompt", []) if isinstance(m, dict)
                and m.get("role") in ("system", "user", "assistant") and isinstance(m.get("content"), str)]
        chosen, rejected = ex.get("chosen"), ex.get("rejected")
        if not msgs or msgs[-1]["role"] != "user" or not isinstance(chosen, str) or not isinstance(rejected, str):
            continue
        if not chosen.strip() or not rejected.strip() or chosen == rejected:
            continue
        rows.append({"prompt": msgs,
                     "chosen": [{"role": "assistant", "content": chosen}],
                     "rejected": [{"role": "assistant", "content": rejected}]})
    return rows, hashlib.sha256(raw).hexdigest()


# Defaults that differ by method. DPO's follow the alignment-handbook's
# LoRA DPO recipe (one epoch, learning rate 5e-6, beta 0.1 as TRL's default):
# a preference run nudges an already good model and overshoots easily.
DEFAULTS = {"sft": {"epochs": 3.0, "lr": 1e-4}, "dpo": {"epochs": 1.0, "lr": 5e-6}}
DATA_FILE = {"sft": "approved.jsonl", "dpo": "preferences.jsonl"}


def load_base(base: str, device: str):
    """The BF16 model with the class its config names (Qwen4MoeForConditionalGeneration)."""
    import torch
    import transformers

    cfg = transformers.AutoConfig.from_pretrained(base, local_files_only=True)
    arch = (getattr(cfg, "architectures", None) or [""])[0]
    cls = getattr(transformers, arch, None) or transformers.AutoModelForCausalLM
    kw = {"local_files_only": True, "dtype": torch.bfloat16}
    if device == "cuda":
        kw["device_map"] = {"": 0}
    model = cls.from_pretrained(base, **kw)
    tok = transformers.AutoTokenizer.from_pretrained(base, local_files_only=True)
    return model, tok


def pick_device(want: str) -> str:
    import torch

    if want == "cpu":
        return "cpu"
    if torch.cuda.is_available():
        return "cuda"
    if want == "cuda":
        sys.exit("no GPU visible to PyTorch (ROCm): check /dev/kfd, /dev/dri and the video/render groups")
    return "cpu"


def latest_checkpoint(out: str) -> str | None:
    cps = [p for p in glob.glob(os.path.join(out, "checkpoint-*")) if os.path.isdir(p) and not os.path.islink(p)]
    cps.sort(key=lambda p: int(p.rsplit("-", 1)[1]) if p.rsplit("-", 1)[1].isdigit() else -1)
    return cps[-1] if cps else None


def describe_targets(model) -> dict:
    kinds = {"attention": 0, "linear_attention": 0, "shared_expert": 0, "routed_experts": 0, "other": 0}
    for name, mod in model.named_modules():
        if not hasattr(mod, "lora_A"):
            continue
        if ".self_attn." in name:
            kinds["attention"] += 1
        elif ".linear_attn." in name:
            kinds["linear_attention"] += 1
        elif ".shared_expert." in name:
            kinds["shared_expert"] += 1
        elif ".experts" in name:
            kinds["routed_experts"] += 1
        else:
            kinds["other"] += 1
    return kinds


def cmd_train(a: argparse.Namespace) -> None:
    run = a.run
    dpo = a.method == "dpo"
    data = os.path.join(run, "data", DATA_FILE[a.method])
    prog_path = os.path.join(run, "progress.json")
    run_path = os.path.join(run, "run.json")
    if not os.path.isfile(data):
        sys.exit("%s is missing: the run's copy of the approved %s" % (data, "preference pairs" if dpo else "training set"))
    progress = {"phase": "loading", "step": 0, "total": None, "loss": None, "eta": None,
                "epoch": None, "updated": now(), "pid": os.getpid()}
    write_json(prog_path, progress)

    def set_progress(**kw):
        progress.update(kw, updated=now())
        write_json(prog_path, progress)

    # docker stop (Cancel on the page): say so, then stop. The newest
    # checkpoint stays, and the same command resumes from it.
    def on_term(signum, _frame):
        set_progress(phase="stopped")
        os._exit(128 + signum)

    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)

    try:
        rows, digest = read_preferences(data) if dpo else read_examples(data)
        if not rows:
            raise SystemExit(
                "no usable pairs in %s (each needs a prompt ending with the user's turn, and two different answers)" % data
                if dpo else
                "no usable examples in %s (each needs a user message and an assistant answer)" % data)

        import torch
        import transformers
        import peft
        import trl
        from datasets import Dataset

        torch.manual_seed(a.seed)
        device = pick_device(a.device)
        model, tok = load_base(a.base, device)
        if device == "cpu":
            model = model.float()  # bf16 matmuls on most CPUs are slow or missing
        if a.experts and a.dropout:
            # PEFT's ParamWrapper (target_parameters) refuses dropout.
            print("[krull-train] --experts: LoRA dropout set to 0 (PEFT does not support it there)", flush=True)
            a.dropout = 0.0
        lcfg = peft.LoraConfig(
            r=a.rank, lora_alpha=a.alpha, lora_dropout=a.dropout, bias="none", task_type="CAUSAL_LM",
            target_modules=TARGET_REGEX,
            target_parameters=EXPERT_PARAMS if a.experts else None,
        )
        if not dpo:
            model = peft.get_peft_model(model, lcfg)
        # DPO: the trainer wraps the model itself from lcfg, and with no
        # ref_model computes the reference log-probs with the adapter
        # disabled, i.e. the base. (Handing it an already wrapped model would
        # make it copy the adapter into a frozen "ref" adapter instead.)

        out = os.path.join(run, "checkpoints")
        common = dict(
            output_dir=out,
            num_train_epochs=a.epochs,
            per_device_train_batch_size=a.batch,
            gradient_accumulation_steps=a.grad_accum,
            learning_rate=a.lr,
            lr_scheduler_type="cosine",
            warmup_steps=0.03,
            logging_steps=1,
            save_strategy="steps",
            save_steps=a.save_steps,
            save_total_limit=2,
            bf16=device == "cuda",
            use_cpu=device == "cpu",
            gradient_checkpointing=device == "cuda",
            max_length=a.max_len,
            report_to="none",
            seed=a.seed,
            dataloader_num_workers=0,
            disable_tqdm=True,
        )

        class Progress(transformers.TrainerCallback):
            t0 = 0.0
            s0 = 0

            def on_train_begin(self, args, state, control, **kw):
                self.t0, self.s0 = time.time(), state.global_step
                set_progress(phase="training", step=state.global_step, total=state.max_steps)

            def on_log(self, args, state, control, logs=None, **kw):
                if logs and "loss" in logs:
                    progress["loss"] = round(float(logs["loss"]), 4)

            def on_step_end(self, args, state, control, **kw):
                done = state.global_step - self.s0
                per = (time.time() - self.t0) / done if done > 0 else None
                eta = int(per * (state.max_steps - state.global_step)) if per else None
                set_progress(step=state.global_step, total=state.max_steps, eta=eta,
                             epoch=round(float(state.epoch or 0), 3))

            def on_save(self, args, state, control, **kw):
                set_progress(checkpoint=state.global_step)

        if dpo:
            cfg = trl.DPOConfig(**common, beta=a.beta)
            trainer = trl.DPOTrainer(
                model=model, ref_model=None, args=cfg, train_dataset=Dataset.from_list(rows),
                processing_class=tok, callbacks=[Progress()], peft_config=lcfg,
            )
        else:
            cfg = trl.SFTConfig(**common, completion_only_loss=True, packing=False)
            trainer = trl.SFTTrainer(
                model=model, args=cfg, train_dataset=Dataset.from_list(rows),
                processing_class=tok, callbacks=[Progress()],
            )

        targets = describe_targets(trainer.model)
        if sum(targets.values()) == 0:
            raise SystemExit("no module matched the LoRA targets; is this a Qwen4 (qwen4_moe) model?")
        trainable, total = trainer.model.get_nb_trainable_parameters()
        print("[krull-train] %s, LoRA modules: %s; trainable %d of %d parameters (%.3f%%)"
              % (a.method.upper(), targets, trainable, total, 100.0 * trainable / max(total, 1)), flush=True)

        prev = read_json(run_path) or {}
        record = {
            "status": "running",
            "method": a.method,
            "startedAt": prev.get("startedAt") or now(),
            "resumedAt": (prev.get("resumedAt") or []) + ([now()] if prev.get("startedAt") else []),
            ("pairs" if dpo else "examples"): len(rows),
            "trainingSetSha256": digest,
            "args": {k: getattr(a, k) for k in ("method", "epochs", "rank", "alpha", "lr", "max_len", "batch",
                                                 "grad_accum", "dropout", "experts", "seed", "save_steps")
                     + (("beta",) if dpo else ())},
            "targets": targets,
            "trainableParameters": trainable,
            "device": device if device == "cpu" else "cuda (%s)" % torch.cuda.get_device_name(0),
            "versions": {"torch": torch.__version__, "hip": getattr(torch.version, "hip", None),
                         "transformers": transformers.__version__, "peft": peft.__version__, "trl": trl.__version__},
        }
        if dpo:
            record["reference"] = "the base model with the adapter disabled (TRL DPOTrainer, peft_config, no ref_model)"
        if prev.get("startedAt") and prev.get("method", "sft") != a.method:
            raise SystemExit("this run started as %s; a run keeps its method, so start a new run instead" % prev.get("method", "sft"))
        if prev.get("startedAt") and prev.get("trainingSetSha256") not in (None, digest):
            raise SystemExit("data/%s changed since this run started; start a new run instead" % DATA_FILE[a.method])
        write_json(run_path, {**prev, **record})

        resume = latest_checkpoint(out)
        if resume:
            print("[krull-train] resuming from %s" % resume, flush=True)
        result = trainer.train(resume_from_checkpoint=resume)
        set_progress(phase="saving", eta=None)
        trainer.save_model(os.path.join(run, "adapter"))
        losses = [h["loss"] for h in trainer.state.log_history if "loss" in h]
        record.update(status="done", finishedAt=now(), steps=trainer.state.global_step,
                      finalLoss=losses[-1] if losses else None,
                      trainRuntimeSeconds=round(float(result.metrics.get("train_runtime", 0)), 1))
        write_json(run_path, {**(read_json(run_path) or {}), **record})
        set_progress(phase="done", step=trainer.state.global_step, eta=0)
        print("[krull-train] adapter saved in %s" % os.path.join(run, "adapter"), flush=True)
    except BaseException as e:  # noqa: BLE001 - the page must see every failure
        if isinstance(e, SystemExit) and e.code in (0, None):
            raise
        msg = str(e) if not isinstance(e, SystemExit) else str(e.code)
        set_progress(phase="failed", error=msg[:500])
        prev = read_json(run_path) or {}
        write_json(run_path, {**prev, "status": "failed", "error": msg[:500], "failedAt": now()})
        raise


def safetensor_names(folder: str) -> set[str]:
    from safetensors import safe_open

    names: set[str] = set()
    for f in sorted(glob.glob(os.path.join(folder, "*.safetensors"))):
        with safe_open(f, framework="pt") as st:
            names.update(st.keys())
    return names


def cmd_merge(a: argparse.Namespace) -> None:
    import peft

    if os.path.exists(a.out):
        sys.exit("%s already exists; nothing is replaced" % a.out)
    if not os.path.isfile(os.path.join(a.adapter, "adapter_config.json")):
        sys.exit("%s holds no adapter (adapter_config.json); finish the run first" % a.adapter)
    print("[krull-train] loading the BF16 base on the CPU (about 70 GB for Qwen4-35B-A3B)...", flush=True)
    model, tok = load_base(a.base, "cpu")
    model = peft.PeftModel.from_pretrained(model, a.adapter)
    print("[krull-train] merging...", flush=True)
    merged = model.merge_and_unload()
    tmp = a.out + ".partial"
    shutil.rmtree(tmp, ignore_errors=True)
    merged.save_pretrained(tmp, max_shard_size="5GB")
    tok.save_pretrained(tmp)
    # Files the base carries that save_pretrained does not write (the chat
    # template, preprocessor and generation configs): copied, never linked.
    for f in sorted(os.listdir(a.base)):
        src = os.path.join(a.base, f)
        if f.endswith((".safetensors", ".bin")) or f.endswith(".index.json") or f.startswith("."):
            continue
        if os.path.isfile(src) and not os.path.islink(src) and not os.path.exists(os.path.join(tmp, f)):
            shutil.copyfile(src, os.path.join(tmp, f))
    want, got = safetensor_names(a.base), safetensor_names(tmp)
    if want != got and not a.allow_key_mismatch:
        missing, extra = sorted(want - got), sorted(got - want)
        sys.exit("the merged tensors are not named like the base's (%d missing, e.g. %s; %d extra, e.g. %s); "
                 "halogen quant would not read them the same. Left in %s"
                 % (len(missing), missing[:3], len(extra), extra[:3], tmp))
    os.rename(tmp, a.out)
    print("[krull-train] merged BF16 model: %s (%d tensors, names match the base)" % (a.out, len(got)), flush=True)


def main() -> None:
    p = argparse.ArgumentParser(prog="krull_train.py")
    sub = p.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("train")
    t.add_argument("--run", required=True)
    t.add_argument("--base", required=True)
    t.add_argument("--method", choices=("sft", "dpo"), default="sft",
                   help="sft: learn the approved examples; dpo: learn the approved preference pairs")
    t.add_argument("--epochs", type=float, default=None, help="default 3 for sft, 1 for dpo")
    t.add_argument("--rank", type=int, default=16)
    t.add_argument("--alpha", type=int, default=32)
    t.add_argument("--lr", type=float, default=None, help="default 1e-4 for sft, 5e-6 for dpo")
    t.add_argument("--beta", type=float, default=0.1, help="dpo only: how far the model may move from the base")
    t.add_argument("--max-len", dest="max_len", type=int, default=4096)
    t.add_argument("--batch", type=int, default=1)
    t.add_argument("--grad-accum", dest="grad_accum", type=int, default=8)
    t.add_argument("--dropout", type=float, default=0.05)
    t.add_argument("--save-steps", dest="save_steps", type=int, default=25)
    t.add_argument("--seed", type=int, default=42)
    t.add_argument("--experts", action="store_true", help="also wrap the fused routed experts (target_parameters)")
    t.add_argument("--device", choices=("auto", "cuda", "cpu"), default="auto")
    m = sub.add_parser("merge")
    m.add_argument("--base", required=True)
    m.add_argument("--adapter", required=True)
    m.add_argument("--out", required=True)
    m.add_argument("--allow-key-mismatch", action="store_true")
    a = p.parse_args()
    if a.cmd == "train":
        for k, v in DEFAULTS[a.method].items():
            if getattr(a, k) is None:
                setattr(a, k, v)
        if a.beta <= 0:
            sys.exit("--beta must be positive")
        if a.rank < 1 or a.alpha < 1 or a.epochs <= 0 or a.lr <= 0 or a.max_len < 128:
            sys.exit("--rank, --alpha, --epochs and --lr must be positive, --max-len at least 128")
        cmd_train(a)
    else:
        cmd_merge(a)


if __name__ == "__main__":
    main()
