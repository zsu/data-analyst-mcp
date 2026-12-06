/**
 * irs-soi Form 990 series e-file returns (XML), as the IRS publishes them on "Form 990 series downloads"
 * (https://www.irs.gov/charities-non-profits/form-990-series-downloads, checked 2026-12-06):
 *   index   https://apps.irs.gov/pub/epostcard/990/xml/{yyyy}/index_{yyyy}.csv   one CSV a year, 2019 on (50-93 MB):
 *           RETURN_ID, FILING_TYPE, EIN, TAX_PERIOD, SUB_DATE, TAXPAYER_NAME, RETURN_TYPE, DLN, OBJECT_ID, and from
 *           2024 XML_BATCH_ID (the zip that holds the return; written "05a" for "05A" at times)
 *   batches https://apps.irs.gov/pub/epostcard/990/xml/{yyyy}/{yyyy}_TEOS_XML_{mm}{A-D}.zip (2019-2020 also
 *           download990xml_{yyyy}_{n}.zip and {yyyy}_TEOS_XML_CT1.zip): 0.1-3.7 GB, ZIP64 above 65,535 members, one
 *           member per return, "{OBJECT_ID}_public.xml" (in a folder named for the batch from 2024)
 * The index of a year lists the returns posted that year, but before 2024 a return's XML can sit in another year's
 * batches (the 2020 index lists returns whose XML is in the 2019 zips): the first four digits of OBJECT_ID (the
 * processing year) say where to look first.
 *
 * A batch is never downloaded: apps.irs.gov answers HTTP Range requests, so the zip's end record and central directory
 * are read, then only the asked member's bytes; the member's declared size is capped (DATA_ANALYST_MAX_UNZIP_MB) and
 * its inflated length and CRC-32 are checked. The XML is parsed here without a DTD: a document that declares one is
 * refused, so no entity is expanded and nothing external is read.
 *
 * Headline fields are mapped by element name, the same in the 2013-2024 schemas (checked on returns of schema
 * versions 2018v3.0, 2018v3.1, 2022v5.0 and 2023v4.0). An element the return leaves out is blank (e-file omits empty
 * lines), never zero.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { parse } from "csv-parse";
import { Client, DataError, maxResponseBytes } from "../core/http.js";
import type { Row, SpecRequest } from "../core/packs.js";
import { pyStr } from "../core/py.js";
import { ArchiveTooLarge, unzipLimit } from "../core/tabular.js";

export const DOWNLOADS_PAGE = "https://www.irs.gov/charities-non-profits/form-990-series-downloads";
export const FIRST_INDEX_YEAR = 2019;
const MAX_RETURNS = 20;
const READABLE = new Set(["990", "990EZ", "990PF"]);

const blank = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);
const list = (v: unknown): string[] => (blank(v) ? [] : (Array.isArray(v) ? v : [v]).map((x) => pyStr(x).trim()).filter(Boolean));
const ein9 = (s: string) => s.replace(/\D/g, "").padStart(9, "0");
const formCode = (s: string) => s.toUpperCase().replace(/[^0-9A-Z]/g, "");

// ---------------------------------------------------------------------- the downloads page
export type Batch = { name: string; url: string; year: number };
export type Listing = { indexes: Map<number, string>; batches: Batch[] };

/** The yearly index files and the zip batches the downloads page links, in page order. */
export function listing(html: string): Listing {
  const indexes = new Map<number, string>();
  const batches: Batch[] = [];
  for (const m of html.matchAll(/href\s*=\s*"(https:\/\/apps\.irs\.gov\/pub\/epostcard\/990\/xml\/(\d{4})\/([^"/]+))"/gi)) {
    const [, url, y, file] = m;
    if (/^index_\d{4}\.csv$/i.test(file)) indexes.set(Number(y), url);
    else if (/\.zip$/i.test(file) && !batches.some((b) => b.url === url)) batches.push({ name: file.replace(/\.zip$/i, ""), url, year: Number(y) });
  }
  return { indexes, batches };
}

// ---------------------------------------------------------------------- spec
/** Index years of a request: year, or start_year..end_year. */
export function indexYears(p: any): number[] {
  const int = (k: string) => {
    const s = pyStr(p[k]).trim();
    if (!/^\d{4}$/.test(s)) throw new DataError(`${k} must be a four-digit year (got ${JSON.stringify(p[k])})`, "bad_request");
    return Number(s);
  };
  if (!blank(p.year)) return [int("year")];
  if (blank(p.start_year) && blank(p.end_year)) return [];
  const a = int(blank(p.start_year) ? "end_year" : "start_year"), b = blank(p.end_year) ? a : int("end_year");
  const out: number[] = [];
  for (let y = a; y <= b; y++) out.push(y);
  return out;
}

