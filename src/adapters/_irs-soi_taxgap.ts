/**
 * irs-soi tax_gap: the headline tax gap table of the IRS tax gap publication (Publication 5869, "Tax Gap Projections",
 * a PDF; no table file is published).
 *
 * Table 1 of each release holds one column per tax-year period (estimates for a three-year time frame, as annual
 * averages, and projections for later years, some revised) and nine rows: estimated total true tax, the gross tax gap
 * and its nonfiling, underreporting and underpayment parts, the voluntary compliance rate, enforced and other late
 * payments, the net tax gap and the net compliance rate. Money is in billions of dollars, rates in percent.
 *
 * How it is read: the page whose table title starts "Table 1." and mentions the tax gap; each row by its printed label;
 * each column heading from the heading pieces nearest that column of numbers (core/pdf.ts gives their positions). The
 * read is refused, never guessed, unless every row has one value per column, every column names one period, and
 * each column adds up as the IRS defines the measures (gross = nonfiling + underreporting + underpayment; net = gross
 * - late payments; VCR = 1 - gross / true tax; NCR = 1 - net / true tax; within the rounding of the printed figures).
 * The release's own executive-summary figures (Gross Tax Gap: $696B ...) are checked against the newest column.
 */
import fs from "node:fs";
import path from "node:path";
import { DataError } from "../core/http.js";
import type { Row, SpecRequest } from "../core/packs.js";
import { pdfText, type PdfPage, type PdfRow } from "../core/pdf.js";
import { pyRepr } from "./_dol_states.js";
import type { Get } from "./_irs-soi_eo.js";

export const TAX_GAP_PAGE = "https://www.irs.gov/statistics/irs-the-tax-gap";
const LATEST = "https://www.irs.gov/pub/irs-pdf/p5869.pdf";
/** Releases by revision (the cover's "Rev. 10-2024"); the newest is also at LATEST until the next one replaces it. */
export const RELEASES: Record<string, { url: string; label: string }> = {
  "10-2024": { url: LATEST, label: "Tax Gap Projections for Tax Year 2022 (Publication 5869, Rev. 10-2024)" },
  "10-2023": { url: "https://www.irs.gov/pub/irs-prior/p5869--2023.pdf",
    label: "Tax Gap Projections for Tax Years 2020 and 2021 (Publication 5869, 10-2023)" },
};

/** [measure, printed label (footnote markers removed), unit]; every one must be in the table. */
const MEASURES: [string, RegExp, string][] = [
  ["total_true_tax", /^Estimated Total True Tax$/i, "billions of dollars"],
  ["gross_tax_gap", /^Gross Tax Gap$/i, "billions of dollars"],
  ["nonfiling_tax_gap", /^Nonfiling Tax Gap$/i, "billions of dollars"],
  ["underreporting_tax_gap", /^Underreporting (?:Tax )?Gap$/i, "billions of dollars"],
  ["underpayment_tax_gap", /^Underpayment (?:Tax )?Gap$/i, "billions of dollars"],
  ["voluntary_compliance_rate", /^Voluntary Compliance Rate$/i, "percent"],
  ["enforced_and_other_late_payments", /^Enforced and Other Late Payments$/i, "billions of dollars"],
  ["net_tax_gap", /^Net Tax Gap$/i, "billions of dollars"],
  ["net_compliance_rate", /^Net Compliance Rate$/i, "percent"],
];
const VALUE = /^-?\$?-?\d[\d,]*(?:\.\d+)?%?$/;
const PERIOD = /TY\s*(\d{4})(?:\s*[–-]\s*(\d{4}))?/g;

