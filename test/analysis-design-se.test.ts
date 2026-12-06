/**
 * compute's design_se step (Taylor-linearized standard errors from strata, PSUs and a weight), checked against an
 * independent reference.
 *
 * The fixtures in test/fixtures/design_se/:
 *   synthetic.csv  a small stratified cluster sample (4 strata, PSU ids repeated across strata, two rows of weight 0,
 *                  two gaps in Y), made by make_synth.py there.
 *   apistrat.csv, apiclus1.csv  the California Academic Performance Index samples (a stratified sample of schools
 *                  and a one-stage cluster sample of school districts) as distributed in the data of R's survey package
 *                  (survey_4.4-2, data/api.rda), read with the Python package rdata by api_fixtures.py there; only
 *                  the columns used here are kept, with "." in names written "_", and the values exactly as stored.
 *   expected.json  every expected estimate and SE, written by reference.py there: samplics 0.6.1 (TaylorEstimator)
 *                  wherever it covers the case, checked inside the script against a separate numpy computation of
 *                  the same linearization; numpy alone for a difference of two domain means and for singleton strata
 *                  (samplics has no centered option). Run: python reference.py test/fixtures/design_se
 * The published values are checked as well: R's survey package documents the mean of api00 as 662.29 (SE 9.4089)
 * for apistrat with its fpc, 644.17 (SE 23.542) for apiclus1 with its fpc, the apiclus1 total of enroll as 3404940
 * (SE 932235), and, in its lonely.psu test output, SE 5.8058 (certainty) and 5.8281 (adjust) for apiclus1 with
 * districts as strata.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { rerunWorkspace } from "../src/analysis/rerun.js";
import { TOOLS } from "../src/analysis/tools.js";
import { readCsv } from "../src/core/tabular.js";
import type { Session } from "../src/session.js";
import { failure, isolate, newSession } from "./helpers.js";

beforeAll(() => isolate());

const FX = path.join(__dirname, "fixtures", "design_se");
const EXPECTED: Record<string, { estimate: number; se: number; n: number; df: number }> =
  JSON.parse(fs.readFileSync(path.join(FX, "expected.json"), "utf8"));

const compute = (s: Session, a: any) => TOOLS.find((t) => t.name === "compute")!.handler(s, a) as any;
const read = (s: Session, rel: string) => readCsv(fs.readFileSync(path.join(s.workspace, rel), "utf8")) as Record<string, string>[];

function put(s: Session, rel: string, body: string): void {
  const p = path.join(s.workspace, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}

function workspace(): Session {
  const s = newSession();
  for (const f of ["synthetic", "apistrat", "apiclus1"]) put(s, `data/ipums/${f}.csv`, fs.readFileSync(path.join(FX, `${f}.csv`), "utf8"));
  return s;
}

/** Agreement far beyond the 6 significant digits asked for. */
function close(got: string, want: number): void {
  expect(got).not.toBe("");
  const g = Number(got);
  expect(Math.abs(g - want)).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(want)));
}

/** The estimate, SE, MOE (95 percent), n and df of one output row against expected.json. */
function check(row: Record<string, string>, name: string, key: string): void {
  const e = EXPECTED[key];
  expect(e, key).toBeDefined();
  close(row[name], e.estimate);
  close(row[`${name}_se`], e.se);
  close(row[`${name}_moe`], 1.96 * e.se);
  expect(row[`${name}_n`]).toBe(String(e.n));
  expect(row.df).toBe(String(e.df));
}

const SYN = { weight: "WT", strata: "STRAT", psu: "PSU" };
const run = (s: Session, input: string, step: Record<string, unknown>, save = "exhibits/d.csv", before: unknown[] = []) =>
  compute(s, { inputs: { t: `data/ipums/${input}.csv` }, save_as: save, steps: [...before, step] });

