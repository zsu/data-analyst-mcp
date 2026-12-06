/**
 * fjc-idb: a reader of SAS7BDAT files (the IDB's per-year SAS datasets). Checked 2026-12-06 on ap25_0, ap26_0, cr25_0,
 * cr26, cv25 (32-bit layout, little-endian, wlatin1, uncompressed) and cpbankfy25 (the same, with RLE row
 * compression). Rows are streamed page by page from the file on disk, never held whole. The layout follows the
 * published descriptions of the format: a header, then pages; meta pages carry subheaders that describe the columns
 * (and, in a compressed file, the rows); data and mix pages carry rows.
 * RDC compression is refused: no IDB file uses it, and a guess would be wrong silently.
 * Values come out as text the way the IDB's tab-delimited files write them: numbers without a trailing .0, SAS missing
 * values empty, dates (a date format) as MM/DD/YYYY.
 */
import fs from "node:fs";
import { DataError } from "../core/http.js";
import { pyFloatRepr } from "../core/py.js";

export type SasColumn = { name: string; offset: number; length: number; numeric: boolean; format: string; label: string };
export type SasInfo = { columns: SasColumn[]; rowCount: number; rowLength: number; encoding: string; name: string };

const SIG = { rowSize: 0xf7f7f7f7, colSize: 0xf6f6f6f6, colText: 0xfffffffd, colName: 0xffffffff, colAttr: 0xfffffffc,
  format: 0xfffffbfe };
const KNOWN = new Set([...Object.values(SIG), 0xfffffc00, 0xfffffffe, 0xfffffffb, 0xfffffffa, 0xfffffff9]);
const DATE_FORMATS = /^(DATE|MMDDYY|DDMMYY|YYMMDD|MMDDYYD|MMDDYYS|YYMMDDD|YYMMDDS|E8601DA|B8601DA|WEEKDATE|WORDDATE|MONYY|NLDATE)/i;
const ENCODINGS: Record<number, string> = { 0: "windows-1252", 20: "utf-8", 28: "us-ascii", 29: "latin1", 62: "windows-1252" };
const META = 0, DATA = 256, MIX = 512, META2 = 16384;

class Bytes {
  constructor(public b: Buffer, public le: boolean) {}
  u(off: number, len: number): number {
    if (len === 1) return this.b[off];
    if (len === 2) return this.le ? this.b.readUInt16LE(off) : this.b.readUInt16BE(off);
    if (len === 4) return this.le ? this.b.readUInt32LE(off) : this.b.readUInt32BE(off);
    return Number(this.le ? this.b.readBigUInt64LE(off) : this.b.readBigUInt64BE(off));
  }
}

type Layout = { u64: boolean; le: boolean; intLen: number; bitOffset: number; ptrLen: number; headerLength: number;
  pageLength: number; pageCount: number; encoding: string; name: string };

function layout(fd: number): Layout {
  const h = Buffer.alloc(288);
  fs.readSync(fd, h, 0, 288, 0);
  if (h.toString("latin1", 84, 92) !== "SAS FILE") throw new DataError("not a SAS7BDAT file", "api");
  const u64 = h[32] === 0x33;
  const align1 = h[35] === 0x33 ? 4 : 0; // a 4-byte pad before the header and page sizes
  const le = h[37] === 0x01;
  const r = new Bytes(h, le);
  const L = { u64, le, intLen: u64 ? 8 : 4, bitOffset: u64 ? 32 : 16, ptrLen: u64 ? 24 : 12,
    headerLength: r.u(196 + align1, 4), pageLength: r.u(200 + align1, 4), pageCount: r.u(204 + align1, 4),
    encoding: ENCODINGS[h[70]] ?? "windows-1252", name: h.toString("latin1", 92, 156).replace(/[\s\0]+$/, "") };
  // a downloaded file's header is not trusted: its sizes must fit the file (a page buffer is allocated from them)
  const size = fs.fstatSync(fd).size;
  if (L.headerLength < 288 || L.headerLength > MAX_PART || L.pageLength < 1024 || L.pageLength > MAX_PART ||
    L.headerLength + L.pageCount * L.pageLength > size) {
    throw new DataError(`the SAS file's header does not fit the file (header ${L.headerLength}, ${L.pageCount} pages of ` +
      `${L.pageLength} bytes, file ${size} bytes): the file is damaged or cut short`, "api");
  }
  return L;
}

