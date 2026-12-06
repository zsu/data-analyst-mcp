/**
 * compute's design_se step: design-based standard errors by Taylor linearization, for surveys published with a
 * stratum, a PSU and a weight and no replicate weights (NHIS: PSTRAT, PPSU, WTFA_A; MEPS: VARSTR, VARPSU, PERWTyyF).
 *
 *   {estimates: {name: expr}, weight, strata?, psu?, fpc?, singleton?, domain?, missing?, also?, confidence?}
 *
 * An estimate is a smooth function (+ - * / and numbers) of weighted totals: sum(<an expression linear in the weight>)
 * and weighted_mean(x, <weight>), which is sum(w * x) / sum(w). Totals, means, proportions, ratios of totals and their
 * differences all take this form. Its linearized variable is z_i = sum over totals k of (d estimate / d T_k) * u_ik,
 * u_ik row i's term of total k (for a ratio R = Y / X: z_i = w_i (y_i - R x_i) / X). The variance is that of z's
 * total under ultimate clusters (PSUs drawn with replacement within strata), the method these surveys document:
 *
 *   V = sum over strata h of (1 - n_h / N_h) * n_h / (n_h - 1) * sum over PSUs i of (z_hi - zbar_h)^2
 *
 * z_hi the PSU totals of z, n_h the stratum's PSUs, N_h its PSUs in the population (fpc; without it the factor is 1).
 * PSUs are identified within their stratum (PSU 1 of stratum 3 is not PSU 1 of stratum 4). No strata: one stratum;
 * no psu: every row is its own PSU. df = PSUs - strata.
 *
 * A group (groupby) or a domain is estimated on the full design: rows outside it count as zero, every PSU of every
 * stratum stays in the sum. Estimating on a subset instead drops the PSUs with no subgroup member and gives wrong
 * SEs, so this step refuses a table whose rows are not the survey file's rows as fetched (an earlier filter, slice,
 * dedupe, inner join or rollup), and stratum, PSU and fpc columns made or changed by an earlier step.
 *
 * Singleton strata (one PSU, so no variance can be measured in them): singleton "fail" (the default) names them;
 * "certainty" lets them add nothing; "centered" (also "adjust") measures the one PSU's total against the mean PSU
 * total over all strata, as Stata's singleunit(centered) and R survey's lonely.psu "adjust" do.
 *
 * Gaps: a row in the group and domain with a gap in a column an estimate reads is refused by default (missing
 * "fail"); missing "exclude" leaves such rows out of that estimate (its design kept), as a domain of the answered
 * rows. Rows with weight 0 contribute nothing, stay in the design, and are not counted in n.
 */
import { checkSources, Z, type Sources } from "./replicate.js";
import { ComputeError, groupRows, need } from "./compute.js";
import { compile, evaluate, inspect, type Ctx, type Node } from "./expr.js";
import { pyRepr } from "./pyfmt.js";
import { cellText, newRow, type Row, type Table, type Value } from "./table.js";

const KEYS = ["estimates", "weight", "strata", "psu", "fpc", "singleton", "domain", "missing", "also", "confidence"];
const SINGLETON = ["fail", "certainty", "centered", "adjust"];

/** Whether a table's rows are a survey file's rows as fetched, the files they come from, and which of its columns
 * still hold the file's values unchanged (compute keeps one per table, step by step; design_se reads it). */
export type Frame = { broken: string | null; inputs: Set<string>; verbatim: Set<string> };

/** The frame of an input: a data/<id>/ file is a survey file as fetched; an exhibit or published table is not. */
export function inputFrame(alias: string, rel: string, cols: string[]): Frame {
  return rel.startsWith("data/")
    ? { broken: null, inputs: new Set([rel]), verbatim: new Set(cols) }
    : { broken: `input ${alias} is ${rel}, not a survey file as fetched (data/<id>/...)`, inputs: new Set([rel]), verbatim: new Set() };
}

