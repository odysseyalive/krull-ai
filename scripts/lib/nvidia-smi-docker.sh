#!/bin/sh
# nvidia-smi for scripts/switch-engine.sh when it runs inside a container,
# where the driver's own tool is missing: NVIDIA's container runtime adds it to
# any container that asks for the GPU. Set as KRULL_NVIDIA_SMI.
exec docker run --rm --gpus all --network none --entrypoint nvidia-smi "$KRULL_SMI_IMAGE" "$@"
