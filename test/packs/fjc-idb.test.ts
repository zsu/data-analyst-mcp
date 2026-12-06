/**
 * fjc-idb: fixtures recorded from www.fjc.gov on 2026-12-06, cut to stay small:
 *   civil.html, appeals.html, criminal.html, bankruptcy.html  the dataset pages, cut to their title and the lines that
 *                                                            link files (each line as published)
 *   iv_*.html                                                the interactive views, cut to their filter lists
 *   ap08on.zip    the appeals cumulative file, only the D.C. Circuit's lines (CIRCUIT 0) terminated in FY 2024-2025 or
 *                 filed then, plus the header; lines byte for byte
 *   cv88on_0.zip  the civil cumulative file, the same for the District of Maine (DISTRICT 00)
 *   sas/cr25_0.sas7bdat.gz    cr25_0.sas7bdat cut to its description page and the data pages holding Maine's rows
 *   sas/ap25_0.sas7bdat.gz    ap25_0.sas7bdat cut to its first page and the pages holding the D.C. Circuit's rows
 *   sas/cpbankfy25.sas7bdat.gz  cpbankfy25.sas7bdat (RLE-compressed) cut to its first three pages
 *   (each cut SAS file has its page count and row count set to what it holds; the tests gunzip them into a copy of
 *   the fixtures; they are too big to keep unpacked)
 * Published figures checked (Judicial Business 2025, uscourts.gov, tables for the 12 months to September 30):
 *   Table B (jb_b_0930.2025.xlsx), D.C. Circuit: filed 1,098 (2024) and 1,095 (2025); terminated 1,051 and 1,162;
 *     pending 1,413 (2025).
 *   Table C (jb_c_0930.2025.xlsx), Maine: terminated 455 (2024) and 525 (2025); filed 433 and 626.
 *   Table D (jb_d_0930.2025.xlsx), Maine: defendants filed 184, terminated 154, pending 232 (2025).
 * The same checks on the full files (all districts and circuits, national totals) are in source.md.
 * The bankruptcy cut is checked against pandas.read_sas on the same file (values and sums of those 433 rows).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { zipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import { load } from "../../src/core/packs.js";
import * as T from "../../src/tools.js";
import { csv, failure, fetchOk, isolate, newSession, prepare, TEST_DIR } from "../helpers.js";
import { fiscalYear, parseLabels } from "../../src/adapters/fjc-idb.js";
import { splitLine, textLines } from "../../src/adapters/_fjc-idb_read.js";
import { rleRow, sasInfo, sasRows } from "../../src/adapters/_fjc-idb_sas.js";

beforeAll(() => isolate());

const HERE = path.join(TEST_DIR, "packs", "fjc-idb");
const FIX = path.join(HERE, "fixtures");
type R = Record<string, string>;
const DS = "https://www.fjc.gov/sites/default/files/idb/datasets/";

/** A copy of the fixtures with the SAS files unpacked (and the bankruptcy one zipped, as the FJC serves it). */
let SASFIX = "";
function sasFixtures(): string {
  if (SASFIX) return SASFIX;
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fjc-idb-fix-"));
  for (const f of fs.readdirSync(FIX)) fs.copyFileSync(path.join(FIX, f), path.join(d, f));
  const gun = (f: string) => zlib.gunzipSync(fs.readFileSync(path.join(HERE, "sas", f)));
  fs.writeFileSync(path.join(d, "cr25_0.sas7bdat"), gun("cr25_0.sas7bdat.gz"));
  fs.writeFileSync(path.join(d, "ap25_0.sas7bdat"), gun("ap25_0.sas7bdat.gz"));
  fs.writeFileSync(path.join(d, "cpbankfy25_0.zip"), zipSync({ "cpbankfy25.sas7bdat": gun("cpbankfy25.sas7bdat.gz") }));
  const idx = JSON.parse(fs.readFileSync(path.join(FIX, "index.json"), "utf8"));
  idx[`GET ${DS}cr25_0.sas7bdat`] = "cr25_0.sas7bdat";
  idx[`GET ${DS}ap25_0.sas7bdat`] = "ap25_0.sas7bdat";
  idx[`GET ${DS}cpbankfy25_0.zip`] = "cpbankfy25_0.zip";
  fs.writeFileSync(path.join(d, "index.json"), JSON.stringify(idx));
  return (SASFIX = d);
}

async function fetchSas(s: ReturnType<typeof newSession>, spec: any): Promise<any> {
  await prepare(s, "fjc-idb", spec);
  process.env.DATA_ANALYST_FIXTURES = sasFixtures();
  return T.fetchData(s, { source: "fjc-idb", spec });
}

