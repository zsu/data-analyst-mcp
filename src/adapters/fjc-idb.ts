/**
 * fjc-idb: the Federal Judicial Center's Integrated Database (www.fjc.gov/research/idb; checked 2026-12-06, no key,
 * plain GET): one record per civil case, criminal defendant, appeal or bankruptcy case, from the Administrative
 * Office's data. Each dataset's page links its codebook (PDF), a cumulative tab-delimited file (zip) and one SAS
 * dataset per year (.sas7bdat, or a zip holding it); the file names change (cv25.sas7bdat, cv26.zip, ap25_0), so they
 * are always read from the page.
 *   datasets  the files a dataset's page links
 *   codebook  the variables (packs/fjc-idb/codebook.json, from the codebook PDFs) and the value labels of the FJC's
 *             interactive view (read live: its filter lists)
 *   cases     one year's SAS file (_fjc-idb_sas.ts) or the cumulative text file (_fjc-idb_read.ts), streamed from a
 *             temporary file, filtered, and returned as rows and/or counts
 * Checked against the AO's Judicial Business 2025 tables (uscourts): see test/packs/fjc-idb.test.ts and source.md.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PACKS_DIR } from "../core/env.js";
import * as gr from "../core/generic-rest.js";
import { type Client, DataError } from "../core/http.js";
import type { Adapter, Pack, Row, Spec, SpecRequest, Tables } from "../core/packs.js";
import { readJson } from "../core/policy.js";
import { pyStr } from "../core/py.js";
import { squash, unescapeHtml } from "./_omb_util.js";
import { extractMember, memberStream, splitLine, textLines, zipEntries } from "./_fjc-idb_read.js";
import { sasInfo, sasRows } from "./_fjc-idb_sas.js";

const BASE = "https://www.fjc.gov";
type Dataset = { title: string; page: string; interactive: string; year_file: string; cumulative: boolean;
  filed: string | null; district: string; nos: string | null; offense: string | null; labels: Record<string, string[]> };
type Variable = { name: string; title: string; description: string; format: string };

let CONF: { datasets: Record<string, Dataset> } | null = null;
let BOOK: { checked?: string; datasets: Record<string, { codebook: string; variables: Variable[] }> } | null = null;
const conf = () => (CONF ??= readJson(path.join(PACKS_DIR, "fjc-idb"), "datasets.json") as any)!;
const book = () => (BOOK ??= readJson(path.join(PACKS_DIR, "fjc-idb"), "codebook.json") as any)!;
const NAMES = ["civil", "criminal", "appeals", "bankruptcy"];

const blank = (v: unknown) => v === null || v === undefined || String(v).trim() === "" || (Array.isArray(v) && !v.length);
const list = (v: unknown): string[] => (blank(v) ? [] : (Array.isArray(v) ? v : [v]).map((x) => pyStr(x).trim()).filter(Boolean));
const WHOLE = /^-?\d+$/;
/** A code as compared: whole numbers by value ("01" = "1" = 1), other codes as written, trimmed. */
const canon = (v: string) => (WHOLE.test(v.trim()) ? String(Number(v.trim())) : v.trim());

// ---------------------------------------------------------------------- the dataset page
export type FileLink = { DATASET: string; KIND: string; YEAR: string; LABEL: string; DESCRIPTION: string; URL: string; FORMAT: string };

/** The files a dataset page links: codebook PDFs, text files and SAS datasets, each with the page's own words. */
export function parseDatasetPage(html: string, dataset: string): FileLink[] {
  const out: FileLink[] = [];
  const seen = new Set<string>();
  const re = /<a\s[^>]*href="([^"]*\/sites\/default\/files\/idb\/(codebooks|textfiles|datasets)\/[^"]+)"[^>]*>([\s\S]*?)<\/a>([^<]*)/g;
  for (const m of html.matchAll(re)) {
    const url = new URL(unescapeHtml(m[1]), BASE).toString();
    if (seen.has(url)) continue;
    seen.add(url);
    const label = squash(unescapeHtml(m[3].replace(/<[^>]+>/g, " ")));
    const desc = squash(unescapeHtml(m[4])).replace(/^\((.*)\)\.?$/, "$1");
    const year = /(?:Statistical|Fiscal) Year (\d{4})\b/.exec(label)?.[1] ?? "";
    const kind = m[2] === "codebooks" ? "codebook" : m[2] === "textfiles" ? "cumulative" : year ? "year" : "years";
    const format = (/\.([a-z0-9]+)$/i.exec(new URL(url).pathname)?.[1] ?? "").toLowerCase();
    out.push({ DATASET: dataset, KIND: kind, YEAR: year, LABEL: label, DESCRIPTION: kind === "codebook" ? "" : desc, URL: url, FORMAT: format });
  }
  return out;
}

