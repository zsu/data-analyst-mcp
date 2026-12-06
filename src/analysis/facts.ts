/**
 * The registry of every number cited in an answer or report: a port of scripts/analysis/facts.py.
 * Written to <workspace>/facts.json (same schema); the report builder fills {{name}} / {{name|fmt}} placeholders
 * from it and the audit traces each value to its cell.
 *
 * A table fact is read from the saved CSV (`table`: exhibits/<x>.csv, data/<id>/<t>.csv or published/<x>.csv): the
 * registered value is the cell a reader finds there. A derived fact has a derivation; written as an expression
 * over fact names ("a / b - 1"), it is computed here (and a given value must agree), so a rerun recomputes it;
 * a prose derivation needs the value. A derivation that is an expression (operators or functions over names) but
 * names a fact that is not registered is refused, never taken as prose; and a fact another fact's derivation uses
 * cannot be removed alone. NaN values and empty cells (gaps in the data) are refused.
 *
 * A standard error is read from a table cell, never typed: se_column (the same row of a table fact) or se: {table,
 * where, column}; the record keeps the cell it came from (se_source), and the rerun reads it again.
 *
 * A pack named for a fact (or the call's default) must be one its source came from (compute.ts allowedPacks); for a
 * derived fact, one of the facts its derivation uses, or for prose, a pack this workspace fetched from.
 *
 * Each record holds label, fmt, value, source (the CSV path), where, column, derivation, se, se_source, the flags
 * preliminary / vintage / projection (the audit requires the prose to state them) and headline (needs a
 * benchmark.csv row), plus pack (the source pack(s): the pack argument; else the call's default; else the folder
 * when the CSV lies under data/<id>/; else the exhibit's lineage; else the only data/<id>/ folder) and text (the
 * value as the prose prints it, mode "answer").
 */
import fs from "node:fs";
import path from "node:path";
import { pyStr } from "../core/py.js";
import { readCsv } from "../core/tabular.js";
import { inspect, parse, evaluate, ExprError, type Node } from "./expr.js";
import { allowedPacks, fetchedPacks, lineagePacks, packList, PACK_ID, readLineage, relPath, ComputeError } from "./compute.js";
import { formatValue } from "./factfmt.js";
import { fixed, pyFloat, pyRepr } from "./pyfmt.js";
import { headerOf, newRow } from "./table.js";
import { readProblem, redactedNote, scrubbed, writeWorkspaceFile } from "./wspath.js";

export class FactError extends Error {}

export const FACTS_FILE = "facts.json";
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Names an object key cannot safely be (and a derivation cannot read). */
const RESERVED = new Set(["constructor", "prototype", "hasOwnProperty", "toString", "valueOf"]);

/** A standard error's cell: one cell of a saved CSV, found like a table fact's value. */
export type SeSource = { table: string; where: Record<string, unknown>; column: string };
export type TableFact = { name: string; table: string; where: Record<string, unknown>; column: string; fmt?: string;
  label?: string; pack?: string | string[] | null; headline?: boolean; preliminary?: boolean; vintage?: string | null;
  projection?: boolean; se?: SeSource | number | null; se_column?: string | null };
export type DerivedFact = { name: string; value?: number | string | null; derivation: string; fmt?: string; label?: string;
  pack?: string | string[] | null; headline?: boolean; preliminary?: boolean; vintage?: string | null; projection?: boolean;
  se?: SeSource | number | null };

/** An object with no prototype: a key such as __proto__ in facts.json is an ordinary key there. */
const dict = (): Record<string, any> => Object.create(null);

export function readFacts(workspace: string): Record<string, any> {
  if (readProblem(workspace, FACTS_FILE)) return dict();
  try {
    const v = JSON.parse(fs.readFileSync(path.join(workspace, FACTS_FILE), "utf8"));
    const out = dict();
    if (v && typeof v === "object" && !Array.isArray(v)) for (const k of Object.keys(v)) out[k] = v[k];
    return out;
  } catch {
    return dict();
  }
}

