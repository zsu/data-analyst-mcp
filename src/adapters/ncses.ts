/**
 * ncses: the data tables of NSF's National Center for Science and Engineering Statistics surveys (HERD, SED, GSS,
 * BERD, National Patterns, Federal Funds, ...), as published on ncses.nsf.gov (checked 2026-12-06; no key, plain GET).
 *   table_list  a survey's year page (ncses.nsf.gov/<path>/<year>; no year: the latest, the page NCSES redirects to)
 *               lists its tables: each has an id (nsf27308-tab001: publication nsf27308, table 1), a number, a title,
 *               the section and group it is listed under, and its Excel file.
 *   table       one table's Excel file (/pubs/<pub>/assets/data-tables/tables/<id>.xlsx; technical tables -taba- under
 *               technical-tables/) read by _ncses_read.ts into tidy rows, one per cell; its title, units and notes
 *               go to <name>__notes.
 * Tables the pages link only in NCSES's Table Builder (supplemental tables) are not Excel files and are not read.
 */
import path from "node:path";
import { PACKS_DIR } from "../core/env.js";
import * as gr from "../core/generic-rest.js";
import { type Client, DataError } from "../core/http.js";
import type { Adapter, Pack, Row, Spec, SpecRequest, Tables } from "../core/packs.js";
import { readJson } from "../core/policy.js";
import { pyStr } from "../core/py.js";
import { withColumns } from "../core/tabular.js";
import { readNcsesWorkbook, type NcsesTable } from "./_ncses_read.js";
import { squash, unescapeHtml, urljoin } from "./_omb_util.js";
import fs from "node:fs";

const BASE = "https://ncses.nsf.gov";
type Survey = { id: string; path: string; title: string; aliases: string[] };

let SURVEYS: Survey[] | null = null;
export function surveys(): Survey[] {
  SURVEYS ??= (readJson(path.join(PACKS_DIR, "ncses"), "surveys.json") as any).surveys as Survey[];
  return SURVEYS!;
}

const blank = (v: unknown) => v === null || v === undefined || String(v).trim() === "" || (Array.isArray(v) && !v.length);
const list = (v: unknown): string[] => (blank(v) ? [] : (Array.isArray(v) ? v : [v]).map((x) => pyStr(x).trim()).filter(Boolean));
const norm = (s: string) => s.toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();

/** The survey a `survey` value names: an id (herd), its path's last part (earned-doctorates), the title or an alias. */
export function findSurvey(v: unknown): Survey | null {
  const s = norm(pyStr(v ?? ""));
  if (!s) return null;
  return surveys().find((x) => x.id === s || x.path.split("/").pop() === s || norm(x.title) === s ||
    x.aliases.some((a) => norm(a) === s) || norm(x.title).includes(`(${s})`)) ?? null;
}

/** A table id as NCSES names its files: <publication>-tab<number>, e.g. nsf27308-tab001, nsf26326-tab002-001. */
export const TABLE_ID = /^([a-z]+\d+)-(tab[a-z0-9-]+)$/i;
const YEAR = /^\d{4}(?:-\d{4})?$/;

function pageUrl(sv: Survey, year: unknown): string {
  return `${BASE}/${sv.path}` + (blank(year) ? "" : `/${pyStr(year).trim()}`);
}

/** The Excel file of a table id, where NCSES puts it (data tables; technical tables -taba-). */
export function tableUrl(id: string): string {
  const [, pub] = TABLE_ID.exec(id) || [];
  const dir = /-taba-/i.test(id) ? "technical-tables" : "data-tables";
  return `${BASE}/pubs/${pub.toLowerCase()}/assets/${dir}/tables/${id.toLowerCase()}.xlsx`;
}

// ---------------------------------------------------------------------- the year page's table list
export type Listed = { table: string; number: string; title: string; section: string; group: string; xlsx: string };

const strip = (s: string) => squash(unescapeHtml(s.replace(/<[^>]+>/g, " ")));

/** The survey year a page shows in its title ("... (HERD) Survey 2025 | NCSES | NSF"), or "". */
export function pageYear(html: string): string {
  const t = strip(/<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] || "");
  return /\s(\d{4}(?:[–-]\d{4})?)\s*\|\s*NCSES\b/.exec(t)?.[1]?.replace("–", "-") ?? "";
}

/** The years a survey's page links to (its year menu). */
export function pageYears(html: string, sv: Survey): string[] {
  const re = new RegExp(`href="(?:https://ncses\\.nsf\\.gov)?/${sv.path}/(\\d{4}(?:-\\d{4})?)/?"`, "g");
  return [...new Set([...html.matchAll(re)].map((m) => m[1]))].sort();
}