/** The largest header or page accepted (SAS writes 1 KB to 1 MB). */
const MAX_PART = 16 * 1024 * 1024;

/** A read past a part's end (a damaged file whose offsets point outside it) is the file's fault, not the server's. */
function damaged(e: unknown): unknown {
  return e instanceof RangeError ? new DataError("the SAS file is damaged: one of its parts points outside it", "api") : e;
}

type Pointer = { off: number; len: number; comp: number; type: number; sig: number };

/** The subheader pointers of a meta page, with each subheader's signature. */
function pointers(page: Bytes, L: Layout): Pointer[] {
  const out: Pointer[] = [];
  const count = page.u(L.bitOffset + 4, 2);
  for (let i = 0; i < count; i++) {
    const at = L.bitOffset + 8 + i * L.ptrLen;
    const off = page.u(at, L.intLen), len = page.u(at + L.intLen, L.intLen);
    const comp = page.b[at + 2 * L.intLen], type = page.b[at + 2 * L.intLen + 1];
    if (!len || comp === 1) continue; // empty or truncated
    // the signature's first 4 bytes on little-endian files; a big-endian 64-bit file pads it on the left
    const sig = L.u64 && !L.le && page.u(off, 4) === 0 ? page.u(off + 4, 4) : page.u(off, 4);
    out.push({ off, len, comp, type, sig });
  }
  return out;
}

const pageType = (page: Bytes, L: Layout) => page.u(L.bitOffset, 2) & 0xf700;

type Described = SasInfo & { mixRows: number; compression: "" | "rle" };