const FLOAT = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** The one cell of `column` in the row matching `where`, as [number, text]; refuses with facts.py's messages. */
export function readCell(csvText: string, source: string, where: Record<string, unknown>, column: string, name: string): [number, string] {
  const cols = headerOf(csvText);
  const base = path.basename(source);
  const missing = [column, ...Object.keys(where)].filter((c) => !cols.includes(c));
  if (missing.length) throw new FactError(`fact ${name}: ${pyRepr(missing)} not in the table; its columns are ${pyRepr(cols)}`);
  const rows = readCsv(csvText).filter((r) => Object.entries(where).every(([k, v]) => pyStr(r[k]) === pyStr(v)));
  if (rows.length !== 1) {
    throw new FactError(`fact ${name}: where=${pyRepr(where)} matches ${rows.length} rows of ${base} (need exactly 1; the CSV's ` +
      "own text must equal each value, e.g. 2026 vs 2026.0)");
  }
  const text = String(rows[0][column] ?? "").trim();
  if (!text || /^[+-]?nan$/i.test(text)) throw new FactError(`fact ${name}: the cell is empty (a gap or a flagged value); do not cite it`);
  if (!FLOAT.test(text)) throw new FactError(`fact ${name}: ${column} = ${pyRepr(text)} in ${base} is not a number`);
  return [Number(text), text];
}

/** Is a value stored exactly one digit past what its format prints, ending in 5 ("21.55" printed as "21.6")? */
export function roundingTie(cell: number, text: string, fmt: string): boolean {
  try {
    const shown = /-?\d[\d,]*(?:\.(\d+))?/.exec(formatValue(cell, fmt));
    if (!shown || !cell || !text.includes(".")) return false;
    const disp = Number(shown[0].replace(/,/g, ""));
    const k = disp ? Math.round(Math.log10(Math.abs(disp / cell))) : 0;
    return text.split(".")[1].trimEnd().length - k === (shown[1] || "").length + 1 && text.trimEnd().endsWith("5");
  } catch {
    return false;
  }
}

function tieNote(name: string, cell: number, text: string, fmt: string): string | null {
  if (!roundingTie(cell, text, fmt)) return null;
  return `note: fact ${name}: ${text} in the CSV sits on a rounding tie for its format: store full precision (no round() ` +
    'before saving), or, when the value is exact at that precision (published so), list it in decisions.json "rounding_ties_ok" ' +
    "with why; the answer audit fails otherwise";
}

export function dataPacks(workspace: string): string[] {
  return fetchedPacks(workspace);
}

/** The text of a workspace CSV a fact reads (its value or its standard error), refusing any other path. */
function factCsv(workspace: string, name: string, table: unknown, what: string): { source: string; text: string } {
  const source = relPath(String(table ?? ""));
  if (!/^(data\/[^/]+\/|exhibits\/|published\/)[^/]+\.csv$/.test(source) || source.split("/").includes("..")) {
    throw new FactError(`fact ${name}: ${what} ${pyRepr(table)}: a workspace CSV (exhibits/<x>.csv, data/<id>/<t>.csv or published/<x>.csv)`);
  }
  const why = readProblem(workspace, source);
  if (why) throw new FactError(`fact ${name}: will not read ${source}: ${why}`);
  const abs = path.join(workspace, source);
  if (!fs.existsSync(abs)) throw new FactError(`fact ${name}: save ${source} before registering facts from it`);
  return { source, text: fs.readFileSync(abs, "utf8") };
}

function packsOf(x: unknown): string[] {
  try {
    return packList(x);
  } catch (e) {
    if (e instanceof ComputeError) throw new FactError(e.message);
    throw e;
  }
}

/** Refuse packs that the fact's sources did not come from (`allowed`). */
function checkPacks(name: string, got: string[], allowed: string[], whence: string): string[] {
  const bad = got.filter((p) => !allowed.includes(p));
  if (bad.length) {
    throw new FactError(`fact ${name}: pack ${pyRepr(bad.length === 1 ? bad[0] : bad)} is not where ${whence} came from ` +
      `(${allowed.length ? `it came from ${pyRepr(allowed)}` : "no fetched source"}): name the pack the number was fetched ` +
      "from, or leave pack out to have it inferred");
  }
  return got;
}

