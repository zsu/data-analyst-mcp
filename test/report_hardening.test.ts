/**
 * Hardening of the report and answer audits: what an audit takes as evidence for a number, which numbers it reads,
 * the replication ZIP's member names, the page template, per-call notes, the audit record, and robustness against
 * malformed workspace files. Each block names the rule it holds. The sources are FAKE packs written by the test
 * ("alpha" allowed, "beta" definition_only); their data are synthetic numbers, no real source or response.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unzipSync, zipSync } from "fflate";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as A from "../src/report/audit_answer.js";
import * as AR from "../src/report/audit_report.js";
import { build, BuildError, fillTemplate, linkOrText, plainFile, scriptJson } from "../src/report/build_report.js";
import * as MA from "../src/report/method_audit.js";
import type { Result } from "../src/report/method_audit.js";
import * as PS from "../src/report/policyset.js";
import { serverVersion } from "../src/report/record.js";
import { scanFile } from "../src/report/scan_secrets.js";
import { TOOLS } from "../src/report/tools.js";
import { Session } from "../src/session.js";
import { isolate } from "./helpers.js";

const sha = (s: string | Buffer) => crypto.createHash("sha256").update(s).digest("hex");
function write(p: string, text: unknown): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof text === "string" || Buffer.isBuffer(text) ? text : JSON.stringify(text, null, 2));
}
/** What the cite tool saves: references/<id><ext> and its opened.json record. */
function snapshot(out: string, url: string, id: string, text: string, ext = ".html"): void {
  const rel = `references/${id}${ext}`;
  write(path.join(out, rel), text);
  const logp = path.join(out, "references", "opened.json");
  const log = fs.existsSync(logp) ? JSON.parse(fs.readFileSync(logp, "utf8")) : {};
  log[id] = { url, file: rel, sha256: sha(text), bytes: Buffer.byteLength(text), opened: "2026-10-20T12:00:00Z", via: "file", content_type: "" };
  write(logp, log);
}
/** What a fetch writes: data/<id>/checksums.json over every file of the folder. */
function checksums(dir: string): void {
  const files: Record<string, string> = {};
  for (const f of fs.readdirSync(dir, { recursive: true }) as string[]) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile() && f !== "checksums.json") files[f.replaceAll("\\", "/")] = sha(fs.readFileSync(p));
  }
  write(path.join(dir, "checksums.json"), { written: "2026-10-20T00:00:00Z", retrieved: "2026-10-20T00:00:00Z", algorithm: "sha256", files });
}
const fails = (r: Result[], check?: string) => r.filter(([c, ok]) => !ok && (check === undefined || c === check));
const msgs = (r: Result[], check?: string) => fails(r, check).map(([, , m]) => m);
const toks = (s: string) => A.answerNumbers(s).map((n) => n.tok);

// ---------------------------------------------------------------------- a quick-answer workspace that passes
const GOOD: any = {
  questions: [{ id: "period", question: "Which years?", asked: true, options: ["Last 10 years (recommended)", "Since 2000",
    "Don't know — decide for me"], answer: "Since 2000", assumption: "span" }],
  literature_search: [{ query: "wage trend methodology", date: "2026-10-20", tool: "WebSearch", found: ["hb"] }],
  references: [{ id: "hb", citation: "Test Agency, *Handbook*", url: "https://example.org/hb", accessed: "2026-10-20",
    opened: true, used_for: "trend", quote: "Trends in the series are estimated with a linear fit." }],
  assumptions: [{ parameter: "span", value: "Since 2000", basis: "user", evidence: "The user chose it.", question: "period" },
    { parameter: "trend", value: "Linear", basis: "precedent", evidence: "The agency fits linear trends [@hb]." }],
  data_needs: [{ id: "longer", data: "A longer series", improves: ["trend"], effect: "a tighter slope", how_to_get: "the agency", from_user: false }],
};
// the exhibit as compute would leave it: its recipe's entry in exhibits/lineage.json keeps its hash
const TREND = "year,slope\n2024,0.5\n";
const trendLineage = (text = TREND) => ({ "exhibits/trend.csv": { packs: ["bls"], tool: "compute", sha256: sha(text) } });
const FACTS: any = { slope: { value: 0.5, source: "exhibits/trend.csv", where: { year: "2024" }, column: "slope", pack: "bls", headline: true } };
const ANSWER = "The 2024 slope was 0.5 (BLS, retrieved 2026-10-20; subject to revision), the same as the published figure. " +
  "BLS.gov cannot vouch for the data or analyses derived from these data after the data have been retrieved from BLS.gov.\n";

let ws = "";
const P = (...p: string[]) => path.join(ws, ...p);
function answerWorkspace(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "da-harden-"));
  const j = (...p: string[]) => path.join(d, ...p);
  write(j("exhibits", "trend.csv"), TREND);
  write(j("exhibits", "lineage.json"), trendLineage());
  write(j("exhibits", "benchmark.csv"), "measure,period,computed,published,source\nslope,2024,0.5,0.5,Test Agency\n");
  write(j("decisions.json"), GOOD);
  write(j("facts.json"), FACTS);
  write(j("data", "bls", "request.json"), { source: "bls", route: "api_keyless", retrieved: "2026-10-20T00:00:00+00:00" });
  write(j("answer.md"), ANSWER);
  snapshot(d, "https://example.org/hb", "hb", "<p>Trends in the series are estimated with a linear fit.</p>");
  return d;
}
const auditAnswer = () => A.audit(ws, false, false);

