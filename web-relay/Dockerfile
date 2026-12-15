# krull-web-relay: krull-home's one door to krull-web-broker (see relay.py).
# Standard library only, so the image is the pinned Python base plus one
# file. Python 3.12.16 on Alpine, the multi-arch index pinned by digest
# (read 2026-12-15). Compose runs it read-only, as nobody, with no
# capabilities.
FROM python:3.12-alpine@sha256:bc21b0346f531d55bcf3759f1f03df668fa0f0ba6bb1f5fa50f395f9dd680ea7
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY relay.py ./
# Offline suite: docker run --rm krull-web-relay python tests/run.py
COPY tests/ ./tests/
USER 65534:65534
EXPOSE 8140
CMD ["python", "relay.py"]
