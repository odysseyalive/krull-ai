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
import path from "node:path";
import { execFile } from "node:child_process";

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

/**
 * Give root-owned files back to the repo owner, so a child running as that
 * owner can resume or replace them. Before ISSUE-008 the installer scripts
 * ran as root and left data/downloads/ and some zim/ files owned by root;
 * krull-home's own state writes (downloadState.ts, jobs.ts) still run as
 * root and call this on what they create. Only paths inside the repo, only
 * files owned by uid 0, never through a symlink: every component from the
 * repo root down is checked with lstat and lchown never follows the last.
 * A no-op when krull-home is not root.
 */
export async function handOver(paths: string[]): Promise<void> {
  if (!IS_ROOT) return;
  const owner = await repoOwner();
  for (const p of paths) {
    const rel = path.relative(REPO, p);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    let cur = REPO;
    const segs = rel.split(path.sep);
    for (let i = 0; i < segs.length; i++) {
      cur = path.join(cur, segs[i]);
      let st;
      try {
        st = await fs.lstat(cur);
      } catch {
        break; // not there yet: nothing to hand over
      }
      if (st.isSymbolicLink()) break;
      if (i === segs.length - 1 && st.uid === 0) {
        await fs.lchown(cur, owner.uid, owner.gid).catch(() => undefined);
      }
    }
  }
}