export function checkTaxGap(r: SpecRequest): string[] {
  const p: any = r.params || {};
  const rel = p.release ?? "latest";
  if (rel !== "latest" && !(String(rel) in RELEASES)) {
    return [`request ${pyRepr(r.name)}: release ${pyRepr(rel)} is not one of latest, ${Object.keys(RELEASES).join(", ")}`];
  }
  const bad = ([] as unknown[]).concat(p.measure ?? []).filter((m) => !MEASURES.some(([k]) => k === m));
  return bad.length ? [`request ${pyRepr(r.name)}: measure ${pyRepr(bad)}: use ${MEASURES.map(([k]) => k).join(", ")}`] : [];
}

/** The PDF a request reads. */
export function taxGapUrl(r: SpecRequest): string {
  const rel = String(r.params?.release ?? "latest");
  return rel === "latest" ? LATEST : RELEASES[rel].url;
}

export async function fetchTaxGap(r: SpecRequest, get: Get, notes: string[]): Promise<Row[]> {
  const url = taxGapUrl(r);
  return taxGapRows(await pdfText(new Uint8Array(await get(url)), { what: url }), r, url, notes);
}

/** The manual route: the PDF, uploaded unchanged. */
export function manualTaxGapItem(r: SpecRequest): any {
  const url = taxGapUrl(r);
  return { name: `${r.name}#1`, request: r.name, url, filename: url.split("/").pop(), needs_key: false, method: "GET",
    body: null, note: `the tax gap report PDF (Publication 5869), uploaded unchanged; listed on ${TAX_GAP_PAGE}` };
}

/** Ingest: the uploaded PDF read as fetch reads it. */
export async function uploadedTaxGap(r: SpecRequest, files: string[]): Promise<Row[]> {
  const pdfs = files.filter((f) => fs.readFileSync(f).subarray(0, 5).toString("latin1") === "%PDF-");
  if (pdfs.length !== 1) {
    throw new DataError(`request ${pyRepr(r.name)} needs one tax gap report PDF (Publication 5869); the upload has ` +
      `${pdfs.length}`, "bad_request");
  }
  return taxGapRows(await pdfText(new Uint8Array(fs.readFileSync(pdfs[0])), { what: path.basename(pdfs[0]) }), r,
    path.basename(pdfs[0]), []);
}

const num = (v: string) => Number(v.replace(/[$,%]/g, ""));
const center = (it: { x0: number; x1: number }) => (it.x0 + it.x1) / 2;
const label = (s: string) => s.replace(/\s*\[\d+\]/g, "").trim();

/** The cover's revision ("Publication 5869 (Rev. 10-2024)" or "(10-2023)"), and the report title. */
function cover(pages: PdfPage[]): [string, string] {
  const first = pages.length ? pages[0].lines.join(" ") : "";
  const rev = /Publication\s+5869\s*\((?:Rev\.\s*)?(\d{1,2}-\d{4})\)/.exec(first);
  const title = /Tax Gap Projections\s+for Tax Years?\s+(\d{4}(?:\s*(?:&|and)\s*\d{4})?)/.exec(first);
  return [rev ? rev[1].padStart(7, "0") : "", title ? `Tax Gap Projections for Tax Year${/&|and/.test(title[1]) ? "s" : ""} ` +
    title[1].replace(/\s*&\s*/, " and ") : ""];
}

type Col = { x: number; head: string[]; values: Map<string, string> };

