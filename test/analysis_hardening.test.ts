/**
 * The analysis tools under hostile or careless input: one hosted process serves many users, so nothing a recipe asks
 * for may stall it or fill its memory; numbers that nothing computed are refused; paths stay in the workspace; keys
 * never reach a written file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { privateAddress, cite } from "../src/analysis/cite.js";
import { compute, readLineage } from "../src/analysis/compute.js";
import { evaluate, ExprError, MAX_TEXT, parse, withTextBudget } from "../src/analysis/expr.js";
import { formatValue } from "../src/analysis/factfmt.js";
import { readFacts, registerFacts } from "../src/analysis/facts.js";
import { pyRound } from "../src/analysis/pyfmt.js";
import { replicateSe } from "../src/analysis/replicate.js";
import { rerunWorkspace } from "../src/analysis/rerun.js";
import { awaitRerun, dropRerunJobs, RerunPending, rerunHeapMb, rerunJobCounts, rerunWorkerHeapMb, rerunWorkerLimit,
  startRerun } from "../src/analysis/rerun_job.js";
import { parseTable } from "../src/analysis/table.js";
import { writeTable } from "../src/analysis/write_table.js";
import { forget, remember } from "../src/core/keys.js";
import { isolate, newSession } from "./helpers.js";

beforeAll(() => isolate());

function ws(): string {
  return newSession().workspace;
}

function put(w: string, rel: string, text: string): void {
  const p = path.join(w, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

const read = (w: string, rel: string) => fs.readFileSync(path.join(w, rel), "utf8");
const err = (f: () => unknown): string => {
  try {
    f();
  } catch (e: any) {
    return [e.message, ...(e.problems || [])].join("\n");
  }
  throw new Error("expected an error");
};
const row = (r: Record<string, any>) => ({ row: r, i: 0, group: [r], cache: new Map() });
const ev = (src: string, r: Record<string, any> = {}) => evaluate(parse(src), row(r));

describe("text limits (finding 1)", () => {
  it("refuses a zfill width that is huge, negative or fractional, before padding", () => {
    const t = Date.now();
    expect(() => ev("zfill(x, 150000000)", { x: "1" })).toThrow(/zfill: the width is a whole number from 0 to 100,000/);
    expect(() => ev("zfill(x, -1)", { x: "1" })).toThrow(ExprError);
    expect(() => ev("zfill(x, 2.5)", { x: "1" })).toThrow(ExprError);
    expect(Date.now() - t).toBeLessThan(500);
    expect(ev("zfill(x, 5)", { x: "-42" })).toBe("-0042");
  });

  it("caps what concat, replace and + make, so repeated derive steps cannot double a value without end", () => {
    const big = "a".repeat(60_000);
    expect(() => ev("concat(x, x)", { x: big })).toThrow(/more than the 100,000 a text value may hold/);
    expect(() => ev("x + x", { x: big })).toThrow(ExprError);
    expect(() => ev('replace(x, "a", "aa")', { x: big })).toThrow(ExprError);
    expect(ev('replace(x, "a", "b")', { x: "banana" })).toBe("bbnbnb");
    const w = ws();
    put(w, "data/demo/t.csv", "x\r\nabcdefghij\r\n");
    const steps = Array.from({ length: 16 }, () => ({ derive: { x: "concat(x, x)" } }));
    expect(err(() => compute(w, { inputs: { t: "data/demo/t.csv" }, steps, save_as: "exhibits/z.csv" } as any)))
      .toMatch(/step 14 \(derive\): concat: the result would hold 163,840 characters/);
    expect(fs.existsSync(path.join(w, "exhibits/z.csv"))).toBe(false);
    expect(MAX_TEXT).toBe(100_000);
  });

  it("caps the text one run makes in all", () => {
    const r = { x: "a".repeat(1000) };
    expect(withTextBudget(5000, () => ev("concat(x, x)", r))).toHaveLength(2000);
    expect(() => withTextBudget(5000, () => { for (let i = 0; i < 5; i++) ev("concat(x, x)", r); })).toThrow(/characters of text in all/);
    expect(ev("concat(x, x)", r)).toHaveLength(2000);           // the budget ends with its run
  });
});

describe("rounding digits (finding 2)", () => {
  it("refuses huge digits in round() and in fact formats before any big-number work", () => {
    const t = Date.now();
    expect(() => ev("round(x, 30000000)", { x: 1.5 })).toThrow(/round: digits is a whole number from -20 to 20/);
    expect(() => ev("round(x, -21)", { x: 1.5 })).toThrow(ExprError);
    expect(() => formatValue(1, "num:-30000000")).toThrow(/digits -30000000 is out of range: use -20 to 20/);
    expect(() => formatValue(1, "pct:999999999999999999999")).toThrow(/out of range/);
    expect(() => pyRound(1.5, 30000000)).toThrow(RangeError);
    expect(Date.now() - t).toBeLessThan(500);
    expect(ev("round(x, 2)", { x: 2.675 })).toBe(2.67);
    expect(ev("round(x, -2)", { x: 1250 })).toBe(1200);
    expect(formatValue(80612, "dollars:-2")).toBe("$80,600");
    expect(formatValue(0.1234, "pct:2")).toBe("12.34 percent");
    expect(() => formatValue(0.1234, "pct:20")).not.toThrow();
  });

  it("refuses such a format when a fact is registered", () => {
    const w = ws();
    expect(err(() => registerFacts(w, { derived: [{ name: "x", value: 1, derivation: "typed", fmt: "num:-30000000", pack: [] }] })))
      .toMatch(/out of range/);
  });
});

describe("windows over aggregates (finding 3)", () => {
  it("computes lag(sum(x)) once per group: 20,000 rows in well under a second, same values", () => {
    const w = ws();
    const n = 20_000;
    put(w, "data/demo/t.csv", "g,x\r\n" + Array.from({ length: n }, (_, i) => `${i % 2},${i}`).join("\r\n") + "\r\n");
    const t = Date.now();
    compute(w, { inputs: { t: "data/demo/t.csv" }, save_as: "exhibits/q.csv",
      steps: [{ groupby: ["g"], derive: { s: "sum(x)", l: "lag(sum(x))", c: "cumsum(sum(x) - x)", d: "lead(x, 2) - x" } }] } as any);
    expect(Date.now() - t).toBeLessThan(5000);                  // it took 21.8 s with a cache per row
    const rows = parseTable(read(w, "exhibits/q.csv")).rows;
    const even = (n / 2) * (n / 2 - 1);                         // 0 + 2 + ... + (n - 2)
    expect(rows[0]).toMatchObject({ g: 0, x: 0, s: even, l: null, c: even, d: 4 });
    expect(rows[2]).toMatchObject({ g: 0, x: 2, s: even, l: even, c: 2 * even - 2 });
    expect(rows[1]).toMatchObject({ g: 1, s: even + n / 2, l: null });
  });
});

describe("replicate_se and a weight folded into a column (finding 4)", () => {
  const data = "X,W,W1,W2,W3\r\n1,10,8,12,11\r\n0,20,25,15,18\r\n1,30,28,33,31\r\n";
  const est = (e: string) => ({ replicate_se: { estimates: { p: e }, weight: "W", replicates: "W1:W3", method: "sdr" } });

  it("gives the SE of the estimate written with the weight", () => {
    const w = ws();
    put(w, "data/demo/p.csv", data);
    compute(w, { inputs: { t: "data/demo/p.csv" }, save_as: "exhibits/a.csv", steps: [
      { derive: { poor: "X == 1" } }, est("sum(W * poor) / sum(W)")] } as any);
    expect(Number(parseTable(read(w, "exhibits/a.csv")).rows[0].p_se)).toBeCloseTo(0.13618, 4);
  });

  it("refuses an estimate that reads a column made from the weight (it would understate the SE), also after a rename", () => {
    const w = ws();
    put(w, "data/demo/p.csv", data);
    const run = (steps: any[]) => err(() => compute(w, { inputs: { t: "data/demo/p.csv" }, save_as: "exhibits/b.csv", steps } as any));
    expect(run([{ derive: { WX: "W * X" } }, est("sum(WX) / sum(W)")]))
      .toMatch(/estimate p reads WX, which was made from the weight W .* the SE would come out too small/);
    expect(run([{ derive: { WX: "W * X" } }, { rename: { WX: "Y" } }, est("sum(Y) / sum(W)")])).toMatch(/reads Y, which was made from the weight/);
    expect(run([{ derive: { R: "W1 * 2" } }, est("sum(W * R) / sum(W)")])).toMatch(/reads R, which was made from the weight/);
    expect(fs.existsSync(path.join(w, "exhibits/b.csv"))).toBe(false);
  });

  it("a direct call checks origins too: a column with no recorded origin is refused", () => {
    const t = { cols: ["X", "W", "W1", "W2", "W3", "WX"], rows: [["1", "10", "8", "12", "11", "10"]] } as any;
    const origin = (c: string) => (c === "WX" ? new Set<string>() : new Set([`p.csv#${c}`]));
    expect(() => replicateSe(t, est("sum(WX) / sum(W)").replicate_se, [], (c) => (c === "WX" ? new Set([`?${c}`]) : origin(c))))
      .toThrow(/WX/);
    expect(() => replicateSe(t, est("sum(W * X) / sum(W)").replicate_se, [], origin)).not.toThrow();
  });

  it("follows an exhibit input's recorded column origins, and refuses columns of unknown origin", () => {
    const w = ws();
    put(w, "data/demo/p.csv", data);
    compute(w, { inputs: { t: "data/demo/p.csv" }, save_as: "exhibits/folded.csv", steps: [{ derive: { WX: "W * X" } }] } as any);
    compute(w, { inputs: { t: "data/demo/p.csv" }, save_as: "exhibits/plain.csv", steps: [{ filter: "W > 0" }] } as any);
    expect(readLineage(w)["exhibits/folded.csv"].columns_from.WX).toEqual(["data/demo/p.csv#W", "data/demo/p.csv#X"]);
    expect(err(() => compute(w, { inputs: { e: "exhibits/folded.csv" }, save_as: "exhibits/c.csv", steps: [est("sum(WX) / sum(W)")] } as any)))
      .toMatch(/made from the weight W/);
    compute(w, { inputs: { e: "exhibits/plain.csv" }, save_as: "exhibits/d.csv", steps: [est("sum(W * X) / sum(W)")] } as any);
    // an exhibit whose lineage records no column origins
    const lin = readLineage(w);
    delete lin["exhibits/plain.csv"].columns_from;
    fs.writeFileSync(path.join(w, "exhibits/lineage.json"), JSON.stringify(lin));
    expect(err(() => compute(w, { inputs: { e: "exhibits/plain.csv" }, save_as: "exhibits/e.csv", steps: [est("sum(W * X) / sum(W)")] } as any)))
      .toMatch(/reads X, whose origin is not recorded \(exhibits\/plain.csv has no column record/);
  });
});

describe("facts nothing computed (finding 5)", () => {
  function base(): string {
    const w = ws();
    put(w, "data/demo/t.csv", "year,deaths\r\n2020,100\r\n2024,150\r\n");
    compute(w, { inputs: { t: "data/demo/t.csv" }, steps: [{ select: ["year", "deaths"] }], save_as: "exhibits/d.csv" } as any);
    registerFacts(w, { add: [{ name: "d2020", table: "exhibits/d.csv", where: { year: 2020 }, column: "deaths" },
      { name: "d2024", table: "exhibits/d.csv", where: { year: 2024 }, column: "deaths" }] });
    return w;
  }

  it("refuses an expression that names a fact that is not registered (a typo), never taking it as prose", () => {
    const w = base();
    expect(err(() => registerFacts(w, { derived: [{ name: "growth", derivation: "d2024 / d2O20 - 1", value: 0.9, fmt: "pct:1" }] })))
      .toMatch(/names a fact that is not registered: d2O20/);
    expect(err(() => registerFacts(w, { derived: [{ name: "two", derivation: "1 + 1", value: 2 }] }))).toMatch(/uses no fact/);
    expect(err(() => registerFacts(w, { derived: [{ name: "self", derivation: "self * 2", value: 2 }] }))).toMatch(/not registered: self/);
    // prose stays prose; a lone known name is an expression
    registerFacts(w, { derived: [{ name: "p", derivation: "the agency's published rate", value: 3 },
      { name: "same", derivation: "d2020" }] });
    expect(readFacts(w).same.value).toBe(100);
  });

  it("refuses removing a fact another derivation uses, unless both go", () => {
    const w = base();
    registerFacts(w, { derived: [{ name: "growth", derivation: "d2024 / d2020 - 1", fmt: "pct:1" }] });
    expect(err(() => registerFacts(w, { remove: ["d2020"] }))).toMatch(/fact d2020 cannot be removed alone: fact growth's derivation/);
    expect(Object.keys(readFacts(w))).toContain("d2020");
    registerFacts(w, { remove: ["d2020", "growth"] });
    expect(Object.keys(readFacts(w))).toEqual(["d2024"]);
  });

  it("rerun reports an expression it cannot evaluate as not reproduced", async () => {
    const w = base();
    registerFacts(w, { derived: [{ name: "growth", derivation: "d2024 / d2020 - 1" }] });
    const F = readFacts(w);
    delete F.d2020;                                            // as an older server or a hand edit could leave it
    F.typo = { label: "", fmt: "raw", value: 0.9, derivation: "d2024 / d2O20 - 1" };
    fs.writeFileSync(path.join(w, "facts.json"), JSON.stringify(F));
    const r = await rerunWorkspace(w);
    expect(r.facts.growth).toMatchObject({ same: false, rerun: null });
    expect(r.facts.growth.detail).toMatch(/not registered: d2020/);
    expect(r.facts.typo.same).toBe(false);
    expect(r.facts.d2024.same).toBe(true);
  });
});

describe("standard errors come from a cell (finding 6)", () => {
  function w0(): string {
    const w = ws();
    put(w, "data/demo/t.csv", "g,rate,rate_se\r\na,0.25,0.012\r\nb,0.5,\r\n");
    compute(w, { inputs: { t: "data/demo/t.csv" }, steps: [], save_as: "exhibits/r.csv" } as any);
    return w;
  }

  it("refuses a typed se and reads se_column or {table, where, column}", async () => {
    const w = w0();
    const fact = { name: "r", table: "exhibits/r.csv", where: { g: "a" }, column: "rate", fmt: "pct:1" };
    expect(err(() => registerFacts(w, { add: [{ ...fact, se: 0.001 }] }))).toMatch(/se 0.001 is typed.*se_column/);
    expect(err(() => registerFacts(w, { add: [{ ...fact, name: "rb", where: { g: "b" }, se_column: "rate_se" }] }))).toMatch(/the cell is empty/);
    registerFacts(w, { add: [{ ...fact, se_column: "rate_se" }] });
    expect(readFacts(w).r).toMatchObject({ se: 0.012, se_source: { table: "exhibits/r.csv", where: { g: "a" }, column: "rate_se" } });
    registerFacts(w, { derived: [{ name: "d", derivation: "r * 2", se: { table: "exhibits/r.csv", where: { g: "a" }, column: "rate_se" } }] });
    expect(readFacts(w).d.se).toBe(0.012);
    expect(err(() => registerFacts(w, { derived: [{ name: "e", derivation: "r * 2", se: 0.5 }] }))).toMatch(/typed/);
    expect((await rerunWorkspace(w)).facts.r.same).toBe(true);
    // a typed se in facts.json (an older server, a hand edit) or one that no longer matches its cell is not reproduced
    const F = readFacts(w);
    F.r.se = 0.5;
    F.d.se_source = undefined;
    fs.writeFileSync(path.join(w, "facts.json"), JSON.stringify(F));
    const r = await rerunWorkspace(w);
    expect(r.facts.r).toMatchObject({ same: false });
    expect(r.facts.r.detail).toMatch(/its se is 0.5 in facts.json but 0.012/);
    expect(r.facts.d.detail).toMatch(/was typed, not read from a table cell/);
  });
});

describe("reserved fact names (finding 7)", () => {
  it("refuses __proto__, constructor and prototype; a stored __proto__ key stays an ordinary key", () => {
    const w = ws();
    put(w, "exhibits/d.csv", "k,v\r\na,1\r\n");
    for (const name of ["__proto__", "constructor", "prototype"]) {
      expect(err(() => registerFacts(w, { add: [{ name, table: "exhibits/d.csv", where: { k: "a" }, column: "v", pack: [] }] })))
        .toMatch(/is reserved/);
    }
    fs.writeFileSync(path.join(w, "facts.json"), '{"__proto__": {"value": 1, "derivation": "x"}}');
    const F = readFacts(w);
    expect(Object.keys(F)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(F)).toBe(null);
  });
});

describe("True/False against numbers (finding 8)", () => {
  it("counts True as 1 in == and != as sum() does", () => {
    const t = parseTable("flag,w,txt\r\nTrue,10,True\r\nFalse,20,False\r\nTrue,30,x\r\n");
    const g = t.rows;
    const all = (s: string) => g.map((r, i) => evaluate(parse(s), { row: r, i, group: g, cache: new Map() }));
    expect(all("flag == 1")).toEqual([true, false, true]);
    expect(all("flag != 0")).toEqual([true, false, true]);
    expect(all("sum(w * (flag == 1))")[0]).toBe(40);
    expect(all("txt == 1")).toEqual([true, false, false]);
    expect(all('flag == "True"')).toEqual([true, false, true]);
    expect(all("isin(flag, 1)")).toEqual([true, false, true]);
  });
});

describe("compute writes nothing until every check passes; packs are checked (finding 9)", () => {
  it("refuses a malformed or unrelated pack and leaves the exhibit and lineage as they were", () => {
    const w = ws();
    put(w, "data/demo/t.csv", "year,v\r\n2020,1\r\n2024,2\r\n");
    compute(w, { inputs: { t: "data/demo/t.csv" }, steps: [{ filter: "year == 2020" }], save_as: "exhibits/p.csv" } as any);
    const before = [read(w, "exhibits/p.csv"), read(w, "exhibits/lineage.json")];
    for (const packs of [["BLS"], ["census_acs"]]) {
      expect(err(() => compute(w, { inputs: { t: "data/demo/t.csv" }, steps: [{ filter: "year == 2024" }], save_as: "exhibits/p.csv",
        packs } as any))).toMatch(/source pack ids look like|none of this step's inputs came from/);
      expect([read(w, "exhibits/p.csv"), read(w, "exhibits/lineage.json")]).toEqual(before);
    }
    expect(compute(w, { inputs: { e: "exhibits/p.csv" }, steps: [], save_as: "exhibits/p2.csv", packs: ["demo"] } as any).packs).toEqual(["demo"]);
  });

  it("refuses a fact's pack its source did not come from", () => {
    const w = ws();
    put(w, "data/demo/t.csv", "k,v\r\na,1\r\n");
    put(w, "data/other/t.csv", "k,v\r\na,2\r\n");
    expect(err(() => registerFacts(w, { add: [{ name: "x", table: "data/demo/t.csv", where: { k: "a" }, column: "v", pack: "other" }] })))
      .toMatch(/pack 'other' is not where data\/demo\/t.csv came from/);
    expect(err(() => registerFacts(w, { add: [{ name: "x", table: "data/demo/t.csv", where: { k: "a" }, column: "v" }], pack: "bls" })))
      .toMatch(/pack 'bls'/);
    registerFacts(w, { add: [{ name: "x", table: "data/demo/t.csv", where: { k: "a" }, column: "v" }] });
    expect(err(() => registerFacts(w, { derived: [{ name: "y", derivation: "x * 2", pack: "other" }] }))).toMatch(/facts its derivation uses/);
    expect(registerFacts(w, { derived: [{ name: "y", derivation: "x * 2" }] }).added.y.pack).toBe("demo");
  });
});

describe("paths stay in the workspace (finding 10)", () => {
  function outside(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "da-outside-"));
    fs.writeFileSync(path.join(d, "creds.csv"), "secret_col\r\nhunter2\r\n");
    return d;
  }

  it("refuses an input, a fact table and a rerun source behind a symlink out of the workspace", async () => {
    const w = ws(), out = outside();
    fs.mkdirSync(path.join(w, "data", "demo"), { recursive: true });
    fs.symlinkSync(path.join(out, "creds.csv"), path.join(w, "data/demo/t.csv"));
    expect(err(() => compute(w, { inputs: { t: "data/demo/t.csv" }, steps: [], save_as: "exhibits/leak.csv" } as any)))
      .toMatch(/will not read it: it leads outside the workspace/);
    expect(err(() => registerFacts(w, { add: [{ name: "x", table: "data/demo/t.csv", where: { secret_col: "hunter2" }, column: "secret_col" }] })))
      .toMatch(/will not read data\/demo\/t.csv/);
    fs.writeFileSync(path.join(w, "facts.json"), JSON.stringify({ x: { value: 1, source: "data/demo/t.csv", where: { a: "1" }, column: "b" } }));
    const r = await rerunWorkspace(w);
    expect(r.facts.x.same).toBe(false);
    expect(r.facts.x.detail).toMatch(/cannot be read/);
  });

  it("refuses to write through a symlinked folder or file, and replaces a hard link instead of writing through it", () => {
    const w = ws(), out = outside();
    put(w, "data/demo/t.csv", "k,v\r\na,1\r\n");
    fs.symlinkSync(out, path.join(w, "exhibits"));
    expect(err(() => compute(w, { inputs: { t: "data/demo/t.csv" }, steps: [], save_as: "exhibits/x.csv" } as any))).toMatch(/exhibits is a symlink/);
    expect(err(() => writeTable(w, { path: "exhibits/benchmark.csv", columns: ["measure", "period", "computed", "published", "source", "url",
      "accessed", "match"], rows: [] }))).toMatch(/exhibits is a symlink/);
    fs.symlinkSync(out, path.join(w, "published"));
    expect(err(() => writeTable(w, { path: "published/p.csv", columns: ["source_url", "accessed"], rows: [] }))).toMatch(/published is a symlink/);
    expect(fs.readdirSync(out)).toEqual(["creds.csv"]);
    // facts.json as a symlink to a file elsewhere
    const w2 = ws();
    put(w2, "exhibits/d.csv", "k,v\r\na,1\r\n");
    fs.symlinkSync(path.join(out, "creds.csv"), path.join(w2, "facts.json"));
    expect(err(() => registerFacts(w2, { add: [{ name: "x", table: "exhibits/d.csv", where: { k: "a" }, column: "v" }] }))).toMatch(/facts.json is a symlink/);
    expect(fs.readFileSync(path.join(out, "creds.csv"), "utf8")).toBe("secret_col\r\nhunter2\r\n");
    // a hard link: the workspace file is replaced, the other name keeps its bytes
    const w3 = ws();
    put(w3, "data/demo/t.csv", "k,v\r\na,1\r\n");
    fs.mkdirSync(path.join(w3, "exhibits"));
    fs.linkSync(path.join(out, "creds.csv"), path.join(w3, "exhibits/x.csv"));
    compute(w3, { inputs: { t: "data/demo/t.csv" }, steps: [], save_as: "exhibits/x.csv" } as any);
    expect(fs.readFileSync(path.join(out, "creds.csv"), "utf8")).toBe("secret_col\r\nhunter2\r\n");
  });

  it("cite refuses a references folder that is a symlink", async () => {
    const w = ws(), out = outside();
    fs.symlinkSync(out, path.join(w, "references"));
    await expect(cite(w, { url: "https://example.gov/x", id: "x", text: "hello" })).rejects.toThrow(/references is a symlink/);
    expect(fs.readdirSync(out)).toEqual(["creds.csv"]);
  });
});

describe("rerun workers share one budget (finding 11)", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of ["DATA_ANALYST_RERUN_WORKERS", "DATA_ANALYST_RERUN_KEEP_S", "DATA_ANALYST_RERUN_INLINE"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  function recipe(): string {
    const w = ws();
    put(w, "data/x/t.csv", "g,v\r\na,1\r\nb,2\r\n");
    compute(w, { inputs: { t: "data/x/t.csv" }, save_as: "exhibits/s.csv", steps: [{ groupby: ["g"], rollup: { t: "sum(v)" } }] } as any);
    return w;
  }

  it("sizes each worker's heap to its share of the budget", () => {
    process.env.DATA_ANALYST_RERUN_WORKERS = "3";
    expect(rerunWorkerLimit() * rerunWorkerHeapMb()).toBeLessThanOrEqual(Math.max(rerunHeapMb(), 256 * rerunWorkerLimit()));
    expect(rerunWorkerHeapMb()).toBeGreaterThanOrEqual(256);
  });

  it("runs at most the limit at once, queues the rest ('in progress'), and drops a workspace's job on request", async () => {
    delete process.env.DATA_ANALYST_RERUN_INLINE;
    process.env.DATA_ANALYST_RERUN_WORKERS = "1";
    const a = recipe(), b = recipe(), c = recipe();
    const ja = startRerun(a)!, jb = startRerun(b)!, jc = startRerun(c)!;
    expect(ja.worker).toBeDefined();
    expect(jb.worker).toBeUndefined();
    expect(rerunJobCounts()).toMatchObject({ running: 1, queued: 2 });
    const pending = await awaitRerun(b, Date.now()).catch((e) => e);
    expect(pending).toBeInstanceOf(RerunPending);
    expect(pending.queued).toBe(true);
    dropRerunJobs(c);                                          // a waiting job leaves the queue
    expect(rerunJobCounts().queued).toBe(1);
    await expect(jc.done.then(() => jc.error)).resolves.toBe("the rerun was stopped");
    expect((await awaitRerun(b, Date.now() + 60_000)).exhibits["exhibits/s.csv"].same).toBe(true);
    expect(ja.finished).toBeDefined();
    expect(startRerun(b)).toBe(jb);                           // kept
    dropRerunJobs(b);
    const again = startRerun(b)!;
    expect(again).not.toBe(jb);                                // forgotten: a new job
    dropRerunJobs(b);
    await again.done;
    dropRerunJobs(a);
    expect(rerunJobCounts()).toEqual({ running: 0, queued: 0, kept: 0 });
  }, 90_000);

  it("drops a running job's worker, and forgets finished jobs after the keep time", async () => {
    delete process.env.DATA_ANALYST_RERUN_INLINE;
    const a = recipe();
    const job = startRerun(a)!;
    expect(job.worker).toBeDefined();
    dropRerunJobs(a);
    await job.done;
    expect(job.error).toBe("the rerun was stopped");
    process.env.DATA_ANALYST_RERUN_KEEP_S = "0";
    const done = startRerun(a)!;
    await awaitRerun(a, Date.now() + 60_000);
    await new Promise((r) => setTimeout(r, 50));
    expect(startRerun(a)).not.toBe(done);
    dropRerunJobs(a);
  }, 90_000);
});

describe("private addresses (finding 12)", () => {
  it("refuses every spelling of a private, loopback, shared or reserved address", () => {
    for (const a of ["10.1.2.3", "127.0.0.1", "0.1.2.3", "100.64.0.1", "100.127.255.255", "169.254.169.254", "172.16.0.1", "192.168.1.1",
      "198.18.0.1", "198.19.255.255", "192.0.2.1", "224.0.0.1", "240.0.0.1", "255.255.255.255",
      "::", "::1", "[::1]", "::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1", "::FFFF:10.0.0.1", "::127.0.0.1",
      "::a9fe:a9fe", "::ffff:0:10.0.0.1", "64:ff9b::10.0.0.1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::1", "2002:a00:1::", "2002:7f00:1::1",
      "fc00::1", "fd12::1", "fe80::1%eth0", "ff02::1", "fec0::1", "2001:db8::1", "2001::1", "100::1", "not an address"]) {
      expect(privateAddress(a), a).toBe(true);
    }
    for (const a of ["8.8.8.8", "100.128.0.1", "198.20.0.1", "2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1"]) {
      expect(privateAddress(a), a).toBe(false);
    }
  });
});

describe("keys never reach a written file (finding 13)", () => {
  const KEY = "sk_live_FAKEKEY_0123456789abcdef";
  beforeAll(() => remember(KEY));

  it("scrubs write_table rows, cite text and URL, compute recipes and facts labels, and says so", async () => {
    const w = ws();
    const t = writeTable(w, { path: "published/p.csv", columns: ["v", "source_url", "accessed"],
      rows: [[KEY, `https://example.gov/?key=${KEY}`, "2026-01-01"]] }) as any;
    expect(read(w, "published/p.csv")).not.toContain(KEY);
    expect(read(w, "published/p.csv")).toContain("[REDACTED]");
    expect(t.notes.join(" ")).toMatch(/replaced with \[REDACTED\] in published\/p.csv/);

    const c = await cite(w, { url: `https://example.gov/page?api_key=${KEY}`, id: "pg", text: `The page says ${KEY}.` });
    expect(read(w, "references/pg.txt")).toBe("The page says [REDACTED].");
    expect(read(w, "references/opened.json")).not.toContain(KEY);
    expect(c.redacted).toEqual(["references/pg.txt", "references/opened.json"]);
    expect(c.sha256).toBe((await import("node:crypto")).createHash("sha256").update("The page says [REDACTED].").digest("hex"));

    put(w, "data/demo/t.csv", "k,v\r\na,1\r\n");
    const r = compute(w, { inputs: { t: "data/demo/t.csv" }, steps: [{ filter: `k != "${KEY}"` }], save_as: "exhibits/x.csv" } as any);
    expect(read(w, "exhibits/lineage.json")).not.toContain(KEY);
    expect(r.notes.join(" ")).toMatch(/exhibits\/lineage.json/);

    const f = registerFacts(w, { add: [{ name: "x", table: "exhibits/x.csv", where: { k: "a" }, column: "v", label: `v ${KEY}` }] });
    expect(read(w, "facts.json")).not.toContain(KEY);
    expect(f.notes.join(" ")).toMatch(/facts.json/);
    forget(KEY);
  });
});