function inferPack(workspace: string, name: string, explicit: unknown, dflt: string[], source?: string,
  allowed?: string[]): string[] {
  const given = explicit !== undefined && explicit !== null;
  if (given && explicit !== "" && !packsOf(explicit).length) return [];          // pack: []: no pack, not the default
  const rel = relPath(source || "");
  const whence = source ? rel : "the facts its derivation uses";
  const ok = allowed ?? (source ? allowedPacks(workspace, [rel]) : fetchedPacks(workspace));
  if (!(given && packsOf(explicit).length) && rel.startsWith("published/")) return [];
  const got = given ? packsOf(explicit) : [];
  if (got.length) return checkPacks(name, got, ok, whence);
  if (dflt.length) return checkPacks(name, dflt, ok, whence);
  if (!source && allowed?.length) return allowed;          // a derivation's facts name its packs
  if (source) {
    const m = /^data\/([^/]+)\//.exec(rel);
    if (m) return [m[1]];
    const lin = lineagePacks(readLineage(workspace)[rel]);
    if (lin.length) return packsOf(lin);
  }
  const present = dataPacks(workspace);
  if (present.length === 1) return present;
  if (!present.length) return [];
  throw new FactError(`fact ${name}: the workspace holds data from ${pyRepr(present)}; say which source pack the number comes ` +
    "from: pack: '<id>' (or a list), the call's pack default, or save the exhibit with compute's packs");
}

/** Units slips facts.py refuses (a value already scaled, a share given to pct, points given to pp ...). */
function unitChecks(name: string, v: unknown, fmt: string): void {
  const parts = (fmt || "").split(":");
  const kind = parts.find((k) => ["usd_m", "usd_b", "usd_t", "dollars_m", "dollars_b", "dollars_t"].includes(k)) || "";
  const scaled = ["from_thousands", "from_millions", "from_billions"].some((p) => (fmt || "").includes(p));
  if (typeof v !== "number") return;
  if (kind && !scaled && v !== 0 && Math.abs(v) < 1e6) {
    const word = { m: "million", b: "billion", t: "trillion" }[kind.slice(-1) as "m" | "b" | "t"];
    throw new FactError(`fact ${name}: ${fmt} expects a value in dollars, but ${pyFloat(v)} looks already scaled (it would ` +
      `print as $0.0 ${word}). Use usd_${kind.slice(-1)}_scaled for a value already in ${word}s of dollars, or a from_millions: / ` +
      "from_billions: prefix.");
  }
  if (parts.includes("pct") && Math.abs(v) > 5) {
    throw new FactError(`fact ${name}: fmt pct takes a share (0.274 = 27.4 percent); ${pyFloat(v)} would print as ` +
      `${fixed(v * 100, 0)} percent: a value already in percent takes pct100`);
  }
  if (parts[0] === "pp" && Math.abs(v) > 1) {
    throw new FactError(`fact ${name}: fmt pp takes a difference of shares (0.026 = 2.6 points); ${pyFloat(v)} is already ` +
      "in points: use pp100");
  }
  if (fmt && v !== 0) {
    let shown = "";
    try {
      shown = formatValue(v, fmt);
    } catch {
      shown = "";
    }
    const digits = shown.split(" ")[0].replace(/[^\d]/g, "");
    if ((shown.startsWith("$") || shown.startsWith("-$")) && digits && /^0+$/.test(digits) && !parts[parts.length - 1].includes("-")) {
      throw new FactError(`fact ${name}: ${pyFloat(v)} prints as ${pyRepr(shown)} with fmt ${pyRepr(fmt)}: the value or the format ` +
        "is in the wrong units (millions given to usd_b?); a real amount that small needs more digits (usd_b:2) or a smaller scale (usd_m)");
    }
    if (/[\d,]{8,}(\.\d+)? (?:million|billion|trillion)/.test(shown)) {
      throw new FactError(`fact ${name}: ${pyFloat(v)} prints as ${pyRepr(shown)} with fmt ${pyRepr(fmt)}: a value already in dollars ` +
        "given to a *_scaled or from_* format? Check the units.");
    }
  }
}

export type Derivation = { kind: "expr"; node: Node; uses: string[] } | { kind: "prose" } | { kind: "error"; message: string };

/**
 * What a derivation is: an expression over registered fact names (computed), prose (a sentence: the value is given),
 * or an error: text that parses as an expression with operators or functions but names a fact that is not
 * registered (a typo, a removed fact), uses no fact at all, or uses an aggregate or window. A lone word that is no
 * fact's name is prose.
 */
