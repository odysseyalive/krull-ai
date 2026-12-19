import express from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import servicesRouter from "./routes/services.js";
import envRouter from "./routes/env.js";
import systemRouter from "./routes/system.js";
import libraryRouter, { restoreLibraryQueue } from "./routes/library.js";
import modelsRouter from "./routes/models.js";
import updateRouter from "./routes/update.js";
import growRouter from "./routes/grow.js";
import growResearchRouter from "./routes/growResearch.js";
import autopoiesisRouter from "./routes/autopoiesis.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT ?? 8000);
const REPO = process.env.KRULL_REPO ?? "/workspace";

const app = express();

/**
 * Only answer to the names this server is reached by on the host's
 * loopback. A DNS-rebinding page reaches 127.0.0.1:8000 under its own
 * hostname, so its Host header names that hostname and gets 421 before any
 * route or static file runs, GETs included.
 */
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`]);
app.use((req, res, next) => {
  if (ALLOWED_HOSTS.has((req.get("host") ?? "").toLowerCase())) return next();
  res
    .status(421)
    .type("text/plain")
    .send(`Misdirected request: Krull Home answers only to ${[...ALLOWED_HOSTS].join(", ")}.\n`);
});

/**
 * Writes come only from this page. A browser names the page that sent a
 * write in Origin, so a write from another site (or another port on this
 * host) is refused before its body is read: the Origin's host must be one
 * of the allowed hosts above. A request with no Origin, such as curl on the
 * host, is allowed.
 */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
app.use("/api", (req, res, next) => {
  if (READ_METHODS.has(req.method)) return next();
  const refuse = (why: string): void => {
    res.status(403).json({ error: `cross-site write refused: ${why}` });
  };
  if (req.get("sec-fetch-site") === "cross-site") return refuse("Sec-Fetch-Site is cross-site");
  const origin = req.get("origin");
  if (origin === undefined) return next();
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return refuse(`Origin ${JSON.stringify(origin.slice(0, 100))} is not a URL`);
  }
  if (!ALLOWED_HOSTS.has(host.toLowerCase())) {
    return refuse(`Origin ${origin.slice(0, 100)} is not this page`);
  }
  next();
});

// Model import uploads (PUT /api/models/import/:id/file) are streamed to
// disk by their route: never buffered or parsed here, whatever their
// Content-Type (a tokenizer.json slice arrives as application/json).
const jsonBody = express.json({ limit: "256kb" });
// The research chat sends its whole conversation, up to the engine's window
// (1M tokens is about 4 MB of text); growChat.ts sums up what doesn't fit.
const chatBody = express.json({ limit: "16mb" });
const UPLOAD_PATH = /^\/api\/models\/import\/[^/]+\/file$/;
app.use((req, res, next) => {
  if (req.method === "PUT" && UPLOAD_PATH.test(req.path)) return next();
  (req.path === "/api/grow/chat" ? chatBody : jsonBody)(req, res, next);
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, repo: REPO, repoExists: fs.existsSync(REPO) });
});

app.use("/api", servicesRouter);
app.use("/api", envRouter);
app.use("/api", systemRouter);
app.use("/api", libraryRouter);
app.use("/api", modelsRouter);
app.use("/api", updateRouter);
app.use("/api", growRouter);
app.use("/api", growResearchRouter);
app.use("/api", autopoiesisRouter);

// Serve the Vite-built frontend.
// In dev (tsx watch), __dirname is .../server, so dist sits next to it.
// In prod (compiled to dist-server), __dirname is .../dist-server, dist is one level up.
const candidates = [
  path.resolve(__dirname, "../dist"),
  path.resolve(__dirname, "../../dist"),
];
const distDir = candidates.find((p) => fs.existsSync(p));

if (distDir) {
  app.use(express.static(distDir));
  app.get("*", (_req, res) => {
    res.sendFile(path.join(distDir, "index.html"));
  });
} else {
  app.get("*", (_req, res) => {
    res
      .status(503)
      .send(
        "<h1>Krull Home</h1><p>Frontend not built yet. Run <code>yarn build</code>.</p>",
      );
  });
}

const server = app.listen(PORT, () => {
  console.log(`[krull-home] listening on :${PORT}`);
  console.log(`[krull-home] repo=${REPO} dist=${distDir ?? "(none)"}`);
  // Resume the downloads the last restart interrupted.
  void restoreLibraryQueue().catch((err) => {
    console.log(`[krull-home] download queue: restore failed: ${(err as Error).message}`);
  });
});
// Node stops any request that takes over 300 s to arrive; a model upload
// slice on a slow link can. Loopback only (ALLOWED_HOSTS), so no limit.
server.requestTimeout = 0;