/** The frame after step i. Steps that add, drop or rename columns or reorder the rows keep the rows; a filter, slice
 * or dedupe that removed a row, a join other than a left join that kept one row per row, a concat that repeats a
 * file, and every step that makes new rows (rollup, pivots, to_fiscal, the SE steps) do not. A column made or
 * renamed by a step no longer holds the file's values. */
export function nextFrame(step: Record<string, any>, verb: string, i: number, prev: Table, cur: Table, f: Frame,
  env: Map<string, Frame>, origin?: Map<string, ["l" | "r", string]>): Frame {
  const arg = step[verb];
  const of = (name: unknown): Frame => (name === "this" ? f : env.get(String(name)) ??
    { broken: `${pyRepr(name)} is not a table here`, inputs: new Set(), verbatim: new Set() });
  const at = `step ${i + 1} (${verb})`;
  const keep = (verbatim: Set<string>): Frame => ({ broken: f.broken, inputs: f.inputs, verbatim });
  const minus = (cols: Iterable<string>) => {
    const v = new Set(f.verbatim);
    for (const c of cols) v.delete(c);
    return keep(v);
  };
  switch (verb) {
    case "filter": case "slice": case "dedupe": {
      const lost = prev.rows.length - cur.rows.length;
      return lost > 0 ? { ...f, broken: f.broken ?? `${at} dropped ${lost} row${lost === 1 ? "" : "s"}` } : f;
    }
    case "orderby": case "align_check":
      return f;
    case "as":
      env.set(String(arg), f);
      return f;
    case "from":
      return of(arg);
    case "select":
      return keep(new Set(cur.cols.filter((c) => f.verbatim.has(c))));
    case "derive":
      return minus(arg && typeof arg === "object" ? Object.keys(arg) : []);
    case "rename":
      return keep(new Set(cur.cols.filter((c, j) => prev.cols[j] === c && f.verbatim.has(c))));
    case "fiscal_year":
      return minus([String((typeof arg === "string" ? undefined : arg?.as) ?? "fiscal_year")]);
    case "deflate":
      return minus([String(arg?.as ?? `${arg?.value}_real`)]);
    case "state_codes":
      return minus([...cur.cols.filter((c) => !prev.cols.includes(c)), "state_usps", "state_fips", "state_name"]);
    case "join": {
      const right = of(arg);
      const verbatim = new Set<string>();
      for (const c of cur.cols) {
        const o = origin?.get(c);
        if (o && o[1] === c && (o[0] === "l" ? f : right).verbatim.has(c)) verbatim.add(c);
      }
      // only a left join that gave each row exactly one row keeps the rows
      const how = step.how ?? "inner";
      const broken = f.broken ?? (how === "left" && cur.rows.length === prev.rows.length ? null
        : `${at} ${how === "left" ? "repeated rows (a key repeats in the right table)" : 'can drop rows (use how: "left")'}`);
      return { broken, inputs: f.inputs, verbatim };
    }
    case "concat": {
      const parts = [f, ...(Array.isArray(arg) ? arg : [arg]).map(of)];
      const seen = new Set<string>();
      let broken = parts.find((p) => p.broken)?.broken ?? null;
      for (const p of parts) for (const a of p.inputs) {
        if (seen.has(a)) broken = broken ?? `${at} repeats the rows of ${a}`;
        seen.add(a);
      }
      return { broken, inputs: seen, verbatim: new Set(cur.cols.filter((c) => parts.every((p) => p.verbatim.has(c)))) };
    }
    default:
      return { broken: f.broken ?? `${at} made new rows`, inputs: f.inputs, verbatim: new Set() };
  }
}

// ---------------------------------------------------------------------- estimates as functions of totals
/** A function of the totals: numbers, the totals, + - * / and negation. */
type F = { t: "lit"; v: number } | { t: "tot"; k: number } | { t: "neg"; a: F } | { t: "bin"; op: string; a: F; b: F };
/** A weighted total: the sum over rows of the product of its parts (sum(arg): [arg]; weighted_mean: [w, x] and [w]). */
type Total = Node[];
type Estimate = { name: string; f: F; totals: Total[]; cols: string[] };

const free = (n: Node, w: string) => !inspect(n).cols.includes(w);

