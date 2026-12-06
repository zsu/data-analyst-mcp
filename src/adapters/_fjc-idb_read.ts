/**
 * fjc-idb: the IDB's downloads read from disk as streams. The cumulative text files unpack to gigabytes (civil
 * cv88on: 2.03 GB from 333 MB), more than a shared server may hold, so a zip member is inflated as a stream from the
 * file and read line by line, never held whole. Its declared size still has to be within DATA_ANALYST_MAX_UNZIP_MB
 * (the same cap as any archive), and inflating stops if it runs past that size.
 * Deflate64 (method 9: the criminal and bankruptcy cumulative files, checked 2026-12-06) has no inflater in Node: such
 * a member is refused with the per-year files named instead.
 */
import fs from "node:fs";
import zlib from "node:zlib";
import { parse as parseCsv } from "csv-parse/sync";
import { DataError } from "../core/http.js";
import { ArchiveTooLarge, unzipLimit } from "../core/tabular.js";

export type ZipEntry = { name: string; method: number; compressed: number; size: number; local: number };

function readAt(fd: number, pos: number, n: number): Buffer {
  const b = Buffer.alloc(n);
  fs.readSync(fd, b, 0, n, pos);
  return b;
}

/** The members a zip file's central directory lists (zip64 sizes and offsets included). */
export function zipEntries(file: string): ZipEntry[] {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 65557);
    const tail = readAt(fd, size - tailLen, tailLen);
    const e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (e < 0) throw new DataError("expected a .zip file, got something else (an HTML page?)", "api");
    let count = tail.readUInt16LE(e + 10);
    let cdSize = tail.readUInt32LE(e + 12);
    let cdOff = tail.readUInt32LE(e + 16);
    const loc = e - 20;
    if (loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50) {
      // zip64: the end record's own locator points at the 64-bit end record
      const z = readAt(fd, Number(tail.readBigUInt64LE(loc + 8)), 56);
      count = Number(z.readBigUInt64LE(32));
      cdSize = Number(z.readBigUInt64LE(40));
      cdOff = Number(z.readBigUInt64LE(48));
    }
    const cd = readAt(fd, cdOff, cdSize);
    const out: ZipEntry[] = [];
    for (let i = 0, p = 0; i < count && p + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) break;
      const nameLen = cd.readUInt16LE(p + 28), extraLen = cd.readUInt16LE(p + 30), commentLen = cd.readUInt16LE(p + 32);
      const ent: ZipEntry = { name: cd.toString("utf8", p + 46, p + 46 + nameLen), method: cd.readUInt16LE(p + 10),
        compressed: cd.readUInt32LE(p + 20), size: cd.readUInt32LE(p + 24), local: cd.readUInt32LE(p + 42) };
      // zip64 extra field: the 32-bit fields that are all ones are given there, in order
      for (let x = p + 46 + nameLen; x + 4 <= p + 46 + nameLen + extraLen;) {
        const id = cd.readUInt16LE(x), len = cd.readUInt16LE(x + 2);
        if (id === 0x0001) {
          let q = x + 4;
          for (const k of ["size", "compressed", "local"] as const) {
            if (ent[k] === 0xffffffff) {
              ent[k] = Number(cd.readBigUInt64LE(q));
              q += 8;
            }
          }
        }
        x += 4 + len;
      }
      out.push(ent);
      p += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

/** A member's bytes as an inflated stream (stored or deflated), checked against the size cap. */
export function memberStream(file: string, ent: ZipEntry, what: string): NodeJS.ReadableStream {
  if (ent.method === 9) {
    throw new DataError(`${what} is packed with Deflate64, which this server cannot unpack; use the per-year SAS files ` +
      "(endpoint cases with year), or unpack it yourself and ingest a year's file", "api");
  }
  if (ent.method !== 0 && ent.method !== 8) throw new DataError(`${what}: zip method ${ent.method} is not supported`, "api");
  if (ent.size > unzipLimit()) throw new ArchiveTooLarge(what);
  const fd = fs.openSync(file, "r");
  const head = readAt(fd, ent.local, 30);
  fs.closeSync(fd);
  if (head.readUInt32LE(0) !== 0x04034b50) throw new DataError(`${what}: the zip member's header is missing`, "api");
  const start = ent.local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  const raw = fs.createReadStream(file, { start, end: start + ent.compressed - 1 });
  if (ent.method === 0) return raw;
  const inflate = zlib.createInflateRaw();
  let out = 0;
  inflate.on("data", (c: Buffer) => {
    out += c.length;
    if (out > ent.size) inflate.destroy(new ArchiveTooLarge(what)); // never past the declared size
  });
  raw.on("error", (e) => inflate.destroy(e));
  return raw.pipe(inflate);
}

/** Copy a zip member to a file on disk (a per-year SAS dataset inside its zip). */
export async function extractMember(file: string, ent: ZipEntry, dest: string, what: string): Promise<void> {
  const src = memberStream(file, ent, what);
  await new Promise<void>((res, rej) => {
    const w = fs.createWriteStream(dest);
    src.on("error", rej);
    w.on("error", rej);
    w.on("finish", () => res());
    src.pipe(w);
  });
}

/** The lines of a stream of windows-1252 text (CRLF or LF ends), one at a time. */
export async function* textLines(src: NodeJS.ReadableStream): AsyncGenerator<string> {
  const dec = new TextDecoder("windows-1252");
  let rest = "";
  for await (const chunk of src as AsyncIterable<Buffer>) {
    const text = rest + dec.decode(chunk, { stream: true });
    const lines = text.split("\n");
    rest = lines.pop()!;
    for (const l of lines) yield l.endsWith("\r") ? l.slice(0, -1) : l;
  }
  rest += dec.decode();
  if (rest) yield rest.endsWith("\r") ? rest.slice(0, -1) : rest;
}

/**
 * The fields of one line of an IDB tab-delimited file. Most lines are plain; a line with a double quote is read as
 * quoted text (a quoted field can hold a tab or a doubled quote: "CHARLES RIVER PARK """ is CHARLES RIVER PARK ").
 * Checked against the SAS file of the same year: every row of ap26_0 equals its line in ap08on.txt.
 */
export function splitLine(line: string): string[] {
  if (!line.includes('"')) return line.split("\t");
  try {
    const rows = parseCsv(line, { delimiter: "\t", relax_quotes: true, relax_column_count: true }) as string[][];
    if (rows.length === 1) return rows[0];
  } catch {
    // a stray quote that does not open a field: the line as written
  }
  return line.split("\t");
}