export function checkEfile(r: SpecRequest): string[] {
  const p: any = r.params || {};
  const name = JSON.stringify(r.name ?? null);
  const probs: string[] = [];
  let ys: number[] = [];
  try {
    ys = indexYears(p);
  } catch (e) {
    return [`request ${name}: ${(e as Error).message}`];
  }
  const now = new Date().getFullYear();
  if (ys.some((y) => y < FIRST_INDEX_YEAR || y > now)) {
    probs.push(`request ${name}: the e-file index covers ${FIRST_INDEX_YEAR}-${now} (the year the IRS posted the return)`);
  }
  if (ys.length > 4) probs.push(`request ${name}: ${ys.length} index years is one 50-90 MB file each; ask for 4 or fewer`);
  const ids = list(p.object_id);
  if (ids.some((x) => !/^\d{18}$/.test(x))) probs.push(`request ${name}: object_id is the 18-digit OBJECT_ID of the index`);
  if (ids.length > MAX_RETURNS) probs.push(`request ${name}: ${ids.length} returns; read ${MAX_RETURNS} or fewer per request`);
  if (list(p.ein).some((x) => x.replace(/\D/g, "").length > 9 || !/\d/.test(x))) probs.push(`request ${name}: ein is a 9-digit EIN`);
  if (r.endpoint === "efile_index") {
    if (!ys.length) probs.push(`request ${name}: efile_index needs year (the year the returns were posted, ${FIRST_INDEX_YEAR} on)`);
    if (!["ein", "name", "tax_period", "form"].some((k) => !blank(p[k]))) {
      probs.push(`request ${name}: efile_index needs ein, name, tax_period or form: a year's index has about 700,000 returns`);
    }
  } else {
    if (!ids.length && !list(p.ein).length) probs.push(`request ${name}: efile_return needs object_id (from efile_index) or ein with year`);
    if (!ids.length && list(p.ein).length && !ys.length) probs.push(`request ${name}: with ein, give year (the index year to look in)`);
    if (!blank(p.part) && !["summary", "officers"].includes(pyStr(p.part))) probs.push(`request ${name}: part is summary or officers`);
  }
  return probs;
}

// ---------------------------------------------------------------------- index search
export type IndexFilter = { eins: Set<string>; names: string[]; periods: string[]; forms: Set<string> };

export function indexFilter(p: any): IndexFilter {
  return { eins: new Set(list(p.ein).map(ein9)), names: list(p.name).map((s) => s.toLowerCase()),
    periods: list(p.tax_period).map((s) => s.replace(/\D/g, "")), forms: new Set(list(p.form).map(formCode)) };
}

/** Rows of an index CSV file that pass the filter (INDEX_YEAR first, then the published columns). */
export async function searchIndex(file: string, year: number, f: IndexFilter, limit: number): Promise<[Row[], number, boolean]> {
  const out: Row[] = [];
  let head: string[] | null = null, seen = 0, cut = false;
  const parser = fs.createReadStream(file).pipe(parse({ bom: true, relax_column_count: true, relax_quotes: true, skip_empty_lines: true }));
  try {
    for await (const rec of parser as AsyncIterable<string[]>) {
      if (!head) {
        head = rec.map((h) => h.trim().toUpperCase());
        if (!head.includes("EIN") || !head.includes("OBJECT_ID")) {
          throw new DataError(`index_${year}.csv has no EIN or OBJECT_ID column (columns: ${head.slice(0, 8).join(", ")}): the layout changed`, "api");
        }
        continue;
      }
      seen++;
      const row: Record<string, string> = {};
      head.forEach((h, i) => (row[h] = (rec[i] ?? "").trim()));
      if (f.eins.size && !f.eins.has(ein9(row.EIN))) continue;
      if (f.names.length && !f.names.some((n) => (row.TAXPAYER_NAME || "").toLowerCase().includes(n))) continue;
      if (f.periods.length && !f.periods.some((t) => (row.TAX_PERIOD || "").startsWith(t))) continue;
      if (f.forms.size && !f.forms.has(formCode(row.RETURN_TYPE || ""))) continue;
      if (out.length >= limit) {
        cut = true;
        break;
      }
      out.push({ INDEX_YEAR: year, ...row, EIN: ein9(row.EIN), XML_BATCH_ID: (row.XML_BATCH_ID || "").toUpperCase() });
    }
  } finally {
    parser.destroy();
  }
  return [out, seen, cut];
}

// ---------------------------------------------------------------------- zip members by byte range
/** Random access to a zip: a remote file read by HTTP Range requests, or an uploaded file. */
export type ByteSource = {
  label: string;
  tail(n: number): Promise<{ body: Buffer; total: number }>;
  read(start: number, end: number): Promise<Buffer>;
};

export function httpSource(client: Client, url: string): ByteSource {
  return {
    label: url,
    tail: (n) => client.getRange(url, -n),
    read: async (a, b) => (await client.getRange(url, a, b)).body,
  };
}

export function fileSource(file: string): ByteSource {
  const readAt = (a: number, n: number) => {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(n);
      const got = fs.readSync(fd, buf, 0, n, a);
      return buf.subarray(0, got);
    } finally {
      fs.closeSync(fd);
    }
  };
  return {
    label: path.basename(file),
    tail: async (n) => {
      const total = fs.statSync(file).size;
      return { body: readAt(Math.max(0, total - n), Math.min(n, total)), total };
    },
    read: async (a, b) => readAt(a, b - a + 1),
  };
}