export function classifyDerivation(derivation: string, known: (n: string) => boolean): Derivation {
  let n: Node;
  try {
    n = parse(derivation);
  } catch {
    return { kind: "prose" };
  }
  let info;
  try {
    info = inspect(n);
  } catch (e: any) {
    return { kind: "error", message: `derivation ${derivation}: ${e?.message || e}` };
  }
  const lone = n.t === "col" || n.t === "lit";
  if (lone && !(n.t === "col" && known(n.name))) return { kind: "prose" };
  if (info.agg || info.win) {
    return { kind: "error", message: `derivation ${derivation}: aggregates and windows work over table rows in compute, not over facts` };
  }
  if (!info.cols.length) {
    return { kind: "error", message: `derivation ${derivation} is an expression that uses no fact: name the facts it is computed ` +
      "from (a number typed here is not traced to any cell)" };
  }
  const unknown = info.cols.filter((c) => !known(c));
  if (unknown.length) {
    return { kind: "error", message: `derivation ${derivation} names ${unknown.length > 1 ? "facts" : "a fact"} that ` +
      `${unknown.length > 1 ? "are" : "is"} not registered: ${unknown.join(", ")}. Register ${unknown.length > 1 ? "them" : "it"} ` +
      "first (or fix the spelling); a derivation written as an expression is computed from registered facts, never taken as prose" };
  }
  return { kind: "expr", node: n, uses: info.cols };
}

/** A derivation written as an expression over fact names, parsed; null when it is prose or cannot be evaluated. */
export function derivationExpr(derivation: string, known: (n: string) => boolean): Node | null {
  const d = classifyDerivation(derivation, known);
  return d.kind === "expr" ? d.node : null;
}

/** The value of a derivation expression from fact values (numbers only). */
export function evalDerivation(n: Node, values: (name: string) => unknown, name: string): number | string | boolean | null {
  const row = newRow();
  for (const c of inspect(n).cols) {
    const v = values(c);
    if (typeof v !== "number") throw new FactError(`fact ${name}: its derivation uses ${c}, whose value ${pyRepr(v)} is not a number`);
    row[c] = v;
  }
  try {
    return evaluate(n, { row, i: 0, group: [row], cache: new Map() });
  } catch (e) {
    if (e instanceof ExprError) throw new FactError(`fact ${name}: derivation: ${e.message}`);
    throw e;
  }
}

/** The standard error's cell: se_column in the fact's own row, or se: {table, where, column}; a typed number is refused. */
function readSe(workspace: string, name: string, f: { se?: unknown; se_column?: unknown },
  own?: { source: string; where: Record<string, unknown>; text: string }): { se: number; se_source: SeSource } | null {
  const se = f.se, col = f.se_column;
  if ((se === undefined || se === null) && (col === undefined || col === null || col === "")) return null;
  if (col !== undefined && col !== null && col !== "" && se !== undefined && se !== null) {
    throw new FactError(`fact ${name}: give se_column or se, not both`);
  }
  let src: SeSource, text: string;
  if (col !== undefined && col !== null && col !== "") {
    if (!own) throw new FactError(`fact ${name}: se_column goes with a table fact; a derived fact names its SE cell as se: {table, where, column}`);
    if (typeof col !== "string") throw new FactError(`fact ${name}: se_column is the name of the column holding the standard error`);
    src = { table: own.source, where: own.where, column: col };
    text = own.text;
  } else {
    if (typeof se === "number" || typeof se === "string") {
      throw new FactError(`fact ${name}: se ${pyRepr(se)} is typed, so nothing traces it to the data: read it from a table cell ` +
        "instead: se_column (the column of the same row holding it, e.g. rate_se from replicate_se) or se: {table, where, column}");
    }
    const o = se as Record<string, unknown>;
    if (!o || typeof o !== "object" || Array.isArray(o) || typeof o.column !== "string" || !o.where || typeof o.where !== "object" ||
      Object.keys(o).some((k) => !["table", "where", "column"].includes(k))) {
      throw new FactError(`fact ${name}: se is {table, where, column}: the cell of a saved CSV that holds the standard error`);
    }
    const got = factCsv(workspace, name, o.table, "se table");
    src = { table: got.source, where: o.where as Record<string, unknown>, column: o.column as string };
    text = got.text;
  }
  const [v] = readCell(text, src.table, src.where, src.column, `${name} (se)`);
  if (!(v >= 0)) throw new FactError(`fact ${name}: the standard error ${src.column} = ${pyFloat(v)} is negative`);
  return { se: v, se_source: { table: src.table, where: Object.fromEntries(Object.entries(src.where).map(([k, x]) => [k, pyStr(x)])),
    column: src.column } };
}