async function datasetPage(client: Client, name: string): Promise<[FileLink[], string]> {
  const url = BASE + conf().datasets[name].page;
  const links = parseDatasetPage((await client.get(url)).body.toString("utf8"), name);
  if (!links.some((l) => l.KIND === "year")) throw new DataError(`${url}: no yearly files found on the page (the page layout changed?)`, "api");
  return [links, url];
}

// ---------------------------------------------------------------------- value labels (interactive view)
export type ValueLabel = { DATASET: string; VARIABLE: string; CODE: string; LABEL: string; SOURCE: string };

/**
 * The value labels of the interactive view's filter lists, for the variables datasets.json maps them to. The code is
 * the text before " - " in an option ("0 - No"), not the option's value, which is sometimes an index.
 */
export function parseLabels(html: string, dataset: string, source: string): ValueLabel[] {
  const map = conf().datasets[dataset].labels;
  const out: ValueLabel[] = [];
  for (const m of html.matchAll(/<select[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const vars = map[unescapeHtml(m[1])];
    if (!vars) continue;
    for (const o of m[2].matchAll(/<option[^>]*value="([^"]*)"[^>]*>([\s\S]*?)<\/option>/g)) {
      if (o[1] === "All") continue;
      const text = squash(unescapeHtml(o[2].replace(/<[^>]+>/g, "")));
      const c = /^(-?[A-Za-z0-9!_]*)\s*-\s*(.*)$/.exec(text);
      if (!c) continue; // "(blank)": no code given
      for (const v of vars) out.push({ DATASET: dataset, VARIABLE: v, CODE: c[1], LABEL: c[2], SOURCE: source });
    }
  }
  return out;
}

async function labels(client: Client, name: string): Promise<ValueLabel[]> {
  const url = BASE + conf().datasets[name].interactive;
  const got = parseLabels((await client.get(url)).body.toString("utf8"), name, url);
  if (!got.length) throw new DataError(`${url}: no value lists found on the page (the page layout changed?)`, "api");
  return got;
}

// ---------------------------------------------------------------------- spec checks
function years(v: unknown): number[] | null {
  const out: number[] = [];
  for (const s of list(v)) {
    const m = /^(\d{4})(?:\s*-\s*(\d{4}))?$/.exec(s);
    if (!m) return null;
    const [a, b] = [Number(m[1]), Number(m[2] ?? m[1])];
    if (b < a || b - a > 100) return null;
    for (let y = a; y <= b; y++) out.push(y);
  }
  return out;
}

function checkSpec(spec: Spec, _pack: Pack): string[] {
  const probs: string[] = [];
  for (const r of spec.requests || []) {
    const p: any = r.params || {};
    const name = JSON.stringify(r.name ?? null);
    const ds = pyStr(p.dataset).trim();
    if (!NAMES.includes(ds)) continue; // resolve reports it
    if (r.endpoint !== "cases") continue;
    const d = conf().datasets[ds];
    const cumulative = p.file === "cumulative";
    const ys = years(p.year);
    if (ys === null) probs.push(`request ${name}: year is a fiscal year such as 2025, a list, or a range '2020-2025'`);
    else if (!cumulative && ys.length !== 1) probs.push(`request ${name}: year must be one year (a year's file); for several, use one request per year or file: cumulative`);
    if (cumulative && !d.cumulative) {
      probs.push(`request ${name}: the ${ds} cumulative file is not read here (Deflate64 zip of 3.5 GB or more); use the year files: one request per year`);
    }
    if (!cumulative && !blank(p.year_basis)) probs.push(`request ${name}: year_basis goes with file: cumulative (a year's file is fixed: ${d.year_file})`);
    if (!blank(p.nos) && !d.nos) probs.push(`request ${name}: nos is for civil and appeals (${ds} has no nature of suit)`);
    if (!blank(p.offense) && !d.offense) probs.push(`request ${name}: offense is for criminal and appeals`);
    if (!blank(p.where) && (typeof p.where !== "object" || Array.isArray(p.where))) {
      probs.push(`request ${name}: where is an object {VARIABLE: value or list}`);
    }
    for (const k of ["columns", "count_by", "sum"]) {
      if (!blank(p[k]) && !Array.isArray(p[k])) probs.push(`request ${name}: ${k} is a list of variable names`);
    }
    if (blank(p.columns) && p.count_by === undefined && blank(p.sum)) {
      probs.push(`request ${name}: say what to return: columns (records), count_by (counts; [] for one total) or both`);
    }
  }
  return probs;
}

// ---------------------------------------------------------------------- reading records
type Source = { header: string[]; rows: AsyncGenerator<string[]>; url: string; what: string };

/** The fiscal year a MM/DD/YYYY date falls in, as the IDB counts: statistical years (July-June) before July 1991,
 * SY 1992 = July 1991 to September 1992 (15 months), federal fiscal years (October-September) since. */
export function fiscalYear(date: string): number | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date.trim());
  if (!m) return null;
  const [mo, y] = [Number(m[1]), Number(m[3])];
  if (y <= 1900) return null; // 01/01/1900: no date
  if (y < 1991 || (y === 1991 && mo < 7)) return mo >= 7 ? y + 1 : y;
  if (y === 1991 || (y === 1992 && mo < 10)) return 1992;
  return mo >= 10 ? y + 1 : y;
}