describe("design_se against the reference", () => {
  it("gives totals, means, proportions, ratios and a difference on a stratified cluster sample", async () => {
    const s = workspace();
    const r = run(s, "synthetic", { design_se: { ...SYN, estimates: {
      total_x: "sum(WT * X)", mean_x: "sum(WT * X) / sum(WT)", wm_x: "weighted_mean(X, WT)",
      prop_flag: "sum(WT * (FLAG == 1)) / sum(WT)", ratio: "sum(WT * FLAG * X) / sum(WT * X)",
      diff: 'sum(WT * X * (G == "A")) / sum(WT * (G == "A")) - sum(WT * X * (G == "B")) / sum(WT * (G == "B"))' },
    also: { rows: "count()" } } });
    expect(r.summary.columns).toEqual(["total_x", "total_x_se", "total_x_moe", "total_x_n", "mean_x", "mean_x_se", "mean_x_moe",
      "mean_x_n", "wm_x", "wm_x_se", "wm_x_moe", "wm_x_n", "prop_flag", "prop_flag_se", "prop_flag_moe", "prop_flag_n",
      "ratio", "ratio_se", "ratio_moe", "ratio_n", "diff", "diff_se", "diff_moe", "diff_n", "rows", "df"]);
    const [row] = read(s, "exhibits/d.csv");
    check(row, "total_x", "synthetic.total_x");
    check(row, "mean_x", "synthetic.mean_x");
    check(row, "wm_x", "synthetic.mean_x");
    check(row, "prop_flag", "synthetic.prop_flag");
    check(row, "ratio", "synthetic.ratio_flagx_x");
    check(row, "diff", "synthetic.diff_mean_x_A_B");
    expect(row.rows).toBe("41");
    expect(r.notes).toEqual([
      "design_se: Taylor linearization, PSUs with replacement within strata: V = sum over strata of n_h/(n_h - 1) * sum " +
      "over PSUs of (z_hi - zbar_h)^2, z the linearized estimate summed to PSU totals; 4 strata (STRAT), 11 PSUs (PSU " +
      "within stratum), df = 7; weight WT; MOE = 1.96 * SE (95 percent)",
      "design_se: 2 rows with weight 0 stay in the design (their PSUs count) and are not counted in n"]);
    const rr = await rerunWorkspace(s.workspace);
    expect(Object.values(rr.exhibits).every((e) => e.same)).toBe(true);
  });

  it("estimates groups and a domain on the full design", () => {
    const s = workspace();
    const est = { total_x: "sum(WT * X)", mean_x: "sum(WT * X) / sum(WT)", prop_flag: "sum(WT * (FLAG == 1)) / sum(WT)" };
    const r = run(s, "synthetic", { groupby: ["G"], design_se: { ...SYN, estimates: est } });
    expect(r.notes[1]).toBe("design_se: groups and the domain are estimated on the full design (rows outside count as zero)");
    const rows = read(s, "exhibits/d.csv");
    expect(rows.map((x) => x.G)).toEqual(["A", "B", "C"]);
    for (const row of rows) for (const k of Object.keys(est)) check(row, k, `synthetic.by_G.${row.G}.${k}`);
    // the same through domain, and written into the estimate itself
    run(s, "synthetic", { design_se: { ...SYN, domain: 'G == "A"', estimates: est } }, "exhibits/a.csv");
    for (const k of Object.keys(est)) check(read(s, "exhibits/a.csv")[0], k, `synthetic.by_G.A.${k}`);
    run(s, "synthetic", { design_se: { ...SYN, estimates: { m: 'sum(WT * X * (G == "A")) / sum(WT * (G == "A"))' } } }, "exhibits/b.csv");
    const b = read(s, "exhibits/b.csv")[0];
    close(b.m, EXPECTED["synthetic.by_G.A.mean_x"].estimate);
    close(b.m_se, EXPECTED["synthetic.by_G.A.mean_x"].se);
    // a subset instead of a domain is refused: it would drop PSUs with no member of the group
    return failure(() => run(s, "synthetic", { design_se: { ...SYN, estimates: est } }, "exhibits/c.csv", [{ filter: 'G == "A"' }]))
      .then((f) => {
        expect(f.message).toContain("design_se needs every row of the survey file as fetched, but step 1 (filter) dropped 29 rows");
        expect(f.message).toContain("put it in groupby or domain");
      });
  });

  it("refuses a gap by default and leaves it out of the estimate with missing: exclude", async () => {
    const s = workspace();
    const est = { mean_y: "sum(WT * Y) / sum(WT)", ratio: "sum(WT * Y) / sum(WT * X)" };
    const f = await failure(() => run(s, "synthetic", { design_se: { ...SYN, estimates: est } }));
    expect(f.message).toContain('estimate mean_y: row 6 has a gap in Y: give missing: "exclude"');
    const r = run(s, "synthetic", { design_se: { ...SYN, estimates: est, missing: "exclude" } });
    const [row] = read(s, "exhibits/d.csv");
    check(row, "mean_y", "synthetic.mean_y_exclude");
    check(row, "ratio", "synthetic.ratio_y_x_exclude");
    expect(r.notes).toContain("design_se: estimate mean_y leaves out 2 rows with a gap (missing: exclude; the design kept)");
    run(s, "synthetic", { groupby: ["G"], design_se: { ...SYN, estimates: { mean_y: est.mean_y }, missing: "exclude" } }, "exhibits/g.csv");
    for (const g of read(s, "exhibits/g.csv")) check(g, "mean_y", `synthetic.by_G.${g.G}.mean_y_exclude`);
  });

  it("matches the stratified API sample (apistrat), with and without its fpc", () => {
    const s = workspace();
    const st = { weight: "pw", strata: "stype" };
    run(s, "apistrat", { design_se: { ...st, estimates: { mean: "sum(pw * api00) / sum(pw)", total: "sum(pw * enroll)",
      ratio: "sum(pw * api00) / sum(pw * api99)", prop: 'sum(pw * (sch_wide == "Yes")) / sum(pw)' } } });
    const [row] = read(s, "exhibits/d.csv");
    check(row, "mean", "apistrat.mean_api00");
    check(row, "total", "apistrat.total_enroll");
    check(row, "ratio", "apistrat.ratio_api00_api99");
    check(row, "prop", "apistrat.prop_sch_wide_yes");
    const r = run(s, "apistrat", { design_se: { ...st, fpc: "fpc", estimates: { mean: "weighted_mean(api00, pw)" } } }, "exhibits/f.csv");
    const [f] = read(s, "exhibits/f.csv");
    check(f, "mean", "apistrat.mean_api00_fpc");
    expect(Number(f.mean).toFixed(2)).toBe("662.29");
    expect(Number(f.mean_se).toFixed(4)).toBe("9.4089");
    expect(r.notes[0]).toContain("(z_hi - zbar_h)^2 * (1 - n_h/N_h) with N_h from fpc");
    expect(r.notes[0]).toContain("3 strata (stype), 200 PSUs (each row), df = 197");
    run(s, "apistrat", { groupby: ["awards"], design_se: { ...st, estimates: { mean: "sum(pw * api00) / sum(pw)" } } }, "exhibits/g.csv");
    for (const g of read(s, "exhibits/g.csv")) check(g, "mean", `apistrat.by_awards.${g.awards}.mean_api00`);
  });

  it("matches the one-stage cluster API sample (apiclus1)", () => {
    const s = workspace();
    run(s, "apiclus1", { design_se: { weight: "pw", psu: "dnum", estimates: { mean: "sum(pw * api00) / sum(pw)" } } });
    check(read(s, "exhibits/d.csv")[0], "mean", "apiclus1.mean_api00");
    const c = { weight: "pw", psu: "dnum", fpc: "fpc" };
    run(s, "apiclus1", { design_se: { ...c, estimates: { mean: "sum(pw * api00) / sum(pw)", total: "sum(pw * enroll)",
      ratio: "sum(pw * api_stu) / sum(pw * enroll)" } } }, "exhibits/f.csv");
    const [f] = read(s, "exhibits/f.csv");
    check(f, "mean", "apiclus1.mean_api00_fpc");
    check(f, "total", "apiclus1.total_enroll_fpc");
    check(f, "ratio", "apiclus1.ratio_apistu_enroll_fpc");
    expect([Number(f.mean).toFixed(2), Number(f.mean_se).toFixed(3)]).toEqual(["644.17", "23.542"]);
    expect([Math.round(Number(f.total)), Math.round(Number(f.total_se))]).toEqual([3404940, 932235]);
    run(s, "apiclus1", { groupby: ["stype"], design_se: { ...c, estimates: { mean: "sum(pw * api00) / sum(pw)" } } }, "exhibits/g.csv");
    const g = read(s, "exhibits/g.csv");
    expect(g.map((x) => x.stype)).toEqual(["E", "H", "M"]);
    for (const x of g) check(x, "mean", `apiclus1.by_stype.${x.stype}.mean_api00_fpc`);
  });

  it("handles a stratum with one PSU only as asked", async () => {
    const s = workspace();
    const d = { weight: "pw", strata: "dnum", estimates: { mean: "sum(pw * api00) / sum(pw)" } };
    const f = await failure(() => run(s, "apiclus1", { design_se: d }));
    expect(f.message).toContain("stratum with one PSU (dnum = 413): no variance can be measured within it");
    expect(f.message).toContain('singleton: "certainty"');
    const r = run(s, "apiclus1", { design_se: { ...d, singleton: "certainty" } }, "exhibits/c.csv");
    const [c] = read(s, "exhibits/c.csv");
    check(c, "mean", "apiclus1_by_dnum.mean_api00_certainty");
    expect(Number(c.mean_se).toFixed(4)).toBe("5.8058");
    expect(r.notes).toContain("design_se: 1 stratum with one PSU (413): certainty, adding no variance");
    for (const mode of ["centered", "adjust"]) {
      run(s, "apiclus1", { design_se: { ...d, singleton: mode } }, `exhibits/${mode}.csv`);
      const [x] = read(s, `exhibits/${mode}.csv`);
      check(x, "mean", "apiclus1_by_dnum.mean_api00_centered");
      expect(Number(x.mean_se).toFixed(4)).toBe("5.8281");
    }
    // a stratum the fpc says was taken whole adds no variance, and is no singleton problem
    put(s, "data/ipums/whole.csv", "h,p,w,y,N\r\n1,1,2,3,1\r\n2,1,1,5,4\r\n2,2,1,7,4\r\n");
    run(s, "whole", { design_se: { weight: "w", strata: "h", psu: "p", fpc: "N", estimates: { t: "sum(w * y)" } } }, "exhibits/w.csv");
    const [w] = read(s, "exhibits/w.csv");
    // stratum 2 alone: (1 - 2/4) * 2/1 * ((5 - 6)^2 + (7 - 6)^2) = 2
    expect([w.t, Number(w.t_se) ** 2]).toEqual(["18", 2.0000000000000004]);
  });
});