/** Whether an expression is linear in the weight column w (w times something that does not read w): a total of it
 * is a weighted total, zero on a row of weight 0. */
function linearIn(n: Node, w: string): boolean {
  switch (n.t) {
    case "col":
      return n.name === w;
    case "lit":
      return n.v === 0;
    case "un":
      return n.op !== "!" && linearIn(n.a, w);
    case "bin":
      if (n.op === "*") return (linearIn(n.a, w) && free(n.b, w)) || (free(n.a, w) && linearIn(n.b, w));
      if (n.op === "/") return linearIn(n.a, w) && free(n.b, w);
      if (n.op === "+" || n.op === "-") return linearIn(n.a, w) && linearIn(n.b, w);
      return false;
    case "cond":
      return free(n.c, w) && linearIn(n.a, w) && linearIn(n.b, w);
    case "call":
      return n.fn === "if" && free(n.args[0], w) && linearIn(n.args[1], w) && linearIn(n.args[2], w);
  }
}

const FORM = "an estimate is built from sum(<weight> * ...) and weighted_mean(x, <weight>) with + - * / and numbers";

function estimateOf(name: string, src: unknown, t: Table, w: string): Estimate {
  const node = compile(src, t.cols, { what: "design_se", win: false });
  const totals: Total[] = [];
  const walk = (n: Node): F => {
    switch (n.t) {
      case "lit":
        if (typeof n.v !== "number") throw new ComputeError(`estimate ${name}: ${pyRepr(n.v)} is not a number (${FORM})`);
        return { t: "lit", v: n.v };
      case "un":
        if (n.op === "!") throw new ComputeError(`estimate ${name}: ! is not allowed outside an aggregate (${FORM})`);
        return n.op === "-" ? { t: "neg", a: walk(n.a) } : walk(n.a);
      case "bin":
        if (!["+", "-", "*", "/"].includes(n.op)) throw new ComputeError(`estimate ${name}: ${n.op} is not allowed outside an aggregate (${FORM})`);
        return { t: "bin", op: n.op, a: walk(n.a), b: walk(n.b) };
      case "col":
        throw new ComputeError(`estimate ${name} reads ${n.name} outside an aggregate (${FORM})`);
      case "cond":
        throw new ComputeError(`estimate ${name}: c ? a : b goes inside the sum (${FORM})`);
      case "call": {
        if (n.fn === "sum") {
          if (!linearIn(n.args[0], w)) {
            throw new ComputeError(`estimate ${name}: sum(...) must be the weight ${w} times values that do not read it, ` +
              `e.g. sum(${w} * X) or sum(${w} * (X == 1)): the linearization needs every total weighted once`);
          }
          totals.push([n.args[0]]);
          return { t: "tot", k: totals.length - 1 };
        }
        if (n.fn === "weighted_mean") {
          const [x, wt] = n.args;
          if (!free(x, w) || !linearIn(wt, w)) {
            throw new ComputeError(`estimate ${name}: weighted_mean(x, ${w}) takes values x that do not read the weight, ` +
              "and the weight (or the weight times values) second");
          }
          totals.push([wt, x], [wt]);
          return { t: "bin", op: "/", a: { t: "tot", k: totals.length - 2 }, b: { t: "tot", k: totals.length - 1 } };
        }
        throw new ComputeError(`estimate ${name}: ${n.fn}() has no linearized standard error here (${FORM}; ` +
          "put counts and other aggregates in also)");
      }
    }
  };
  const f = walk(node);
  if (!totals.length) {
    throw new ComputeError(`estimate ${name} does not use the weight ${w}, so it has no design-based standard error ` +
      "(put it in also)");
  }
  return { name, f, totals, cols: inspect(node).cols };
}

