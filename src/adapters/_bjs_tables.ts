/**
 * BJS report tables (Prisoners, Jail Inmates, Probation and Parole, Capital Punishment, Correctional Populations,
 * Criminal Victimization) as tidy rows. Every table of a BJS package, CSV or .xlsx, has the same layout (checked
 * on cpus22st-cpus23st, p22st_rev-p23st, ji22st-ji24st, ppus22-ppus24, cp21st-cp23st on 2026-12-06):
 *
 *   lines 1-8   banner: "Bureau of Justice Statistics", "Filename: ...", the title, "Report title: ... NCJ n",
 *               "Data source: ...", "Author(s): ...", "Refer questions to: ...", "Date of version: ..."
 *   then        (a blank line in the CSVs) the title again, the header lines (a year or group over its columns, the
 *               column names, and a stub name such as "Year" or "Jurisdiction" in the first column)
 *   then        the rows: a label in the first column, or in the second for a sub-row ("Alabama" under "State");
 *               a label line without values names a section ("Sex", "Change, 2022-2023"); a footnote-mark or unit
 *               column ("†", "%") follows the value it marks
 *   then        the notes: "Note: ...", "*Comparison year", "†Difference ... significant ...", "a/...", "Source: ..."
 *
 * The header lines end before the first line with a value: a cell that is a number and not a year over its
 * columns (a header line of years such as ",,2022,,,,2023" is a header). Values are kept as published (text,
 * thousands separators); the footnote letters of a row label are split off into label_marks.
 */
import { parse } from "csv-parse/sync";
import { DataError } from "../core/http.js";
import type { Row } from "../core/packs.js";
import { columnsOf, decodeText, fnmatch, publishedTable, withColumns, xlsxSheets } from "../core/tabular.js";

export type Grid = string[][];
export type BjsTable = { rows: Row[]; notes: Row[]; title: string; report: string; headerLines: number[]; member: string;
  /** value columns that hold words (a side-by-side panel): the reader cannot tell what they are */
  texty: string[] };