describe("answer workspace", () => {
  beforeEach(() => {
    isolate();
    ws = answerWorkspace();
  });
  afterEach(() => fs.rmSync(ws, { recursive: true, force: true }));

  it("the baseline passes", async () => {
    expect(fails(await auditAnswer())).toEqual([]);
  });

  // 1a: a prose derivation is a number nobody can trace unless the audit can find the value in evidence
  it("a prose derivation fails unless a saved page or a fetched or computed CSV holds the value", async () => {
    const F = structuredClone(FACTS);
    F.est = { value: 98765, derivation: "estimated from national patterns", pack: "bls" };
    write(P("facts.json"), F);
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("est: the prose derivation"))).toBe(true);
    // a page saved with cite that shows it
    snapshot(ws, "https://example.org/t", "t1", "<td>Deaths</td><td>98,765</td>");
    F.est.derivation = "the agency's table [@t1]";
    write(P("facts.json"), F);
    let r = await auditAnswer();
    expect(fails(r, "facts")).toEqual([]);
    // a page that does not show it
    snapshot(ws, "https://example.org/t", "t1", "<td>Deaths</td><td>12,345</td>");
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("does not show"))).toBe(true);
    // a fetched table, unchanged since the fetch (its checksums.json)
    const tbl = "state,deaths\nOH,98765\n";
    write(P("data", "bls", "t.csv"), tbl);
    checksums(P("data", "bls"));
    F.est.derivation = "summed from data/bls/t.csv";
    write(P("facts.json"), F);
    r = await auditAnswer();
    expect(fails(r, "facts")).toEqual([]);
    // the same table edited after the fetch is no evidence
    write(P("data", "bls", "t.csv"), "state,deaths\nOH,98765\nPA,1\n");
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("est:"))).toBe(true);
    // an exhibit typed in with write_table is no evidence; one a recipe wrote (hash in lineage) is
    write(P("exhibits", "e.csv"), "x,y\na,98765\n");
    write(P("exhibits", "lineage.json"), { ...trendLineage(), "exhibits/e.csv": { packs: [], tool: "write_table", sha256: sha("x,y\na,98765\n") } });
    F.est.derivation = "from exhibits/e.csv";
    write(P("facts.json"), F);
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("est:"))).toBe(true);
    write(P("exhibits", "lineage.json"), { ...trendLineage(), "exhibits/e.csv": { packs: ["bls"], tool: "compute", sha256: sha("x,y\na,98765\n") } });
    expect(fails(await auditAnswer(), "facts")).toEqual([]);
  });

  // a table fact from exhibits/ rests on a table compute wrote, unchanged since (its hash in exhibits/lineage.json)
  it("a table fact from an exhibit compute did not write, or that changed since, fails", async () => {
    const fact = async () => msgs(await auditAnswer(), "facts").filter((m) => m.startsWith("slope:"));
    write(P("exhibits", "lineage.json"), {});
    expect((await fact()).some((m) => m.includes("not written by compute"))).toBe(true);
    write(P("exhibits", "lineage.json"), { "exhibits/trend.csv": { packs: ["bls"], tool: "write_table", sha256: sha(TREND) } });
    expect((await fact()).some((m) => m.includes("typed in with write_table"))).toBe(true);
    write(P("exhibits", "lineage.json"), { "exhibits/trend.csv": ["bls"] });
    expect((await fact()).some((m) => m.includes("no recorded hash"))).toBe(true);
    write(P("exhibits", "lineage.json"), trendLineage());
    write(P("exhibits", "trend.csv"), "year,slope\n2024,0.5\n2025,0.6\n");
    expect((await fact()).some((m) => m.includes("changed after compute wrote it"))).toBe(true);
    write(P("exhibits", "lineage.json"), trendLineage("year,slope\n2024,0.5\n2025,0.6\n"));
    expect(await fact()).toEqual([]);
  });

  it("an expression derivation is computed again; a mistyped one is never read as prose", async () => {
    const F = structuredClone(FACTS);
    F.dbl = { value: 1.0, derivation: "slope * 2", pack: "bls" };
    write(P("facts.json"), F);
    expect(fails(await auditAnswer(), "facts")).toEqual([]);
    F.dbl.value = 1.5;
    write(P("facts.json"), F);
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("its derivation slope * 2 gives"))).toBe(true);
    F.dbl = { value: 1.0, derivation: "slop * 2", pack: "bls" };
    write(P("facts.json"), F);
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("not registered: slop"))).toBe(true);
  });

  it("a standard error must name the cell it came from", async () => {
    const F = structuredClone(FACTS);
    write(P("exhibits", "trend.csv"), "year,slope,se\n2024,0.5,0.04\n");
    write(P("exhibits", "lineage.json"), trendLineage("year,slope,se\n2024,0.5,0.04\n"));
    F.slope.se = 0.04;
    write(P("facts.json"), F);
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("names no source cell"))).toBe(true);
    F.slope.se_source = { table: "exhibits/trend.csv", where: { year: "2024" }, column: "se" };
    write(P("facts.json"), F);
    expect(fails(await auditAnswer(), "facts")).toEqual([]);
    F.slope.se = 0.05;
    write(P("facts.json"), F);
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("se 0.05 vs exhibits/trend.csv"))).toBe(true);
    expect(MA.seProblem("x", { se: "0.1" }, null)).toContain("not a number");
  });

  // 1b: a published figure counts only when the cite tool's copy of its page shows it
  it("a benchmark's published figure must be on its page", async () => {
    write(P("exhibits", "benchmark.csv"), "measure,period,computed,published,source,url,accessed,match,note\n" +
      "slope,2024,0.5,0.5,BLS,https://x.gov/t,2026-10-21,yes,\nmedian,2025,769,770,BLS,https://x.gov/t,2026-10-21,no,rounded public file\n");
    write(P("answer.md"), ANSWER + "\nBLS publishes $770.\n");
    expect(msgs(await auditAnswer(), "answer").some((m) => m.includes("770"))).toBe(true);
    snapshot(ws, "https://x.gov/t", "xt", "<p>Median: $770</p>");
    expect(fails(await auditAnswer(), "answer")).toEqual([]);
  });

  it("a published/*.csv row must be on the page of its source_url", () => {
    write(P("published", "p.csv"), "state,employees,source_url,accessed\nMD,121612,https://example.org/p,2026-10-21\n");
    let r = MA.checkPublished(ws);
    expect(r[0][1]).toBe(false);
    expect(r[0][2]).toContain("121612 not on the page");
    snapshot(ws, "https://example.org/p", "p", "<td>Maryland</td><td>121,612</td>");
    r = MA.checkPublished(ws);
    expect(r[0][1]).toBe(true);
  });

  // 1c: every allowed number has a reason, and the verdict lists it
  it("audit_allow needs a reason per number and lists each", async () => {
    expect(MA.allowList({ audit_allow: "7" }).problems[0]).toContain("must be a list");
    expect(MA.allowList({ audit_allow: ["7"] }).problems[0]).toContain("reason");
    expect(MA.allowList({ audit_allow: [{ value: "7", reason: " " }] }).problems[0]).toContain("reason");
    expect(MA.allowList({ audit_allow: [{ reason: "x" }] }).problems.length).toBe(1);
    expect(MA.allowList({ audit_allow: [{ value: "7", reason: "the 7 regions the agency names" }] }))
      .toEqual({ entries: [{ value: "7", reason: "the 7 regions the agency names" }], problems: [] });
    write(P("answer.md"), ANSWER + "\nThe agency has 7 regions.\n");
    expect(fails(await auditAnswer(), "answer").length).toBeGreaterThan(0);
    write(P("decisions.json"), { ...GOOD, audit_allow: ["7"] });
    expect(msgs(await auditAnswer()).some((m) => m.includes("reason"))).toBe(true);
    write(P("decisions.json"), { ...GOOD, audit_allow: [{ value: "7", reason: "the 7 regions the agency names" }] });
    const r = await auditAnswer();
    expect(fails(r)).toEqual([]);
    expect(r.some(([, ok, m]) => ok && m.includes("audit_allow: 7 (the 7 regions the agency names)"))).toBe(true);
    write(P("decisions.json"), { ...GOOD, audit_allow: { "7": "x" } });       // not a list: a failure, not a crash
    expect(fails(await auditAnswer()).length).toBeGreaterThan(0);
  });

  // 8: checksums of the fetched data
  it("checks data folders against checksums.json and request.json", async () => {
    const tbl = "a,b\n1,2\n";
    write(P("data", "bls", "t.csv"), tbl);
    checksums(P("data", "bls"));
    expect(fails(await auditAnswer())).toEqual([]);
    write(P("data", "bls", "t.csv"), "a,b\n1,3\n");                           // changed after the fetch
    expect(fails(await auditAnswer()).some(([c, , m]) => m.includes("data/bls"))).toBe(true);
    write(P("data", "bls", "t.csv"), tbl);
    write(P("data", "bls", "planted.csv"), "year,v\n2024,0.5\n");             // added after the fetch, used as a source
    const F = structuredClone(FACTS);
    F.slope.source = "data/bls/planted.csv";
    F.slope.column = "v";
    write(P("facts.json"), F);
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("added after the fetch"))).toBe(true);
    // no record: not verifiable, said so (not silently passed); request.json's table hashes are still checked
    fs.rmSync(P("data", "bls", "checksums.json"));
    fs.rmSync(P("data", "bls", "planted.csv"));
    write(P("facts.json"), FACTS);
    write(P("data", "bls", "request.json"), { source: "bls", retrieved: "2026-10-20T00:00:00+00:00", tables: [{ file: "t.csv", sha256: sha(tbl) }] });
    let r = await auditAnswer();
    expect(fails(r)).toEqual([]);
    expect(r.some(([, ok, m]) => ok && m.includes("not verifiable"))).toBe(true);
    write(P("data", "bls", "t.csv"), "a,b\n9,9\n");
    r = await auditAnswer();
    expect(fails(r).some(([, , m]) => m.includes("t.csv"))).toBe(true);
  });

  // 11: malformed files give failures, not crashes; checkOpened's file goes through the workspace guard
  it("malformed records are failures, not crashes", async () => {
    write(P("facts.json"), { slope: "0.5" });
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("not a fact record"))).toBe(true);
    write(P("facts.json"), { slope: { ...FACTS.slope, source: ["x"] } });
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("source must be"))).toBe(true);
    fs.mkdirSync(P("exhibits", "dir.csv"));
    write(P("facts.json"), { slope: { ...FACTS.slope, source: "exhibits/dir.csv" } });
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("not a file"))).toBe(true);
    write(P("facts.json"), { slope: { ...FACTS.slope, source: "../outside.csv" } });
    expect(msgs(await auditAnswer(), "facts").some((m) => m.includes("outside the workspace"))).toBe(true);
    write(P("facts.json"), "[1, 2]");
    expect(fails(await auditAnswer(), "facts").length).toBeGreaterThan(0);
    // a snapshot record pointing outside the workspace is not a snapshot
    write(P("facts.json"), FACTS);
    const log = JSON.parse(fs.readFileSync(P("references", "opened.json"), "utf8"));
    log.hb.file = "../../etc/hostname";
    write(P("references", "opened.json"), log);
    expect(typeof MA.snapshot(ws, "hb")).toBe("string");
    expect(fails(await auditAnswer()).length).toBeGreaterThan(0);
  });

  // 8: the audit record, the replication line and the "passed on" summary
  it("the audit_answer tool writes an audit record", async () => {
    const tool = TOOLS.find((t) => t.name === "audit_answer")!;
    const r: any = await tool.handler(new Session(undefined, ws), { answer: ANSWER });
    expect(r.summary).toBe("AUDIT PASSED");
    expect(r.replication).toBe("not run");
    expect(r.report).toContain("replication: not run");
    expect(r.report).toContain("passed on");
    expect(r.report.trimEnd().endsWith("AUDIT PASSED")).toBe(true);
    expect(r.answer_sha256).toBe(sha(fs.readFileSync(P("answer.md"))));
    expect(path.dirname(r.audit_record)).toBe(P("audit"));
    const rec = JSON.parse(fs.readFileSync(r.audit_record, "utf8"));
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
    expect(rec.server_version).toBe(pkg.version);
    expect(serverVersion()).toBe(pkg.version);
    expect(rec.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(rec.verdict).toBe("AUDIT PASSED");
    expect(rec.replication).toBe("not run");
    expect(rec.answer_sha256).toBe(r.answer_sha256);
    expect(rec.files["facts.json"]).toBe(sha(fs.readFileSync(P("facts.json"))));
    expect(rec.data_folders.bls.status).toContain("not verifiable");
    expect(rec.checks.every((c: any) => c.status === "PASS" && c.check && c.message)).toBe(true);
    expect(rec.bases.some((b: any) => b.item === "slope" && b.basis === "table cell")).toBe(true);
    expect(fs.readFileSync(P("audit", "latest-answer.json"), "utf8")).toBe(fs.readFileSync(r.audit_record, "utf8"));
    const r2: any = await tool.handler(new Session(undefined, ws), { answer: ANSWER });
    expect(r2.audit_record).not.toBe(r.audit_record);                       // one record per call
  });

  // 7: the answer check is not quadratic
  it("scans a long run of digits and commas for dollar amounts in linear time", () => {
    const t = Date.now();
    expect(A.dollarComparisons("1,".repeat(20000))).toEqual([]);
    expect(Date.now() - t).toBeLessThan(200);
    expect(A.dollarComparisons("Spending was 1,200 dollars in 2019 and rose to 1,500 dollars in 2024.")).toHaveLength(1);
  });

  it("checks a 200 KB answer in under 3 seconds", () => {
    const text = Array.from({ length: 8000 }, (_, i) => `Ohio fell ${i + 0.5} percent`).join(", ") + ".\n";
    expect(text.length).toBeGreaterThan(200_000);
    write(P("answer.md"), text);
    const facts: any = {};
    for (let i = 0; i < 50; i++) facts[`f${i}`] = { value: -(i + 0.5) / 100, fmt: "pct:1", label: "Ohio rate", where: { state: "Ohio" } };
    const t0 = Date.now();
    A.checkAnswer(ws, facts, GOOD);
    expect(Date.now() - t0).toBeLessThan(3000);
    const t1 = Date.now();
    A.answerNumbers("H.R. 1" + ", 1".repeat(20000) + " bills");             // a long blanked line: no backtracking
    expect(Date.now() - t1).toBeLessThan(3000);
  });
});

