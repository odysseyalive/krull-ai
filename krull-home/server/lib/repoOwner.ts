/**
 * Running repo work as the owner of the repo mount, never as root.
 *
 * krull-home runs as root and holds the Docker socket, so root here is host
 * root. Anything that touches the bind-mounted repo (the Grow documents and
 * git, the Library and model installer scripts, imported model files, .env
 * writes) runs in a child process as the owner of /workspace (the host
 * user), which cannot open the socket. Root keeps only the Docker API calls.
 *
 * This module finds that owner once, proves the drop works before anything
 * trusts it, and hands callers the spawn options for it. Callers spawn their
 * own children (buffered execFile with a time limit for Grow, streamed spawn
 * for uploads and installers) with `...dropTo(owner)`.
 */
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";

const REPO = process.env.KRULL_REPO ?? "/workspace";

export interface Owner {
  uid: number;
  gid: number;
}

export const IS_ROOT = process.getuid?.() === 0;
export const DOCKER_SOCK = "/var/run/docker.sock";

/** The owner lookup or the drop probe refused: nothing may run as that user. */
export class OwnerError extends Error {}

/**
 * Run inside the dropped child: report who it runs as, and whether it can
 * connect to the Docker socket. open() on a socket always fails (ENXIO), so
 * the probe connects, which is the access a program would actually use.
 */
export const DROP_PROBE = `
const report = (sock) => {
  process.stdout.write(JSON.stringify({ uid: process.getuid(), gid: process.getgid(), groups: process.getgroups(), sock }));
  process.exit(0);
};
const s = require("net").connect(${JSON.stringify(DOCKER_SOCK)});
s.on("connect", () => { s.destroy(); report("connected"); });
s.on("error", (e) => report(e.code || String(e)));
`;

/**
 * Spawn options that run a child as the owner: uid and gid only. libuv calls
 * setgroups(0, NULL) before setgid/setuid, so no supplementary group (root's,
 * or docker's) carries over. Not root: there is nothing to drop, and setuid
 * to another user would fail, so the child runs as this process's user.
 */
export function dropTo(owner: Owner): { uid?: number; gid?: number } {
  return IS_ROOT ? { uid: owner.uid, gid: owner.gid } : {};
}

/**
 * Prove the drop before trusting it: the child runs as exactly the owner,
 * with no supplementary group but the owner's gid, and gets EACCES (or
 * ENOENT, no socket) on the Docker socket. Only checked when we are root:
 * a non-root dev server has nothing to drop.
 */
async function assertDropWorks(owner: Owner): Promise<void> {
  const out = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ["-e", DROP_PROBE],
      { env: { PATH: process.env.PATH ?? "" }, cwd: "/", timeout: 10_000, ...dropTo(owner) },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr, code: 0 });
        const e = err as { code?: unknown };
        if (typeof e.code === "number") resolve({ stdout, stderr, code: e.code });
        else reject(new OwnerError(`the unprivileged probe failed (${String(e.code ?? "signal")})`));
      },
    );
    child.stdin?.end();
  });
  let p: { uid: number; gid: number; groups: number[]; sock: string };
  try {
    p = JSON.parse(out.stdout);
  } catch {
    throw new OwnerError(`the unprivileged probe did not report (${out.stderr.trim() || `exit ${out.code}`})`);
  }
  const extra = p.groups.filter((g) => g !== owner.gid);
  if (p.uid !== owner.uid || p.gid !== owner.gid || extra.length) {
    throw new OwnerError(
      `the unprivileged child ran as uid ${p.uid} gid ${p.gid} groups [${p.groups.join(",")}], not uid ${owner.uid} gid ${owner.gid}`,
    );
  }
  if (p.sock !== "EACCES" && p.sock !== "ENOENT") {
    throw new OwnerError(`uid ${owner.uid} can reach ${DOCKER_SOCK} (${p.sock}), so dropping root protects nothing`);
  }
  console.log(
    `[krull-home] repo children (Grow, installers, model import) run as uid ${p.uid} gid ${p.gid} groups [${p.groups.join(",")}]; ${DOCKER_SOCK}: ${p.sock}`,
  );
}

