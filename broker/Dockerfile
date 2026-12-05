# syntax=docker/dockerfile:1
# krull-web-broker — deterministic web-access broker for the Open WebUI → Ollama
# chat path. Speaks the OWUI external search/loader HTTP contracts; routes intent
# to SearXNG + e2e-proof-mcp, which this image carries and the broker spawns as a
# long-lived stdio child (node /opt/e2e-proof-mcp/dist/index.js). No MCP endpoint
# is exposed on any network.
#
# e2e-proof-mcp comes in as the compose named context `e2e-proof-mcp`
# (additional_contexts: ../e2e-proof-mcp); the build context stays ./broker.
# Only package.json, package-lock.json, tsconfig.json, src/ and
# templates/wall-rules/ are copied: the sibling has no .dockerignore, so its host
# node_modules and .git must never enter the image.

# --- Stage 1: build e2e-proof-mcp (dev dependencies, tsc) ---
FROM node:22-bookworm AS mcp-build
WORKDIR /src
COPY --from=e2e-proof-mcp package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY --from=e2e-proof-mcp src ./src
RUN npm run build

# --- Python 3.12 source: bookworm's apt ships 3.11, so take the official
# python:3.12-slim-bookworm tree (same Debian release, same glibc). ---
FROM python:3.12-slim-bookworm AS py

# --- Runtime: Node 22 base (as the deleted upstream Dockerfile used), plus
# Python 3.12, Chromium/Chrome and the built server. ---
FROM node:22-bookworm
ARG TARGETARCH

COPY --from=py /usr/local/ /usr/local/
RUN ldconfig && python3 --version

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    XDG_CACHE_HOME=/home/node/.cache \
    E2E_PROOF_MCP_ENTRY=/opt/e2e-proof-mcp/dist/index.js \
    NODE_ENV=production \
    PYTHONUNBUFFERED=1

# Runtime dependencies only (no typescript or other dev dependencies).
WORKDIR /opt/e2e-proof-mcp
COPY --from=e2e-proof-mcp package.json package-lock.json ./
RUN npm ci --omit=dev

# Browser + its system libraries, as root, against the pinned `playwright` in
# package.json (never a hardcoded version). Real Google Chrome on amd64 (the
# server prefers it: bundled Chromium is an anti-bot tell); Google ships no
# linux/arm64 Chrome, so arm64 gets bundled Chromium, which the server detects
# and uses (src/stealth.ts detectChannel). /ms-playwright stays writable:
# Playwright creates lock/registry dirs there at launch.
RUN if [ "$TARGETARCH" = "amd64" ]; then CH=chrome; else CH=chromium; fi \
 && npx playwright install --with-deps "$CH" \
 && mkdir -p /ms-playwright \
 && chmod -R a+rwX /ms-playwright

COPY --from=mcp-build /src/dist ./dist
# Read at runtime relative to dist/ (src/wall-rules.ts SHIPPED_RULES_PATH).
COPY --from=e2e-proof-mcp templates/wall-rules ./templates/wall-rules

# Broker: dependencies first for layer caching, source last so a Python edit
# does not re-download the browser.
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY *.py ./
# Offline suite, so `docker compose run --rm web-broker python tests/run.py` runs.
COPY tests/ ./tests/

# Non-root: a prompt-influenced page drives this browser. `node` (uid 1000)
# ships with the base image; the server keeps its state under XDG_CACHE_HOME.
RUN mkdir -p /home/node/.cache && chown -R node:node /home/node
USER node

EXPOSE 8130

CMD ["python", "app.py"]