/**
 * The tables a year page lists, in page order: each `table-title` link (data-table-modal-slug = the table id) under
 * the section (h3) and group (h4) it follows, with its "Table N" label and its .xlsx link. A table listed again under
 * Key Data Tables keeps its own section.
 */
export function parseListing(html: string, page: string): Listed[] {
  const out = new Map<string, Listed>();
  const xlsx = new Map<string, string>();
  for (const m of html.matchAll(/href="([^"]+\.xlsx)"/gi)) {
    const href = unescapeHtml(m[1]);
    xlsx.set(href.split("/").pop()!.replace(/\.xlsx$/i, "").toLowerCase(), urljoin(page, href));
  }
  let section = "", group = "";
  const re = /<h3\b[^>]*>([\s\S]*?)<\/h3>|<h4\b[^>]*>([\s\S]*?)<\/h4>|<a\b([^>]*\bdata-table-modal-slug="([^"]+)"[^>]*)>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(re)) {
    if (m[1] !== undefined) {
      section = strip(m[1]);
      group = "";
    } else if (m[2] !== undefined) group = strip(m[2]);
    else {
      const id = m[4].toLowerCase();
      const label = strip(m[5]);
      const cur = out.get(id);
      if (/\bclass="table-title"/.test(m[3])) {
        if (!cur) out.set(id, { table: id, number: "", title: label, section, group, xlsx: xlsx.get(id) ?? "" });
        else if (/^key data tables$/i.test(cur.section) && !/^key data tables$/i.test(section)) Object.assign(cur, { section, group });
      } else if (/\bclass="table-link"/.test(m[3]) && cur && !cur.number && /^Table\s+\S+$/i.test(label)) cur.number = label;
    }
  }
  return [...out.values()];
}

/** Rows of table_list. */
function listRows(html: string, page: string, sv: Survey, asked: string): Row[] {
  const year = pageYear(html) || asked;
  const rows = parseListing(html, page).filter((t) => t.xlsx).map((t) => ({ SURVEY: sv.id, YEAR: year, TABLE: t.table,
    NUMBER: t.number, TITLE: t.title, SECTION: t.section, GROUP: t.group, XLSX: t.xlsx }));
  return withColumns(rows, ["SURVEY", "YEAR", "TABLE", "NUMBER", "TITLE", "SECTION", "GROUP", "XLSX"]);
}

async function getPage(client: Client, sv: Survey, year: unknown): Promise<[string, string]> {
  const url = pageUrl(sv, year);
  try {
    return [(await client.get(url)).text(), url];
  } catch (e) {
    if (!(e instanceof DataError) || e.kind !== "not_found" || blank(year)) throw e;
    const latest = (await client.get(pageUrl(sv, null))).text();
    const ys = pageYears(latest, sv);
    throw new DataError(`${sv.title}: no page for ${pyStr(year)} (HTTP 404). Years on ncses.nsf.gov: ` +
      `${ys.join(", ") || "none listed"}${pageYear(latest) ? `; latest ${pageYear(latest)}` : ""}`, "not_found");
  }
}

// ---------------------------------------------------------------------- spec checks
function checkSpec(spec: Spec, _pack: Pack): string[] {
  const probs: string[] = [];
  for (const r of spec.requests || []) {
    const p: any = r.params || {};
    const name = JSON.stringify(r.name ?? null);
    const sv = blank(p.survey) ? null : findSurvey(p.survey);
    if (!blank(p.survey) && !sv) {
      probs.push(`request ${name}: unknown survey ${JSON.stringify(p.survey)} (known: ${surveys().map((s) => s.id).join(", ")})`);
    }
    if (!blank(p.year) && !YEAR.test(pyStr(p.year).trim())) {
      probs.push(`request ${name}: year is the survey year as its page shows it, e.g. 2025 (National Patterns: 2023-2024)`);
    }
    if (r.endpoint === "table_list" && blank(p.survey)) {
      probs.push(`request ${name}: table_list needs survey (${surveys().map((s) => s.id).join(", ")})`);
    }
    if (r.endpoint === "table" && !blank(p.table) && !TABLE_ID.test(pyStr(p.table).trim()) && blank(p.survey)) {
      probs.push(`request ${name}: table ${JSON.stringify(p.table)} is not a table id (e.g. nsf27308-tab001, from table_list); ` +
        "a table number such as 'Table 1' needs survey (and year)");
    }
    if (r.endpoint === "table" && !blank(p.header_lines) && !list(p.header_lines).every((x) => /^\d+(-\d+)?$/.test(x))) {
      probs.push(`request ${name}: header_lines are 1-based line numbers, e.g. [4, 5] or "4-6"`);
    }
  }
  return probs;
}