describe("design_se refusals", () => {
  const est = { m: "sum(WT * X) / sum(WT)" };
  const bad = async (s: Session, step: Record<string, unknown>, before: unknown[] = [], input = "synthetic") =>
    (await failure(() => run(s, input, step, "exhibits/x.csv", before))).message;

  it("refuses estimates it cannot linearize", async () => {
    const s = workspace();
    const de = (o: Record<string, unknown>) => ({ design_se: { ...SYN, ...o } });
    expect(await bad(s, de({ estimates: { m: "sum(X) / sum(WT)" } }))).toContain("sum(...) must be the weight WT times values that do not read it");
    expect(await bad(s, de({ estimates: { m: "sum(WT * WT)" } }))).toContain("sum(...) must be the weight WT");
    expect(await bad(s, de({ estimates: { m: "mean(WT * X)" } }))).toContain("mean() has no linearized standard error here");
    expect(await bad(s, de({ estimates: { m: "count()" } }))).toContain("count() has no linearized standard error here");
    expect(await bad(s, de({ estimates: { m: "sqrt(sum(WT * X))" } }))).toContain("sqrt() has no linearized standard error");
    expect(await bad(s, de({ estimates: { m: "X" } }))).toContain("reads X outside an aggregate");
    expect(await bad(s, de({ estimates: { m: "3" } }))).toContain("does not use the weight WT");
    expect(await bad(s, de({ estimates: { m: "weighted_mean(WT, X)" } }))).toContain("weighted_mean(x, WT) takes values x that do not read the weight");
    expect(await bad(s, de({ estimates: est, singleton: "drop" }))).toContain("singleton is one of fail, certainty, centered, adjust");
    expect(await bad(s, de({ estimates: est, missing: "drop" }))).toContain('missing is "fail" or "exclude"');
    expect(await bad(s, de({ estimates: est, confidence: 80 }))).toContain("confidence is 90, 95 (the default) or 99");
    expect(await bad(s, de({ estimates: est, bogus: 1 }))).toContain("unknown key(s) ['bogus']");
    expect(await bad(s, { design_se: { weight: "WT", estimates: est } })).toContain("name the design: strata and psu");
    expect(await bad(s, { design_se: { ...SYN, psu: "STRAT", estimates: est } })).toContain("different columns");
    expect(await bad(s, { groupby: ["WT"], ...de({ estimates: est }) })).toContain("the weight cannot be a groupby key");
    expect(await bad(s, { groupby: ["G"], ...de({ estimates: { G: "sum(WT)" } }) })).toContain("would name two columns");
    expect(await bad(s, de({ estimates: est, strata: "NOPE" }))).toContain("design_se: no column NOPE");
  });

  it("refuses a weight folded into a column, and design columns or rows changed after the fetch", async () => {
    const s = workspace();
    const de = { design_se: { ...SYN, estimates: { m: "sum(WX) / sum(WT)" } } };
    expect(await bad(s, de, [{ derive: { WX: "WT * X" } }])).toContain("estimate m reads WX, which was made from the weight WT in an " +
      "earlier step: so it would be weighted twice");
    expect(await bad(s, { design_se: { ...SYN, estimates: { m: "sum(WT * WX)" } } }, [{ derive: { WX: "WT * X" } }]))
      .toContain("estimate m reads WX, which was made from the weight WT");
    // a weight made in a step is allowed (it is checked for linearity), a stratum or PSU made in a step is not
    const ok = run(s, "synthetic", { design_se: { ...SYN, weight: "W2", estimates: { m: "sum(W2 * X) / sum(W2)" } } }, "exhibits/w2.csv",
      [{ derive: { W2: "WT / 2" } }]);
    expect(ok.status).toBe("ok");
    close(read(s, "exhibits/w2.csv")[0].m_se, EXPECTED["synthetic.mean_x"].se);
    expect(await bad(s, { design_se: { ...SYN, estimates: est } }, [{ derive: { STRAT: "STRAT % 2" } }]))
      .toContain("STRAT was made or changed in an earlier step");
    expect(await bad(s, { design_se: { ...SYN, strata: "S", estimates: est } }, [{ rename: { STRAT: "S" } }]))
      .toContain("S was made or changed in an earlier step");
    expect(await bad(s, { design_se: { ...SYN, estimates: est } }, [{ slice: 10 }])).toContain("step 1 (slice) dropped 31 rows");
    expect(await bad(s, { design_se: { ...SYN, estimates: est } }, [{ groupby: ["STRAT", "PSU"], rollup: { WT: "sum(WT)", X: "sum(X)" } }]))
      .toContain("step 1 (rollup) made new rows");
    // reordering and a filter that keeps every row are fine
    expect(run(s, "synthetic", { design_se: { ...SYN, estimates: est } }, "exhibits/o.csv", [{ orderby: ["-X"] }, { filter: "WT >= 0" }]).status).toBe("ok");
    close(read(s, "exhibits/o.csv")[0].m_se, EXPECTED["synthetic.mean_x"].se);
  });

  it("follows the rows through joins, concat and exhibits", async () => {
    const s = workspace();
    put(s, "data/ipums/strat.csv", "STRAT,LABEL\r\n1,one\r\n2,two\r\n3,three\r\n4,four\r\n");
    const step = { design_se: { ...SYN, estimates: est } };
    const go = (steps: unknown[], save: string, inputs: Record<string, string> = {}) => compute(s, { inputs: { t: "data/ipums/synthetic.csv",
      l: "data/ipums/strat.csv", ...inputs }, save_as: save, steps: [...steps, step] });
    expect(go([{ join: "l", on: ["STRAT"], how: "left" }], "exhibits/j.csv").status).toBe("ok");
    close(read(s, "exhibits/j.csv")[0].m_se, EXPECTED["synthetic.mean_x"].se);
    expect((await failure(() => go([{ join: "l", on: ["STRAT"] }], "exhibits/x.csv"))).message)
      .toContain('step 1 (join) can drop rows (use how: "left")');
    expect((await failure(() => go([{ as: "a" }, { concat: ["a"] }], "exhibits/x.csv"))).message).toContain("step 2 (concat) repeats the rows of data/ipums/synthetic.csv");
    expect((await failure(() => go([{ concat: ["u"] }], "exhibits/x.csv", { u: "data/ipums/synthetic.csv" }))).message)
      .toContain("step 1 (concat) repeats the rows of data/ipums/synthetic.csv");
    // an exhibit is not the survey file as fetched
    run(s, "synthetic", { derive: { Z: "X * 2" } }, "exhibits/e.csv");
    const f = await failure(() => compute(s, { inputs: { e: "exhibits/e.csv" }, save_as: "exhibits/x.csv", steps: [step] }));
    expect(f.message).toContain("input e is exhibits/e.csv, not a survey file as fetched");
  });

  it("refuses bad design values", async () => {
    const s = workspace();
    put(s, "data/ipums/neg.csv", "h,p,w,y\r\n1,1,2,3\r\n1,2,-1,5\r\n");
    put(s, "data/ipums/gap.csv", "h,p,w,y\r\n1,1,2,3\r\n,2,1,5\r\n");
    put(s, "data/ipums/fpc.csv", "h,p,w,y,N\r\n1,1,2,3,5\r\n1,2,1,5,6\r\n1,3,1,5,6\r\n");
    const d = { weight: "w", strata: "h", psu: "p", estimates: { t: "sum(w * y)" } };
    expect(await bad(s, { design_se: d }, [], "neg")).toContain("row 2: the weight w is -1, below 0");
    expect(await bad(s, { design_se: d }, [], "gap")).toContain("row 2: the stratum h is empty (a gap)");
    expect(await bad(s, { design_se: { ...d, fpc: "N" } }, [], "fpc")).toContain("fpc N differs within stratum h = 1");
    put(s, "data/ipums/fpc2.csv", "h,p,w,y,N\r\n1,1,2,3,0.5\r\n1,2,1,5,0.5\r\n");
    expect(await bad(s, { design_se: { ...d, fpc: "N" } }, [], "fpc2")).toContain("fewer than its 2 sampled PSUs");
  });
});

describe("design_se in the tool", () => {
  it("is described in the compute tool and the guide", () => {
    const t = TOOLS.find((x) => x.name === "compute")!;
    expect(t.description).toContain("design_se");
    const guide = fs.readFileSync(path.join(__dirname, "..", "guide", "references", "compute.md"), "utf8");
    expect(guide).toContain("design_se");
    expect(guide).toContain("singleton");
  });
});
