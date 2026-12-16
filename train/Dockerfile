# syntax=docker/dockerfile:1
# krull-train: the on-demand LoRA tool image behind ./krull train
# (scripts/train.sh) and Krull Home's Training runs panel. Never part of the
# running stack: compose profile `train`, never in COMPOSE_PROFILES, so start,
# update and the updater never pull, build or start it. ./krull train build
# (or the first ./krull train prepare) builds it.
#
# It trains a standard LoRA (PEFT + TRL SFTTrainer) on full-precision BF16
# Qwen4-35B-A3B weights on the GPU, and merges the adapter back into BF16
# safetensors (CPU), which `./krull heretic quant` turns into a .hgn model.
#
# Base: the same AMD ROCm PyTorch image krull-heretic uses, by the same
# digest (ROCm 7.2 / PyTorch 2.9.1 / Python 3.12, read 2026-12-13), so the
# multi-GB layers are shared. Whether this torch build carries gfx1151
# (Strix Halo) kernels is not verified: the build prints its compiled GPU
# targets, and ./krull train run checks that torch sees the GPU first.
FROM rocm/pytorch:rocm7.2_ubuntu24.04_py3.12_pytorch_release_2.9.1@sha256:a3b65813621095e3389269417e963725b59310184588c9d2490d44e6e83fa01c

# transformers 5.27.1, peft 0.22.0, trl 1.19.0, accelerate 1.16.0,
# datasets 5.2.0 and every dependency, from requirements.lock: exact versions
# with sha256 hashes, installed with --require-hashes --no-deps, so pip fetches
# nothing that is not in the lock. The base image's ROCm torch and torchvision
# stay in place; pip check confirms they satisfy the rest. Its header says how
# to regenerate it.
COPY requirements.lock /tmp/requirements.lock
RUN set -eux; \
    pip install --no-cache-dir --require-hashes --no-deps -r /tmp/requirements.lock; \
    pip check; \
    rm /tmp/requirements.lock; \
    python -c 'import transformers, peft, trl; from transformers import Qwen4MoeForConditionalGeneration; print("transformers", transformers.__version__, "peft", peft.__version__, "trl", trl.__version__)'

# Print the compiled GPU targets (readable without a GPU) into the build log.
RUN python -c 'import torch; f = getattr(torch._C, "_cuda_getArchFlags", lambda: "")() or "(not reported)"; print("torch", torch.__version__, "hip", torch.version.hip, "archs:", f, "" if "gfx1151" in f else "-- WARNING: gfx1151 not listed")'

# Krull's own trainer (train, merge). Run with python -I. COPY --chmod gives
# the folder it creates the same 0644, which a non-root user cannot enter,
# so the folder is opened up after.
COPY --chmod=0644 krull_train.py /opt/krull-train/krull_train.py
RUN chmod 0755 /opt/krull-train

# No USER: every caller runs it with --user <repo owner> (scripts/train.sh,
# krull-home/server/lib/train.ts), so nothing is written as root.
WORKDIR /runs