async function openYear(client: Client, links: FileLink[], ds: string, year: number, tmp: string): Promise<Source> {
  const hit = links.find((l) => l.KIND === "year" && Number(l.YEAR) === year);
  if (!hit) {
    const ys = links.filter((l) => l.KIND === "year").map((l) => Number(l.YEAR));
    throw new DataError(`${ds}: no file for year ${year} on the dataset page (years ${Math.min(...ys)}-${Math.max(...ys)})`, "not_found");
  }
  const dest = path.join(tmp, path.basename(new URL(hit.URL).pathname));
  await client.download(hit.URL, dest);
  let file = dest;
  if (hit.FORMAT === "zip") {
    const ent = zipEntries(dest).find((e) => /\.sas7bdat$/i.test(e.name));
    if (!ent) throw new DataError(`${hit.URL}: the zip holds no .sas7bdat file`, "api");
    file = path.join(tmp, path.basename(ent.name));
    await extractMember(dest, ent, file, hit.URL);
    fs.rmSync(dest, { force: true }); // the zip is no longer needed: keep the disk use down
  }
  return { header: sasInfo(file).columns.map((c) => c.name), rows: sasRows(file), url: hit.URL, what: `${hit.LABEL} (${hit.DESCRIPTION})` };
}

async function openCumulative(client: Client, links: FileLink[], ds: string, tmp: string): Promise<Source> {
  const hit = links.find((l) => l.KIND === "cumulative" && l.FORMAT === "zip");
  if (!hit) throw new DataError(`${ds}: no cumulative text file on the dataset page`, "not_found");
  const dest = path.join(tmp, path.basename(new URL(hit.URL).pathname));
  await client.download(hit.URL, dest);
  return { ...(await textSource(dest, hit.URL)), what: `${hit.LABEL} (${hit.DESCRIPTION})` };
}

/** A tab-delimited IDB file (inside a zip or not) as a header and rows. */
async function textSource(file: string, url: string): Promise<Source> {
  let stream: NodeJS.ReadableStream;
  if (isZip(file)) {
    const ent = zipEntries(file).find((e) => /\.txt$/i.test(e.name));
    if (!ent) throw new DataError(`${url}: the zip holds no .txt file`, "api");
    stream = memberStream(file, ent, url);
  } else stream = fs.createReadStream(file);
  const lines = textLines(stream);
  const first = await lines.next();
  if (first.done) throw new DataError(`${url}: the file is empty`, "api");
  const header = first.value.split("\t").map((h) => h.trim());
  async function* rows() {
    for await (const l of lines) if (l) yield splitLine(l);
  }
  return { header, rows: rows(), url, what: url };
}