export type Member = { name: string; method: number; flags: number; crc: number; csize: number; usize: number; offset: number; extra: number };

const u16 = (b: Buffer, i: number) => b.readUInt16LE(i);
const u32 = (b: Buffer, i: number) => b.readUInt32LE(i);
const u64 = (b: Buffer, i: number) => Number(b.readBigUInt64LE(i));
const MAX32 = 0xffffffff;

/** The members of a zip, by lower-case base name, from its central directory (ZIP64 included). */
export async function zipMembers(src: ByteSource): Promise<Map<string, Member>> {
  const { body: tail, total } = await src.tail(65_536 + 22 + 20);
  const base = total - tail.length;
  let at = tail.length - 22;
  while (at >= 0 && u32(tail, at) !== 0x06054b50) at--;
  if (at < 0) throw new DataError(`${src.label}: not a zip file (no end-of-directory record)`, "api");
  let count = u16(tail, at + 10), cdSize = u32(tail, at + 12), cdOff = u32(tail, at + 16);
  if (at >= 20 && u32(tail, at - 20) === 0x07064b50) {
    const off64 = u64(tail, at - 20 + 8);
    const rec = off64 >= base ? tail.subarray(off64 - base, off64 - base + 56) : await src.read(off64, off64 + 55);
    if (u32(rec, 0) !== 0x06064b50) throw new DataError(`${src.label}: broken ZIP64 end record`, "api");
    count = u64(rec, 32);
    cdSize = u64(rec, 40);
    cdOff = u64(rec, 48);
  }
  if (cdSize > maxResponseBytes()) {
    throw new DataError(`${src.label}: the zip directory is ${Math.round(cdSize / 1048576)} MB, over DATA_ANALYST_MAX_RESPONSE_MB`, "api");
  }
  const cd = cdOff >= base ? tail.subarray(cdOff - base, cdOff - base + cdSize) : await src.read(cdOff, cdOff + cdSize - 1);
  const out = new Map<string, Member>();
  let p = 0, n = 0;
  while (p + 46 <= cd.length && u32(cd, p) === 0x02014b50) {
    const nl = u16(cd, p + 28), xl = u16(cd, p + 30), cl = u16(cd, p + 32);
    const name = cd.subarray(p + 46, p + 46 + nl).toString("utf8");
    const m: Member = { name, flags: u16(cd, p + 8), method: u16(cd, p + 10), crc: u32(cd, p + 16), csize: u32(cd, p + 20),
      usize: u32(cd, p + 24), offset: u32(cd, p + 42), extra: xl };
    // ZIP64 extra field: the sizes and offset written as 0xFFFFFFFF follow in this order
    for (let q = p + 46 + nl; q + 4 <= p + 46 + nl + xl;) {
      const id = u16(cd, q), len = u16(cd, q + 2);
      if (id === 0x0001) {
        let r = q + 4;
        if (m.usize === MAX32) (m.usize = u64(cd, r), r += 8);
        if (m.csize === MAX32) (m.csize = u64(cd, r), r += 8);
        if (m.offset === MAX32) m.offset = u64(cd, r);
      }
      q += 4 + len;
    }
    out.set(path.posix.basename(name).toLowerCase(), m);
    p += 46 + nl + xl + cl;
    n++;
  }
  if (n !== count) throw new DataError(`${src.label}: the zip directory lists ${n} of ${count} members (truncated?)`, "api");
  return out;
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** One member's bytes: its declared size capped, then inflated no further than that size and checked by CRC-32. */
export async function readMember(src: ByteSource, m: Member): Promise<Buffer> {
  if (m.usize > unzipLimit()) throw new ArchiveTooLarge(`${m.name} in ${src.label}`);
  if (m.flags & 1) throw new DataError(`${src.label}: ${m.name} is encrypted`, "api");
  if (m.method !== 0 && m.method !== 8) throw new DataError(`${src.label}: ${m.name} uses compression method ${m.method}`, "api");
  // the local header repeats the name and may carry its own extra field: read a little past the central one
  const guess = 30 + Buffer.byteLength(m.name) + m.extra + 256;
  let chunk = await src.read(m.offset, m.offset + guess + m.csize - 1);
  if (u32(chunk, 0) !== 0x04034b50) throw new DataError(`${src.label}: no local header for ${m.name}`, "api");
  const start = 30 + u16(chunk, 26) + u16(chunk, 28);
  if (chunk.length < start + m.csize) chunk = await src.read(m.offset, m.offset + start + m.csize - 1);
  const data = chunk.subarray(start, start + m.csize);
  let out: Buffer;
  try {
    out = m.method === 0 ? Buffer.from(data) : zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, m.usize) });
  } catch (e) {
    throw new DataError(`${src.label}: ${m.name} does not inflate (${(e as Error).message})`, "api");
  }
  if (out.length !== m.usize || crc32(out) !== m.crc) {
    throw new DataError(`${src.label}: ${m.name} fails its size or CRC-32 check (a changed or damaged file)`, "api");
  }
  return out;
}