describe("fjc-idb", () => {
  it("lists a dataset's files from its page", async () => {
    const s = newSession();
    const r = await fetchOk(s, "fjc-idb", { description: "appeals files", requests: [
      { name: "ds", endpoint: "datasets", params: { dataset: "appeals" } }] });
    expect(r.status).toBe("ok");
    const t = csv(s, "fjc-idb", "ds");
    expect(t.find((x) => x.KIND === "year" && x.YEAR === "2025")).toMatchObject({ LABEL: "Appellate Cases Fiscal Year 2025",
      URL: `${DS}ap25_0.sas7bdat`, FORMAT: "sas7bdat", DESCRIPTION: "Cases terminated in FY 2025" });
    expect(t.find((x) => x.KIND === "cumulative")!.URL).toBe("https://www.fjc.gov/sites/default/files/idb/textfiles/ap08on.zip");
    expect(t.find((x) => x.KIND === "codebook")!.FORMAT).toBe("pdf");
    expect(t.filter((x) => x.KIND === "year").length).toBe(19); // FY 2008-2026
    expect(r.citation).toBeTruthy();
  });

  it("gives the codebook's variables and the interactive view's value labels", async () => {
    const s = newSession();
    await fetchOk(s, "fjc-idb", { description: "civil codebook", requests: [
      { name: "cb", endpoint: "codebook", params: { dataset: "civil", variables: ["NOS", "DISTRICT", "TAPEYEAR"] } },
      { name: "ab", endpoint: "codebook", params: { dataset: "appeals", variables: ["USAPT"] } }] });
    const t = csv(s, "fjc-idb", "cb");
    expect(t.map((x) => x.VARIABLE)).toEqual(["DISTRICT", "NOS", "TAPEYEAR"]);
    expect(t.find((x) => x.VARIABLE === "NOS")).toMatchObject({ TITLE: "NATURE OF SUIT",
      DESCRIPTION: "A 3 digit statistical code representing the nature of the action filed." });
    const v = csv(s, "fjc-idb", "cb__values");
    expect(v.find((x) => x.VARIABLE === "NOS" && x.CODE === "442")!.LABEL).toBe("CIVIL RIGHTS JOBS");
    expect(v.find((x) => x.VARIABLE === "DISTRICT" && x.CODE === "08")!.LABEL).toBe("New York - Southern");
    expect(v.some((x) => x.VARIABLE === "TAPEYEAR")).toBe(false);
    // the option values of USAPT are 1 and 2; the codes are in the text ("0 - No")
    const a = csv(s, "fjc-idb", "ab__values");
    expect(a.map((x) => [x.CODE, x.LABEL])).toEqual([["1", "Yes"], ["0", "No"]]);
  });

  it("counts D.C. Circuit appeals by fiscal year as Table B does (cumulative file)", async () => {
    const s = newSession();
    await fetchOk(s, "fjc-idb", { description: "DC Circuit", requests: [
      { name: "term", endpoint: "cases", params: { dataset: "appeals", file: "cumulative", year: "2024-2025", circuit: 0,
        count_by: ["FISCAL_YEAR"] } },
      { name: "filed", endpoint: "cases", params: { dataset: "appeals", file: "cumulative", year_basis: "filed",
        year: [2024, 2025], circuit: "00", count_by: ["FISCAL_YEAR"] } }] });
    const n = (t: R[], y: string) => Number(t.find((x) => x.FISCAL_YEAR === y)!.COUNT);
    const term = csv(s, "fjc-idb", "term");
    expect([n(term, "2024"), n(term, "2025")]).toEqual([1051, 1162]); // Table B: terminated
    const filed = csv(s, "fjc-idb", "filed");
    expect([n(filed, "2024"), n(filed, "2025")]).toEqual([1098, 1095]); // Table B: filed
  });

  it("counts Maine's civil cases as Table C does, and returns decoded records", async () => {
    const s = newSession();
    await fetchOk(s, "fjc-idb", { description: "Maine civil", requests: [
      { name: "term", endpoint: "cases", params: { dataset: "civil", file: "cumulative", year: "2024-2025", district: 0,
        count_by: ["FISCAL_YEAR"] } },
      { name: "filed", endpoint: "cases", params: { dataset: "civil", file: "cumulative", year_basis: "filed",
        year: "2024-2025", district: "00", count_by: ["FISCAL_YEAR"] } },
      { name: "recs", endpoint: "cases", params: { dataset: "civil", file: "cumulative", year: 2025, district: "00",
        nos: 442, columns: ["DOCKET", "NOS", "FILEDATE", "TERMDATE", "DISP", "FISCAL_YEAR"], count_by: ["DISP"], decode: true } }] });
    const n = (t: R[], y: string) => Number(t.find((x) => x.FISCAL_YEAR === y)!.COUNT);
    const term = csv(s, "fjc-idb", "term");
    expect([n(term, "2024"), n(term, "2025")]).toEqual([455, 525]); // Table C: terminated, exactly
    // filed by FDATEUSE: within a few cases of Table C (433 and 626): the AO counts filings its own way
    const filed = csv(s, "fjc-idb", "filed");
    expect([n(filed, "2024"), n(filed, "2025")]).toEqual([431, 628]);
    expect(Math.abs(n(filed, "2025") - 626) / 626).toBeLessThan(0.005);
    const recs = csv(s, "fjc-idb", "recs");
    expect(recs.length).toBeGreaterThan(0);
    expect(recs.every((x) => x.NOS === "442" && x.NOS_LABEL === "CIVIL RIGHTS JOBS" && x.FISCAL_YEAR === "2025")).toBe(true);
    expect(recs[0].TERMDATE).toMatch(/^\d{2}\/\d{2}\/(2024|2025)$/);
    const counts = csv(s, "fjc-idb", "recs__counts");
    expect(counts.reduce((a, x) => a + Number(x.COUNT), 0)).toBe(recs.length);
    expect(counts.every((x) => "DISP_LABEL" in x)).toBe(true);
  });

  it("reads a year's criminal snapshot (SAS) and matches Table D for Maine", async () => {
    const s = newSession();
    const r = await fetchSas(s, { description: "criminal FY 2025", requests: [
      { name: "me", endpoint: "cases", params: { dataset: "criminal", year: 2025, district: "00", count_by: ["DISTRICT"],
        sum: ["CTFILTRN", "CTTRTRN", "CTPNWOF"], decode: true } }] });
    expect(r.status).toBe("ok");
    expect(csv(s, "fjc-idb", "me")).toEqual([{ DISTRICT: "00", DISTRICT_LABEL: "Maine", COUNT: "402", SUM_CTFILTRN: "184",
      SUM_CTTRTRN: "154", SUM_CTPNWOF: "232" }]);
  });

  it("reads a year's appeals file (SAS): terminated and pending as Table B", async () => {
    const s = newSession();
    await fetchSas(s, { description: "appeals FY 2025", requests: [
      { name: "dc", endpoint: "cases", params: { dataset: "appeals", year: 2025, circuit: 0, count_by: ["TAPEYEAR"] } }] });
    expect(csv(s, "fjc-idb", "dc").map((x) => [x.TAPEYEAR, x.COUNT])).toEqual([["2025", "1162"], ["2099", "1413"]]);
  });

  it("reads an RLE-compressed bankruptcy snapshot from its zip, as pandas reads it", async () => {
    const s = newSession();
    await fetchSas(s, { description: "bankruptcy FY 2025", requests: [
      { name: "bk", endpoint: "cases", params: { dataset: "bankruptcy", year: 2025, count_by: ["ORGFLCHP"],
        sum: ["SNAPFILE", "SNAPCLOS", "SNAPPEND", "TOTASSTS"] } },
      { name: "recs", endpoint: "cases", params: { dataset: "bankruptcy", year: 2025,
        columns: ["SNAPSHOT", "CASEKEY", "DISTRICT", "FILEDATE", "CLOSEDT", "ORGFLCHP", "TOTASSTS", "AVGMNTHI", "D1ZIP"] } }] });
    const t = csv(s, "fjc-idb", "bk");
    expect(t.map((x) => [x.ORGFLCHP, x.COUNT])).toEqual([["7", "167"], ["11", "12"], ["13", "254"]]); // codes in numeric order
    const sum = (c: string) => t.reduce((a, x) => a + Number(x[c]), 0);
    expect([sum("SUM_SNAPFILE"), sum("SUM_SNAPCLOS"), sum("SUM_SNAPPEND")]).toEqual([172, 194, 239]);
    expect(Math.round(sum("SUM_TOTASSTS") * 100) / 100).toBe(107156015.33);
    const recs = csv(s, "fjc-idb", "recs");
    expect(recs.length).toBe(433);
    expect(recs[0]).toEqual({ SNAPSHOT: "09/30/2025", CASEKEY: "BK03122251107700", DISTRICT: "12", FILEDATE: "02/01/2025",
      CLOSEDT: "", ORGFLCHP: "7", TOTASSTS: "41000", AVGMNTHI: "4804.39", D1ZIP: "076600000" });
    expect(recs[432]).toMatchObject({ CASEKEY: "BK07521240685800", FILEDATE: "05/08/2024", CLOSEDT: "", ORGFLCHP: "13",
      TOTASSTS: "257145", AVGMNTHI: "5198.86" });
  });

  it("reads the same records from a year's SAS file as from the text file", async () => {
    const sas = path.join(sasFixtures(), "ap25_0.sas7bdat");
    const head = sasInfo(sas).columns.map((c) => c.name);
    const want = new Set<string>();
    for await (const r of sasRows(sas)) if (r[0] === "0" && r[head.indexOf("TAPEYEAR")] === "2025") want.add(r.join("\t"));
    expect(want.size).toBe(1162);
    const { zipEntries, memberStream } = await import("../../src/adapters/_fjc-idb_read.js");
    const zip = path.join(FIX, "ap08on.zip");
    const lines = textLines(memberStream(zip, zipEntries(zip)[0], "ap08on.zip"));
    expect((await lines.next()).value.split("\t")).toEqual(head);
    let same = 0;
    for await (const l of lines) {
      const f = splitLine(l);
      if (f[head.indexOf("TAPEYEAR")] === "2025" && want.has(f.join("\t"))) same++;
    }
    expect(same).toBe(1162);
  });

  it("refuses what it cannot read before any request, and says which years exist", async () => {
    const s = newSession();
    const f = await failure(fetchOk(s, "fjc-idb", { description: "bad", requests: [
      { name: "a", endpoint: "cases", params: { dataset: "criminal", file: "cumulative", count_by: [] } },
      { name: "b", endpoint: "cases", params: { dataset: "criminal", year: 2025, nos: 440, count_by: [] } },
      { name: "c", endpoint: "cases", params: { dataset: "civil", year: "2024-2025", count_by: [] } },
      { name: "d", endpoint: "cases", params: { dataset: "civil", year: 2025 } }] }));
    expect(f.code).toBe("invalid_request");
    expect(f.message).toContain("Deflate64");
    expect(f.message).toContain("nos is for civil and appeals");
    expect(f.message).toContain("must be one year");
    expect(f.message).toContain("say what to return");
    const g = await failure(fetchOk(newSession(), "fjc-idb", { description: "2040", requests: [
      { name: "x", endpoint: "cases", params: { dataset: "civil", year: 2040, count_by: [] } }] }));
    expect(g.message).toContain("no file for year 2040");
    expect(g.message).toContain("1988-2026");
    expect(g.fix).toBeTruthy();
  });

  it("counts fiscal years as the IDB does and splits quoted lines", () => {
    expect(fiscalYear("06/30/1990")).toBe(1990);
    expect(fiscalYear("07/01/1990")).toBe(1991); // statistical years run July-June
    expect(fiscalYear("07/01/1991")).toBe(1992); // SY 1992: 15 months
    expect(fiscalYear("09/30/1992")).toBe(1992);
    expect(fiscalYear("10/01/1992")).toBe(1993);
    expect(fiscalYear("09/30/2025")).toBe(2025);
    expect(fiscalYear("10/01/2025")).toBe(2026);
    expect(fiscalYear("01/01/1900")).toBe(null);
    expect(splitLine('1\t"CHARLES RIVER PARK """\t4')).toEqual(["1", 'CHARLES RIVER PARK "', "4"]);
    expect(splitLine('9\t"""OBSERVER"""\t4')).toEqual(["9", '"OBSERVER"', "4"]);
    expect(splitLine("a\tb\t")).toEqual(["a", "b", ""]);
    // RLE: 0xC0 n+3 copies of a byte, 0x80 one literal, 0xF0 n+2 zeros
    expect([...rleRow(Buffer.from([0xc1, 0x41, 0x80, 0x42, 0xf0]), 7)]).toEqual([0x41, 0x41, 0x41, 0x41, 0x42, 0, 0]);
    expect(() => rleRow(Buffer.from([0x80, 0x42]), 3)).toThrow(/expands to 1 bytes/);
    const labels = parseLabels('<select name="USAPT"><option value="All">- Any -</option><option value="2">0 - No</option></select>',
      "appeals", "x");
    expect(labels).toEqual([{ DATASET: "appeals", VARIABLE: "USAPT", CODE: "0", LABEL: "No", SOURCE: "x" }]);
  });

  it("offers the dataset page for the manual route and reads an uploaded file", async () => {
    const p = await load("fjc-idb");
    const spec = { description: "crim", requests: [{ name: "me", endpoint: "cases", params: { dataset: "criminal", year: 2025,
      district: "00", count_by: ["DISTRICT"], sum: ["CTFILTRN"] } }] };
    const items = p.adapter!.manualItems!(spec, p);
    expect(items[0].url).toBe("https://www.fjc.gov/research/idb/criminal-defendants-filed-terminated-and-pending-fy-1996-present");
    const rows = await p.adapter!.parseUpload!(p, spec.requests[0], [path.join(sasFixtures(), "cr25_0.sas7bdat")]);
    expect(rows).toEqual([{ DISTRICT: "00", COUNT: 402, SUM_CTFILTRN: 184 }]);
  });
});