let ownerLookup: Promise<Owner> | null = null;

/**
 * The owner of the repo mount (the host user), looked up once and again only
 * if that failed. A mount owned by uid or gid 0 has no unprivileged user to
 * run as, so callers refuse instead of running as root.
 */
export function repoOwner(): Promise<Owner> {
  if (!ownerLookup) {
    ownerLookup = (async () => {
      const st = await fs.stat(REPO);
      if (st.uid === 0 || st.gid === 0) {
        throw new OwnerError(`${REPO} is owned by uid ${st.uid} gid ${st.gid}, and repo work never runs as root`);
      }
      const owner = { uid: st.uid, gid: st.gid };
      if (IS_ROOT) await assertDropWorks(owner);
      return owner;
    })();
    ownerLookup.catch(() => {
      ownerLookup = null;
    });
  }
  return ownerLookup;
}

// At startup, so a refusal is in the log before anyone opens the page.
repoOwner().catch((err) => console.error("[krull-home]", (err as Error).message));

/* ---------- Files root must not touch ---------- */

/** A node script's result, run as the owner. */
export interface OwnerRun {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a node script as the repo owner (cwd /, PATH only), `input` on its
 * stdin. code is -1 when it was killed (the time limit) or did not start.
 */
export async function runNodeAsOwner(owner: Owner, script: string, input: string, timeoutMs = 30_000): Promise<OwnerRun> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", script], {
      env: { PATH: process.env.PATH ?? "" },
      cwd: "/",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: timeoutMs,
      ...dropTo(owner),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout = (stdout + c.toString()).slice(-4000)));
    child.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString()).slice(-2000)));
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
    child.on("error", (e) => resolve({ code: -1, stdout, stderr: e.message }));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/**
 * Run as the owner. Reads {repo, rel, text, mode} on stdin and writes
 * repo/rel: "replace" through a temp file with a random name (O_CREAT |
 * O_EXCL | O_NOFOLLOW) renamed over it, "append" through an O_APPEND |
 * O_NOFOLLOW open that must be a regular file. Missing folders on the way
 * are created; a folder that is a symlink or not a folder is refused (exit
 * 3). The owner can only redirect its own writes, so these checks keep the
 * owner from damaging the repo by accident, not root safe: the drop does.
 */
const OWNER_WRITER = `
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const C = fs.constants;
const refuse = (msg) => { process.stderr.write(msg); process.exit(3); };
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { buf += d; });
process.stdin.on("end", () => {
  let tmp = null;
  try {
    const { repo, rel, text, mode, fileMode } = JSON.parse(buf);
    const parts = rel.split("/");
    if (parts.some((p) => !p || p === "." || p === "..")) refuse(rel + " is not a plain relative path");
    const top = fs.lstatSync(repo);
    if (top.isSymbolicLink() || !top.isDirectory()) refuse("the repo is a symlink or not a folder");
    let dir = repo;
    for (const part of parts.slice(0, -1)) {
      dir = path.join(dir, part);
      let st;
      try { st = fs.lstatSync(dir); } catch (e) {
        if (e.code !== "ENOENT") throw e;
        fs.mkdirSync(dir, 0o755);
        st = fs.lstatSync(dir);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) refuse(path.relative(repo, dir) + " is a symlink or not a folder");
    }
    const name = parts[parts.length - 1];
    const file = path.join(dir, name);
    if (mode === "append") {
      let fd;
      try { fd = fs.openSync(file, C.O_WRONLY | C.O_APPEND | C.O_CREAT | C.O_NOFOLLOW | C.O_NONBLOCK, 0o644); }
      catch (e) { refuse("cannot open " + rel + ": " + e.code); }
      try {
        if (!fs.fstatSync(fd).isFile()) refuse(rel + " is not a plain file");
        fs.writeSync(fd, text);
      } finally { fs.closeSync(fd); }
    } else if (mode === "replace") {
      // Keep the replaced file's permission bits (never widen them, e.g.
      // .env); a new file gets fileMode, else 0644.
      let perm = typeof fileMode === "number" ? fileMode : 0o644;
      try { const cur = fs.lstatSync(file); if (cur.isFile()) perm = cur.mode & 0o777; } catch (_) {}
      tmp = path.join(dir, "." + name + "." + crypto.randomBytes(8).toString("hex") + ".tmp");
      const fd = fs.openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
      try { fs.fchmodSync(fd, perm); fs.writeSync(fd, text); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      tmp = null;
    } else refuse("unknown mode");
  } catch (e) {
    if (tmp) { try { fs.unlinkSync(tmp); } catch (_) {} }
    process.stderr.write(String((e && e.message) || e));
    process.exit(1);
  }
});
`;

