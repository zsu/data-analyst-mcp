/**
 * ncses: reading an NCSES data table workbook (ncses.nsf.gov/pubs/<pub>/assets/.../tables/<id>.xlsx), checked
 * 2026-12-06 on HERD, SED, GSS, BERD and National Patterns tables. Every table has one layout:
 *   line 1 the table number ("Table 1"), line 2 the title, line 3 the units in parentheses ("(Dollars in millions)");
 *   then a stacked header that ends at the sheet's frozen pane (ySplit); then the rows: a stub label in column A whose
 *   level is the cell's indent (a label with no values heads the rows indented under it), and the values.
 * Footnote marks are superscript runs inside a cell's text ("1953" + superscript "c"): they are split off into the flag
 * columns, so a label or a value stays as published without its mark. A column with no header cell of its own, right
 * of a value column (HERD table 20: "i" = imputed), holds that column's flags. The notes (legend, footnotes, Note(s),
 * Source(s)) are not cells: they are a text box drawn below the table, read from the drawing.
 * Numbers are stored as the writer's doubles ("6.128661E7", "255.0"): they are written as plain decimals (61286610,
 * 255), the same number. Text cells ("D", "NA", "-") stay as published.
 */
import { DataError } from "../core/http.js";
import { ArchiveTooLarge, unzipLimited, xlsxSheets, sheetNames, type Marks } from "../core/tabular.js";
import { squash, unescapeHtml } from "./_omb_util.js";

export type NcsesCell = { column: string; value: string; flag: string };
export type NcsesRow = { line: number; level: number; parents: string[]; label: string; flag: string; cells: NcsesCell[] };
export type NcsesNote = { kind: string; mark: string; text: string };
export type NcsesTable = {
  number: string; title: string; units: string; stub: string; headerLines: number[]; columns: string[];
  rows: NcsesRow[]; notes: NcsesNote[]; sheet: string;
};

type Grid = (string | null)[][];
const NUM = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/;

/** A stored number as a plain decimal ("6.128661E7" -> "61286610", "255.0" -> "255"); other text unchanged. */
export function plainNumber(s: string): string {
  const m = NUM.exec(s.trim());
  if (!m) return s;
  const [, sign, int, frac = "", exp = "0"] = m;
  const digits = int + frac;
  let point = int.length + Number(exp);
  let whole: string, part: string;
  if (point <= 0) [whole, part] = ["0", "0".repeat(-point) + digits];
  else if (point >= digits.length) [whole, part] = [digits + "0".repeat(point - digits.length), ""];
  else [whole, part] = [digits.slice(0, point), digits.slice(point)];
  whole = whole.replace(/^0+(?=\d)/, "");
  part = part.replace(/0+$/, "");
  const out = part ? `${whole}.${part}` : whole;
  return sign && /[1-9]/.test(out) ? `-${out}` : out;
}

const text = (xml: string) => [...xml.matchAll(/<(?:a:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:a:)?t>/g)].map((m) => unescapeHtml(m[1])).join("");

/**
 * Shared strings with superscript runs, by their full text (as the sheet reader joins the runs): [text without
 * the marks, the marks]. A full text that two strings split differently is left out (it cannot be told apart).
 */
function superscripts(sst: string): Map<string, [string, string]> {
  const out = new Map<string, [string, string] | null>();
  for (const m of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    const runs = [...m[1].matchAll(/<r>([\s\S]*?)<\/r>/g)];
    if (!runs.some((r) => /<vertAlign val="superscript"\/>/.test(r[1]))) continue;
    let base = "", marks = "", full = "";
    for (const r of runs) {
      const t = text(r[1].replace(/<rPr>[\s\S]*?<\/rPr>/, ""));
      full += t;
      if (/<vertAlign val="superscript"\/>/.test(r[1])) marks += (marks && t ? "," : "") + t.trim();
      else base += t;
    }
    const prev = out.get(full);
    out.set(full, prev === undefined || (prev && prev[0] === base && prev[1] === marks) ? [base, marks] : null);
  }
  return new Map([...out].filter((e): e is [string, [string, string]] => e[1] !== null));
}