// 6: notes and bases belong to one call
describe("per-call audit trail", () => {
  it("concurrent trails never mix", async () => {
    const t1 = MA.newTrail(), t2 = MA.newTrail();
    const tick = () => new Promise((r) => setTimeout(r, 5));
    await Promise.all([
      MA.withTrail(t1, async () => { MA.note("one-a"); await tick(); MA.note("one-b"); }),
      MA.withTrail(t2, async () => { await tick(); MA.note("two-a"); MA.basis("facts", "x", "table cell"); }),
    ]);
    expect(t1.notes).toEqual(["one-a", "one-b"]);
    expect(t2.notes).toEqual(["two-a"]);
    expect(t1.bases).toEqual([]);
    MA.note("outside any call");                                            // dropped, never shared
    expect([...t1.notes, ...t2.notes]).not.toContain("outside any call");
  });

  it("two audits at once keep their own notes", async () => {
    isolate();
    const a = answerWorkspace(), b = answerWorkspace();
    checksums(path.join(b, "data", "bls"));                                  // b verifiable, a not
    const ta = MA.newTrail(), tb = MA.newTrail();
    await Promise.all([MA.withTrail(ta, () => A.audit(a, false, false)), MA.withTrail(tb, () => A.audit(b, false, false))]);
    expect(ta.notes.filter((n) => n.includes("not verifiable")).length).toBe(1);
    expect(tb.notes.some((n) => n.includes("not verifiable"))).toBe(false);
    expect(ta.notes.filter((n) => n.startsWith("assumption bases")).length).toBe(1);
    expect(tb.notes.filter((n) => n.startsWith("assumption bases")).length).toBe(1);
    for (const d of [a, b]) fs.rmSync(d, { recursive: true, force: true });
  });
});

