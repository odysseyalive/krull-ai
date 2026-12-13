import express from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import servicesRouter from "./routes/services.js";
import envRouter from "./routes/env.js";
import systemRouter from "./routes/system.js";
import libraryRouter from "./routes/library.js";
import modelsRouter from "./routes/models.js";
import updateRouter from "./routes/update.js";
import growRouter from "./routes/grow.js";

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

app.use(express.json({ limit: "256kb" }));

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

app.listen(PORT, () => {
  console.log(`[krull-home] listening on :${PORT}`);
  console.log(`[krull-home] repo=${REPO} dist=${distDir ?? "(none)"}`);
});