/** Table 1 as tidy rows (one per column and measure); a DataError when it does not read as the checks require. */
export function taxGapRows(pages: PdfPage[], r: SpecRequest, src: string, notes: string[]): Row[] {
  const [rev, title] = cover(pages);
  const want = String(r.params?.release ?? "latest");
  if (!rev) throw new DataError(`${src}: the cover names no Publication 5869 revision; this is not the tax gap report`, "api");
  if (want !== "latest" && rev !== want) {
    throw new DataError(`${src} is now the ${rev} release, not ${want}: the IRS moved the earlier release (see ` +
      `${TAX_GAP_PAGE}); ask for release "latest"`, "not_found");
  }
  const page = pages.find((p) => p.lines.some((ln) => /^Table 1\.\s.*Tax Gap/i.test(ln)) &&
    p.lines.some((ln) => /^Gross Tax Gap\b/.test(ln)));
  if (!page) throw new DataError(`${src}: no "Table 1. ... Tax Gap ..." page with a Gross Tax Gap row (the layout changed)`, "api");
  const t = page.rows.findIndex((row) => /^Table 1\./.test(row.items[0]?.str || ""));
  const u = page.rows.findIndex((row, i) => i > t && /billions of dollars/i.test(text(row)));
  if (t < 0 || u < 0) throw new DataError(`${src} page ${page.page}: Table 1 does not say its money unit (billions of dollars)`, "api");
  const tableTitle = page.rows.slice(t, u).map(text).join(" ");
  // the data rows: a measure's label, then its values
  const found = new Map<string, PdfRow>();
  let first = -1;
  page.rows.forEach((row, i) => {
    if (i <= u) return;
    const vals = row.items.filter((it) => VALUE.test(it.str));
    const lab = label(row.items.filter((it) => !VALUE.test(it.str)).map((it) => it.str).join(" "));
    const m = MEASURES.find(([, re]) => re.test(lab));
    if (m && vals.length && !found.has(m[0])) {
      found.set(m[0], { y: row.y, items: vals });
      if (first < 0) first = i;
    }
  });
  const missing = MEASURES.filter(([k]) => !found.has(k)).map(([k]) => k);
  if (missing.length) throw new DataError(`${src} page ${page.page}: Table 1 has no row for ${missing.join(", ")} (the layout changed)`, "api");
  const gross = found.get("gross_tax_gap")!.items;
  const k = gross.length;
  for (const [m, row] of found) {
    if (row.items.length !== k) throw new DataError(`${src} page ${page.page}: Table 1 row ${m} has ${row.items.length} values, ${k} columns`, "api");
  }
  const cols: Col[] = gross.map((it) => ({ x: center(it), head: [], values: new Map() }));
  for (const [m, row] of found) row.items.forEach((it, j) => cols[j].values.set(m, it.str));
  // headings: every piece between the unit line and the first data row, under the nearest column of numbers
  const left = gross[0].x0 - (k > 1 ? (cols[1].x - cols[0].x) / 2 : 40);
  for (const row of page.rows.slice(u + 1, first)) {
    for (const it of row.items) {
      // the row-label column ("Tax Gap Component"), and spanning words with no year ("Projections [1]")
      if (it.x1 < left || !/\d{4}|Revised/i.test(it.str)) continue;
      const j = cols.reduce((b, c, i) => (Math.abs(c.x - center(it)) < Math.abs(cols[b].x - center(it)) ? i : b), 0);
      cols[j].head.push(it.str);
    }
  }
  const estimates = /Estimates for Tax Years?\s*(\d{4})(?:\s*[–-]\s*(\d{4}))?/i.exec(tableTitle);
  const out: Row[] = [];
  const seen = new Set<string>();
  for (const [j, c] of cols.entries()) {
    const head = c.head.join(" ").replace(/([–-]) (?=\d)/g, "$1"); // "TY 2014–" over "2016 [2]"
    const ps = [...head.matchAll(PERIOD)];
    if (ps.length !== 1) {
      throw new DataError(`${src} page ${page.page}: Table 1 column ${j + 1} heading ${pyRepr(head)} names ` +
        `${ps.length} tax-year periods, not one (the layout changed)`, "api");
    }
    const y0 = Number(ps[0][1]), y1 = Number(ps[0][2] || ps[0][1]);
    const revised = /\bRevised\b/i.test(head);
    const key = `${y0}-${y1}-${revised}`;
    if (seen.has(key)) throw new DataError(`${src} page ${page.page}: two Table 1 columns are headed ${pyRepr(head)}`, "api");
    seen.add(key);
    checkColumn(c.values, `${src} page ${page.page} Table 1 column ${pyRepr(head)}`);
    const estimate = !!estimates && Number(estimates[1]) === y0 && Number(estimates[2] || estimates[1]) === y1;
    for (const [m, , unit] of MEASURES) {
      const v = c.values.get(m)!;
      out.push({ release: rev, report_title: title, table: "Table 1", table_title: tableTitle, page: page.page, column: j + 1,
        tax_years: y0 === y1 ? String(y0) : `${y0}-${y1}`, first_tax_year: y0, last_tax_year: y1, annual_average: y0 !== y1,
        estimate_type: estimate ? "estimate" : "projection", revised, column_heading: head, measure: m, value: v,
        value_num: String(num(v).toFixed(unit === "percent" ? 1 : 0)).replace(/^-0$/, "0"), unit });
    }
  }
  const n = summaryCheck(pages, cols[cols.length - 1].values, src);
  const keep = ([] as unknown[]).concat(r.params?.measure ?? []);
  notes.push(`${r.name}: ${title || "tax gap report"} (Publication 5869, ${rev}), Table 1: ${k} tax-year columns; money in ` +
    "billions of dollars, rates in percent; checked: each column adds up" + (n ? ", and the newest column matches the " +
    `executive summary's ${n} headline figures` : "; no executive-summary figures were found to check the newest column"));
  return keep.length ? out.filter((x) => keep.includes(x.measure as string)) : out;
}