// 2: the numbers a reader sees are the numbers the audit reads
describe("number extraction", () => {
  it("reads ranges, multipliers, scientific notation and decimal commas", () => {
    expect(toks("Unemployment was 12.3-15.8 percent across states.")).toEqual(["12.3", "15.8 percent"]);
    expect(toks("Unemployment was between 12.3 and 15.8 percent.")).toEqual(["12.3", "15.8 percent"]);
    expect(toks("Unemployment was about 12.3 to 15.8 percent.")).toEqual(["12.3", "15.8 percent"]);
    expect(toks("Costs rose 42-fold; costs are 3.7x higher.")).toEqual(["42-fold", "3.7x"]);
    expect(toks("There were 4.2e9 cases.")).toEqual(["4.2e9"]);
    expect(toks("Rates: 12.5 % and 4,5 percent.")).toEqual(["12.5 %", "4,5 percent"]);
    expect(AR.hardNumbers("Unemployment was about 12.3 to 15.8 percent.", new Set())).toEqual(["12.3", "15.8"]);
  });

  it("does not take a statistic for a date, a critical value or a confidence level", () => {
    expect(toks("In May 7.5 percent of workers were unemployed.")).toEqual(["7.5 percent"]);
    expect(toks("In June 18 percent of firms closed.")).toEqual(["18 percent"]);
    expect(toks("The rate was 1.96 percent.")).toEqual(["1.96 percent"]);
    expect(toks("Taxes fell by 99 percent margin.")).toEqual(["99 percent"]);
    expect(toks("A 95 percent confidence interval; 9.9% (90 percent margin of error).")).toEqual(["9.9%"]);
    expect(toks("On May 7, 2025 the office closed.")).toEqual([]);
  });

  it("reads numbers however they are written", () => {
    expect(toks("Ohio had `98765` deaths.")).toEqual(["98765"]);
    expect(toks("the `65 or more` band")).toEqual([]);                      // a band label is a name
    expect(toks("Ohio had {{98,765}} deaths.")).toEqual(["98,765"]);
    expect(toks("Ohio had &#57;&#56;&#44;&#55;&#54;&#53; deaths.")).toEqual(["98,765"]);
    expect(toks("Ohio had 98&#44;765 deaths.")).toEqual(["98,765"]);
    expect(toks("Ohio had ９８,７６５ deaths.")).toEqual(["98,765"]);
    expect(toks("Ohio had 98\u200b765 deaths.")).toEqual(["98765"]);
    expect(toks("| 42.5 | Ohio |\n|---|---|\n| 17.3 | Utah |")).toEqual(["42.5", "17.3"]);   // a first column of values
    expect(AR.hardNumbers("Ohio had {{deaths_oh}} deaths.", new Set())).toEqual([]);            // report: a valid placeholder
    expect(AR.hardNumbers("Ohio had {{98,765}} deaths.", new Set())).toEqual(["98,765"]);     // but not a number in braces
  });

  it("reads both sides of a ratio and a fraction as one number; a clock time is not a statistic", () => {
    const vals = (s: string) => A.answerNumbers(s).map((n) => [n.tok, n.num]);
    expect(vals("The odds were 3:7 against.")).toEqual([["3", 3], ["7", 7]]);
    expect(vals("A ratio of 2.4:1 held.")).toEqual([["2.4", 2.4]]);
    expect(vals("It took 4 1/2 years.")).toEqual([["4 1/2", 4.5]]);
    expect(vals("It took 4½ years.")).toEqual([["4 1/2", 4.5]]);         // never "41/2"
    expect(vals("About 3/4 of households; ½ of firms.")).toEqual([["3/4", 0.75], ["1/2", 0.5]]);
    expect(vals("The office opens at 10:30 a.m., closes at 9:05.")).toEqual([]);
    expect(vals("On 3/4 the office closed; open 24/7.")).toEqual([]);
  });

  it("takes a 1789-2100 integer for a year only from its context", () => {
    expect(toks("There were 1950 deaths.")).toEqual(["1950"]);
    expect(toks("Deaths reached 2048 last year.")).toEqual(["2048"]);
    expect(toks("Ohio recorded 1950 overdose deaths in 2017.")).toEqual(["1950"]);
    expect(toks("Since 2010 the rate held; 2017 dollars; 2019-2021; (Smith et al. 2019).")).toEqual([]);
    expect(AR.hardNumbers("A total of 1875 people died in 2017.", new Set())).toEqual(["1875"]);
  });
});