function common(rec: Record<string, any>, f: { preliminary?: boolean; vintage?: string | null;
  projection?: boolean; headline?: boolean }, derivation?: string, se?: { se: number; se_source: SeSource } | null): void {
  if (se) {
    rec.se = se.se;
    rec.se_source = se.se_source;
  }
  if (derivation) rec.derivation = derivation;
  if (f.preliminary) rec.preliminary = true;
  if (f.vintage && f.vintage !== "latest") rec.vintage = String(f.vintage);
  if (f.projection) rec.projection = true;
  if (f.headline) rec.headline = true;
}

function checkName(name: string, fmt: string): void {
  if (!NAME_RE.test(String(name))) throw new FactError(`fact name ${pyRepr(name)}: letters, digits and _ only`);
  if (name.startsWith("__") || RESERVED.has(name)) {
    throw new FactError(`fact name ${pyRepr(name)} is reserved: choose another name (not starting with __, not ${[...RESERVED].join(", ")})`);
  }
  try {
    formatValue(1.0, fmt);                       // an unknown format fails here, not in the report build
  } catch (e: any) {
    throw new FactError(e.message);
  }
}

/** Register a table fact: the value is the CSV cell. Returns the record and any note. */
export function tableFact(workspace: string, f: TableFact, dflt: string[] = []): { rec: Record<string, any>; note: string | null } {
  const fmt = f.fmt ?? "raw";
  checkName(f.name, fmt);
  if (!f.table || !f.where || typeof f.where !== "object" || !f.column) {
    throw new FactError(`fact ${f.name}: table facts need table (the CSV path), where and column`);
  }
  const { source, text: csv } = factCsv(workspace, f.name, f.table, "table");
  const [cell, text] = readCell(csv, source, f.where, f.column, f.name);
  const rec: Record<string, any> = { label: f.label ?? "", fmt, value: cell, source,
    where: Object.fromEntries(Object.entries(f.where).map(([k, v]) => [k, pyStr(v)])), column: f.column };
  unitChecks(f.name, cell, fmt);
  common(rec, f, undefined, readSe(workspace, f.name, f, { source, where: f.where, text: csv }));
  const packs = inferPack(workspace, f.name, f.pack, dflt, source);
  if (packs.length) rec.pack = packs.length === 1 ? packs[0] : packs;
  return { rec, note: tieNote(f.name, cell, text, fmt) };
}

/** Register a derived fact; `known` gives the values of facts registered so far. */
export function derivedFact(workspace: string, f: DerivedFact, known: Record<string, any>, dflt: string[] = []): Record<string, any> {
  const fmt = f.fmt ?? "raw";
  checkName(f.name, fmt);
  const derivation = String(f.derivation ?? "");
  if ((f as any).se_column !== undefined && (f as any).se_column !== null) {
    throw new FactError(`fact ${f.name}: se_column goes with a table fact; a derived fact names its SE cell as se: {table, where, column}`);
  }
  const d = derivation ? classifyDerivation(derivation, (n) => Object.hasOwn(known, n) && n !== f.name) : { kind: "prose" as const };
  if (d.kind === "error") throw new FactError(`fact ${f.name}: ${d.message}`);
  const node = d.kind === "expr" ? d.node : null;
  let value: unknown = f.value;
  if (node) {
    const got = evalDerivation(node, (n) => known[n]?.value, f.name);
    if (got === null) throw new FactError(`fact ${f.name}: its derivation ${derivation} gives no value (a gap or a division by zero); do not cite it`);
    if (value !== undefined && value !== null) {
      const a = Number(value), b = Number(got);
      if (typeof got !== "number" || !(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)))) {
        throw new FactError(`fact ${f.name}: value ${pyRepr(value)} differs from its derivation ${derivation} = ${pyRepr(got)}; ` +
          "leave value out and the derivation is computed");
      }
    }
    value = got;
  }
  if (value === undefined || value === null || !derivation) {
    throw new FactError(`fact ${f.name}: give table/where/column, or value with derivation (a derivation written as an ` +
      'expression over fact names, e.g. "a / b - 1", is computed for you)');
  }
  if (typeof value === "number" && Number.isNaN(value)) throw new FactError(`fact ${f.name}: value is NaN (a gap in the data); do not cite it`);
  const rec: Record<string, any> = { label: f.label ?? "", fmt, value, derivation };
  unitChecks(f.name, value, fmt);
  common(rec, f, derivation, readSe(workspace, f.name, f));
  // the packs it may name: those of the facts it is computed from; prose, or facts with no pack: the fetched packs
  const used = d.kind === "expr" ? d.uses.flatMap((n) => {
    const p = known[n]?.pack;
    return typeof p === "string" ? [p] : Array.isArray(p) ? p.map(String) : [];
  }) : [];
  const packs = inferPack(workspace, f.name, f.pack, dflt, undefined, used.length ? [...new Set(used)] : undefined);
  if (packs.length) rec.pack = packs.length === 1 ? packs[0] : packs;
  return rec;
}