/**
 * Write a file inside the repo as the repo owner, never as root: replace it
 * atomically, or append to it. The file and its folder are handed over
 * first when an older root-run version left them owned by root, so the
 * owner can write them. Rejects when the file is outside the repo, nothing
 * can run as the owner, or the write was refused.
 */
export async function ownerWrite(
  file: string,
  text: string,
  mode: "replace" | "append",
  fileMode?: number,
): Promise<void> {
  const rel = path.relative(REPO, file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${file} is not inside the repo`);
  const owner = await repoOwner();
  await handOver(path.dirname(rel) === "." ? [file] : [path.dirname(file), file]).catch(() => undefined);
  const input = JSON.stringify({ repo: REPO, rel: rel.split(path.sep).join("/"), text, mode, fileMode });
  const r = await runNodeAsOwner(owner, OWNER_WRITER, input);
  if (r.code !== 0) throw new Error(`writing ${rel} as the repo owner failed: ${r.stderr.trim() || `exit ${r.code}`}`);
}

/**
 * Give root-owned files back to the repo owner, so a child running as that
 * owner can resume or replace them. Before ISSUE-008 the installer scripts
 * ran as root and left data/downloads/ and some zim/ files owned by root.
 * Only paths inside the repo, only files and folders owned by uid 0.
 *
 * The owner controls every folder on the way, so nothing here goes by path
 * after the check: the path is opened once (O_NOFOLLOW, so a symlinked last
 * part is refused; O_NONBLOCK, so a planted FIFO cannot hang it), and
 * everything after that uses the descriptor. The kernel's own name for it
 * (/proc/self/fd) must be exactly the repo path asked for: a folder on the
 * way swapped for a symlink resolves somewhere else and is skipped. A file
 * with a second hard link is skipped too, since the link could be a root
 * file elsewhere. fchown on the descriptor cannot be redirected after the
 * check. Assumes the repo root itself (the bind mount) is not the owner's to
 * move, and Linux /proc. A no-op when krull-home is not root.
 */
export async function handOver(paths: string[]): Promise<void> {
  if (!IS_ROOT) return;
  const owner = await repoOwner();
  const repoReal = await fs.realpath(REPO);
  const C = fsConstants;
  for (const p of paths) {
    const rel = path.relative(REPO, p);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    let fh;
    try {
      fh = await fs.open(p, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_NOCTTY);
    } catch {
      continue; // not there yet, or a symlink: nothing to hand over
    }
    try {
      const st = await fh.stat();
      if (st.uid !== 0) continue;
      if (!st.isDirectory() && !(st.isFile() && st.nlink === 1)) continue;
      const at = await fs.readlink(`/proc/self/fd/${fh.fd}`).catch(() => "");
      if (at !== path.join(repoReal, rel)) continue;
      await fh.chown(owner.uid, owner.gid);
    } catch {
      /* leave it as it is */
    } finally {
      await fh.close();
    }
  }
}