// 5: the page template and links
describe("html injection", () => {
  it("fills the template in one pass and keeps embedded JSON inside its script", () => {
    const tpl = "<title>__TITLE__</title><main><!--__BODY__--></main><script>const D=/*__DATA__*/null;</script>";
    const page = fillTemplate(tpl, { __TITLE__: "A <!--__BODY__--> title", "<!--__BODY__-->": "<p>__TITLE__</p>",
      "/*__DATA__*/null": scriptJson({ s: "</script><script>alert(1)</script>\u2028" }) });
    expect(page).toContain("<title>A <!--__BODY__--> title</title>");      // a value is never substituted again
    expect(page).toContain("<p>__TITLE__</p>");
    expect(page.match(/<\/script>/g)!.length).toBe(1);
    expect(page).not.toContain("\u2028");
    expect(JSON.parse(scriptJson({ s: "</script>&\u2028" }))).toEqual({ s: "</script>&\u2028" });
  });

  it("links only http(s) and finds every external load", () => {
    expect(linkOrText("javascript:alert(1)")).not.toContain("href");
    expect(linkOrText("data:text/html,x")).not.toContain("href");
    expect(linkOrText("https://example.org/a?b=1&c=2")).toContain("href='https://example.org/a?b=1&amp;c=2'");
    expect(AR.externalLoads("<img src=https://evil.example/x.png>").length).toBe(1);
    expect(AR.externalLoads("<img src='//evil.example/x.png'>").length).toBe(1);
    expect(AR.externalLoads("<link rel=stylesheet href=https://e.example/a.css>").length).toBe(1);
    expect(AR.externalLoads("<style>@import url(https://e.example/a.css)</style>").length).toBe(1);
    expect(AR.externalLoads("<a href='https://example.org'>a link is not a load</a>")).toEqual([]);
  });
});

// 4: ZIP member names
describe("member names", () => {
  it("normalizes names and refuses absolute or parent paths", () => {
    expect(PS.safeName("./data/a.csv")).toBe("data/a.csv");
    expect(PS.safeName("data//x/../a.csv")).toBe("data/a.csv");
    for (const bad of ["../a.csv", "a/../../b", "/etc/passwd", "C:/x", "C:\\x", "", "a\u0000b", 3]) expect(PS.safeName(bad)).toBeNull();
  });
});