/** The function's value and its derivatives by each total (null where it divides by zero). */
function dual(f: F, T: Float64Array): { v: number; g: Float64Array } | null {
  switch (f.t) {
    case "lit":
      return { v: f.v, g: new Float64Array(T.length) };
    case "tot": {
      const g = new Float64Array(T.length);
      g[f.k] = 1;
      return { v: T[f.k], g };
    }
    case "neg": {
      const a = dual(f.a, T);
      return a && { v: -a.v, g: a.g.map((x) => -x) };
    }
    case "bin": {
      const a = dual(f.a, T), b = dual(f.b, T);
      if (!a || !b) return null;
      const g = new Float64Array(T.length);
      switch (f.op) {
        case "+":
          for (let k = 0; k < g.length; k++) g[k] = a.g[k] + b.g[k];
          return { v: a.v + b.v, g };
        case "-":
          for (let k = 0; k < g.length; k++) g[k] = a.g[k] - b.g[k];
          return { v: a.v - b.v, g };
        case "*":
          for (let k = 0; k < g.length; k++) g[k] = a.g[k] * b.v + a.v * b.g[k];
          return { v: a.v * b.v, g };
        default: {
          if (b.v === 0) return null;
          const q = a.v / b.v;
          for (let k = 0; k < g.length; k++) g[k] = (a.g[k] - q * b.g[k]) / b.v;
          return { v: q, g };
        }
      }
    }
  }
}

// ---------------------------------------------------------------------- the design
type Stratum = { key: Value; psus: number[]; f: number };
type Design = { psuOf: Int32Array; strata: Stratum[]; nPsu: number; w: Float64Array; zeroW: number };

function numCell(v: Value, what: string): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  throw new ComputeError(`${what} is ${v === null ? "empty (a gap)" : pyRepr(v)}, not a number` +
    (typeof v === "string" ? ": convert it with number() in a derive step first" : ""));
}

function buildDesign(t: Table, o: Record<string, any>, mode: string): Design {
  const { weight, strata, psu, fpc } = o;
  const n = t.rows.length;
  const w = new Float64Array(n);
  const psuOf = new Int32Array(n);
  const ids = new Map<string, number>();
  const byKey = new Map<string, Stratum>();
  const sizes = new Map<string, number>();
  let zeroW = 0;
  t.rows.forEach((r, i) => {
    const wi = numCell(r[weight], `row ${i + 1}: the weight ${weight}`);
    if (wi < 0) throw new ComputeError(`row ${i + 1}: the weight ${weight} is ${wi}, below 0`);
    if (wi === 0) zeroW++;
    w[i] = wi;
    const h = strata ? r[strata] : null;
    if (strata && h === null) throw new ComputeError(`row ${i + 1}: the stratum ${strata} is empty (a gap); every row needs its stratum`);
    const p = psu ? r[psu] : i;
    if (psu && p === null) throw new ComputeError(`row ${i + 1}: the PSU ${psu} is empty (a gap); every row needs its PSU`);
    const hk = cellText(h);
    const pk = `${hk}\u0000${cellText(p)}`;
    let s = byKey.get(hk);
    if (!s) byKey.set(hk, (s = { key: h, psus: [], f: 1 }));
    let id = ids.get(pk);
    if (id === undefined) {
      ids.set(pk, (id = ids.size));
      s.psus.push(id);
    }
    psuOf[i] = id;
    if (fpc) {
      const N = numCell(r[fpc], `row ${i + 1}: the fpc ${fpc}`);
      const had = sizes.get(hk);
      if (had !== undefined && had !== N) {
        throw new ComputeError(`fpc ${fpc} differs within ${strata ? `stratum ${strata} = ${pyRepr(h)}` : "the sample"} ` +
          `(${had} and ${N}): it is the stratum's number of PSUs in the population, one value per stratum`);
      }
      sizes.set(hk, N);
    }
  });
  const list = [...byKey.values()];
  if (fpc) {
    for (const s of list) {
      const N = sizes.get(cellText(s.key))!;
      if (!(N >= s.psus.length)) {
        throw new ComputeError(`fpc ${fpc} is ${N} for ${strata ? `stratum ${strata} = ${pyRepr(s.key)}` : "the sample"}, fewer ` +
          `than its ${s.psus.length} sampled PSUs: it is the number of PSUs in the population (not a sampling fraction)`);
      }
      s.f = (N - s.psus.length) / N;
    }
  }
  const lone = list.filter((s) => s.psus.length === 1 && s.f > 0);
  if (lone.length && mode === "fail") {
    const shown = lone.slice(0, 5).map((s) => `${strata} = ${pyRepr(s.key)}`).join(", ");
    throw new ComputeError(`${lone.length === 1 ? "stratum" : `${lone.length} strata`} with one PSU (${shown}` +
      `${lone.length > 5 ? ", ..." : ""}): no variance can be measured within ${lone.length === 1 ? "it" : "them"}. ` +
      'Check the survey\'s documentation, then give singleton: "certainty" (the PSU adds no variance) or "centered" ' +
      "(its PSU total measured against the mean PSU total of all strata)");
  }
  return { psuOf, strata: list, nPsu: ids.size, w, zeroW };
}