const text = (row: PdfRow) => row.items.map((it) => it.str).join(" ");

/** The identities the IRS defines the measures by, within the rounding of whole billions and tenths of a percent. */
function checkColumn(v: Map<string, string>, where: string): void {
  const g = (m: string) => num(v.get(m)!);
  const tt = g("total_true_tax"), gross = g("gross_tax_gap"), net = g("net_tax_gap");
  const off: string[] = [];
  const parts = g("nonfiling_tax_gap") + g("underreporting_tax_gap") + g("underpayment_tax_gap");
  if (Math.abs(parts - gross) > 2) off.push(`nonfiling + underreporting + underpayment = ${parts}, gross ${gross}`);
  if (Math.abs(gross - g("enforced_and_other_late_payments") - net) > 1.5) off.push(`gross - late payments != net ${net}`);
  if (!(tt > 0) || Math.abs(100 * (1 - gross / tt) - g("voluntary_compliance_rate")) > 0.1) off.push("VCR != 1 - gross / true tax");
  if (!(tt > 0) || Math.abs(100 * (1 - net / tt) - g("net_compliance_rate")) > 0.1) off.push("NCR != 1 - net / true tax");
  if (off.length) throw new DataError(`${where} does not add up (${off.join("; ")}): the columns were not read as printed`, "api");
}

/** The executive summary's headline figures ("Gross Tax Gap: $696B") against the newest column. */
function summaryCheck(pages: PdfPage[], v: Map<string, string>, src: string): number {
  const all = pages.slice(0, 8).map((p) => p.text).join("\n");
  const pairs: [string, RegExp][] = [["gross_tax_gap", /Gross Tax Gap:\s*\$(\d+)B/], ["net_tax_gap", /Net Tax Gap:\s*\$(\d+)B/],
    ["enforced_and_other_late_payments", /Late Payments:\s*\$(\d+)B/], ["voluntary_compliance_rate", /Voluntary Compliance Rate:\s*([\d.]+)%/],
    ["net_compliance_rate", /Net Compliance Rate:\s*([\d.]+)%/]];
  const off: string[] = [];
  let n = 0;
  for (const [m, re] of pairs) {
    const hit = re.exec(all);
    if (!hit) continue;
    n++;
    if (num(hit[1]) !== num(v.get(m)!)) off.push(`${m}: summary ${hit[1]}, table ${v.get(m)}`);
  }
  if (off.length) throw new DataError(`${src}: Table 1's newest column differs from the executive summary (${off.join("; ")})`, "api");
  return n;
}