// ---------------------------------------------------------------------- a two-source report workspace
const POLICIES: Record<string, any> = {
  alpha: {
    id: "alpha", title: "Alpha Test Statistics", agency: "Alpha Test Agency", depth: "standard", domains: ["test"],
    homepage: "https://example.org/alpha",
    auth: { env: "ALPHA_TEST_API_KEY", required: "optional", placement: "query", param: "api_key",
      signup_url: "https://example.org/alpha/key", echoes_key: false },
    limits: { rps: 1 },
    routes: { api: { base: "https://example.org/alpha/api", probe: "https://example.org/alpha/api", hosts: ["example.org"] },
      manual: { how: "Download the CSV from the test page and upload it." } },
    cache: { mode: "run_only", why: "test" },
    redistribution: { mode: "allowed", why: "Synthetic test source (public domain).",
      withhold: { meta: "series.csv", key: "series_id", column: "copyright", values: ["copyrighted"] } },
    notices: ["This product uses the Alpha Test API but is not endorsed or certified by the Alpha Test Agency."],
    citation: "Alpha Test Agency, {dataset}, retrieved {retrieved_long}.",
  },
  beta: {
    id: "beta", title: "Beta Test Survey", agency: "Beta Test Center", depth: "deep", domains: ["test"], homepage: "https://example.org/beta",
    auth: { env: "BETA_TEST_API_KEY", required: "required", placement: "header", param: "Authorization",
      signup_url: "https://example.org/beta/key", echoes_key: true },
    limits: { rps: 1 },
    routes: { api: { base: "https://example.org/beta/api", probe: "https://example.org/beta/api", hosts: ["example.org"] },
      manual: { how: "Build the same extract on the test website and download the CSV." } },
    cache: { mode: "run_only", why: "test" },
    redistribution: { mode: "definition_only", why: "Synthetic stand-in for terms that forbid sharing extracts.",
      microdata_globs: ["*_extract.csv", "*.dat"], package_include: ["request.json", "README.md", "codebook.csv"] },
    notices: ["Beta Test Survey data are used under terms that forbid redistributing the extract."],
    citation: "Beta Test Center, {dataset}, retrieved {retrieved_long}.",
  },
};
const REPORT: any = {
  mode: "report",
  title: "Alpha Rates and Beta Employment, 2022 to 2024",
  subtitle: "A synthetic two-source report used to test the report chain",
  date: "2026-10-20",
  sources: ["alpha", "beta"],
  request: "Build a test report from two fake sources.",
  at_a_glance: {
    text: "This test report examines a synthetic alpha rate from 2022 to 2024 and synthetic employment by group.",
    findings: [
      { lead: "Alpha Rates.", text: "The alpha rate reached {{alpha_last}} in 2024, a preliminary value." },
      { lead: "Change Over Time.", text: "The rate rose by {{alpha_change}} from 2022 to 2024." },
      { lead: "Beta Employment.", text: "The employment rate was {{beta_rate_x}} in group X and {{beta_rate_y}} in group Y." }] },
  notes_page: ["Unless otherwise indicated, all years are calendar years.",
    "Numbers in the text and exhibits may not add up to totals because of rounding.",
    "The data are the vintage retrieved in October 2026; both test sources revise their data."],
  introduction: { text: "The alpha rate was {{alpha_first}} in 2022 and {{alpha_last}} in 2024, a preliminary value that the agency revises.",
    subsections: [{ heading: "How Did the Alpha Rate Change?", body: "The rate rose by {{alpha_change}} over the period." },
      { heading: "What Data Were Used?", body: "The report uses two synthetic sources built for this test." }] },
  sections: [
    { heading: "Alpha Rates", body: "The alpha rate rose from {{alpha_first}} in 2022 to {{alpha_last}} in 2024, a preliminary value (see Exhibit 1).", exhibits: [1] },
    { heading: "Beta Employment", body: "Employment differed by group (see Exhibit 2).", exhibits: [2] }],
  exhibits: [
    { title: "Alpha Rate, 2022 to 2024", subtitle: "Percent",
      text: "The alpha rate climbed in each year. The latest value, {{alpha_last}}, is preliminary.",
      data: "exhibits/exhibit_1.csv", chart: { type: "line", x: "year", y: "value", format: "pct100", decimals: 1 },
      notes: "The latest value is preliminary.", source: "Analyst calculations using data from the Alpha Test Agency." },
    { title: "Employment Rate by Group, 2024", subtitle: "Percent",
      text: "Group X had a higher employment rate ({{beta_rate_x}}) than group Y ({{beta_rate_y}}).",
      data: "exhibits/exhibit_2.csv", chart: { type: "column", x: "group", y: "rate", format: "pct", decimals: 0 },
      notes: "Rates are unweighted shares of the synthetic extract.", source: "Analyst calculations using data from the Beta Test Center." }],
  methods: ["The alpha series is the vintage retrieved from the test API; the agency revises it [@alpha_doc].",
    "The beta extract stays in the analysis folder; only its definition is shared."],
  assumptions: [{ parameter: "Year basis", value: "Calendar years", basis: "precedent",
    evidence: "The test documentation reports calendar years [@alpha_doc]." }],
  references: [{ id: "alpha_doc", label: "Alpha 2026", citation: "Alpha Test Agency, *Test Documentation* (2026)",
    url: "https://example.org/alpha/doc", accessed: "2026-10-20", opened: true, quote: "The alpha rate is reported for calendar years." }],
  about: "This document was prepared to test the report chain of data-analyst-mcp.",
  data_files: [{ label: "Alpha observations (CSV)", path: "data/alpha/obs.csv" }, { label: "Beta codebook (CSV)", path: "data/beta/codebook.csv" }],
  clearance: [{ source: "alpha", key: "C9", basis: "synthetic test series, not cleared", redistribute: false }],
};

const DECISIONS = {
  questions: [{ id: "year_basis", question: "Calendar or fiscal years?",
    options: ["Calendar years (recommended)", "Fiscal years", "Don't know — decide for me"],
    asked: true, answer: "dont_know", how: "skipped", resolution: "Calendar years", assumption: "Year basis" }],
  literature_search: [{ query: "alpha rate methodology", date: "2026-10-20", tool: "WebSearch", found: ["alpha_doc"] }],
  data_needs: [{ id: "alpha_pub", data: "The agency's published alpha table", improves: ["Alpha rate"],
    effect: "a benchmark for the headline rate", how_to_get: "the Alpha Test Agency release page", from_user: false }],
};
const BENCHMARK = "measure,period,computed,published,source,url,accessed\nAlpha rate,2024,5.25,not checked,Alpha Test Agency,,\n";
const EXHIBIT_1 = "year,date,value\r\n2022,2022-01-01,4.0\r\n2023,2023-01-01,4.5\r\n2024,2024-01-01,5.25\r\n";
const EXHIBIT_2 = "group,rate\r\nX,0.75\r\nY,0.5\r\n";
const RFACTS = {
  alpha_first: { value: 4.0, source: "exhibits/exhibit_1.csv", where: { year: "2022" }, column: "value", fmt: "pct100:1",
    label: "Alpha rate, 2022", pack: "alpha", text: "4.0 percent" },
  alpha_last: { value: 5.25, source: "exhibits/exhibit_1.csv", where: { year: "2024" }, column: "value", fmt: "pct100:1",
    label: "Alpha rate, 2024", pack: "alpha", preliminary: true, headline: true, text: "5.3 percent" },
  alpha_change: { value: 1.25, derivation: "alpha_last - alpha_first", fmt: "pp100:1", label: "Change in the alpha rate",
    pack: "alpha", text: "1.3 percentage points" },
  beta_rate_x: { value: 0.75, source: "exhibits/exhibit_2.csv", where: { group: "X" }, column: "rate", fmt: "pct:0",
    label: "Employment rate, group X", pack: "beta", text: "75 percent" },
  beta_rate_y: { value: 0.5, source: "exhibits/exhibit_2.csv", where: { group: "Y" }, column: "rate", fmt: "pct:0",
    label: "Employment rate, group Y", pack: "beta", text: "50 percent" },
};