/** Read the column descriptions from the meta pages (the first pages carry them). */
function describe(fd: number, L: Layout): Described {
  const texts: Buffer[] = [];
  const names: string[] = [];
  const attrs: { offset: number; length: number; numeric: boolean }[] = [];
  const formats: { format: string; label: string }[] = [];
  let rowLength = 0, rowCount = 0, mixRows = 0, colCount = 0;
  let compression: "" | "rle" | "rdc" = "";
  const buf = Buffer.alloc(L.pageLength);
  const text = (idx: number, start: number, n: number) => (texts[Math.min(idx, texts.length - 1)] || Buffer.alloc(0))
    .toString("latin1", start, start + n).trim();
  for (let p = 0; p < L.pageCount; p++) {
    fs.readSync(fd, buf, 0, L.pageLength, L.headerLength + p * L.pageLength);
    const r = new Bytes(buf, L.le);
    const type = pageType(r, L);
    if (type === DATA) break; // a data page: the description is complete
    if (type !== META && type !== META2 && type !== MIX) continue;
    const pend: Pointer[] = []; // names and formats point into text blocks, which may come later on the page
    for (const s of pointers(r, L)) {
      const { off, len } = s;
      if (s.sig === SIG.rowSize) {
        rowLength = r.u(off + 5 * L.intLen, L.intLen);
        rowCount = r.u(off + 6 * L.intLen, L.intLen);
        mixRows = r.u(off + 15 * L.intLen, L.intLen);
      } else if (s.sig === SIG.colSize) colCount = r.u(off + L.intLen, L.intLen);
      else if (s.sig === SIG.colText) {
        const size = r.u(off + L.intLen, 2);
        texts.push(Buffer.from(buf.subarray(off + L.intLen, off + L.intLen + size)));
        if (texts.length === 1) {
          const t = texts[0].toString("latin1");
          if (t.includes("SASYZCRL")) compression = "rle";
          else if (t.includes("SASYZCR2")) compression = "rdc";
        }
      } else if (s.sig === SIG.colAttr) {
        const n = Math.floor((len - 2 * L.intLen - 12) / (L.intLen + 8));
        for (let k = 0; k < n; k++) {
          const base = off + k * (L.intLen + 8);
          attrs.push({ offset: r.u(base + L.intLen + 8, L.intLen), length: r.u(base + 2 * L.intLen + 8, 4),
            numeric: buf[base + 2 * L.intLen + 14] === 1 });
        }
      } else if (s.sig === SIG.colName || s.sig === SIG.format) pend.push(s);
    }
    for (const { sig, off, len } of pend) {
      if (sig === SIG.colName) {
        // 8-byte pointers into a text block: block, offset, length
        const count = Math.floor((len - 2 * L.intLen - 12) / 8);
        for (let k = 0; k < count; k++) {
          const at = off + L.intLen + 8 * (k + 1);
          names.push(text(r.u(at, 2), r.u(at + 2, 2), r.u(at + 4, 2)));
        }
      } else {
        const b = off + 3 * L.intLen;
        formats.push({ format: text(r.u(b + 22, 2), r.u(b + 24, 2), r.u(b + 26, 2)),
          label: text(r.u(b + 28, 2), r.u(b + 30, 2), r.u(b + 32, 2)) });
      }
    }
    // a compressed file keeps its rows on meta pages to the end: stop once every column is described
    if (colCount && names.length >= colCount && attrs.length >= colCount && formats.length >= colCount) break;
  }
  if (compression === "rdc") throw new DataError("the SAS file uses RDC compression, which this reader does not take", "api");
  if (!rowLength || !attrs.length || names.length !== attrs.length || (colCount && colCount !== attrs.length)) {
    throw new DataError(`the SAS file's column description is incomplete (${names.length} names, ${attrs.length} columns)`, "api");
  }
  const columns = attrs.map((a, i) => ({ name: names[i], ...a, format: formats[i]?.format ?? "", label: formats[i]?.label ?? "" }));
  return { columns, rowCount, rowLength, encoding: L.encoding, name: L.name, mixRows, compression };
}

/** Expand one RLE-compressed row (SAS "SASYZCRL"): a control nibble, then a count, literal bytes or a fill byte. */
export function rleRow(src: Buffer, rowLength: number): Buffer {
  const out = Buffer.alloc(rowLength);
  let i = 0, o = 0;
  const fill = (v: number, n: number) => { out.fill(v, o, Math.min(o + n, rowLength)); o += n; };
  const copy = (n: number) => { src.copy(out, o, i, i + n); o += n; i += n; };
  while (i < src.length && o <= rowLength) {
    const ctl = src[i] & 0xf0, low = src[i] & 0x0f;
    i++;
    switch (ctl) {
      case 0x00: { const n = src[i++] + 64 + low * 256; copy(n); break; }
      case 0x40: { const n = src[i++] + 18 + low * 256; fill(src[i++], n); break; }
      case 0x60: fill(0x20, low * 256 + src[i++] + 17); break;
      case 0x70: fill(0x00, low * 256 + src[i++] + 17); break;
      case 0x80: copy(low + 1); break;
      case 0x90: copy(low + 17); break;
      case 0xa0: copy(low + 33); break;
      case 0xb0: copy(low + 49); break;
      case 0xc0: { const n = low + 3; fill(src[i++], n); break; }
      case 0xd0: fill(0x40, low + 2); break;
      case 0xe0: fill(0x20, low + 2); break;
      case 0xf0: fill(0x00, low + 2); break;
      default: throw new DataError(`the SAS file's RLE row holds an unknown control byte ${ctl}`, "api");
    }
  }
  if (o !== rowLength) throw new DataError(`an RLE row expands to ${o} bytes, not ${rowLength}`, "api");
  return out;
}

const EPOCH = Date.UTC(1960, 0, 1);
const pad2 = (n: number) => String(n).padStart(2, "0");

