# syntax=docker/dockerfile:1
# krull-heretic: the on-demand Heretic tool image behind ./krull heretic
# (scripts/heretic.sh). Never part of the running stack: compose profile
# `heretic`, never in COMPOSE_PROFILES, so start, update and the updater never
# pull, build or start it. scripts/heretic.sh builds it on first use.
#
# It does two things, both ending in BF16 safetensors under data/heretic/work/
# that `halogen quant` (the halogen-quant service) turns into a .hgn model:
#   - the fast path: yanauto's published Heretic edit_basis applied onto a
#     BF16 Qwen4-35B-A3B with yanauto's apply_edit_basis.py (a tensor
#     projection, CPU only, minutes);
#   - the opt-in full path: a Heretic optimization run (heretic-llm) on the
#     GPU, with any Heretic config.
#
# Base: AMD's ROCm PyTorch image, pinned by digest: the newest ROCm 7.2 /
# PyTorch 2.9.1 / Python 3.12 tag found on 2026-12-13 (digest read with
# `docker buildx imagetools inspect`). Heretic needs Python 3.10+ and PyTorch
# 2.6+. Whether this torch build carries gfx1151 (Strix Halo) kernels is not
# verified: the build prints its compiled GPU targets below, and
# ./krull heretic run checks that torch sees the GPU before it starts.
FROM rocm/pytorch:rocm7.2_ubuntu24.04_py3.12_pytorch_release_2.9.1@sha256:a3b65813621095e3389269417e963725b59310184588c9d2490d44e6e83fa01c

# heretic-llm 2.1.0 and every dependency, from requirements.lock: exact
# versions with sha256 hashes, installed with --require-hashes --no-deps, so
# pip fetches nothing that is not in the lock. 2.1.0 is the last release:
# github.com/p-e-w/heretic was archived on 2026-11-28 (issue #601, no
# successor). AGPL-3.0-or-later. The lock leaves out torch, torchvision and
# the packages only they need, so the base image's ROCm builds stay in place
# (pip check confirms they satisfy heretic's requirements). Its header says
# how to regenerate it.
COPY requirements.lock /tmp/requirements.lock
RUN set -eux; \
    pip install --no-cache-dir --require-hashes --no-deps -r /tmp/requirements.lock; \
    pip check; \
    rm /tmp/requirements.lock; \
    command -v heretic; command -v hf

# Print the compiled GPU targets (readable without a GPU) into the build log,
# so a torch without gfx1151 shows up here. Print only: the call is private
# and its output on this build has not been seen.
RUN python -c 'import torch; f = getattr(torch._C, "_cuda_getArchFlags", lambda: "")() or "(not reported)"; print("torch", torch.__version__, "hip", torch.version.hip, "archs:", f, "" if "gfx1151" in f else "-- WARNING: gfx1151 not listed")'

# Fast path inputs, from yanauto/Qwen4-35B-A3B-Heretic at commit dbf50737
# (Apache-2.0): apply_edit_basis.py (third-party code: read in full before
# pinning; it only reads safetensors and writes safetensors, uses CUDA/HIP if
# visible and the CPU otherwise) and the 654 KB edit_basis.safetensors
# (rank-3 basis for layers 8..33, params in its metadata). Both checked by
# sha256 at build time; run with python -I.
ADD --chmod=0644 --checksum=sha256:355d2a595c38e9aaefd03281806a6658feb9ad556c08df59f6af7402f0e741cf \
    https://huggingface.co/yanauto/Qwen4-35B-A3B-Heretic/resolve/dbf507377795c4c67242b4b1b5aa64e34f2c9688/apply_edit_basis.py \
    /opt/krull-heretic/yanauto/apply_edit_basis.py
ADD --chmod=0644 --checksum=sha256:0279db6430cb2de695afb4cc11eba4370e7f3d0f94a5889f2d32bf61f97ca7f6 \
    https://huggingface.co/yanauto/Qwen4-35B-A3B-Heretic/resolve/dbf507377795c4c67242b4b1b5aa64e34f2c9688/edit_basis.safetensors \
    /opt/krull-heretic/yanauto/edit_basis.safetensors

# Heretic's own configs are not in the wheel; these are the repo's files at
# tag v2.1.0 (commit 4f89482c), the release the wheel was built from.
# ./krull heretic run --config <name> picks one; a file of your own works too.
ARG HERETIC_RAW=https://raw.githubusercontent.com/p-e-w/heretic/4f89482c0d63f2552a582215939910f9f45a3e5f
ADD --chmod=0644 --checksum=sha256:7c251932a17020997ce247e2c32c76162d194edd08e005a97ca9fa15852ae841 ${HERETIC_RAW}/config.default.toml /opt/krull-heretic/configs/config.default.toml
ADD --chmod=0644 --checksum=sha256:f58b61c2d7a09c0edd50f4b801411c732e8e9d48726573d22b57bbd2f29fd1a1 ${HERETIC_RAW}/config.noslop.toml /opt/krull-heretic/configs/config.noslop.toml
ADD --chmod=0644 --checksum=sha256:98b6097c005185583446a45a74c6d946e545c3fd24960efcdd744f9d8815a4ad ${HERETIC_RAW}/config.nosyco.toml /opt/krull-heretic/configs/config.nosyco.toml
ADD --chmod=0644 --checksum=sha256:c740a6834ff97f64a89c4eccd4c54448b6161d14f6b747c62b6b418888419f4c ${HERETIC_RAW}/config.terse.toml /opt/krull-heretic/configs/config.terse.toml
ADD --chmod=0644 --checksum=sha256:ccec9deca0f27b4bbefc3f99876e3ec0b7d77f89b3b6650198aee11c5a250399 ${HERETIC_RAW}/config.nohumor.toml /opt/krull-heretic/configs/config.nohumor.toml
ADD --chmod=0644 --checksum=sha256:aceb3f132deb03c6bfbdf61a909a5268096d6ee3f76aa74a6fd82b5709bd160a ${HERETIC_RAW}/config.emotions.toml /opt/krull-heretic/configs/config.emotions.toml

# Krull's own helper: fetches, or checks offline, the datasets and models a
# Heretic config reads, because heretic-gpu runs with no network.
COPY --chmod=0644 fetch_data.py /opt/krull-heretic/fetch_data.py
# ADD/COPY --chmod=0644 gives the folders they create 0644 too, which the
# non-root user every run uses cannot enter; open them up.
RUN chmod 0755 /opt/krull-heretic /opt/krull-heretic/yanauto /opt/krull-heretic/configs

# No USER: scripts/heretic.sh always runs it with --user <repo owner>, so
# nothing under data/heretic/ is written as root (commit 4f361b6).
WORKDIR /heretic