let tmp = "", out = "";
function makeOut(o: string): void {
  const j = (...p: string[]) => path.join(o, ...p);
  write(j("data", "alpha", "obs.csv"), "series_id,date,value\nA1,2022-01-01,4.0\nA1,2023-01-01,4.5\nA1,2024-01-01,5.25\nC9,2024-01-01,99\n");
  write(j("data", "alpha", "series.csv"), "series_id,title,units,frequency,copyright,citation\n" +
    'A1,Alpha rate,Percent,Annual,public_domain,"Alpha Test Agency, Alpha rate [A1]."\n' +
    'C9,Copyrighted index,Index,Annual,copyrighted,"Owner, Copyrighted index [C9]."\n');
  write(j("data", "alpha", "raw", "A1_resp.json"), { note: "synthetic" });
  write(j("data", "alpha", "raw", "C9_resp.json"), { note: "synthetic" });
  write(j("data", "alpha", "README.md"), "# Alpha Test Statistics: downloaded data (synthetic)\n");
  write(j("data", "alpha", "request.json"), { source: "alpha", spec: { description: "alpha test", requests: [{ name: "obs", endpoint: "obs" }] },
    route: "api", acquired: "api", retrieved: "2026-10-01T12:00:00+00:00", vintage: "latest", latest_period: "2024 M01",
    requests: [{ url: "https://example.org/alpha/api/obs" }], tables: [{ name: "obs", file: "obs.csv", rows: 4, columns: ["series_id", "date", "value"] }] });
  write(j("data", "beta", "person_extract.csv"), "id,group,employed\n1,X,1\n2,X,1\n3,X,0\n4,X,1\n5,Y,1\n6,Y,0\n7,Y,0\n8,Y,1\n");
  write(j("data", "beta", "codebook.csv"), "variable,label\ngroup,Synthetic group\nemployed,Employed\n");
  write(j("data", "beta", "README.md"), "# Beta Test Survey extract (synthetic)\n");
  write(j("data", "beta", "request.json"), { source: "beta", spec: { description: "beta extract", samples: ["s1"], variables: ["group"] },
    route: "manual_download", retrieved: "2026-10-02T00:00:00+00:00" });
  write(j("manual_download", "beta", "INSTRUCTIONS.md"), "# How to download the beta extract\n");
  // the manual bundle's manifest: the reproduce scripts are built from its items (the request built in)
  write(j("manual_download", "manifest.json"), { items: [{ source: "beta", name: "extract", filename: "beta_extract.csv", method: "GET",
    url: "https://example.org/beta/api/extract?samples=s1&variables=group", needs_key: true, key_env: "BETA_TEST_API_KEY",
    signup_url: "https://example.org/beta/key", key_header: "Authorization", key_prefix: "", note: "", optional: false }] });
  write(j("exhibits", "exhibit_1.csv"), EXHIBIT_1);
  write(j("exhibits", "exhibit_2.csv"), EXHIBIT_2);
  write(j("exhibits", "lineage.json"), {
    "exhibits/exhibit_1.csv": { packs: ["alpha"], tool: "compute", inputs: { obs: { path: "data/alpha/obs.csv", sha256: sha(fs.readFileSync(j("data", "alpha", "obs.csv"))) } },
      steps: [{ filter: "series_id == 'A1'" }], sha256: sha(EXHIBIT_1) },
    "exhibits/exhibit_2.csv": { packs: ["beta"], tool: "compute", inputs: { m: { path: "data/beta/person_extract.csv", sha256: "x" } },
      steps: [{ groupby: ["group"] }], sha256: sha(EXHIBIT_2) } });
  write(j("facts.json"), RFACTS);
  write(j("report.json"), REPORT);
  write(j("decisions.json"), DECISIONS);
  write(j("exhibits", "benchmark.csv"), BENCHMARK);
  snapshot(o, "https://example.org/alpha/doc", "alpha_doc", "# Test Documentation\n\nThe alpha rate is reported for calendar years.\n", ".md");
}

let n = 0;
/** A fresh copy of the built workspace. */
function copyOut(): string {
  const dst = path.join(tmp, `c${n++}`);
  fs.cpSync(out, dst, { recursive: true, preserveTimestamps: true });
  return dst;
}
const auditOf = (o: string) => AR.audit(path.join(o, "report.json"), undefined, false, false);
const rjson = (o: string) => JSON.parse(fs.readFileSync(path.join(o, "report.json"), "utf8"));