function isZip(file: string): boolean {
  const fd = fs.openSync(file, "r");
  try {
    const b = Buffer.alloc(4);
    fs.readSync(fd, b, 0, 4, 0);
    return b.readUInt32LE(0) === 0x04034b50;
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------- filters, rows and counts
type Plan = { filters: [number, Set<string>][]; cols: string[]; by: string[]; sums: string[]; basis: string;
  years: Set<number> | null; decode: Map<string, Map<string, string>> };

function plan(r: SpecRequest, d: Dataset, header: string[], cumulative: boolean, lab: ValueLabel[]): Plan {
  const p: any = r.params || {};
  const want: Record<string, string[]> = {};
  const add = (v: string | null, vals: string[]) => { if (v && vals.length) want[v] = [...(want[v] || []), ...vals]; };
  add("CIRCUIT", list(p.circuit));
  add(d.district, list(p.district));
  add(d.nos, list(p.nos));
  add(d.offense, list(p.offense));
  for (const [k, v] of Object.entries<any>(p.where || {})) add(k.toUpperCase(), list(v));
  const virt = cumulative ? ["FISCAL_YEAR"] : [];
  const known = [...header, ...virt];
  const cols = list(p.columns).map((c) => c.toUpperCase());
  const by = list(p.count_by).map((c) => c.toUpperCase());
  const sums = list(p.sum).map((c) => c.toUpperCase());
  const bad = [...Object.keys(want), ...cols, ...by, ...sums].filter((c) => !known.includes(c));
  if (bad.length) {
    throw new DataError(`request ${JSON.stringify(r.name)}: no variable ${[...new Set(bad)].join(", ")} in this file ` +
      `(variables: ${known.join(", ")}); see codebook`, "bad_request");
  }
  const filters = Object.entries(want).map(([k, v]) => [header.indexOf(k), new Set(v.map(canon))] as [number, Set<string>]);
  const decode = new Map<string, Map<string, string>>();
  if (p.decode === true || pyStr(p.decode).toLowerCase() === "true") {
    for (const l of lab) {
      if (!decode.has(l.VARIABLE)) decode.set(l.VARIABLE, new Map());
      decode.get(l.VARIABLE)!.set(canon(l.CODE), l.LABEL);
    }
  }
  const basis = pyStr(p.year_basis || "terminated");
  const ys = cumulative && basis !== "pending" && !blank(p.year) ? new Set(years(p.year)!) : null;
  return { filters, cols, by, sums, basis, years: ys, decode };
}

/** The fiscal year of a cumulative-file record by the basis asked (null: none, e.g. pending or no date). */
function recordYear(row: string[], header: string[], basis: string, d: Dataset): number | null {
  if (basis === "filed") return fiscalYear(row[header.indexOf(d.filed!)] ?? "");
  const t = Number(row[header.indexOf("TAPEYEAR")]);
  if (basis === "pending") return t === 2099 ? 2099 : null;
  return Number.isFinite(t) && t !== 2099 ? t : null;
}

const MISSING = new Set(["", "-8", "-9"]);

async function collect(r: SpecRequest, src: Source, d: Dataset, cumulative: boolean, lab: ValueLabel[], limit: number,
  notes: string[]): Promise<{ rows: Row[]; counts: Row[] | null; matched: number }> {
  const pl = plan(r, d, src.header, cumulative, lab);
  const ix = (c: string) => (c === "FISCAL_YEAR" ? -1 : src.header.indexOf(c));
  const colIx = pl.cols.map(ix), byIx = pl.by.map(ix), sumIx = pl.sums.map(ix);
  const groups = new Map<string, { key: string[]; n: number; sums: number[]; skipped: number[] }>();
  const rows: Row[] = [];
  let matched = 0;
  const label = (c: string, v: string) => pl.decode.get(c)?.get(canon(v)) ?? "";
  for await (const row of src.rows) {
    if (!pl.filters.every(([i, s]) => s.has(canon(row[i] ?? "")))) continue;
    let fy: number | null = null;
    if (cumulative) {
      fy = recordYear(row, src.header, pl.basis, d);
      if (fy === null || (pl.years && !pl.years.has(fy))) continue;
    }
    matched++;
    const val = (i: number) => (i < 0 ? String(fy ?? "") : (row[i] ?? "").trim());
    if (pl.cols.length && rows.length < limit) {
      const o: Row = {};
      pl.cols.forEach((c, k) => {
        o[c] = val(colIx[k]);
        if (pl.decode.has(c)) o[`${c}_LABEL`] = label(c, o[c] as string);
      });
      rows.push(o);
    }
    if (pl.by.length || r.params?.count_by !== undefined || pl.sums.length) {
      const key = byIx.map(val);
      const k = key.join("\u0001");
      let g = groups.get(k);
      if (!g) groups.set(k, (g = { key, n: 0, sums: pl.sums.map(() => 0), skipped: pl.sums.map(() => 0) }));
      g.n++;
      sumIx.forEach((i, j) => {
        const v = val(i);
        if (MISSING.has(v) || !Number.isFinite(Number(v))) g!.skipped[j]++;
        else g!.sums[j] += Number(v);
      });
    }
  }
  if (pl.cols.length && matched > rows.length) notes.push(`${r.name}: ${matched} records matched; the first ${rows.length} are returned (max_rows)`);
  let counts: Row[] | null = null;
  if (groups.size || r.params?.count_by !== undefined || pl.sums.length) {
    counts = [...groups.values()].sort((a, b) => cmpKeys(a.key, b.key)).map((g) => {
      const o: Row = {};
      pl.by.forEach((c, k) => {
        o[c] = g.key[k];
        if (pl.decode.has(c)) o[`${c}_LABEL`] = label(c, g.key[k]);
      });
      o.COUNT = g.n;
      pl.sums.forEach((c, j) => (o[`SUM_${c}`] = Number.isInteger(g.sums[j]) ? g.sums[j] : Math.round(g.sums[j] * 100) / 100));
      return o;
    });
    const skipped = pl.sums.map((c, j) => [c, [...groups.values()].reduce((a, g) => a + g.skipped[j], 0)] as const).filter(([, n]) => n);
    if (skipped.length) notes.push(`${r.name}: sums skip missing codes (-8, -9, blank): ${skipped.map(([c, n]) => `${c} ${n}`).join(", ")}`);
  }
  const undecoded = [...pl.cols, ...pl.by].filter((c) => pl.decode.size && !pl.decode.has(c) && c !== "FISCAL_YEAR");
  if (undecoded.length) notes.push(`${r.name}: no value labels for ${[...new Set(undecoded)].join(", ")} (see the codebook PDF)`);
  return { rows, counts, matched };
}

function cmpKeys(a: string[], b: string[]): number {
  for (let i = 0; i < a.length; i++) {
    const [x, y] = [a[i], b[i]];
    if (x === y) continue;
    if (WHOLE.test(x) && WHOLE.test(y)) return Number(x) - Number(y);
    return x < y ? -1 : 1;
  }
  return 0;
}

// ---------------------------------------------------------------------- fetch
function codebookRows(name: string, p: any): Row[] {
  const b = book().datasets[name];
  const want = new Set(list(p.variables).map((v) => v.toUpperCase()));
  const vars = (b.variables as Variable[]).filter((v) => !want.size || want.has(v.name));
  return vars.map((v) => ({ DATASET: name, VARIABLE: v.name, TITLE: v.title, DESCRIPTION: v.description, FORMAT: v.format, CODEBOOK: b.codebook }));
}

function wantsLabels(p: any): boolean {
  return !(p.labels === false || pyStr(p.labels).toLowerCase() === "false");
}

async function runCases(client: Client, r: SpecRequest, tmp: string, notes: string[]): Promise<[Row[], Row[] | null]> {
  const p: any = r.params || {};
  const name = pyStr(p.dataset).trim();
  const d = conf().datasets[name];
  const cumulative = p.file === "cumulative";
  const [links] = await datasetPage(client, name);
  const decode = p.decode === true || pyStr(p.decode).toLowerCase() === "true";
  const lab = decode ? await labels(client, name) : [];
  const src = cumulative ? await openCumulative(client, links, name, tmp) : await openYear(client, links, name, years(p.year)![0], tmp);
  const limit = Number(r.max_rows || 200000);
  const { rows, counts, matched } = await collect(r, src, d, cumulative, lab, limit, notes);
  notes.push(`${r.name}: ${name}, ${src.what}: ${matched} records matched` +
    (cumulative ? `; FISCAL_YEAR by ${pyStr(p.year_basis || "terminated")}` : `; the file holds ${d.year_file}`));
  return [rows, counts];
}

async function fetch(spec: Spec, pack: Pack, _route: string): Promise<[Tables, string[]]> {
  const client = gr.clientFor(pack);
  const tables: Tables = {};
  const notes: string[] = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "data-analyst-fjc-idb-")); // outside the package; removed below
  try {
    for (const r of spec.requests) {
      const [, , probs] = gr.resolve(pack, r);
      if (probs.length) throw new DataError(probs.join("; "), "bad_request");
      const p: any = r.params || {};
      const name = pyStr(p.dataset).trim();
      if (r.endpoint === "datasets") {
        const [links, url] = await datasetPage(client, name);
        notes.push(`${r.name}: ${links.length} files on ${url}`);
        tables[r.name] = links;
      } else if (r.endpoint === "codebook") {
        tables[r.name] = codebookRows(name, p);
        const want = new Set(list(p.variables).map((v) => v.toUpperCase()));
        if (wantsLabels(p)) {
          tables[`${r.name}__values`] = (await labels(client, name)).filter((l) => !want.size || want.has(l.VARIABLE));
        }
        notes.push(`${r.name}: variables from ${book().datasets[name].codebook} (read ${book().checked ?? ""}); ` +
          `values from ${BASE}${conf().datasets[name].interactive}`);
      } else {
        const [rows, counts] = await runCases(client, r, tmp, notes);
        if (rows.length || !blank(p.columns)) {
          tables[r.name] = rows;
          if (counts) tables[`${r.name}__counts`] = counts;
        } else tables[r.name] = counts ?? [];
        fs.rmSync(tmp, { recursive: true, force: true }); // one request's files at a time
        fs.mkdirSync(tmp, { recursive: true });
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return [tables, notes];
}

// ---------------------------------------------------------------------- manual route
function manualItems(spec: Spec, _pack: Pack): any[] {
  const items: any[] = [];
  for (const r of spec.requests || []) {
    const p: any = r.params || {};
    const name = pyStr(p.dataset).trim();
    const d = conf().datasets[name];
    if (!d) continue;
    const what = r.endpoint !== "cases" ? "the page itself, saved as HTML"
      : p.file === "cumulative" ? "the cumulative text file (.zip, under Tab-delimited text file), unchanged"
        : `the SAS file for year ${pyStr(p.year)} (.sas7bdat or its .zip, under SAS datasets), unchanged`;
    items.push({ name: `${r.name}#1`, request: r.name, url: BASE + d.page, filename: `${r.name}.${r.endpoint === "cases" ? "zip" : "html"}`,
      needs_key: false, method: "GET", body: null, note: `open the ${name} dataset page and download ${what}` });
  }
  return items;
}

/** An uploaded IDB file (.sas7bdat, a zip holding one, or the tab-delimited text, zipped or not), read like cases. */
async function parseUpload(_pack: Pack, r: SpecRequest, files: string[]): Promise<Row[]> {
  const p: any = r.params || {};
  const f = files[0];
  if (!f) throw new DataError(`no file uploaded for request ${JSON.stringify(r.name)}`, "bad_request");
  const name = pyStr(p.dataset).trim();
  if (r.endpoint === "datasets") return parseDatasetPage(fs.readFileSync(f, "utf8"), name);
  if (r.endpoint === "codebook") return codebookRows(name, p);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "data-analyst-fjc-idb-"));
  try {
    let src: Source;
    const zipped = isZip(f);
    const sas = zipped ? zipEntries(f).find((e) => /\.sas7bdat$/i.test(e.name)) : undefined;
    if (sas) {
      const file = path.join(tmp, path.basename(sas.name));
      await extractMember(f, sas, file, path.basename(f));
      src = { header: sasInfo(file).columns.map((c) => c.name), rows: sasRows(file), url: path.basename(f), what: path.basename(f) };
    } else if (!zipped && /\.sas7bdat$/i.test(f)) {
      src = { header: sasInfo(f).columns.map((c) => c.name), rows: sasRows(f), url: path.basename(f), what: path.basename(f) };
    } else src = await textSource(f, path.basename(f));
    const cumulative = p.file === "cumulative";
    const { rows, counts } = await collect(r, src, conf().datasets[name], cumulative, [], Number(r.max_rows || 200000), []);
    return rows.length || !blank(p.columns) ? rows : counts ?? [];
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const adapter: Adapter = { checkSpec, fetch, manualItems, parseUpload };
export default adapter;
