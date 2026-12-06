/**
 * bjs: fixtures r001 (NCVS Select personal victimization, 2024 violent records) and r002 (the Criminal
 * Victimization, 2024 table package cv24.zip) were recorded from api.ojp.gov and bjs.ojp.gov on 2026-11-07.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { tidyTable } from "../../src/adapters/_bjs_tables.js";
import adapter from "../../src/adapters/bjs.js";
import * as T from "../../src/tools.js";
import { csv, failure, fetchOk, fixtures, isolate, newSession, prepare, TEST_DIR } from "../helpers.js";

beforeAll(() => isolate());

const SPEC = { description: "Violent victimizations 2024: NCVS Select records and BJS's published Table 1", requests: [
  { name: "violent_2024", endpoint: "query", params: { dataset: "personal_victimization",
    $select: "year, newcrime, newoff, seriousviolent, notify, newwgt", $where: "year = '2024' AND newcrime = '1'" } },
  { name: "cv24_t01_raw", endpoint: "statistical_table", params: { report: "criminal_victimization_2024", member: "cv24t01.csv" } },
  { name: "cv24_t01", endpoint: "statistical_table", params: { report: "cv24", member: "cv24t01.csv", header_lines: "11-12" } }] };

describe("bjs", () => {
  it("reproduces BJS's published 2024 violent victimizations from the records", async () => {
    const s = newSession();
    const r = await fetchOk(s, "bjs", SPEC);
    expect(r.status).toBe("ok");
    const recs = csv(s, "bjs", "violent_2024");
    expect(recs.length).toBe(1049);
    const sum = (rows: any[]) => rows.reduce((n, x) => n + Number(x.newwgt), 0);
    expect(Math.round(sum(recs))).toBe(6671636);
    expect(Math.round(sum(recs.filter((x) => x.newoff === "2")) / 10) * 10).toBe(642150);
    const t = csv(s, "bjs", "cv24_t01");
    const total = t.find((x) => x["Type of violent crime"] === "Total violent crime/b")!;
    expect(total["2024* | Number"]).toBe("6,671,640");
    expect(total["2024* | Rate per 1,000/a"]).toBe("23.3");
    expect(total["2020_col5"]).toBe("†");
    expect(t[0].row).toBe("13");
    const raw = csv(s, "bjs", "cv24_t01_raw");
    expect(raw[1]).toMatchObject({ row: "2", col1: "Filename: cv24t01.csv" });
  });

  it("refuses aggregate SoQL before any request", async () => {
    const s = newSession();
    fixtures("bjs");
    const spec = { requests: [{ name: "agg", endpoint: "query", params: { dataset: "personal_victimization",
      $select: "year, sum(newwgt)", $group: "year" } }] };
    await prepare(s, "bjs", spec);
    const f = await failure(T.fetchData(s, { source: "bjs", spec }));
    expect(f.code).toBe("invalid_request");
    expect(f.message).toContain("bot");
  });

  it("names a missing table and lists the package's files", async () => {
    const s = newSession();
    fixtures("bjs");
    const spec = { requests: [{ name: "t99", endpoint: "statistical_table", params: { report: "cv24", member: "cv24t99.csv" } }] };
    await prepare(s, "bjs", spec);
    const f = await failure(T.fetchData(s, { source: "bjs", spec }));
    expect(f.message).toContain("cv24t01.csv");
  });

  it("reads corrections tables into tidy rows that match the headline figures of the report pages", async () => {
    // r003-r007: cpus23st, p23st, cp23st, ji24st (as recorded 2026-12-06) and ppus24.zip trimmed to table 1 and the
    // readme (the full package is 380 KB of .xlsx files). summaries.json: the sentences of each report's page
    // (bjs.ojp.gov/library/publications/...) that state the figure, copied verbatim on 2026-12-06.
    const s = newSession();
    const spec = { description: "BJS corrections tables", requests: [
      { name: "cpus23_t01", endpoint: "report_table", params: { report: "correctional_populations_2023", table: "t01" } },
      { name: "cpus23_list", endpoint: "report_table", params: { report: "cpus23st", table: "list" } },
      { name: "p23_t02", endpoint: "report_table", params: { report: "prisoners_2023", table: "2" } },
      { name: "cp23_t03", endpoint: "report_table", params: { report: "capital_punishment_2023", table: "t03" } },
      { name: "ji24_t01", endpoint: "report_table", params: { report: "jail_inmates_2024", table: "t01" } },
      { name: "ppus24_t01", endpoint: "report_table", params: { report: "probation_parole_2024", table: "t01" } }] };
    const r = await fetchOk(s, "bjs", spec);
    expect(r.status).toBe("ok");
    const said: Record<string, string> = Object.fromEntries(JSON.parse(fs.readFileSync(
      path.join(TEST_DIR, "packs", "bjs", "summaries.json"), "utf8")).map((x: any) => [x.report, x.sentence]));
    const figures = (k: string) => (said[k].match(/\d{1,3}(,\d{3})+/g) || []).map((x) => Number(x.replace(/,/g, "")));
    const num = (v: string) => Number(v.replace(/,/g, ""));
    const hundred = (v: string) => Math.round(num(v) / 100) * 100;
    const row = (t: Record<string, string>[], label: string) => t.find((x) => x.label === label)!;

    // Correctional Populations, 2023: 3,772,000 under community supervision, 1,852,900 incarcerated
    const cp = row(csv(s, "bjs", "cpus23_t01"), "2023");
    expect(cp.label_marks).toBe("*");
    expect(figures("cpus23st")).toEqual([num(cp["Community supervision | Total/c"]), num(cp["Incarcerated | Total/b,e"])]);
    expect(cp["Total correctional population/a,b"]).toBe("5,530,300");
    expect(row(csv(s, "bjs", "cpus23_t01"), "2013")["Incarcerated | Local jail/g | mark"]).toBe("†");
    const notes = csv(s, "bjs", "cpus23_t01_notes");
    expect(notes[0]).toEqual({ kind: "title", marker: "", text: expect.stringContaining("Table 1. Number of persons supervised") });
    expect(notes.find((n) => n.kind === "report")!.text).toContain("NCJ 310413");
    expect(notes.find((n) => n.marker === "h")!.text).toContain("January 1, 2023, probation population was used");
    expect(notes.find((n) => n.marker === "†")!.kind).toBe("significance");
    expect(csv(s, "bjs", "cpus23_list").map((x) => x.member)).toContain("cpus23stt10.csv");

    // Prisoners in 2023: "1,254,200 at yearend 2023 ... from 2022 (1,230,100)", females 87,800 -> 91,100 (rounded)
    const us = row(csv(s, "bjs", "p23_t02"), "U.S. total");
    expect([us["2023 | Total"], us["2022 | Total"]]).toEqual(["1,254,224", "1,230,143"]);
    const [p23, , p22, f22, f23] = figures("p23st");
    expect([hundred(us["2023 | Total"]), hundred(us["2022 | Total"])]).toEqual([p23, p22]);
    expect([hundred(us["2022 | Female"]), hundred(us["2023 | Female"])]).toEqual([f22, f23]);
    const ak = row(csv(s, "bjs", "p23_t02"), "Alaska");
    expect([ak.label_marks, ak.level, ak["2023 | Total"]]).toEqual(["b", "2", "4,478"]);

    // Capital Punishment, 2023: 2,192 prisoners under sentence of death at yearend
    const cap = csv(s, "bjs", "cp23_t03");
    expect(num(row(cap, "Total")["Total, 12/31/23 | Number"])).toBe(figures("cp23st")[0]);
    expect(cap.find((x) => x.label === "Female")).toMatchObject({ section: "Sex", "Total, 12/31/23 | Number": "47" });

    // Jail Inmates, 2024: average daily population 667,700 in 2024, 664,800 in 2023, 739,000 in 2014
    const ji = csv(s, "bjs", "ji24_t01");
    expect(["2024", "2023", "2014"].map((y) => num(row(ji, y)["Average daily population/b"]))).toEqual(figures("ji24st"));
    expect(row(ji, "2014")["Average daily population/b | mark"]).toBe("†");

    // Probation and Parole, 2024 (.xlsx tables): 3,681,900 adults under community supervision at yearend
    const pp = csv(s, "bjs", "ppus24_t01");
    expect(num(row(pp, "2024").Total)).toBe(figures("ppus24")[0]);
    expect(row(pp, "2014–2024")).toMatchObject({ section: "Percent change/c", Total: "-24.3", "Total | mark": "%" });
    expect(r.notes.join(" ")).toContain("NCJ 311290");
  });

  it("finds the header of a table, keeps stacked panels apart and flags words where values belong", () => {
    const g = [["Bureau of Justice Statistics"], ["Filename: x.csv"], ["Table 6. Persons, 2013–2014"],
      ["Report title: R NCJ 1"], ["Date of version: 1/1/25"], [""], ["Table 6. Persons, 2013–2014"],
      ["", "", "All", "", ""], ["Year", "", "White/a", "", "Black"],
      ["2013", "", "1,000", "†", "2,000"], ["2014*", "", "1,100", "", "2,100"],
      ["", "", "Prison", "", ""], ["Year", "", "White/a", "", "Black"],
      ["2013", "", "500", "", "600"], ["Percent change", "", "", "", ""], ["", "2013–2014", "3.3", "%", "4"],
      ["Note: Counts are rounded.", "", "", "", ""], ["*Comparison year.", "", "", "", ""],
      ["†Difference with comparison year is significant at the 95% confidence level.", "", "", "", ""],
      ["a/Excludes persons of Hispanic origin.", "", "", "", ""], ["Source: BJS.", "", "", "", ""]];
    const t = tidyTable(g, "x.csv");
    expect(t.headerLines).toEqual([8, 9]);
    expect(t.rows.map((r) => [r.label, r.label_marks, r.section, r["All | White/a"], r["Prison | White/a"]])).toEqual([
      ["2013", "", "", "1,000", ""], ["2014", "*", "", "1,100", ""], ["2013", "", "", "", "500"],
      ["2013–2014", "", "Percent change", "", "3.3"]]);
    expect(t.rows[0]["All | White/a | mark"]).toBe("†");
    expect(t.rows[3]["Prison | White/a | mark"]).toBe("%");
    expect(t.notes.map((n) => `${n.kind}:${n.marker}`)).toEqual(["title:", "report:", "version_date:", "stub:",
      "note:", "comparison:*", "significance:†", "footnote:a", "source:"]);
    expect(t.texty).toEqual([]);
    const panel = tidyTable([["Table 1. Executions"], ["Table 1. Executions"], ["Executions", "", "", "Under sentence", ""],
      ["Texas", "8", "", "California", "653"]], "y.csv");
    expect(panel.texty).toEqual(["Under sentence"]);
  });

  it("names a bot-check page", () => {
    const page = Buffer.from("<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>");
    expect(adapter.checkError!(200, page)).toContain("bot-check");
    expect(adapter.checkError!(200, Buffer.from("[]"))).toBeNull();
  });
});