// ---------------------------------------------------------------------- tidy rows
const COLS = ["TABLE", "ROW", "LEVEL", "PARENT", "ROW_LABEL", "ROW_FLAG", "COLUMN", "VALUE", "FLAG", "UNITS"];

/** A label filter: an item equal to a label (case and spacing aside) matches it; any other item matches labels containing it. */
function matcher(items: string[], labels: string[]): ((s: string) => boolean) | null {
  if (!items.length) return null;
  const all = new Set(labels.map(norm));
  const exact = items.map(norm).filter((i) => all.has(i));
  const loose = items.map(norm).filter((i) => !all.has(i));
  return (s) => exact.includes(norm(s)) || loose.some((i) => norm(s).includes(i));
}

/** One row per published cell: the row's place (line, level, the labels above it), its label, the column, the value. */
export function tidyRows(t: NcsesTable, id: string, p: any): Row[] {
  const rowHit = matcher(list(p.rows), t.rows.flatMap((r) => [r.label, ...r.parents]));
  const colHit = matcher(list(p.columns), t.columns);
  const out: Row[] = [];
  t.rows.forEach((r, k) => {
    if (rowHit && !rowHit(r.label) && !r.parents.some(rowHit)) return;
    const base = { TABLE: id, ROW: r.line, LEVEL: r.level, PARENT: r.parents.join(" > "), ROW_LABEL: r.label, ROW_FLAG: r.flag };
    const leaf = !t.rows[k + 1] || t.rows[k + 1].level <= r.level;
    // a label with no values and nothing under it (a name in a list table) still is a row
    if (!r.cells.length && leaf && !colHit) out.push({ ...base, COLUMN: "", VALUE: "", FLAG: "", UNITS: t.units });
    for (const c of r.cells) {
      if (colHit && !colHit(c.column)) continue;
      out.push({ ...base, COLUMN: c.column, VALUE: c.value, FLAG: c.flag, UNITS: t.units });
    }
  });
  return withColumns(out, COLS);
}

/** The table's published text: number, title, units, stub header, then its notes in order. */
export function noteRows(t: NcsesTable, id: string): Row[] {
  const rows: Row[] = [
    { TABLE: id, KIND: "number", MARK: "", TEXT: t.number }, { TABLE: id, KIND: "title", MARK: "", TEXT: t.title },
    { TABLE: id, KIND: "units", MARK: "", TEXT: t.units }, { TABLE: id, KIND: "stub", MARK: "", TEXT: t.stub },
    ...t.notes.map((n) => ({ TABLE: id, KIND: n.kind, MARK: n.mark, TEXT: n.text }))];
  return withColumns(rows, ["TABLE", "KIND", "MARK", "TEXT"]);
}

function headerLines(v: unknown): number[] | undefined {
  const out: number[] = [];
  for (const x of list(v)) {
    const [a, b] = x.split("-").map(Number);
    for (let i = a; i <= (b ?? a); i++) out.push(i);
  }
  return out.length ? out : undefined;
}

function describe(t: NcsesTable, id: string, url: string, rows: number): string {
  const flags = t.notes.filter((n) => n.kind === "legend").map((n) => n.text).join(" ");
  return `${id} (${url}): "${t.number}. ${t.title}"; units: ${t.units || "see the title"}; rows are "${t.stub}" ` +
    `(PARENT holds the labels each row is indented under); ${rows} cells; header lines ${t.headerLines.join(",")}` +
    (flags ? `; ${flags}` : "") + (t.notes.some((n) => n.kind === "footnote") ? "; footnote marks are in ROW_FLAG and FLAG, their text in __notes" : "");
}

// ---------------------------------------------------------------------- fetch
async function resolveTable(client: Client, r: SpecRequest): Promise<{ id: string; url: string }> {
  const p: any = r.params || {};
  const want = pyStr(p.table).trim();
  if (TABLE_ID.test(want)) {
    if (blank(p.survey)) return { id: want.toLowerCase(), url: tableUrl(want) };
  }
  const sv = findSurvey(p.survey)!;
  const [html, page] = await getPage(client, sv, p.year);
  const listed = parseListing(html, page).filter((t) => t.xlsx);
  const n = norm(want).replace(/^table\s+/, "");
  const hit = listed.find((t) => t.table === want.toLowerCase()) ?? listed.find((t) => norm(t.number).replace(/^table\s+/, "") === n);
  if (!hit) {
    throw new DataError(`${sv.title} ${pageYear(html) || pyStr(p.year)}: no table ${JSON.stringify(want)} on ${page} ` +
      `(tables: ${listed.slice(0, 12).map((t) => `${t.number || t.table}`).join(", ")}${listed.length > 12 ? " ..." : ""}); see table_list`, "not_found");
  }
  return { id: hit.table, url: hit.xlsx };
}