const BANNER: [RegExp, string][] = [
  [/^Filename:\s*/i, "filename"], [/^Report title:\s*/i, "report"], [/^Data sources?:\s*/i, "data_source"],
  [/^Authors?:\s*/i, "authors"], [/^Refer questions to:\s*/i, ""], [/^Date of version:\s*/i, "version_date"],
  [/^Date (of revision|revised|updated):\s*/i, "revision_date"],
];
const TITLE = /^(Appendix table|Table|Figure)\s+[0-9A-Z]+[.:]/i;
const NOTE_START = /^(Notes?|Sources?)\s*:|^(\*|†|‡|~|\^|!|#|:|--|\.\.\.|\/[A-Z]|[a-z]{1,2}\/)/;
// a value cell: a count, rate or percent as published ("1,254,224", "-2.6", "0.9", "(12.3)")
const NUMBER = /^\(?[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?\)?%?$/;
const YEAR = /^(19|20)\d\d$/;
const YEARS = /^(19|20)\d\d([–-]((19|20)\d\d|\d\d))?\*?$/;
// a footnote mark or unit beside a value, and a cell of words where a value would be
const SYMBOL = /^(([†‡*~^!#%:]{1,3}|--|\.\.\.|\/|days|mos\.?|yrs\.?|months|years)\s*)+$/i;
const TEXT = /[A-Za-z]{3,}/;
const MARKS = /((\/[a-z]{1,2}(,\s*[a-z]{1,2})*)|\*+|[†‡]+)+$/;

const blank = (v: unknown) => v === null || v === undefined || String(v).trim() === "";
const words = (v: unknown) => (blank(v) ? "" : String(v).split(/\s+/).filter(Boolean).join(" "));
const isNum = (v: string) => /\d/.test(v) && NUMBER.test(v.trim());

/** A float stored in an .xlsx as 17.899999999999999 is written in its shortest exact form (17.9), as displayed. */
function shortest(v: string): string {
  if (!/^-?\d+\.\d{12,}$/.test(v)) return v;
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : v;
}

/** The grid of a CSV member (UTF-8 or Windows-1252) or of the first sheet of an .xlsx member. */
export function memberGrid(name: string, data: Uint8Array): Grid {
  if (name.toLowerCase().endsWith(".xlsx")) {
    const sheets = xlsxSheets(data);
    const first = Object.values(sheets)[0] || [];
    return first.map((r) => r.map((v) => shortest(words(v))));
  }
  const text = decodeText(data);
  return (parse(text.replace(/^﻿/, ""), { relax_column_count: true, relax_quotes: true, skip_empty_lines: false }) as string[][])
    .map((r) => r.map((v) => v.trim()));
}

/** The table members of a package (CSV or .xlsx, no readme), by file name. */
export function tableMembers(z: Record<string, Uint8Array>): string[] {
  return Object.keys(z).filter((n) => /\.(csv|xlsx)$/i.test(n) && !n.endsWith("/")).sort();
}

const base = (n: string) => n.slice(n.lastIndexOf("/") + 1);

/**
 * The member a request names: "t01" / "1" (table 1), "at02" (appendix table 2), "f01" (figure 1), a file name, or a
 * glob. Exactly one member must match.
 */
export function pickMember(members: string[], table: unknown): string {
  const t = words(table).toLowerCase();
  if (!t) throw new DataError("table is required (e.g. t01, at02, f01, or \"list\")", "bad_request");
  const m = /^(at|t|f)?0*(\d{1,3})$/.exec(t);
  const want = m ? new RegExp(`(^|[^a])${m[1] || "t"}0*${m[2]}\\.(csv|xlsx)$`, "i") : null;
  const hits = members.filter((n) => (want ? want.test(base(n)) : fnmatch(base(n).toLowerCase(), t) || base(n).toLowerCase() === t));
  if (hits.length === 1) return hits[0];
  const list = members.map(base).join(", ");
  if (!hits.length) throw new DataError(`no table ${JSON.stringify(table)} in the package (files: ${list})`, "not_found");
  throw new DataError(`table ${JSON.stringify(table)} matches ${hits.map(base).join(", ")}: name one file`, "bad_request");
}

/**
 * A line of a header of years over their columns (",,2022,,,,2023", "1976–1980,...,2021"): every number in it is a
 * year, and it names two or more years or year ranges.
 */
function yearHeader(r: string[]): boolean {
  const cells = r.slice(1).filter((v) => !blank(v));
  const nums = cells.filter(isNum);
  return nums.every((v) => YEAR.test(v.trim())) && cells.filter((v) => YEARS.test(v.trim())).length >= 2;
}

/**
 * A line of values: a number that is not a year over its columns, or only symbols beside a label (":" not
 * calculated, "~" not applicable), never a header.
 */
function hasValue(r: string[]): boolean {
  if (yearHeader(r)) return false;
  const cells = r.slice(1).filter((v) => !blank(v));
  if (cells.some(isNum)) return true;
  // a label indented into the second column comes first
  const rest = blank(r[0]) && cells.length && !SYMBOL.test(cells[0]) ? cells.slice(1) : cells;
  return rest.length > 0 && rest.length < cells.length + (blank(r[0]) ? 0 : 1) && rest.every((v) => SYMBOL.test(v));
}
const onlyFirst = (r: string[]) => !blank(r[0]) && r.slice(1).every(blank);
const isNote = (r: string[]) => onlyFirst(r) && NOTE_START.test(words(r[0]));

/** [banner fields, the 0-based line after the banner and the repeated title]. */
function banner(g: Grid): [Record<string, string>, number] {
  const out: Record<string, string> = { title: "" };
  let i = 0;
  for (; i < Math.min(g.length, 14); i++) {
    if (g[i].every(blank)) continue;
    if (!onlyFirst(g[i])) break;
    const c = words(g[i][0]);
    const hit = BANNER.find(([rx]) => rx.test(c));
    if (hit) {
      if (hit[1]) out[hit[1]] = c.replace(hit[0], "");
    } else if (TITLE.test(c)) {
      if (out.title && c === out.title) {             // the title again: the table starts after it
        i++;
        break;
      }
      out.title ||= c;
    } else if (!/^Bureau of Justice Statistics$/i.test(c)) break;
  }
  while (i < g.length && g[i].every(blank)) i++;
  return [out, i];
}

/** The 0-based line where the notes start (the first line after `from` that holds only a note), else the end. */
function notesStart(g: Grid, from: number): number {
  for (let i = from; i < g.length; i++) if (isNote(g[i])) return i;
  return g.length;
}

/**
 * The 1-based header lines of the table's first block: the lines after the banner up to the first line with a value.
 * A table without values (capital offenses by state, all text) has its first line as header, as has one whose
 * header line holds a number where a name belongs.
 */
export function findHeader(g: Grid): number[] {
  const [, start] = banner(g);
  const end = notesStart(g, start);
  const lines: number[] = [];
  let i = start;
  for (; i < end && !hasValue(g[i]); i++) if (!g[i].every(blank)) lines.push(i + 1);
  if (lines.length && (i < end || lines.length <= 4)) return lines;
  if (start < end) return [start + 1];
  throw new DataError("could not find the table's header lines: give header_lines", "bad_request");
}

/** Leading columns that hold row labels: never named by a header line, never holding a number, some label in them. */
function stubWidth(g: Grid, header: number[], body: number[]): number {
  let n = 1;
  while (n < 4 && header.every((ln) => blank(g[ln - 1][n])) && body.some((i) => !blank(g[i][n])) &&
    body.every((i) => blank(g[i][n]) || (!isNum(g[i][n]) && !SYMBOL.test(g[i][n])))) n++;
  return n;
}

function splitMarks(label: string): [string, string] {
  const m = MARKS.exec(label);
  if (!m || m.index === 0) return [label, ""];
  const marks = m[0].replace(/^\//, "").replace(/\//g, ",").replace(/\s+/g, "");
  return [label.slice(0, m.index).trim(), marks];
}

function noteRow(text: string): Row {
  let m: RegExpExecArray | null;
  if ((m = /^(Notes?)\s*:\s*/i.exec(text))) return { kind: "note", marker: "", text: text.slice(m[0].length) };
  if ((m = /^(Sources?)\s*:\s*/i.exec(text))) return { kind: "source", marker: "", text: text.slice(m[0].length) };
  if ((m = /^([a-z]{1,2})\//.exec(text))) return { kind: "footnote", marker: m[1], text: text.slice(m[0].length) };
  if ((m = /^(\*+|†|‡|~|\^|!|#|--|\.\.\.|:|\/)\s*/.exec(text))) {
    const rest = text.slice(m[0].length);
    const kind = /^Comparison/i.test(rest) ? "comparison" : /significan/i.test(rest) ? "significance" : "symbol";
    return { kind, marker: m[1], text: rest };
  }
  return { kind: "note", marker: "", text };
}

/**
 * The header blocks of the body: [header lines (1-based), first and end 0-based line of its rows]. A table can
 * stack panels (correctional population by race: total, then community supervision, then incarcerated), each with
 * its own header lines with the stub name again ("Year"); a run of lines without values that holds it starts the
 * next panel. Any other line without values is a section label or a row of words.
 */
function blocks(g: Grid, header: number[], end: number, stubs: number): [number[], number, number][] {
  const from = header[header.length - 1];
  const stubOf = (r: string[]) => r.slice(0, stubs).map(words).filter(Boolean).join(" ");
  const again = stubOf(g[from - 1]);
  const out: [number[], number, number][] = [];
  let cur: number[] = header, start = from;
  for (let i = from; again && i < end; i++) {
    if (hasValue(g[i]) || g[i].every(blank)) continue;
    const run: number[] = [];
    let j = i;
    for (; j < end && !hasValue(g[j]); j++) if (!g[j].every(blank)) run.push(j);
    if (run.some((k) => stubOf(g[k]) === again && g[k].slice(stubs).some((v) => !blank(v)))) {
      // the panel's own header: from the first line with words in a value column
      const first = run.findIndex((k) => g[k].slice(stubs).some((v) => !blank(v)));
      out.push([cur, start, run[first]]);
      cur = run.slice(first).map((k) => k + 1);
      start = j;
    }
    i = j - 1;
  }
  out.push([cur, start, end]);
  return out.filter(([h, a, b]) => h.length && b > a);
}

type Block = { rows: Row[]; cols: string[]; texty: string[] };

/** The rows of one block, named by its header lines (see tidyTable). */
function blockRows(g: Grid, header: number[], to: number, stubs: number, state: { section: string }): Block {
  // a middle header line spans its columns too ("Community supervision | Total | White"), each span ending where
  // the line above it changes
  const wide = publishedTable(g.slice(0, to), header, "all");
  const named = (columnsOf(wide) ?? Object.keys(wide[0] || {})).filter((c) => c !== "row");
  const used = named.slice(stubs).filter((c) => wide.some((r) => !blank(r[c])));
  // a column without a header cell of its own (a carried span "<span>_colN", or "colN") that holds only marks or a
  // unit ("†", "%") belongs to the value to its left: "<that column> | mark"
  const unnamed = (c: string) => /(^|_)col\d+$/.test(c);
  // ("0" in place of a blank mark is a misprint seen in Jail Inmates 2024, table 1)
  const marksOnly = (c: string) => wide.some((r) => SYMBOL.test(words(r[c]))) &&
    wide.every((r) => blank(r[c]) || SYMBOL.test(words(r[c])) || words(r[c]) === "0");
  const rename = new Map<string, string>();
  const seen = new Set<string>();
  for (const c of used) {
    const left = named.slice(stubs, named.indexOf(c)).reverse().find((x) => !unnamed(x));
    let name = unnamed(c) && left && marksOnly(c) ? `${left} | mark` : c;
    if (seen.has(name)) name = `${name}_col${named.indexOf(c) + 1}`;
    seen.add(name);
    rename.set(c, name);
  }
  const rows: Row[] = [];
  for (const r of wide) {
    const stub = named.slice(0, stubs).map((c) => words(r[c]));
    const k = stub.findIndex((s) => s);
    const vals = used.map((c) => words(r[c]));
    if (!vals.some((v) => v)) {
      if (k >= 0) state.section = stub[k];
      continue;
    }
    const [label, marks] = splitMarks(k >= 0 ? stub[k] : "");
    const o: Row = { row: r.row, section: state.section, label, label_marks: marks, level: k >= 0 ? k + 1 : "" };
    used.forEach((c, i) => (o[rename.get(c)!] = vals[i]));
    rows.push(o);
  }
  // words where values belong (a second panel beside the first: executions next to prisoners under sentence of death)
  const texty = used.filter((c) => !marksOnly(c) && wide.some((r) => TEXT.test(words(r[c])) && !SYMBOL.test(words(r[c])))).map((c) => rename.get(c)!);
  return { rows, cols: used.map((c) => rename.get(c)!), texty };
}

/**
 * The tidy table: row (line number in the file), section (the last label line without values above the row), label
 * (row label without its footnote letters), label_marks (those letters, "a,b", or "*"), level (1 for a label in the
 * first column, 2 for one indented into the second), then one column per published column, named by its header lines
 * joined with " | " ("2023 | Total"); a mark or unit column beside a value ("†", "%") is "<column> | mark". Blank
 * spacer columns are dropped. Values are the published text. Notes: title, report, data source, authors, version,
 * the label column's name (stub), then every note line (note, comparison, significance, symbol, footnote, source).
 */
export function tidyTable(g: Grid, member: string, header?: number[]): BjsTable {
  const [head] = banner(g);
  const lines = header?.length ? header : findHeader(g);
  const last = lines[lines.length - 1];
  const end = notesStart(g, last);
  const body = Array.from({ length: Math.max(0, end - last) }, (_, k) => last + k);
  const stubs = stubWidth(g, lines, body);
  const state = { section: "" };
  const parts = blocks(g, lines, end, stubs).map(([h, , to], k) => {
    if (k) state.section = "";                         // a new panel starts without a section
    return blockRows(g, h, to, stubs, state);
  });
  const cols: string[] = [];
  for (const p of parts) for (const c of p.cols) if (!cols.includes(c)) cols.push(c);
  const rows = parts.flatMap((p) => p.rows).map((r) => Object.fromEntries(
    ["row", "section", "label", "label_marks", "level", ...cols].map((c) => [c, r[c] ?? ""])));
  const notes: Row[] = [];
  for (const k of ["title", "report", "data_source", "authors", "version_date", "revision_date"]) {
    if (head[k]) notes.push({ kind: k, marker: "", text: head[k] });
  }
  const stubName = lines.map((ln) => g[ln - 1].slice(0, stubs).map(words).filter(Boolean).join(" ")).filter(Boolean).join(" | ");
  if (stubName) notes.push({ kind: "stub", marker: "", text: stubName });
  for (const r of g.slice(end)) {
    const t = words(r.filter((v) => !blank(v)).join(" "));
    if (t) notes.push(noteRow(t));
  }
  return { rows: withColumns(rows, ["row", "section", "label", "label_marks", "level", ...cols]),
    notes: withColumns(notes, ["kind", "marker", "text"]), title: head.title, report: head.report || "",
    headerLines: lines, member, texty: [...new Set(parts.flatMap((p) => p.texty))] };
}

/** One row per table of a package: member, title (from each member's banner). */
export function listTables(z: Record<string, Uint8Array>): Row[] {
  return withColumns(tableMembers(z).map((n) => ({ member: base(n), title: banner(memberGrid(n, z[n]))[0].title })),
    ["member", "title"]);
}