/** sum over strata of (1 - n_h/N_h) n_h/(n_h - 1) sum (z_hi - zbar_h)^2; a singleton stratum adds nothing (certainty)
 * or its PSU's squared distance from the mean PSU total over all strata (centered). */
function variance(z: Float64Array, d: Design, centered: boolean): number {
  let grand = 0;
  if (centered) {
    for (let p = 0; p < z.length; p++) grand += z[p];
    grand /= d.nPsu;
  }
  let v = 0;
  for (const s of d.strata) {
    const n = s.psus.length;
    if (s.f === 0) continue;
    if (n === 1) {
      if (centered) v += s.f * (z[s.psus[0]] - grand) ** 2;
      continue;
    }
    let m = 0;
    for (const p of s.psus) m += z[p];
    m /= n;
    let ss = 0;
    for (const p of s.psus) ss += (z[p] - m) ** 2;
    v += s.f * (n / (n - 1)) * ss;
  }
  return v;
}

// ---------------------------------------------------------------------- the step
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const strataText = (n: number) => `${n} ${n === 1 ? "stratum" : "strata"}`;

function confidence(o: Record<string, any>): [number, string] {
  const k = o.confidence === undefined ? "95" : String(o.confidence);
  if (!Z[k]) throw new ComputeError(`confidence is 90, 95 (the default) or 99, not ${pyRepr(o.confidence)}`);
  return [Z[k], k];
}

function column(o: Record<string, any>, key: string, what: string): string | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !v) throw new ComputeError(`${key} names the ${what} column`);
  return v;
}

/** `sources` gives each column's origin (compute's columns_from) and `frame` whether the rows are the survey file's
 * as fetched; see the module comment. */
