/**
 * irs-soi readers on recorded files (fetched 2026-12-06): Form 990-series e-file XML (efile_index, efile_return),
 * the space-delimited .dat extracts of 2012-2017 (eo_extract), and the SOI Bulletin table numbering of 1995-2011.
 *
 * Fixtures: the "Form 990 series downloads" page cut to its file links; the 2024 and 2020 e-file indexes cut to
 * their first 20 rows and a few organizations; the e-file zip batches cut to the members the tests read (members
 * unchanged, under their own names; 2019_TEOS_XML_CT1.zip whole); the SOI extracts cut to their header and a few
 * EINs; 14eofinextractdoc.xls, 11in01ar.xls and 11in14ar.xls unchanged.
 *
 * The figures are checked against the IRS's own publications: the American Red Cross's e-filed returns against the
 * SOI extract rows for the same returns (24eoextract990, 19eoextract990), each return's total revenue against the
 * sum of its revenue lines, and the 2011 Bulletin table against Publication 1304 Table 1.4 for the same year.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { crc32, fileSource, parseXml, readMember, readReturn, zipMembers } from "../../src/adapters/_irs-soi_efile.js";
import { load } from "../../src/core/packs.js";
import * as T from "../../src/tools.js";
import { csv, failure, fetchOk, fixtures, isolate, newSession, prepare, TEST_DIR } from "../helpers.js";

beforeAll(() => isolate());

const FIX = path.join(TEST_DIR, "packs", "irs-soi", "fixtures");

const one = (rows: Record<string, string>[], f: (r: Record<string, string>) => boolean) => {
  const hit = rows.filter(f);
  expect(hit).toHaveLength(1);
  return hit[0];
};

async function fetchFail(spec: any): Promise<any> {
  const s = newSession();
  fixtures("irs-soi");
  await prepare(s, "irs-soi", spec);
  return failure(T.fetchData(s, { source: "irs-soi", spec }));
}

const RED_CROSS = "530196605";

describe("irs-soi e-file units", () => {
  it("parses XML without expanding anything", () => {
    const d = parseXml('<?xml version="1.0"?><efile:Return xmlns:efile="x" returnVersion="2022v5.0"><A>R&amp;D &#38; &#x41;</A>' +
      "<!-- c --><B><![CDATA[<raw>]]></B></efile:Return>");
    const ret = d;
    expect(ret.name).toBe("Return");
    expect(ret.attrs.returnVersion).toBe("2022v5.0");
    expect(ret.kids.map((k) => [k.name, k.text])).toEqual([["A", "R&D & A"], ["B", "<raw>"]]);
    expect(() => parseXml('<!DOCTYPE r [<!ENTITY a "aaaa">]><r>&a;</r>')).toThrow(/DTD/);
    expect(() => parseXml('<!DOCTYPE r SYSTEM "file:///etc/passwd"><r/>')).toThrow(/DTD/);
    expect(() => parseXml("<r>&nbsp;</r>")).toThrow(/entity/);
    expect(() => parseXml("<r><a></r>")).toThrow();
  });

  it("reads one zip member by its directory entry, checking size and CRC-32", async () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
    const zip = path.join(FIX, "efile_2024_TEOS_XML_01A_subset.zip");
    const dir = await zipMembers(fileSource(zip));
    expect([...dir.keys()].sort()).toEqual(["202410229349201231_public.xml", "202440189349100724_public.xml"]);
    const m = dir.get("202410229349201231_public.xml")!;
    const xml = await readMember(fileSource(zip), m);
    expect(xml.length).toBe(m.usize);
    expect(readReturn(xml, "202410229349201231", "").summary.EIN).toBe("630809530");
    // a member whose bytes no longer match its CRC is refused
    await expect(readMember(fileSource(zip), { ...m, crc: (m.crc ^ 1) >>> 0 })).rejects.toThrow(/CRC/);
    // a member declared over the unzip cap is refused before any byte is read
    await expect(readMember(fileSource(zip), { ...m, usize: 1e12 })).rejects.toThrow();
    // not a zip
    await expect(zipMembers(fileSource(path.join(FIX, "index_2024_subset.csv")))).rejects.toThrow(/not a zip/);
  });
});

describe("irs-soi e-file returns", () => {
  it("searches the index by EIN, keeping 9-digit EINs and naming each return's batch", async () => {
    const s = newSession();
    const r = await fetchOk(s, "irs-soi", { description: "Red Cross and ASPCA e-filed returns posted in 2024", requests: [
      { name: "idx", endpoint: "efile_index", params: { year: 2024, ein: [RED_CROSS, "13-1623829"] } }] });
    const rows = csv(s, "irs-soi", "idx");
    expect(rows.map((x) => [x.EIN, x.RETURN_TYPE, x.OBJECT_ID, x.XML_BATCH_ID])).toEqual([
      [RED_CROSS, "990", "202420679349300232", "2024_TEOS_XML_03A"],
      [RED_CROSS, "990T", "202441359339300039", "2024_TEOS_XML_05A"],
      ["131623829", "990", "202413099349300526", "2024_TEOS_XML_11A"],
      ["131623829", "990T", "202443099339300204", "2024_TEOS_XML_11A"]]);
    expect(rows.every((x) => x.INDEX_YEAR === "2024" && x.TAX_PERIOD.length === 6)).toBe(true);
    expect(r.citation).toBeTruthy();
    expect(r.notes.join("\n")).toMatch(/index_2024\.csv .*: 26 returns, 4 kept/);
  });

  it("searches by name and form", async () => {
    const s = newSession();
    await fetchOk(s, "irs-soi", { description: "990-EZ returns of humane societies posted in 2024", requests: [
      { name: "hs", endpoint: "efile_index", params: { year: 2024, name: "humane society", form: "990EZ" } }] });
    const rows = csv(s, "irs-soi", "hs");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((x) => x.RETURN_TYPE === "990EZ" && /HUMANE SOCIETY/.test(x.TAXPAYER_NAME))).toBe(true);
  });

  it("reads a 2024 Form 990 (schema 2022v5.0) by EIN; the figures equal the SOI extract's row for the same return", async () => {
    const s = newSession();
    const r = await fetchOk(s, "irs-soi", { description: "American Red Cross Form 990, posted 2024", requests: [
      { name: "rc", endpoint: "efile_return", params: { ein: RED_CROSS, year: 2024 } },
      { name: "soi", endpoint: "eo_extract", params: { year: 2024, ein: RED_CROSS } }] });
    const rc = one(csv(s, "irs-soi", "rc"), () => true);
    expect(rc).toMatchObject({ OBJECT_ID: "202420679349300232", EIN: RED_CROSS, FORM: "990", TAX_YEAR: "2022",
      TAX_PERIOD_BEGIN: "2022-07-01", TAX_PERIOD_END: "2023-06-30", RETURN_VERSION: "2022v5.0", XML_BATCH: "2024_TEOS_XML_03A",
      TOTAL_REVENUE: "3217077611", CONTRIBUTIONS: "919126379", PROGRAM_SERVICE_REVENUE: "2167924872",
      INVESTMENT_INCOME: "82218159", OTHER_REVENUE: "47808201", TOTAL_EXPENSES: "2971106889",
      TOTAL_ASSETS_EOY: "4028321133", TOTAL_LIABILITIES_EOY: "1008326202", EMPLOYEES: "17420" });
    // total revenue (Part I line 12) is the sum of lines 8-11
    expect(Number(rc.CONTRIBUTIONS) + Number(rc.PROGRAM_SERVICE_REVENUE) + Number(rc.INVESTMENT_INCOME) + Number(rc.OTHER_REVENUE))
      .toBe(Number(rc.TOTAL_REVENUE));
    expect(Number(rc.TOTAL_REVENUE) - Number(rc.TOTAL_EXPENSES)).toBe(Number(rc.REVENUE_LESS_EXPENSES));
    const notes = r.notes.join("\n");
    expect(notes).toMatch(/on 1 of 1 returns the total revenue equals the sum/);
    expect(notes).toMatch(/not read .*202441359339300039 \(990T\)/);
    expect(notes).toMatch(/CRC-32 checked/);
    // the SOI extract, which the IRS compiles from the same returns
    const soi = one(csv(s, "irs-soi", "soi"), () => true);
    const v = (k: string) => soi[k] ?? soi[k.toUpperCase()];
    expect([v("totrevenue"), v("totcntrbgfts"), v("totprgmrevnue"), v("totfuncexpns"), v("totassetsend"), v("totliabend"),
      v("noemplyeesw3cnt")]).toEqual([rc.TOTAL_REVENUE, rc.CONTRIBUTIONS, rc.PROGRAM_SERVICE_REVENUE, rc.TOTAL_EXPENSES,
      rc.TOTAL_ASSETS_EOY, rc.TOTAL_LIABILITIES_EOY, rc.EMPLOYEES]);
  });

  it("finds a 2020-indexed return (schema 2018v3.1) in the 2019 batches; its figures equal the 2019 SOI extract's", async () => {
    const s = newSession();
    const r = await fetchOk(s, "irs-soi", { description: "American Red Cross Form 990, posted 2020", requests: [
      { name: "rc", endpoint: "efile_return", params: { ein: RED_CROSS, year: 2020 } },
      { name: "soi", endpoint: "eo_extract", params: { year: 2019, ein: RED_CROSS } }] });
    const rc = one(csv(s, "irs-soi", "rc"), () => true);
    expect(rc).toMatchObject({ OBJECT_ID: "201943189349305119", TAX_YEAR: "2018", RETURN_VERSION: "2018v3.1",
      XML_BATCH: "download990xml_2019_8", TOTAL_REVENUE: "2813454935", CONTRIBUTIONS: "817365759",
      PROGRAM_SERVICE_REVENUE: "1883680966", INVESTMENT_INCOME: "65889415", OTHER_REVENUE: "46518795",
      TOTAL_EXPENSES: "2937181875", TOTAL_ASSETS_EOY: "3049904049", TOTAL_LIABILITIES_EOY: "1607739689", EMPLOYEES: "19363" });
    expect(r.notes.join("\n")).toMatch(/found in download990xml_2019_8 after reading the directories of 9 batches/);
    const soi = one(csv(s, "irs-soi", "soi"), () => true);
    const v = (k: string) => soi[k] ?? soi[k.toUpperCase()];
    expect([v("totrevenue"), v("totcntrbgfts"), v("totprgmrevnue"), v("totfuncexpns"), v("totassetsend"), v("totliabend"),
      v("noemplyeesw3cnt")]).toEqual([rc.TOTAL_REVENUE, rc.CONTRIBUTIONS, rc.PROGRAM_SERVICE_REVENUE, rc.TOTAL_EXPENSES,
      rc.TOTAL_ASSETS_EOY, rc.TOTAL_LIABILITIES_EOY, rc.EMPLOYEES]);
  });

  it("reads Forms 990-EZ and 990-PF of two schema years by OBJECT_ID; total revenue is the sum of its lines", async () => {
    const s = newSession();
    const r = await fetchOk(s, "irs-soi", { description: "990-EZ and 990-PF returns", requests: [
      { name: "x", endpoint: "efile_return", params: { object_id: ["202410229349201231", "202440189349100724",
        "201942909349200004", "201942909349100004"] } }] });
    const rows = csv(s, "irs-soi", "x");
    expect(rows.map((x) => [x.FORM, x.RETURN_VERSION.slice(0, 4)])).toEqual([["990EZ", "2023"], ["990PF", "2022"],
      ["990EZ", "2018"], ["990PF", "2018"]]);
    const ez = rows[0];
    expect([ez.EIN, ez.TOTAL_REVENUE, ez.CONTRIBUTIONS]).toEqual(["630809530", "106591", "106533"]);
    expect(rows[1]).toMatchObject({ EIN: "920908632", TOTAL_REVENUE: "16288" });
    expect(rows[2].TOTAL_REVENUE).toBe("121919");
    expect(r.notes.join("\n")).toMatch(/on 4 of 4 returns the total revenue equals the sum/);
  });

  it("lists officers and their compensation (990 Part VII)", async () => {
    const s = newSession();
    const r = await fetchOk(s, "irs-soi", { description: "Red Cross officers", requests: [
      { name: "off", endpoint: "efile_return", params: { ein: RED_CROSS, year: 2024, part: "officers" } }] });
    const rows = csv(s, "irs-soi", "off");
    expect(rows.length).toBe(30);
    const ceo = one(rows, (x) => x.PERSON === "GAIL MCGOVERN");
    expect([ceo.COMPENSATION, ceo.OTHER_COMPENSATION, ceo.OFFICER]).toEqual(["859260", "13951", "True"]);
    expect(rows.every((x) => ["True", "False"].includes(x.TRUSTEE_OR_DIRECTOR))).toBe(true);
    expect(r.notes.join("\n")).toMatch(/Part VII Section A/);
  });

  it("refuses requests that would read too much, and names what is missing", async () => {
    let f = await fetchFail({ requests: [{ name: "x", endpoint: "efile_index", params: { year: 2024 } }] });
    expect(f.code).toBe("invalid_request");
    expect(f.message).toMatch(/needs ein, name, tax_period or form/);
    f = await fetchFail({ requests: [{ name: "x", endpoint: "efile_index", params: { start_year: 2019, end_year: 2024, ein: "1" } }] });
    expect(f.message).toMatch(/4 or fewer/);
    f = await fetchFail({ requests: [{ name: "x", endpoint: "efile_return", params: { ein: RED_CROSS } }] });
    expect(f.message).toMatch(/give year/);
    f = await fetchFail({ requests: [{ name: "x", endpoint: "efile_return", params: { object_id: "12345" } }] });
    expect(f.message).toMatch(/18-digit/);
    f = await fetchFail({ requests: [{ name: "x", endpoint: "efile_index", params: { year: 2018, ein: RED_CROSS } }] });
    expect(f.message).toMatch(/covers 2019/);
    expect(f.fix).toBeTruthy();
  });

  it("says when a return is not in the batches", async () => {
    const f = await fetchFail({ requests: [{ name: "x", endpoint: "efile_return", params: { object_id: "201842909349209999" } }] });
    expect(f.code).toBeTruthy();
    expect(f.message).toMatch(/not in the e-file batches/);
    expect(f.fix).toBeTruthy();
  });
});

describe("irs-soi e-file on the manual route", () => {
  it("reads uploaded files: an index and a batch zip, or one return's XML", async () => {
    const ad: any = (await load("irs-soi")).adapter;
    const up = fs.mkdtempSync(path.join(os.tmpdir(), "irs-efile-up-"));
    fs.copyFileSync(path.join(FIX, "index_2024_subset.csv"), path.join(up, "index_2024.csv"));
    fs.copyFileSync(path.join(FIX, "efile_2024_TEOS_XML_03A_subset.zip"), path.join(up, "2024_TEOS_XML_03A.zip"));
    let rows = await ad.parseUpload(null, { name: "rc", endpoint: "efile_return", params: { ein: RED_CROSS, year: 2024 } },
      [path.join(up, "index_2024.csv"), path.join(up, "2024_TEOS_XML_03A.zip")]);
    expect(rows.map((x: any) => [x.OBJECT_ID, x.TOTAL_REVENUE, x.XML_BATCH])).toEqual([["202420679349300232", "3217077611",
      "2024_TEOS_XML_03A"]]);
    // one return, taken out of its batch
    const zip = path.join(FIX, "efile_2024_TEOS_XML_01A_subset.zip");
    const m = (await zipMembers(fileSource(zip))).get("202440189349100724_public.xml")!;
    const xml = path.join(up, "202440189349100724_public.xml");
    fs.writeFileSync(xml, await readMember(fileSource(zip), m));
    rows = await ad.parseUpload(null, { name: "pf", endpoint: "efile_return", params: { object_id: "202440189349100724" } }, [xml]);
    expect(rows.map((x: any) => [x.EIN, x.FORM, x.TOTAL_REVENUE])).toEqual([["920908632", "990PF", "16288"]]);
    // a missing upload names the file to get
    await expect(ad.parseUpload(null, { name: "x", endpoint: "efile_index", params: { year: 2023, ein: RED_CROSS } }, [xml]))
      .rejects.toThrow(/index/);
  });

  it("the manual bundle names each year's index and the batch download", async () => {
    const s = newSession();
    const r: any = await T.manualBundle(s, { sources: [{ source: "irs-soi", spec: { requests: [
      { name: "rc", endpoint: "efile_return", params: { ein: RED_CROSS, start_year: 2023, end_year: 2024 } }] } }] });
    expect(r.items.map((i: any) => i.filename)).toEqual(["index_2023.csv", "index_2024.csv", "rc.zip"]);
    expect(r.items[1].url).toBe("https://apps.irs.gov/pub/epostcard/990/xml/2024/index_2024.csv");
  });
});

describe("irs-soi .dat extracts and earlier table numbering", () => {
  it("reads a 2014 space-delimited .dat extract, keeping empty fields, and checks its count against the IRS layout", async () => {
    const s = newSession();
    const r = await fetchOk(s, "irs-soi", { description: "990-PF extract 2014", requests: [
      { name: "pf", endpoint: "eo_extract", params: { year: 2014, form: "990pf", ein: ["010024907", "010131950", "263424915"] } }] });
    const rows = csv(s, "irs-soi", "pf");
    const ein = (x: Record<string, string>) => x.EIN ?? x.ein;
    expect(rows.map(ein)).toEqual(["010024907", "010131950", "263424915"]);
    const x = rows[2];
    const k = (n: string) => x[n] ?? x[n.toLowerCase()];
    expect([k("TOTASSETSEND"), k("TOTLIABEND"), k("TFUNDNWORTH")]).toEqual(["564830", "", "564830"]);
    // the fixture is cut to three returns: the count check reports the difference from the 101,381 the layout states
    expect(r.notes.join("\n")).toMatch(/py14_990pf\.dat: space-delimited \.dat .*3 returns read, but 14eofinextractdoc\.xls states 101381/);
  });

  it("finds a year before 2011's Table 1.4 under its SOI Bulletin number; the overlapping year agrees", async () => {
    const s = newSession();
    const r = await fetchOk(s, "irs-soi", { description: "All returns, 2011, two numberings", requests: [
      { name: "bul", endpoint: "table", params: { table: "in_bul_1", year: 2011, rows: ["All returns, total"] } },
      { name: "cur", endpoint: "table", params: { table: "in_1.4", year: 2011, rows: ["All returns, total"] } }] });
    const bul = csv(s, "irs-soi", "bul"), cur = csv(s, "irs-soi", "cur");
    const val = (rows: Record<string, string>[], re: RegExp) => one(rows, (x) => re.test(x.COLUMN) && x.COL !== "").VALUE;
    for (const re of [/^Number of returns$/, /^Adjusted gross income less deficit$/]) {
      expect(val(bul, re)).toBe(val(cur, re));
    }
    expect(val(cur, /^Number of returns$/)).toBe("145370240");
    expect(val(cur, /^Adjusted gross income less deficit$/)).toBe("8374142977");
    expect(bul.every((x) => x.TABLE === "in_bul_1")).toBe(true);
    expect(r.citation).toBeTruthy();
  });

  it("fills a year Table 3.3 was not published for from its Bulletin table, marking the rows", async () => {
    // Publication 1304 Table 3.3 starts with 1996; for 1995 the page links Bulletin Table 2 (95in02ar.xls)
    const s = newSession();
    const r = await fetchOk(s, "irs-soi", { description: "All returns, 1995", requests: [
      { name: "t", endpoint: "table", params: { table: "in_3.3", year: 1995, rows: ["All returns"] } }] });
    const rows = csv(s, "irs-soi", "t");
    expect(new Set(rows.map((x) => x.TABLE))).toEqual(new Set(["in_bul_2"]));
    expect(new Set(rows.map((x) => x.YEAR))).toEqual(new Set(["1995"]));
    // the number of returns equals Publication 1304 Table 1.4 for 1995 (95in14ar.xls: 118,218,327, read 2026-12-06)
    const cell = (col: string, line = "14") => one(rows, (x) => x.COL === col && x.LINE === line);
    expect([cell("1").COLUMN, cell("1").VALUE]).toEqual(["Number of | returns", "118218327"]);
    expect([cell("3").COLUMN, cell("3").VALUE]).toEqual(["Taxable income | Number | Amount", "2813826386"]);
    // the second printed page numbers its panels 8-15 and 24-31: column numbers in runs, not one run
    expect([cell("9", "44").COLUMN, cell("9", "44").VALUE]).toEqual(["Tax credits--continued | Child care credit | Number | Amount", "2517962"]);
    expect(cell("24", "44").VALUE).toBe("89233118");
    expect(r.notes.join("\n")).toMatch(/1995 read from in_bul_2 .*COL\) differ/s);
  });

  it("says plainly that the Corporation Source Book ends with 2013", async () => {
    const f = await fetchFail({ requests: [{ name: "x", endpoint: "table", params: { table: "corporation source book" } }] });
    expect(f.message).toMatch(/2000-2013/);
    expect(f.message).toMatch(/2013/);
  });
});