describe("report workspace", () => {
  beforeAll(() => {
    isolate();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "da-harden-report-"));
    const src = path.join(tmp, "sources");
    for (const [sid, pol] of Object.entries(POLICIES)) write(path.join(src, sid, "policy.json"), pol);
    PS.setSourcesDir(src);
    out = path.join(tmp, "out");
    makeOut(out);
    build(path.join(out, "report.json"));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("the baseline passes and lists every clearance with its basis", async () => {
    const r = await auditOf(out);
    expect(fails(r)).toEqual([]);
    expect(r.some(([c, ok, m]) => ok && c === "policy" && m.includes("C9") && m.includes("synthetic test series, not cleared"))).toBe(true);
    const tool = TOOLS.find((t) => t.name === "audit_report")!;
    const o = copyOut();
    const res: any = await tool.handler(new Session(undefined, o), {});
    expect(res.summary).toBe("AUDIT PASSED");
    const rec = JSON.parse(fs.readFileSync(res.audit_record, "utf8"));
    expect(rec.tool).toBe("audit_report");
    expect(rec.bases.some((b: any) => b.basis === "clearance" || /clearance/.test(b.check + b.basis))).toBe(true);
    expect(res.report).toContain("replication: not run");
  });

  // every data/<id>/ folder is checked against its checksums.json, also one report.json "sources" does not list
  it("checks a data folder that report.json does not list", async () => {
    const o = copyOut();
    write(path.join(o, "data", "gamma", "t.csv"), "x,y\na,1\n");
    checksums(path.join(o, "data", "gamma"));
    expect(fails(await auditOf(o))).toEqual([]);
    write(path.join(o, "data", "gamma", "t.csv"), "x,y\na,2\n");
    expect(msgs(await auditOf(o), "vintage").some((m) => m.includes("data/gamma/") && m.includes("t.csv (changed)"))).toBe(true);
  });

  // 1d: the facts are the workspace's facts.json, never another file
  it("refuses a report whose facts are not facts.json", async () => {
    const o = copyOut();
    write(path.join(o, "other.json"), {});
    write(path.join(o, "report.json"), { ...rjson(o), facts: "other.json" });
    expect(msgs(await auditOf(o), "facts").some((m) => m.includes("facts.json"))).toBe(true);
    expect(() => build(path.join(o, "report.json"))).toThrow(BuildError);
  });

  // 3: inline exhibit rows and every rendered text field
  it("audits inline exhibit rows and every rendered text field", async () => {
    expect(AR.inlineRowProblems({ rows: [{ year: "2024", value: 5.25 }, { year: "2023", value: 7.7 }], chart: { y: "value" } },
      [5.25])).toEqual(["value 7.7"]);
    expect(AR.inlineRowProblems({ rows: "x" }, [])[0]).toContain("list of row objects");
    const R = { ...REPORT, request: "Rate hit 14.7 percent", citation: "says 99,999 died", organization: "Org 31.4",
      data_needs: [{ data: "x", effect: "would cut the 12.5 percent error" }],
      exhibits: [{ ...REPORT.exhibits[0], source: "55.5 percent of deaths", chart: { ...REPORT.exhibits[0].chart, x_label: "up 42%" } }] };
    const fields = new Map(AR.proseStrings(R));
    for (const k of ["request", "citation", "organization", "data_needs[0].effect", "exhibits[0].source", "exhibits[0].chart.x_label"]) {
      expect(fields.has(k), k).toBe(true);
    }
    const o = copyOut();
    const R2 = rjson(o);
    R2.exhibits[0].source = "Analyst calculations; the agency counts 55.5 percent of them.";
    write(path.join(o, "report.json"), R2);
    expect(msgs(await auditOf(o), "numbers").some((m) => m.includes("55.5") && m.includes("exhibits[0].source"))).toBe(true);
  });

  // 4: names in the ZIP are normalized before any rule applies
  it("fails a package whose member names leave the folder or dodge a rule", async () => {
    for (const bad of ["../evil.csv", "data/beta/../beta/person_extract.csv", "./data/beta/person_extract.csv"]) {
      const o = copyOut();
      const z = unzipSync(fs.readFileSync(path.join(o, "replication_package.zip")));
      z[bad] = Buffer.from("id,group\n1,X\n");
      write(path.join(o, "replication_package.zip"), Buffer.from(zipSync(z)));
      expect(fails(await auditOf(o)).length, bad).toBeGreaterThan(0);
    }
    expect(PS.decide("exhibits/../data/beta/person_extract.csv", out, PS.loadPolicies(["alpha", "beta"]), REPORT, {}).ok).toBe(false);
    expect(PS.decide("../outside.csv", out, PS.loadPolicies(["alpha", "beta"]), REPORT, {}).ok).toBe(false);
  });

  it("refuses replication names with .. and never follows a link", () => {
    const o = copyOut();
    write(path.join(o, "report.json"), { ...rjson(o), replication: { files: ["a/../../x/facts.json"] } });
    expect(() => build(path.join(o, "report.json"))).toThrow(/outside|without ".."/);
    const o2 = copyOut();
    const secret = path.join(tmp, "secret.txt");
    write(secret, "not for the package\n");
    fs.symlinkSync(secret, path.join(o2, "exhibits", "link.csv"));
    expect(plainFile(o2, "exhibits/link.csv")).toBe(false);
    build(path.join(o2, "report.json"));
    const z = unzipSync(fs.readFileSync(path.join(o2, "replication_package.zip")));
    expect(Object.keys(z).some((k) => k.includes("link.csv"))).toBe(false);
  });

  // 9: exhibits follow the microdata and size rules
  it("keeps microdata out of exhibits/", () => {
    const pols = PS.loadPolicies(["alpha", "beta"]);
    write(path.join(out, "exhibits", "person_extract.csv"), "id,group\n1,X\n");
    try {
      const d = PS.decide("exhibits/person_extract.csv", out, pols, { ...REPORT, sources: ["alpha", "beta"] }, {});
      expect(d.ok).toBe(false);
    } finally {
      fs.rmSync(path.join(out, "exhibits", "person_extract.csv"));
    }
    const was = PS.LIMITS.MICRO_MAX;                                         // and an exhibit over the size limit
    PS.LIMITS.MICRO_MAX = 10;
    try {
      expect(PS.decide("exhibits/exhibit_1.csv", out, pols, REPORT, {}).ok).toBe(false);
    } finally {
      PS.LIMITS.MICRO_MAX = was;
    }
    expect(PS.decide("exhibits/exhibit_1.csv", out, pols, REPORT, {}).ok).toBe(true);
  });

  it("a malformed clearance list or exhibit is a failure, not a crash", async () => {
    let o = copyOut();
    write(path.join(o, "report.json"), { ...rjson(o), clearance: "C9" });
    expect(fails(await auditOf(o)).length).toBeGreaterThan(0);
    o = copyOut();
    write(path.join(o, "report.json"), { ...rjson(o), clearance: [{ source: "alpha", key: "C9" }] });   // no basis
    expect(fails(await auditOf(o)).length).toBeGreaterThan(0);
    o = copyOut();
    const R = rjson(o);
    R.exhibits[0].data = 7;
    write(path.join(o, "report.json"), R);
    expect(fails(await auditOf(o)).length).toBeGreaterThan(0);
    R.exhibits[0].data = "exhibits";                                        // a directory
    write(path.join(o, "report.json"), R);
    expect(fails(await auditOf(o)).length).toBeGreaterThan(0);
    write(path.join(o, "report.json"), { ...rjson(copyOut()), audit_allow: "5" });
    expect(fails(await auditOf(o)).length).toBeGreaterThan(0);
  });

  // 10: no member that holds a credential goes into the package
  it("never packages a file holding a credential", () => {
    const o = copyOut();
    write(path.join(o, "data", "alpha", "notes.json"), '{"ALPHA_TEST_API_KEY": "abcdefabcdefabcdef123456"}');
    expect(() => build(path.join(o, "report.json"))).toThrow(/credential/);
    expect(fs.existsSync(path.join(o, "replication_package.zip"))).toBe(false);
  });

  // coordinator: archives are opened within the unpack limit; over it, a failed check with a clear message
  it("an archive too large to unpack fails the scan and the audit", async () => {
    const o = copyOut();
    const zp = path.join(o, "replication_package.zip");
    const z = unzipSync(fs.readFileSync(zp));
    z["data/alpha/big.csv"] = Buffer.alloc(2 * 1024 * 1024, 0x30);
    write(zp, Buffer.from(zipSync(z, { level: 9 })));
    const was = process.env.DATA_ANALYST_MAX_UNZIP_MB;
    process.env.DATA_ANALYST_MAX_UNZIP_MB = "1";
    try {
      expect(scanFile(zp).some((h) => h.includes("members not scanned"))).toBe(true);
      expect(fails(await auditOf(o)).some(([, , m]) => /unpack/.test(m))).toBe(true);
    } finally {
      if (was === undefined) delete process.env.DATA_ANALYST_MAX_UNZIP_MB;
      else process.env.DATA_ANALYST_MAX_UNZIP_MB = was;
    }
  });
});