// ---------------------------------------------------------------------- XML, without a DTD
export type XNode = { name: string; attrs: Record<string, string>; kids: XNode[]; text: string };

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function unent(s: string): string {
  return s.replace(/&([^;\s&]{1,10});/g, (all, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) throw new DataError(`XML: bad character reference ${all}`, "api");
      return String.fromCodePoint(n);
    }
    if (!(e in ENTITIES)) throw new DataError(`XML: entity ${all} is not one of the five XML defines (no DTD is read)`, "api");
    return ENTITIES[e];
  });
}

const local = (n: string) => n.slice(n.indexOf(":") + 1);

/**
 * A small XML reader for e-file returns: elements, attributes, text, CDATA, comments and processing instructions.
 * A DOCTYPE (and so any entity declaration) is refused, and only the five predefined entities and character
 * references are decoded: nothing expands and nothing external is fetched. Names lose their namespace prefix.
 */
export function parseXml(src: string): XNode {
  const s = src.replace(/^﻿/, "");
  if (/<!DOCTYPE|<!ENTITY/i.test(s)) throw new DataError("XML: the document declares a DTD; refused (no entity expansion)", "api");
  const root: XNode = { name: "#document", attrs: {}, kids: [], text: "" };
  const stack: XNode[] = [root];
  let i = 0;
  const bad = (why: string) => new DataError(`XML: ${why} at character ${i}`, "api");
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    const top = stack[stack.length - 1];
    if (lt < 0 || lt > i) {
      const t = s.slice(i, lt < 0 ? s.length : lt);
      if (stack.length > 1) top.text += unent(t);
      else if (t.trim()) throw bad("text outside the root element");
      if (lt < 0) break;
      i = lt;
      continue;
    }
    if (s.startsWith("<?", i)) {
      const e = s.indexOf("?>", i);
      if (e < 0) throw bad("unclosed processing instruction");
      i = e + 2;
    } else if (s.startsWith("<!--", i)) {
      const e = s.indexOf("-->", i);
      if (e < 0) throw bad("unclosed comment");
      i = e + 3;
    } else if (s.startsWith("<![CDATA[", i)) {
      const e = s.indexOf("]]>", i);
      if (e < 0) throw bad("unclosed CDATA");
      top.text += s.slice(i + 9, e);
      i = e + 3;
    } else if (s.startsWith("</", i)) {
      const e = s.indexOf(">", i);
      if (e < 0) throw bad("unclosed end tag");
      const name = local(s.slice(i + 2, e).trim());
      if (stack.length < 2 || top.name !== name) throw bad(`</${name}> does not close <${top.name}>`);
      stack.pop();
      i = e + 1;
    } else {
      const m = /^<([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/.exec(s.slice(i, i + 4096));
      if (!m) throw bad("malformed start tag");
      const node: XNode = { name: local(m[1]), attrs: {}, kids: [], text: "" };
      for (const a of m[2].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[local(a[1])] = unent(a[2] ?? a[3] ?? "");
      if (stack.length === 1 && root.kids.length) throw bad("a second root element");
      top.kids.push(node);
      if (!m[3]) {
        if (stack.length > 200) throw bad("elements nested too deep");
        stack.push(node);
      }
      i += m[0].length;
    }
  }
  if (stack.length !== 1 || !root.kids.length) throw new DataError("XML: the document ends inside an element (truncated?)", "api");
  return root.kids[0];
}

const kid = (n: XNode | undefined, name: string) => n?.kids.find((k) => k.name === name);
/** The element at a path of child names under n. */
export function at(n: XNode | undefined, ...names: string[]): XNode | undefined {
  let cur = n;
  for (const nm of names) cur = kid(cur, nm);
  return cur;
}
/** The text at a path ("" when the return leaves the element out). */
const val = (n: XNode | undefined, ...names: string[]) => (at(n, ...names)?.text ?? "").trim();
const flag = (n: XNode, name: string) => (/^(x|1|true)$/i.test(val(n, name)) ? "True" : "False");
const orgName = (n: XNode | undefined) => [val(n, "BusinessNameLine1Txt"), val(n, "BusinessNameLine2Txt")].filter(Boolean).join(" ");

// ---------------------------------------------------------------------- headline fields
/** Summary field -> path under the form's element, per form. Lines as printed on the forms. */
const FIELDS: Record<string, Record<string, string[]>> = {
  "990": { // Part I lines 8-12, 18-22, 5
    TOTAL_REVENUE: ["CYTotalRevenueAmt"], CONTRIBUTIONS: ["CYContributionsGrantsAmt"],
    PROGRAM_SERVICE_REVENUE: ["CYProgramServiceRevenueAmt"], INVESTMENT_INCOME: ["CYInvestmentIncomeAmt"],
    OTHER_REVENUE: ["CYOtherRevenueAmt"], TOTAL_EXPENSES: ["CYTotalExpensesAmt"], REVENUE_LESS_EXPENSES: ["CYRevenuesLessExpensesAmt"],
    TOTAL_ASSETS_EOY: ["TotalAssetsEOYAmt"], TOTAL_LIABILITIES_EOY: ["TotalLiabilitiesEOYAmt"],
    NET_ASSETS_EOY: ["NetAssetsOrFundBalancesEOYAmt"], EMPLOYEES: ["TotalEmployeeCnt"] },
  "990EZ": { // Part I lines 1, 2, 4, 8, 9, 17, 18, 21; Part II lines 25-27 (column B)
    TOTAL_REVENUE: ["TotalRevenueAmt"], CONTRIBUTIONS: ["ContributionsGiftsGrantsEtcAmt"],
    PROGRAM_SERVICE_REVENUE: ["ProgramServiceRevenueAmt"], INVESTMENT_INCOME: ["InvestmentIncomeAmt"],
    OTHER_REVENUE: ["OtherRevenueTotalAmt"], TOTAL_EXPENSES: ["TotalExpensesAmt"], REVENUE_LESS_EXPENSES: ["ExcessOrDeficitForYearAmt"],
    TOTAL_ASSETS_EOY: ["Form990TotalAssetsGrp", "EOYAmt"], TOTAL_LIABILITIES_EOY: ["SumOfTotalLiabilitiesGrp", "EOYAmt"],
    NET_ASSETS_EOY: ["NetAssetsOrFundBalancesEOYAmt"] },
  "990PF": { // Part I lines 1, 11, 12, 26, 27a (column a); Part II lines 16, 23, 30 (book value)
    TOTAL_REVENUE: ["AnalysisOfRevenueAndExpenses", "TotalRevAndExpnssAmt"],
    CONTRIBUTIONS: ["AnalysisOfRevenueAndExpenses", "ContriRcvdRevAndExpnssAmt"],
    OTHER_REVENUE: ["AnalysisOfRevenueAndExpenses", "OtherIncomeRevAndExpnssAmt"],
    TOTAL_EXPENSES: ["AnalysisOfRevenueAndExpenses", "TotalExpensesRevAndExpnssAmt"],
    REVENUE_LESS_EXPENSES: ["AnalysisOfRevenueAndExpenses", "ExcessRevenueOverExpensesAmt"],
    TOTAL_ASSETS_EOY: ["Form990PFBalanceSheetsGrp", "TotalAssetsEOYAmt"],
    TOTAL_LIABILITIES_EOY: ["Form990PFBalanceSheetsGrp", "TotalLiabilitiesEOYAmt"],
    NET_ASSETS_EOY: ["Form990PFBalanceSheetsGrp", "TotNetAstOrFundBalancesEOYAmt"] },
};
export const SUMMARY_COLUMNS = ["OBJECT_ID", "EIN", "NAME", "FORM", "TAX_YEAR", "TAX_PERIOD_BEGIN", "TAX_PERIOD_END", "RETURN_VERSION",
  "TOTAL_REVENUE", "CONTRIBUTIONS", "PROGRAM_SERVICE_REVENUE", "INVESTMENT_INCOME", "OTHER_REVENUE", "TOTAL_EXPENSES",
  "REVENUE_LESS_EXPENSES", "TOTAL_ASSETS_EOY", "TOTAL_LIABILITIES_EOY", "NET_ASSETS_EOY", "EMPLOYEES", "XML_BATCH"];
export const OFFICER_COLUMNS = ["OBJECT_ID", "EIN", "NAME", "FORM", "TAX_YEAR", "PERSON", "TITLE", "AVERAGE_HOURS_PER_WEEK",
  "COMPENSATION", "COMPENSATION_RELATED_ORGS", "OTHER_COMPENSATION", "BENEFITS", "EXPENSE_ACCOUNT", "TRUSTEE_OR_DIRECTOR",
  "INSTITUTIONAL_TRUSTEE", "OFFICER", "KEY_EMPLOYEE", "HIGHEST_COMPENSATED", "FORMER"];

/** The revenue lines whose sum the return states as total revenue: [total, [line element, amount][]]. */
function revenueParts(form: string, doc: XNode): [string, [string, string][]] {
  const pick = (names: string[], under?: XNode) => names.map((n) => [n, val(under ?? doc, n)] as [string, string]).filter(([, v]) => v !== "");
  if (form === "990") {
    return [val(doc, "CYTotalRevenueAmt"), pick(["CYContributionsGrantsAmt", "CYProgramServiceRevenueAmt", "CYInvestmentIncomeAmt", "CYOtherRevenueAmt"])];
  }
  if (form === "990EZ") { // lines 1, 2, 3, 4, 5c, 6d, 7c, 8
    return [val(doc, "TotalRevenueAmt"), pick(["ContributionsGiftsGrantsEtcAmt", "ProgramServiceRevenueAmt", "MembershipDuesAmt",
      "InvestmentIncomeAmt", "GainOrLossFromSaleOfAssetsAmt", "SpecialEventsNetIncomeLossAmt", "GrossProfitLossSlsOfInvntryAmt", "OtherRevenueTotalAmt"])];
  }
  // 990-PF: the column (a) revenue lines 1-11 are the RevAndExpnss amounts before line 12 in document order
  const a = at(doc, "AnalysisOfRevenueAndExpenses");
  const parts: [string, string][] = [];
  for (const k of a?.kids || []) {
    if (k.name === "TotalRevAndExpnssAmt") break;
    if (/RevAndExpnssAmt$/.test(k.name) && k.text.trim()) parts.push([k.name, k.text.trim()]);
  }
  return [val(a, "TotalRevAndExpnssAmt"), parts];
}

export type ReturnData = { form: string; summary: Row; officers: Row[]; revenue: [string, [string, string][]] | null };

/** The headline fields and officer table of one e-file return. */
export function readReturn(xml: Buffer | string, objectId: string, batch: string): ReturnData {
  const root = parseXml(typeof xml === "string" ? xml : xml.toString("utf8"));
  if (root.name !== "Return") throw new DataError(`${objectId}: not an e-file return (root element ${root.name})`, "api");
  const head = at(root, "ReturnHeader");
  const form = formCode(val(head, "ReturnTypeCd"));
  const doc = at(root, "ReturnData", form === "990" ? "IRS990" : form === "990EZ" ? "IRS990EZ" : "IRS990PF");
  const id: Row = { OBJECT_ID: objectId, EIN: ein9(val(head, "Filer", "EIN")), NAME: orgName(at(head, "Filer", "BusinessName")),
    FORM: form, TAX_YEAR: val(head, "TaxYr") };
  const summary: Row = { ...id, TAX_PERIOD_BEGIN: val(head, "TaxPeriodBeginDt"), TAX_PERIOD_END: val(head, "TaxPeriodEndDt"),
    RETURN_VERSION: root.attrs.returnVersion || "" };
  for (const c of SUMMARY_COLUMNS.slice(8, -1)) summary[c] = READABLE.has(form) && FIELDS[form][c] ? val(doc, ...FIELDS[form][c]) : "";
  summary.XML_BATCH = batch;
  if (!READABLE.has(form) || !doc) return { form, summary, officers: [], revenue: null };
  const officers: Row[] = [];
  const people = form === "990" ? doc.kids.filter((k) => k.name === "Form990PartVIISectionAGrp")
    : form === "990EZ" ? doc.kids.filter((k) => k.name === "OfficerDirectorTrusteeEmplGrp")
      : (at(doc, "OfficerDirTrstKeyEmplInfoGrp")?.kids || []).filter((k) => k.name === "OfficerDirTrstKeyEmplGrp");
  for (const n of people) {
    const o: Row = { ...id, PERSON: val(n, "PersonNm") || orgName(at(n, "BusinessName")), TITLE: val(n, "TitleTxt") };
    if (form === "990") {
      Object.assign(o, { AVERAGE_HOURS_PER_WEEK: val(n, "AverageHoursPerWeekRt"), COMPENSATION: val(n, "ReportableCompFromOrgAmt"),
        COMPENSATION_RELATED_ORGS: val(n, "ReportableCompFromRltdOrgAmt"), OTHER_COMPENSATION: val(n, "OtherCompensationAmt"),
        BENEFITS: "", EXPENSE_ACCOUNT: "", TRUSTEE_OR_DIRECTOR: flag(n, "IndividualTrusteeOrDirectorInd"),
        INSTITUTIONAL_TRUSTEE: flag(n, "InstitutionalTrusteeInd"), OFFICER: flag(n, "OfficerInd"), KEY_EMPLOYEE: flag(n, "KeyEmployeeInd"),
        HIGHEST_COMPENSATED: flag(n, "HighestCompensatedEmployeeInd"), FORMER: flag(n, "FormerOfcrDirectorTrusteeInd") });
    } else {
      Object.assign(o, { AVERAGE_HOURS_PER_WEEK: val(n, "AverageHrsPerWkDevotedToPosRt"), COMPENSATION: val(n, "CompensationAmt"),
        COMPENSATION_RELATED_ORGS: "", OTHER_COMPENSATION: "", BENEFITS: val(n, "EmployeeBenefitProgramAmt"),
        EXPENSE_ACCOUNT: val(n, "ExpenseAccountOtherAllwncAmt"), TRUSTEE_OR_DIRECTOR: "", INSTITUTIONAL_TRUSTEE: "", OFFICER: "",
        KEY_EMPLOYEE: "", HIGHEST_COMPENSATED: "", FORMER: "" });
    }
    officers.push(o);
  }
  return { form, summary, officers, revenue: revenueParts(form, doc) };
}

/** Does the return's total revenue equal the sum of the revenue lines it states? "" when it does. */
export function revenueCheck(r: ReturnData): string {
  if (!r.revenue) return "";
  const [total, parts] = r.revenue;
  if (total === "") return "no total revenue line";
  const sum = parts.reduce((s, [, v]) => s + Number(v), 0);
  return sum === Number(total) ? "" : `total revenue ${total} but its lines add to ${sum} (${parts.map(([k, v]) => `${k} ${v}`).join(", ")})`;
}

// ---------------------------------------------------------------------- fetching
/** Where the files come from: the live site, or files a user uploaded (manual route). */
export type EfileIO = {
  page(): Promise<string>;
  index(year: number, url: string): Promise<string>; // a local copy of index_{year}.csv
  source(batch: Batch): ByteSource;
  xml?(objectId: string): Buffer | null; // an uploaded {OBJECT_ID}_public.xml
};

export function liveIO(client: Client, tmp: string): EfileIO {
  let html: string | null = null;
  const got = new Map<number, string>();
  return {
    page: async () => (html ??= (await client.get(DOWNLOADS_PAGE)).text()),
    index: async (year, url) => {
      if (!got.has(year)) got.set(year, (await client.download(url, path.join(tmp, `index_${year}.csv`))).path);
      return got.get(year)!;
    },
    source: (b) => httpSource(client, b.url),
  };
}

/** The manual route: uploaded index_{yyyy}.csv files, batch zips and single {OBJECT_ID}_public.xml files. */
export function uploadIO(files: string[]): EfileIO {
  const by = new Map(files.map((f) => [path.basename(f).toLowerCase(), f]));
  const zips = files.filter((f) => /\.zip$/i.test(f));
  return {
    page: async () => files.map((f) => path.basename(f)).map((n) => {
      const y = /^index_(\d{4})\.csv$/i.exec(n)?.[1] ?? /^(\d{4})_teos/i.exec(n)?.[1] ?? /download990xml_(\d{4})_/i.exec(n)?.[1];
      return y ? `<a href="https://apps.irs.gov/pub/epostcard/990/xml/${y}/${n}">${n}</a>` : "";
    }).join("\n"),
    index: async (year) => {
      const f = by.get(`index_${year}.csv`);
      if (!f) throw new DataError(`upload index_${year}.csv (from ${DOWNLOADS_PAGE}), unchanged`, "bad_request");
      return f;
    },
    source: (b) => {
      const f = zips.find((z) => path.basename(z).toLowerCase() === path.basename(b.url).toLowerCase());
      if (!f) throw new DataError(`upload ${path.basename(b.url)} (from ${DOWNLOADS_PAGE}), unchanged`, "bad_request");
      return fileSource(f);
    },
    xml: (id) => {
      const f = by.get(`${id}_public.xml`);
      return f ? fs.readFileSync(f) : null;
    },
  };
}

/** Index rows of the asked years (one index file each). */
export async function fetchIndex(r: SpecRequest, io: EfileIO, limit: number, notes: string[]): Promise<Row[]> {
  const p: any = r.params || {};
  const { indexes } = listing(await io.page());
  const out: Row[] = [];
  const f = indexFilter(p);
  for (const y of indexYears(p)) {
    const url = indexes.get(y);
    if (!url) {
      throw new DataError(`request ${JSON.stringify(r.name)}: no index file for ${y} on ${DOWNLOADS_PAGE} (posted: ` +
        `${[...indexes.keys()].sort().join(", ")})`, "not_found");
    }
    const [rows, seen, cut] = await searchIndex(await io.index(y, url), y, f, limit - out.length);
    out.push(...rows);
    notes.push(`${r.name}: index_${y}.csv (${url}): ${seen} returns, ${rows.length} kept`);
    if (cut) {
      notes.push(`${r.name}: stopped at ${limit} rows (max_rows); narrow with ein, name, tax_period or form`);
      break;
    }
  }
  notes.push(`${r.name}: INDEX_YEAR is the year the IRS posted the return (not the tax year: see TAX_PERIOD, YYYYMM of the ` +
    "period's end); RETURN_TYPE 990T returns are listed but are not read by efile_return; OBJECT_ID names the return for efile_return");
  return out;
}

/** Reads e-file returns: finds each return's batch, reads its member by byte range, maps the headline fields. */
export class EfileReader {
  private dirs = new Map<string, Map<string, Member>>();
  private listed: Listing | null = null;
  private docs = new Map<string, ReturnData>();
  constructor(private io: EfileIO) {}

  private async pageListing(): Promise<Listing> {
    return (this.listed ??= listing(await this.io.page()));
  }

  private async members(b: Batch): Promise<Map<string, Member>> {
    if (!this.dirs.has(b.url)) this.dirs.set(b.url, await zipMembers(this.io.source(b)));
    return this.dirs.get(b.url)!;
  }

  /** The batch holding a return: the index's XML_BATCH_ID, else the batches of the processing year, then nearby years. */
  private async locate(id: string, batchId: string, indexYear: number | null, notes: string[], name: string): Promise<[Batch, Member]> {
    const { batches } = await this.pageListing();
    const want = `${id}_public.xml`;
    if (batchId) {
      const b = batches.find((x) => x.name.toUpperCase() === batchId.toUpperCase());
      if (b) {
        const m = (await this.members(b)).get(want);
        if (m) return [b, m];
      }
    }
    const y0 = Number(id.slice(0, 4));
    const years = [...new Set([y0, indexYear ?? y0, y0 + 1])];
    const tried: string[] = [];
    for (const y of years) {
      for (const b of batches.filter((x) => x.year === y)) {
        const m = (await this.members(b)).get(want);
        tried.push(b.name);
        if (m) {
          if (tried.length > 1) notes.push(`${name}: ${id} found in ${b.name} after reading the directories of ${tried.length} batches`);
          return [b, m];
        }
      }
    }
    throw new DataError(`${id}: not in the e-file batches of ${years.join(", ")} (${tried.join(", ") || "none listed"}) on ` +
      `${DOWNLOADS_PAGE}; check the OBJECT_ID with efile_index`, "not_found");
  }

  async read(id: string, batchId: string, indexYear: number | null, notes: string[], name: string): Promise<ReturnData> {
    if (this.docs.has(id)) return this.docs.get(id)!;
    const up = this.io.xml?.(id);
    let doc: ReturnData;
    if (up) {
      doc = readReturn(up, id, "");
      notes.push(`${name}: ${id}_public.xml (uploaded), ${up.length} bytes`);
    } else {
      const [b, m] = await this.locate(id, batchId, indexYear, notes, name);
      const xml = await readMember(this.io.source(b), m);
      doc = readReturn(xml, id, b.name);
      notes.push(`${name}: ${id} (EIN ${doc.summary.EIN} ${doc.summary.NAME}, Form ${doc.form}, tax year ${doc.summary.TAX_YEAR}, ` +
        `schema ${doc.summary.RETURN_VERSION}) from ${b.url}, member ${m.name} (${m.usize} bytes, CRC-32 checked)`);
    }
    this.docs.set(id, doc);
    return doc;
  }
}

/** Rows of an efile_return request: one per return (summary) or one per listed person (officers). */
export async function fetchReturns(r: SpecRequest, io: EfileIO, reader: EfileReader, limit: number, notes: string[]): Promise<Row[]> {
  const p: any = r.params || {};
  const wanted: { id: string; batch: string; year: number | null }[] = list(p.object_id).map((id) => ({ id, batch: "", year: null }));
  if (!wanted.length) {
    const rows = await fetchIndex({ ...r, params: { ...p, form: blank(p.form) ? undefined : p.form } }, io, 1000, notes);
    const skipped = rows.filter((x) => !READABLE.has(formCode(String(x.RETURN_TYPE))));
    if (skipped.length) notes.push(`${r.name}: not read (headline fields come from Forms 990, 990-EZ and 990-PF only): ` +
      skipped.map((x) => `${x.OBJECT_ID} (${x.RETURN_TYPE})`).join(", "));
    for (const x of rows.filter((x) => READABLE.has(formCode(String(x.RETURN_TYPE))))) {
      wanted.push({ id: String(x.OBJECT_ID), batch: String(x.XML_BATCH_ID || ""), year: Number(x.INDEX_YEAR) });
    }
    if (wanted.length > MAX_RETURNS) {
      throw new DataError(`request ${JSON.stringify(r.name)}: ${wanted.length} returns match; narrow with tax_period or form, or ` +
        `list up to ${MAX_RETURNS} object_id values from efile_index`, "bad_request");
    }
  }
  const part = pyStr(p.part ?? "summary");
  const out: Row[] = [];
  const off: string[] = [];
  let read = 0;
  for (const w of wanted) {
    const d = await reader.read(w.id, w.batch, w.year, notes, r.name);
    if (!READABLE.has(d.form)) notes.push(`${r.name}: ${w.id} is a Form ${d.form || "?"} return: only its header is read`);
    else if (!d.revenue) notes.push(`${r.name}: ${w.id}: no IRS${d.form} element in the return (schema ${d.summary.RETURN_VERSION}): fields blank`);
    else {
      read++;
      const why = revenueCheck(d);
      if (why) off.push(`${w.id}: ${why}`);
    }
    out.push(...(part === "officers" ? d.officers : [d.summary]));
    if (out.length >= limit) {
      notes.push(`${r.name}: stopped at ${limit} rows (max_rows)`);
      out.length = limit;
      break;
    }
  }
  notes.push(`${r.name}: amounts in whole dollars as filed; blank = the return leaves the line out. Revenue check: on ${read - off.length} of ` +
    `${read} returns the total revenue equals the sum of the revenue lines the return states` + (off.length ? `; differs: ${off.join("; ")}` : ""));
  if (part === "officers") notes.push(`${r.name}: Form 990 Part VII Section A (COMPENSATION = reportable compensation from the ` +
    "organization, W-2/1099-MISC; flags True when the box is checked); 990-EZ Part IV and 990-PF Part VIII (COMPENSATION, BENEFITS, EXPENSE_ACCOUNT)");
  return out;
}