function numberText(buf: Buffer, off: number, len: number, le: boolean, date: boolean): string {
  const d = Buffer.alloc(8);
  if (le) buf.copy(d, 8 - len, off, off + len); // a short number keeps the high bytes
  else buf.copy(d, 0, off, off + len);
  const v = le ? d.readDoubleLE(0) : d.readDoubleBE(0);
  if (Number.isNaN(v)) return "";
  if (date && Number.isInteger(v)) {
    const t = new Date(EPOCH + v * 86400000);
    return `${pad2(t.getUTCMonth() + 1)}/${pad2(t.getUTCDate())}/${t.getUTCFullYear()}`;
  }
  return Number.isInteger(v) && Math.abs(v) < 1e16 ? String(v) : pyFloatRepr(v);
}

/** The columns of a SAS7BDAT file. */
export function sasInfo(file: string): SasInfo {
  const fd = fs.openSync(file, "r");
  try {
    const { mixRows: _m, compression: _c, ...info } = describe(fd, layout(fd));
    return info;
  } catch (e) {
    throw damaged(e);
  } finally {
    fs.closeSync(fd);
  }
}

/** Where a page's rows sit: [buffer, offset] for each row, in order. */
function* pageRows(r: Bytes, L: Layout, info: Described, left: number): Generator<[Buffer, number]> {
  const type = pageType(r, L);
  if (type === DATA || type === MIX) {
    let start = L.bitOffset + 8, n = r.u(L.bitOffset + 2, 2);
    if (type === MIX) {
      const end = L.bitOffset + 8 + r.u(L.bitOffset + 4, 2) * L.ptrLen;
      start = end + (end % 8); // rows start 8-byte aligned after the subheader pointers
      n = info.mixRows;
    }
    for (let k = 0; k < Math.min(n, left); k++) {
      const at = start + k * info.rowLength;
      if (at + info.rowLength > L.pageLength) return;
      yield [r.b, at];
    }
  } else if ((type === META || type === META2) && info.compression) {
    // a compressed file stores each row as a subheader of its own
    for (const s of pointers(r, L)) {
      if (KNOWN.has(s.sig) || s.type !== 1 || (s.comp !== 4 && s.comp !== 0)) continue;
      const raw = r.b.subarray(s.off, s.off + s.len);
      yield s.len < info.rowLength ? [rleRow(raw, info.rowLength), 0] : [raw, 0];
    }
  }
}

/**
 * The rows of a SAS7BDAT file as text values in column order, page by page. Yields between pages so a long file does
 * not hold the event loop.
 */
export async function* sasRows(file: string): AsyncGenerator<string[]> {
  const fd = fs.openSync(file, "r");
  try {
    const L = layout(fd);
    const info = describe(fd, L);
    const dec = new TextDecoder(info.encoding === "latin1" ? "windows-1252" : info.encoding);
    const cols = info.columns.map((c) => ({ ...c, date: c.numeric && DATE_FORMATS.test(c.format) }));
    const page = Buffer.alloc(L.pageLength);
    let done = 0;
    for (let p = 0; p < L.pageCount && done < info.rowCount; p++) {
      fs.readSync(fd, page, 0, L.pageLength, L.headerLength + p * L.pageLength);
      for (const [b, row] of pageRows(new Bytes(page, L.le), L, info, info.rowCount - done)) {
        if (done >= info.rowCount) break;
        yield cols.map((c) => c.numeric ? numberText(b, row + c.offset, c.length, L.le, c.date)
          : dec.decode(b.subarray(row + c.offset, row + c.offset + c.length)).replace(/[\s\0]+$/, ""));
        done++;
      }
      if (p % 64 === 63) await new Promise((res) => setImmediate(res));
    }
    if (done !== info.rowCount) throw new DataError(`the SAS file holds ${info.rowCount} rows but ${done} were read`, "api");
  } catch (e) {
    throw damaged(e);
  } finally {
    fs.closeSync(fd);
  }
}
