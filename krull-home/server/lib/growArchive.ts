/**
 * The zip format of a Grow export, written and read in memory.
 *
 * Node's zlib does the deflating; the zip structure around it is small
 * enough to write here, and reading it here means every check runs on the
 * raw bytes before anything is unpacked. No zip library is a dependency of
 * krull-home, and the reader below accepts only what the writer makes (or a
 * plain re-zip of it), so a stricter subset is a feature, not a gap.
 *
 * Nothing in this module touches the disk: the routes hold the upload in
 * memory, and only the git bundle taken from it is ever written, by a child
 * running as the repo owner (growBackup.ts).
 */
import zlib from "node:zlib";

/** An upload larger than this is refused before it is parsed. */
export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
/** Unpacked size limits: per entry, all entries together, and entry count. */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 20_000;

/** A refused archive. The message is safe to show: it names entries, never their contents. */
export class ArchiveError extends Error {}

/* ---------- CRC-32 (the zip polynomial) ---------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ---------- Names ---------- */

/**
 * A plain relative path: ASCII letters, digits, space, ".", "_", "-" and "/" only,
 * no empty, "." or ".." part, not absolute, no backslash or drive letter.
 * `dir` allows the single trailing "/" a directory entry ends in.
 */
export function safeEntryName(name: string, dir = false): boolean {
  if (name.length === 0 || name.length > 400) return false;
  if (!/^[A-Za-z0-9._\- /]+$/.test(name)) return false;
  const parts = (dir && name.endsWith("/") ? name.slice(0, -1) : name).split("/");
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

/* ---------- Writing ---------- */

export interface ZipInput {
  name: string;
  data: Buffer;
  /** Store as is (already compressed, e.g. a git bundle) instead of deflating. */
  store?: boolean;
}

/** DOS date and time fields for a Date (local time, as zip tools read them). */
function dosTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** A zip of regular files (mode 0644, made on Unix), names checked like the reader checks them. */
export function writeZip(entries: ZipInput[], when = new Date()): Buffer {
  const { time, date } = dosTime(when);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    if (!safeEntryName(e.name)) throw new Error(`refusing to write the zip entry name ${JSON.stringify(e.name)}`);
    const name = Buffer.from(e.name, "utf8");
    const method = e.store ? 0 : 8;
    const body = e.store ? e.data : zlib.deflateRawSync(e.data);
    const crc = crc32(e.data);
    if (body.length >= 0xffffffff || e.data.length >= 0xffffffff) throw new Error(`${e.name} is too large for a zip`);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed: 2.0
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, zip 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    // extra, comment, disk start, internal attributes: 0
    central.writeUInt32LE(((0o100644 << 16) >>> 0), 38); // regular file, rw-r--r--
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  if (entries.length > 0xfffe || offset + cd.length >= 0xffffffff) throw new Error("the export is too large for a zip");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/* ---------- Reading, strictly ---------- */

export interface ZipEntry {
  name: string;
  dir: boolean;
  /** Unpacked size, as the central directory states it (checked when read). */
  size: number;
  /** Unpack and check this entry's CRC and size. */
  read(): Buffer;
}

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

/**
 * Every entry of a zip, after these checks on the whole file (any failure
 * refuses the archive, nothing is skipped):
 * - at most MAX_ARCHIVE_BYTES, one disk, no zip64, nothing after the
 *   end record but its own comment;
 * - each name a plain relative path (safeEntryName), no duplicates, the
 *   local header agreeing with the central directory;
 * - stored or deflated only, not encrypted;
 * - a Unix mode, when the entry has one, of a regular file or a directory:
 *   a symlink, device or FIFO entry is refused;
 * - sizes within the per-entry and total limits.
 * Contents are unpacked only by read(), which caps the output at the stated
 * size and checks the CRC.
 */
export function readZip(buf: Buffer): ZipEntry[] {
  if (buf.length > MAX_ARCHIVE_BYTES) throw new ArchiveError(`the file is larger than ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB`);
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) throw new ArchiveError("the file is not a zip");

  // The end record sits in the last 22 + 65535 bytes; its comment must reach exactly to the end.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ArchiveError("the zip's end record is missing or followed by extra bytes");
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const onDisk = buf.readUInt16LE(eocd + 8);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || onDisk !== count) throw new ArchiveError("split zips are not supported");
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ArchiveError("zip64 archives are not supported");
  if (count > MAX_ENTRIES) throw new ArchiveError(`the zip has more than ${MAX_ENTRIES} entries`);
  if (cdOffset + cdSize !== eocd) throw new ArchiveError("the zip's central directory is not where its end record says");

  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  let total = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50) throw new ArchiveError("the zip's central directory is damaged");
    const madeBy = buf.readUInt16LE(p + 4) >> 8;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const diskStart = buf.readUInt16LE(p + 34);
    const external = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > eocd) throw new ArchiveError("the zip's central directory is damaged");
    const rawName = buf.subarray(p + 46, p + 46 + nameLen);
    const name = rawName.toString("latin1"); // safeEntryName allows ASCII only, so latin1 vs UTF-8 cannot differ
    p = next;

    const shown = JSON.stringify(name.slice(0, 120));
    const dir = name.endsWith("/");
    if (!safeEntryName(name, true)) {
      throw new ArchiveError(`the entry ${shown} is not a plain relative path (absolute, "..", or unusual characters)`);
    }
    if (names.has(name)) throw new ArchiveError(`the entry ${shown} appears twice`);
    names.add(name);
    if (flags & 0x0001) throw new ArchiveError(`the entry ${shown} is encrypted`);
    if (method !== 0 && method !== 8) throw new ArchiveError(`the entry ${shown} uses an unsupported compression method`);
    if (diskStart !== 0) throw new ArchiveError("split zips are not supported");
    if (csize === 0xffffffff || usize === 0xffffffff || localOffset === 0xffffffff) {
      throw new ArchiveError("zip64 archives are not supported");
    }
    // Unix (3) and macOS (19) store st_mode in the high 16 bits; a zero mode means none was recorded.
    const mode = madeBy === 3 || madeBy === 19 ? external >>> 16 : 0;
    if (mode !== 0) {
      const type = mode & S_IFMT;
      if (type !== S_IFREG && type !== S_IFDIR) throw new ArchiveError(`the entry ${shown} is a symlink or special file`);
      if ((type === S_IFDIR) !== dir) throw new ArchiveError(`the entry ${shown} has a type that does not match its name`);
    }
    if (dir && usize !== 0) throw new ArchiveError(`the directory entry ${shown} has contents`);
    if (usize > MAX_ENTRY_BYTES) throw new ArchiveError(`the entry ${shown} unpacks to more than ${MAX_ENTRY_BYTES / 1024 / 1024} MB`);
    total += usize;
    if (total > MAX_TOTAL_BYTES) throw new ArchiveError(`the zip unpacks to more than ${MAX_TOTAL_BYTES / 1024 / 1024} MB`);

    // The local header must name the same entry; its data must lie before the central directory.
    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new ArchiveError(`the entry ${shown} has a damaged local header`);
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (!buf.subarray(localOffset + 30, localOffset + 30 + lNameLen).equals(rawName)) {
      throw new ArchiveError(`the entry ${shown} has a local name that differs from the directory's`);
    }
    if (dataStart + csize > cdOffset) throw new ArchiveError(`the entry ${shown} runs past the end of the data`);
    if (method === 0 && csize !== usize) throw new ArchiveError(`the stored entry ${shown} has mismatched sizes`);

    entries.push({
      name,
      dir,
      size: usize,
      read(): Buffer {
        const body = buf.subarray(dataStart, dataStart + csize);
        let out: Buffer;
        try {
          out = method === 0 ? Buffer.from(body) : zlib.inflateRawSync(body, { maxOutputLength: Math.max(1, usize) });
        } catch {
          throw new ArchiveError(`the entry ${shown} cannot be unpacked`);
        }
        if (out.length !== usize || crc32(out) !== crc) throw new ArchiveError(`the entry ${shown} is damaged (size or CRC mismatch)`);
        return out;
      },
    });
  }
  if (p !== eocd) throw new ArchiveError("the zip's central directory is damaged");
  return entries;
}