export function designSe(t: Table, spec: unknown, by: string[], sources: Sources, frame: Frame | undefined):
  { table: Table; notes: string[] } {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new ComputeError("{estimates: {name: expr}, weight, strata, psu, singleton?, domain?, missing?, also?, confidence?}");
  }
  const o = spec as Record<string, any>;
  const extra = Object.keys(o).filter((k) => !KEYS.includes(k));
  if (extra.length) throw new ComputeError(`unknown key(s) ${pyRepr(extra)}; allowed: ${pyRepr(KEYS)}`);
  const weight = column(o, "weight", "full-sample weight (WTFA_A, PERWT22F ...)");
  if (!weight) throw new ComputeError("weight names the full-sample weight column (NHIS WTFA_A, MEPS PERWT22F ...)");
  const strata = column(o, "strata", "stratum (NHIS PSTRAT, MEPS VARSTR)");
  const psu = column(o, "psu", "PSU (NHIS PPSU, MEPS VARPSU)");
  const fpc = column(o, "fpc", "population PSU count per stratum");
  if (!strata && !psu) throw new ComputeError("name the design: strata and psu (NHIS PSTRAT and PPSU, MEPS VARSTR and VARPSU)");
  need(t, [weight, ...[strata, psu, fpc].filter((c): c is string => !!c)], "design_se");
  const design = [strata, psu, fpc].filter((c): c is string => !!c);
  if (new Set([weight, ...design]).size !== design.length + 1) throw new ComputeError("weight, strata, psu and fpc are different columns");
  if (by.includes(weight)) throw new ComputeError("the weight cannot be a groupby key");
  const mode = o.singleton === undefined ? "fail" : o.singleton;
  if (typeof mode !== "string" || !SINGLETON.includes(mode)) {
    throw new ComputeError(`singleton is one of ${SINGLETON.join(", ")}, not ${pyRepr(mode)}`);
  }
  const missing = o.missing === undefined ? "fail" : o.missing;
  if (missing !== "fail" && missing !== "exclude") throw new ComputeError(`missing is "fail" or "exclude", not ${pyRepr(missing)}`);
  const [z, conf] = confidence(o);

  // the rows and design columns must be the survey file's own: a subset or a remade stratum gives wrong SEs
  if (!frame || frame.broken) {
    throw new ComputeError(`design_se needs every row of the survey file as fetched, but ${frame?.broken ?? "the rows' origin is not recorded"}: ` +
      "a subgroup is a domain, estimated on the full design; put it in groupby or domain (or in the estimate, as " +
      `sum(${weight} * X * (AGE >= 18))) instead of filtering rows`);
  }
  for (const c of design) {
    if (!frame.verbatim.has(c)) {
      throw new ComputeError(`${c} was made or changed in an earlier step: the strata, PSU and fpc columns must be the ` +
        "survey file's own, as fetched");
    }
  }

  if (!o.estimates || typeof o.estimates !== "object" || Array.isArray(o.estimates) || !Object.keys(o.estimates).length) {
    throw new ComputeError(`estimates is {name: "expression of weighted totals"}, e.g. {"rate": "sum(${weight} * (X == 1)) / sum(${weight})"}`);
  }
  const ests = Object.entries(o.estimates as Record<string, unknown>).map(([name, src]) => {
    // first where the columns come from: a column made from the weight is the likelier mistake than the form
    const cols = inspect(compile(src, t.cols, { what: "design_se", win: false })).cols;
    checkSources(name, cols, weight, [], sources, "so it would be weighted twice (or not at all) and its SE would be wrong. " +
      `Write the weight into the estimate instead, e.g. sum(${weight} * X) / sum(${weight}) rather than sum(WX) / sum(${weight})`);
    return estimateOf(name, src, t, weight);
  });
  const domain = o.domain === undefined ? null : compile(o.domain, t.cols, { what: "design_se domain", agg: false, win: false });
  const also = o.also === undefined ? [] : (() => {
    if (!o.also || typeof o.also !== "object" || Array.isArray(o.also)) throw new ComputeError('also is {name: "aggregate expression"}, e.g. {"n": "count()"}');
    return Object.entries(o.also as Record<string, unknown>).map(([name, src]) => ({ name, node: compile(src, t.cols, { what: "design_se also", win: false }) }));
  })();
  const outCols = [...by, ...ests.flatMap((e) => [e.name, `${e.name}_se`, `${e.name}_moe`, `${e.name}_n`]), ...also.map((a) => a.name), "df"];
  const dup = outCols.filter((c, i) => outCols.indexOf(c) !== i);
  if (dup.length) throw new ComputeError(`${pyRepr([...new Set(dup)])} would name two columns: rename the estimate`);

  const d = buildDesign(t, { weight, strata, psu, fpc }, mode);
  const df = d.nPsu - d.strata.length;
  const index = new Map<Row, number>();
  t.rows.forEach((r, i) => index.set(r, i));
  const ctx: Ctx = { row: undefined, i: 0, group: [], cache: new Map() };
  const at = (r: Row): Ctx => ((ctx.row = r), (ctx.group = [r]), ctx);
  const inDomain = domain ? t.rows.map((r) => {
    const v = evaluate(domain, at(r));
    return v !== null && v !== false && v !== 0 && v !== "";
  }) : null;
  const left = new Map<string, number>();                 // rows left out of each estimate for a gap
  const keys = new Set(by);
  const rows: Row[] = [];
  for (const g of groupRows(t, by, true)) {
    if (!g.length && by.length) continue;
    const r = newRow();
    for (const k of by) r[k] = g[0][k];
    const idx = g.map((row) => index.get(row)!).filter((i) => d.w[i] > 0 && (!inDomain || inDomain[i]));
    for (const e of ests) {
      const K = e.totals.length;
      const u = new Float64Array(idx.length * K);
      const use = new Uint8Array(idx.length);
      const T = new Float64Array(K);
      let n = 0;
      idx.forEach((i, j) => {
        const row = t.rows[i];
        const gap = e.cols.find((c) => c !== weight && (row[c] === null || row[c] === undefined));
        let bad = gap;
        if (!bad) {
          for (let k = 0; k < K && !bad; k++) {
            let x = 1;
            for (const part of e.totals[k]) {
              const v = evaluate(part, at(row));
              if (v === null) { bad = "(an expression with a gap)"; break; }
              x *= numCell(v, `row ${i + 1}: estimate ${e.name}`);
            }
            u[j * K + k] = x;
          }
        }
        if (bad) {
          if (missing === "fail") {
            throw new ComputeError(`estimate ${e.name}: row ${i + 1} has a gap in ${bad}: give missing: "exclude" to leave ` +
              "rows with a gap out of this estimate (the design is kept; the estimate then covers the answered rows), " +
              "or put the condition in the estimate or domain");
          }
          left.set(e.name, (left.get(e.name) ?? 0) + 1);
          return;
        }
        use[j] = 1;
        n++;
        for (let k = 0; k < K; k++) T[k] += u[j * K + k];
      });
      const fd = dual(e.f, T);
      const est = fd && Number.isFinite(fd.v) ? fd.v : null;
      let se: number | null = null;
      if (fd && est !== null) {
        const zt = new Float64Array(d.nPsu);
        idx.forEach((i, j) => {
          if (!use[j]) return;
          let zi = 0;
          for (let k = 0; k < K; k++) zi += fd.g[k] * u[j * K + k];
          zt[d.psuOf[i]] += zi;
        });
        const s = Math.sqrt(variance(zt, d, mode === "centered" || mode === "adjust"));
        se = Number.isFinite(s) ? s : null;
      }
      r[e.name] = est === 0 ? 0 : est;
      r[`${e.name}_se`] = se;
      r[`${e.name}_moe`] = se === null ? null : z * se;
      r[`${e.name}_n`] = n;
    }
    const cache = new Map<Node, unknown>();
    for (const a of also) r[a.name] = evaluate(a.node, { i: 0, group: g, keys, cache });
    r.df = df;
    rows.push(r);
  }

  const fpcText = fpc ? ` * (1 - n_h/N_h) with N_h from ${fpc}` : "";
  const notes = [`design_se: Taylor linearization, PSUs with replacement within strata: V = sum over strata of ` +
    `n_h/(n_h - 1) * sum over PSUs of (z_hi - zbar_h)^2${fpcText}, z the linearized estimate summed to PSU totals; ` +
    `${strataText(d.strata.length)}${strata ? ` (${strata})` : ""}, ` +
    `${plural(d.nPsu, "PSU")}${psu ? ` (${psu} within stratum)` : " (each row)"}, df = ${df}; weight ${weight}; ` +
    `MOE = ${z} * SE (${conf} percent)`];
  if (by.length || domain) notes.push("design_se: groups and the domain are estimated on the full design (rows outside count as zero)");
  const lone = d.strata.filter((s) => s.psus.length === 1 && s.f > 0);
  if (lone.length) {
    notes.push(`design_se: ${strataText(lone.length)} with one PSU ` +
      `(${lone.slice(0, 5).map((s) => pyRepr(s.key)).join(", ")}${lone.length > 5 ? ", ..." : ""}): ` +
      (mode === "certainty" ? "certainty, adding no variance" : "centered at the mean PSU total of all strata"));
  }
  if (d.zeroW) notes.push(`design_se: ${plural(d.zeroW, "row")} with weight 0 stay in the design (their PSUs count) and are not counted in n`);
  for (const [name, k] of left) notes.push(`design_se: estimate ${name} leaves out ${plural(k, "row")} with a gap (missing: exclude; the design kept)`);
  return { table: { cols: outCols, rows }, notes };
}