function readTable(r: SpecRequest, body: Uint8Array, id: string, url: string, notes: string[]): [Row[], Row[]] {
  const p: any = r.params || {};
  const t = readNcsesWorkbook(body, { sheet: p.sheet, header_lines: headerLines(p.header_lines) });
  const rows = tidyRows(t, id, p);
  notes.push(`${r.name}: ${describe(t, id, url, rows.length)}`);
  if (!rows.length && (list(p.rows).length || list(p.columns).length)) {
    notes.push(`${r.name}: the rows/columns filters matched nothing; run without them to see the labels`);
  }
  return [rows, noteRows(t, id)];
}

async function fetch(spec: Spec, pack: Pack, _route: string): Promise<[Tables, string[]]> {
  const client = gr.clientFor(pack);
  const tables: Tables = {};
  const notes: string[] = [];
  for (const r of spec.requests) {
    const p: any = r.params || {};
    if (r.endpoint === "table_list") {
      const sv = findSurvey(p.survey)!;
      const [html, page] = await getPage(client, sv, p.year);
      const rows = listRows(html, page, sv, pyStr(p.year));
      if (!rows.length) throw new DataError(`${page}: no Excel tables found on the page (the page layout changed?)`, "api");
      notes.push(`${r.name}: ${rows.length} tables of ${sv.title} ${rows[0].YEAR} from ${page}`);
      tables[r.name] = rows;
      continue;
    }
    const { id, url } = await resolveTable(client, r);
    let body: Buffer;
    try {
      body = (await client.get(url)).body;
    } catch (e) {
      if (e instanceof DataError && e.kind === "not_found") {
        throw new DataError(`${id}: no Excel file at ${url} (HTTP 404); list the survey's tables with table_list and give ` +
          "survey and year with the table", "not_found");
      }
      throw e;
    }
    const [rows, nrows] = readTable(r, body, id, url, notes);
    const limit = Number(r.max_rows || 200000);
    if (rows.length > limit) {
      notes.push(`${r.name}: stopped at ${limit} rows (max_rows); filter with rows or columns`);
      rows.length = limit;
    }
    tables[r.name] = rows;
    tables[`${r.name}__notes`] = nrows;
  }
  return [tables, notes];
}

// ---------------------------------------------------------------------- manual route
function manualItems(spec: Spec, _pack: Pack): any[] {
  const items: any[] = [];
  for (const r of spec.requests || []) {
    const p: any = r.params || {};
    const sv = findSurvey(p.survey);
    const want = pyStr(p.table).trim();
    if (r.endpoint === "table" && TABLE_ID.test(want)) {
      items.push({ name: `${r.name}#1`, request: r.name, url: tableUrl(want), filename: `${want.toLowerCase()}.xlsx`,
        needs_key: false, method: "GET", body: null, note: `the table's Excel file (${want}), uploaded unchanged` });
    } else if (sv) {
      items.push({ name: `${r.name}#1`, request: r.name, url: pageUrl(sv, p.year), filename: `${r.name}.html`,
        needs_key: false, method: "GET", body: null,
        note: r.endpoint === "table" ? `open the page, find ${want} under Data Tables and download its Excel file; upload it ` +
          `named ${r.name}.xlsx` : "the survey's year page, saved as HTML (it lists the tables)" });
    }
  }
  return items;
}

async function parseUpload(_pack: Pack, r: SpecRequest, files: string[]): Promise<Row[]> {
  const p: any = r.params || {};
  const f = files[0];
  if (!f) throw new DataError(`no file uploaded for request ${JSON.stringify(r.name)}`, "bad_request");
  if (r.endpoint === "table_list") {
    const sv = findSurvey(p.survey)!;
    return listRows(fs.readFileSync(f, "utf8"), pageUrl(sv, p.year), sv, pyStr(p.year));
  }
  const want = pyStr(p.table).trim();
  const id = TABLE_ID.test(want) ? want.toLowerCase() : path.basename(f).replace(/\.xlsx$/i, "");
  return readTable(r, new Uint8Array(fs.readFileSync(f)), id, path.basename(f), [])[0];
}

const adapter: Adapter = { checkSpec, fetch, manualItems, parseUpload };
export default adapter;