/** facts.json with "text" (the value as the prose prints it) on every numeric fact; a key typed into a label or a
 * derivation is replaced with [REDACTED] (`onRedact` is told). */
export function saveFacts(workspace: string, items: Record<string, any>, onRedact?: () => void): string {
  for (const rec of Object.values(items)) {
    if (typeof rec?.value === "number") {
      try {
        rec.text = formatValue(rec.value, rec.fmt ?? "raw", "answer");
      } catch {
        /* an unformattable value keeps no text */
      }
    }
  }
  const [text, hit] = scrubbed(JSON.stringify(items, null, 2));
  if (hit) onRedact?.();
  return writeWorkspaceFile(workspace, FACTS_FILE, text, (m) => new FactError(m));
}

export type FactsArgs = { add?: TableFact[]; derived?: DerivedFact[]; remove?: string[]; pack?: string | string[] };

/** Add (or replace) facts and save facts.json. Nothing is written when any fact is refused. */
export function registerFacts(workspace: string, a: FactsArgs): { file: string; added: Record<string, any>; notes: string[];
  names: string[] } {
  const items = readFacts(workspace);
  const removed = new Set((a.remove || []).map(String));
  for (const n of removed) delete items[n];
  const dflt = packsOf(a.pack);
  const added: Record<string, any> = dict();
  const notes: string[] = [];
  const errors: string[] = [];
  for (const f of a.add || []) {
    try {
      const { rec, note } = tableFact(workspace, f, dflt);
      items[f.name] = added[f.name] = rec;
      if (note) notes.push(note);
    } catch (e) {
      if (e instanceof FactError) errors.push(e.message);
      else throw e;
    }
  }
  for (const f of a.derived || []) {
    try {
      const rec = derivedFact(workspace, f, items, dflt);
      items[f.name] = added[f.name] = rec;
    } catch (e) {
      if (e instanceof FactError) errors.push(e.message);
      else throw e;
    }
  }
  // a fact this call removes (and does not register again) may not be one another fact's derivation still uses:
  // that derivation would turn into prose with a stale value
  for (const n of removed) {
    if (Object.hasOwn(items, n)) continue;
    for (const [other, rec] of Object.entries(items)) {
      if (!rec || typeof rec !== "object" || !rec.derivation) continue;
      let cols: string[] = [];
      try {
        cols = inspect(parse(String(rec.derivation))).cols;
      } catch {
        continue;                                  // prose
      }
      if (cols.includes(n)) {
        errors.push(`fact ${n} cannot be removed alone: fact ${other}'s derivation ${rec.derivation} uses it. Remove ${other} in ` +
          `the same call, or keep ${n}`);
      }
    }
  }
  if (errors.length) {
    const err = new FactError(errors[0]);
    (err as any).problems = errors;
    throw err;
  }
  for (const rec of Object.values(added)) {
    if (typeof rec.value !== "number") continue;
    try {
      formatValue(rec.value, rec.fmt, "answer", (m) => notes.push(`fact ${Object.keys(added).find((k) => added[k] === rec)}: ${m}`));
    } catch {
      /* checked when registered */
    }
  }
  const file = saveFacts(workspace, items, () => notes.push(redactedNote([FACTS_FILE])));
  for (const k of Object.keys(added)) added[k] = items[k];
  return { file, added, notes, names: Object.keys(items) };
}