/** The text box lines below the table: one per paragraph or line break, a leading superscript run as its mark. */
function drawingLines(xml: string): [string, string][] {
  const out: [string, string][] = [];
  for (const p of xml.matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)) {
    for (const part of p[1].split(/<a:br>[\s\S]*?<\/a:br>|<a:br\/>/)) {
      let mark = "", body = "", first = true;
      for (const r of part.matchAll(/<a:r>([\s\S]*?)<\/a:r>/g)) {
        const t = text(r[1]);
        if (!t) continue;
        if (first && /<a:rPr\b[^>]*\bbaseline="[1-9]/.test(r[1])) mark = t.trim();
        else body += t;
        first = false;
      }
      if (mark || body.trim()) out.push([mark, squash(body)]);
    }
  }
  return out;
}

/** The notes as published, in order: legend lines, footnotes (with their mark), Note(s), Source(s). */
export function readNotes(lines: [string, string][]): NcsesNote[] {
  const out: NcsesNote[] = [];
  let kind = "legend";
  for (const [mark, body] of lines) {
    const head = /^(Note|Source)\(s\):\s*/i.exec(body);
    if (head && !mark) {
      kind = head[1].toLowerCase() === "note" ? "note" : "source";
      const rest = body.slice(head[0].length);
      if (rest) out.push({ kind, mark: "", text: rest });
      continue;
    }
    out.push({ kind: mark && kind === "legend" ? "footnote" : kind, mark, text: body });
  }
  return out;
}

/** The archive member a sheet's relationship points to ("../drawings/drawing1.xml" from xl/worksheets/). */
function relTarget(z: Record<string, Uint8Array>, from: string, type: string): string | null {
  const dir = from.slice(0, from.lastIndexOf("/"));
  const rels = z[`${dir}/_rels/${from.slice(dir.length + 1)}.rels`];
  if (!rels) return null;
  for (const m of new TextDecoder().decode(rels).matchAll(/<Relationship\b[^>]*>/g)) {
    if (!new RegExp(`Type="[^"]*/${type}"`).test(m[0])) continue;
    const t = /Target="([^"]+)"/.exec(m[0])?.[1];
    if (!t) continue;
    const parts = (t.startsWith("/") ? t.slice(1) : `${dir}/${t}`).split("/");
    const path: string[] = [];
    for (const p of parts) p === ".." ? path.pop() : p !== "." && path.push(p);
    return path.join("/");
  }
  return null;
}

/** The archive member of a sheet, by its name. */
function sheetFile(z: Record<string, Uint8Array>, name: string): string | null {
  const dec = (n: string) => (z[n] ? new TextDecoder().decode(z[n]) : "");
  const rid = [...dec("xl/workbook.xml").matchAll(/<sheet\b[^>]*>/g)].map((m) => m[0])
    .find((s) => unescapeHtml(/name="([^"]*)"/.exec(s)?.[1] || "") === name);
  const id = rid && /r:id="([^"]+)"/.exec(rid)?.[1];
  if (!id) return null;
  for (const m of dec("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*>/g)) {
    if (!m[0].includes(`Id="${id}"`)) continue;
    const t = /Target="([^"]+)"/.exec(m[0])?.[1] || "";
    return t.startsWith("/") ? t.slice(1) : `xl/${t}`;
  }
  return null;
}

/** The cells the sheet stores as text ("row,column", 0-based): only stored numbers are rewritten as plain decimals,
 * so a text label such as a question number "2.10" stays as published. */
function textCells(sheetXml: string): Set<string> {
  const out = new Set<string>();
  for (const m of sheetXml.matchAll(/<c\b([^>]*?)\/?>/g)) {
    if (!/\bt="(s|inlineStr|str)"/.test(m[1])) continue;
    const ref = /\br="([A-Z]+)(\d+)"/.exec(m[1]);
    if (!ref) continue;
    let col = 0;
    for (const ch of ref[1]) col = col * 26 + ch.charCodeAt(0) - 64;
    out.add(`${Number(ref[2]) - 1},${col - 1}`);
  }
  return out;
}

