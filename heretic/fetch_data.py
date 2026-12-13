"""Fetch, or check offline, everything a Heretic 2.1.0 config reads from Hugging Face.

Krull's own helper for ./krull heretic (scripts/heretic.sh), baked into the
krull-heretic image. The full Heretic run happens in heretic-gpu, which has
no network (network_mode: none), so whatever it reads must already be in the
Hugging Face cache under data/heretic/cache:

    python -I fetch_data.py fetch CONFIG.toml   # networked heretic service
    python -I fetch_data.py check CONFIG.toml   # heretic-gpu, offline, before the run

What a config reads, taken from heretic 2.1.0's own code and the shipped
configs (v2.1.0):
  - every table with a `dataset` key (prompts for scorers and modifiers),
    loaded by heretic with datasets.load_dataset(path, name=config,
    revision=commit, split=...); fetched here whole, so any split slice of it
    is cached;
  - the code defaults used when a table is absent:
    mlabonne/harmless_alpaca and mlabonne/harmful_behaviors;
  - every `model` key (BERTClassifier models), and the BERTClassifier default
    VINAY-UMRETHE/Refusal-Classifier when that scorer is on without one;
  - every lm-eval task of a BenchmarkScore scorer (`task`, default piqa).
Local dataset folders are left alone. check exits 2 with the list of what is
missing, never reaching out (HF_*_OFFLINE are set by compose).
"""

import sys
import tomllib

DEFAULT_DATASETS = ["mlabonne/harmless_alpaca", "mlabonne/harmful_behaviors"]
DEFAULT_CLASSIFIER = "VINAY-UMRETHE/Refusal-Classifier"


def is_hf_id(s):
    return isinstance(s, str) and s.count("/") == 1 and not s.startswith((".", "/"))


def walk(node, path=()):
    if isinstance(node, dict):
        yield path, node
        for k, v in node.items():
            yield from walk(v, path + (k,))
    elif isinstance(node, list):
        for v in node:
            yield from walk(v, path)


def needs(config):
    datasets, models, tasks = {}, set(), set()
    for d in DEFAULT_DATASETS:
        datasets[(d, None, None)] = None
    plugins = [s.get("plugin", "") for s in config.get("scorers", []) if isinstance(s, dict)]
    for path, table in walk(config):
        if is_hf_id(table.get("dataset")):
            datasets[(table["dataset"], table.get("config"), table.get("commit"))] = None
        if path[:1] == ("scorer",) and is_hf_id(table.get("model")):
            models.add(table["model"])
        if path[:1] == ("scorer",) and len(path) >= 2 and path[1].startswith("BenchmarkScore") and "task" in table:
            tasks.add(table["task"])
    if any(p.endswith("BERTClassifier") for p in plugins) and not models:
        models.add(DEFAULT_CLASSIFIER)
    if any(p.endswith("BenchmarkScore") for p in plugins) and not tasks:
        tasks.add("piqa")
    return list(datasets), sorted(models), sorted(tasks)


def main():
    mode, cfg_path = sys.argv[1], sys.argv[2]
    with open(cfg_path, "rb") as f:
        config = tomllib.load(f)
    datasets, models, tasks = needs(config)

    from datasets import load_dataset
    from huggingface_hub import snapshot_download

    missing = []
    for path, name, commit in datasets:
        print(f"dataset {path}{' / ' + name if name else ''}{' @ ' + commit if commit else ''}")
        try:
            load_dataset(path, name=name, revision=commit)
        except Exception as e:  # offline and not cached, or gone upstream
            missing.append(f"dataset {path} ({type(e).__name__})")
    for m in models:
        print(f"model {m}")
        try:
            snapshot_download(m, local_files_only=(mode == "check"))
        except Exception as e:
            missing.append(f"model {m} ({type(e).__name__})")
    if tasks:
        print(f"lm-eval tasks {', '.join(tasks)}")
        try:
            from lm_eval.tasks import TaskManager, get_task_dict

            get_task_dict(tasks, TaskManager())
        except Exception as e:
            missing.append(f"lm-eval tasks {', '.join(tasks)} ({type(e).__name__})")

    if missing:
        print("\nNot available" + (" offline" if mode == "check" else "") + ":", file=sys.stderr)
        for m in missing:
            print("  - " + m, file=sys.stderr)
        sys.exit(2)
    print("all data for this config is cached")


if __name__ == "__main__":
    main()