const blank = (v: unknown) => v === null || v === undefined || String(v).trim() === "";
const clean = (v: unknown) => (v === null || v === undefined ? "" : squash(String(v).replace(/_x000D_/g, "")));

/** The header lines: from the first line with two filled cells to the frozen pane's last row (or the line before the
 * first line with a number right of the stub). */
function findHeader(grid: Grid, frozen: number | null): number[] {
  const first = grid.findIndex((r) => r.filter((v) => !blank(v)).length >= 2);
  if (first < 0) throw new DataError("the sheet has no table (no line with two filled cells)", "api");
  // 0-based index of the last header line: the frozen rows end with the header
  let last = frozen && frozen > first ? frozen - 1 : -1;
  if (last < 0) {
    last = first;
    while (last + 1 < grid.length && !grid[last + 1].slice(1).some((v) => NUM.test(String(v ?? "").trim())) &&
      grid[last + 1].slice(1).some((v) => !blank(v))) last++;
  }
  return Array.from({ length: last - first + 1 }, (_, k) => first + k + 1);
}

/**
 * Column names from the stacked header: the lines joined top to bottom with " | ", each line but the last spanning
 * right over blank cells until its next filled cell (a lower span stops where the line above changes). own[i] says
 * whether column i has a header cell of its own.
 */
function headerNames(grid: Grid, lines: number[], width: number): { names: string[]; own: boolean[] } {
  const levels = lines.map((ln, k) => {
    const cells = Array.from({ length: width }, (_, i) => clean(grid[ln - 1]?.[i]));
    if (k === lines.length - 1) return cells;
    let c0 = "";
    return cells.map((c, i) => (c ? (c0 = c) : i === 0 ? "" : c0));
  });
  for (let k = 1; k < levels.length - 1; k++) {
    for (let i = 1; i < width; i++) {
      if (!clean(grid[lines[k] - 1]?.[i]) && levels[k - 1][i] !== levels[k - 1][i - 1]) levels[k][i] = "";
    }
  }
  const own = Array.from({ length: width }, (_, i) => lines.some((ln) => clean(grid[ln - 1]?.[i]) !== ""));
  const seen = new Set<string>();
  const names = Array.from({ length: width }, (_, i) => {
    const parts: string[] = [];
    for (const l of levels) if (l[i] && parts[parts.length - 1] !== l[i]) parts.push(l[i]);
    let name = parts.join(" | ") || `column ${i + 1}`;
    if (seen.has(name)) name = `${name} [column ${i + 1}]`;
    seen.add(name);
    return name;
  });
  return { names, own };
}

const FLAG = /^[A-Za-z*†‡§#]{1,3}$/;

/** Read one NCSES table workbook. header_lines (1-based) overrides the header the layout gives. */
export function readNcsesWorkbook(body: Uint8Array, o: { sheet?: unknown; header_lines?: number[] } = {}): NcsesTable {
  const head = Buffer.from(body.subarray(0, 300)).toString("latin1").trimStart().toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) {
    throw new DataError("got an HTML page instead of the table workbook (the table id is wrong, or the file moved)", "not_found");
  }
  let z: Record<string, Uint8Array>;
  try {
    z = unzipLimited(body);
  } catch (e) {
    if (e instanceof ArchiveTooLarge) throw e;
    throw new DataError("not an .xlsx workbook", "api");
  }
  const marks: Marks = {};
  const sheets = xlsxSheets(body, undefined, marks);
  const order = sheetNames(sheets);
  let name = order[0];
  if (!blank(o.sheet)) {
    const w = String(o.sheet).trim();
    name = order.find((n) => n.trim().toLowerCase() === w.toLowerCase()) ?? (/^\d+$/.test(w) ? order[Number(w) - 1] : undefined)!;
    if (!name) throw new DataError(`no sheet ${JSON.stringify(o.sheet)} (sheets: ${order.join(", ")})`, "bad_request");
  }
  const raw = sheets[name] as Grid;
  const mk = marks[name] || [];
  const dec = (n: string | null) => (n && z[n] ? new TextDecoder().decode(z[n]).replace(/\r\n?/g, "\n") : "");
  const sup = superscripts(dec("xl/sharedStrings.xml"));
  const split = (v: string | null): [string, string] => {
    if (v === null) return ["", ""];
    const hit = sup.get(v);
    return hit ? [hit[0], hit[1]] : [v, ""];
  };
  // the grid without the marks, and the marks beside it
  const grid: Grid = raw.map((r) => r.map((v) => (v === null ? null : split(v)[0])));
  const gridMarks: string[][] = raw.map((r) => r.map((v) => split(v)[1]));
  const sf = sheetFile(z, name);
  const sheetXml = dec(sf);
  const texts = textCells(sheetXml);
  const num = (line: number, i: number, v: string) => (texts.has(`${line - 1},${i}`) ? v : plainNumber(v));
  const ySplit = Number(/<pane\b[^>]*\bySplit="([\d.]+)"/.exec(sheetXml)?.[1] ?? NaN);
  const lines = o.header_lines?.length ? o.header_lines : findHeader(grid, Number.isFinite(ySplit) ? Math.round(ySplit) : null);
  const last = lines[lines.length - 1];
  if (grid.length < last) throw new DataError(`header_lines ${lines.join(",")}: the sheet has ${grid.length} lines`, "bad_request");
  // title lines above the header
  let number = "", title = "", units = "";
  for (const r of grid.slice(0, lines[0] - 1)) {
    const t = clean(r.find((v) => !blank(v)) ?? "");
    if (!t) continue;
    if (!number && /^Table\s+\S+$/i.test(t)) number = t;
    else if (/^\(.*\)$/.test(t) && title) units = t.slice(1, -1);
    else title = title ? `${title} ${t}` : t;
  }
  const width = grid.reduce((w, r) => Math.max(w, r.length), 0);
  const { names, own } = headerNames(grid, lines, width);
  const body0 = grid.slice(last);
  // a column with no header cell of its own that holds only flags belongs to the value column on its left
  const flagOf = new Map<number, number>();
  for (let i = 2; i < width; i++) {
    if (own[i]) continue;
    const vals = body0.map((r) => clean(r[i])).filter(Boolean);
    if (vals.every((v) => FLAG.test(v))) {
      let j = i - 1;
      while (j > 0 && flagOf.has(j)) j--;
      if (j > 0) flagOf.set(i, j);
    }
  }
  const rows: NcsesRow[] = [];
  const stack: { level: number; label: string }[] = [];
  body0.forEach((r, k) => {
    if (!r.some((v) => !blank(v))) return;
    const line = last + k + 1;
    const label = num(line, 0, clean(r[0]));
    const level = Number(mk[line - 1]?.[0]?.indent ?? 0);
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    const parents = stack.map((s) => s.label);
    const cells: NcsesCell[] = [];
    const extra = new Map<number, string[]>();
    for (const [i, j] of flagOf) {
      const v = clean(r[i]);
      if (v) extra.set(j, [...(extra.get(j) || []), v]);
    }
    for (let i = 1; i < width; i++) {
      if (flagOf.has(i)) continue;
      const v = clean(r[i]);
      const flags = [gridMarks[line - 1]?.[i] || "", ...(extra.get(i) || [])].filter(Boolean);
      if (!v && !flags.length) continue;
      cells.push({ column: names[i], value: num(line, i, v), flag: flags.join(",") });
    }
    rows.push({ line, level, parents, label, flag: gridMarks[line - 1]?.[0] || "", cells });
    stack.push({ level, label });
  });
  const drawing = sf ? relTarget(z, sf, "drawing") : null;
  const notes = readNotes(drawingLines(dec(drawing)));
  return { number, title, units, stub: names[0].startsWith("column ") ? "" : names[0], headerLines: lines,
    columns: names.slice(1).filter((_, i) => !flagOf.has(i + 1)), rows, notes, sheet: name };
}
