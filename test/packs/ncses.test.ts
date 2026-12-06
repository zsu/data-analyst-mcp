/**
 * ncses: fixtures recorded from ncses.nsf.gov on 2026-12-06, the workbooks unchanged:
 *   nsf27308-tab001/-tab002/-tab020.xlsx  HERD FY 2025 tables 1, 2 and 20
 *   nsf26307-tab001-001.xlsx              GSS 2024 table 1-1
 *   herd_2025.html                        the HERD 2025 year page cut to its title, year menu and table sections
 * Published figures checked here:
 *   - InfoBrief NSF 27-310 (ncses.nsf.gov/pubs/nsf27310): "Total higher education research and development (R&D)
 *     expenditures reached $124.4 billion in FY 2025, an increase of $6.8 billion from FY 2024"; federally funded
 *     R&D "increased by 4.2%". Table 1: FY 2025 124,425 and FY 2024 117,666 (millions).
 *   - each table's total equals the sum of its components (within the rounding the tables' own note allows).
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { load } from "../../src/core/packs.js";
import { csv, failure, fetchOk, isolate, newSession, TEST_DIR } from "../helpers.js";
import { plainNumber, readNcsesWorkbook } from "../../src/adapters/_ncses_read.js";

beforeAll(() => isolate());

const FIX = path.join(TEST_DIR, "packs", "ncses", "fixtures");
type R = Record<string, string>;
const cell = (t: R[], label: string, column: string, parent = "") =>
  t.find((r) => r.ROW_LABEL === label && r.COLUMN === column && r.PARENT === parent)?.VALUE;

describe("ncses", () => {
  it("lists a survey year's tables from its page", async () => {
    const s = newSession();
    const r = await fetchOk(s, "ncses", { description: "HERD 2025 tables", requests: [
      { name: "lst", endpoint: "table_list", params: { survey: "herd", year: "2025" } }] });
    expect(r.status).toBe("ok");
    const t = csv(s, "ncses", "lst");
    expect(t.length).toBe(49);
    const t1 = t.find((x) => x.TABLE === "nsf27308-tab001")!;
    expect(t1).toMatchObject({ SURVEY: "herd", YEAR: "2025", NUMBER: "Table 1", SECTION: "Data Tables",
      TITLE: "Higher education R&D expenditures, by source of funds: FYs 1953–2025",
      XLSX: "https://ncses.nsf.gov/pubs/nsf27308/assets/data-tables/tables/nsf27308-tab001.xlsx" });
    expect(t.find((x) => x.TABLE === "nsf27308-taba-001")).toMatchObject({ NUMBER: "Table A-1", SECTION: "Technical Tables" });
  });

  it("reads HERD table 1 and matches the InfoBrief's headline figures", async () => {
    const s = newSession();
    const r = await fetchOk(s, "ncses", { description: "HERD FY 2025 table 1", requests: [
      { name: "t1", endpoint: "table", params: { table: "nsf27308-tab001" } }] });
    expect(r.status).toBe("ok");
    const t = csv(s, "ncses", "t1");
    const total = (fy: string) => Number(cell(t, fy, "All R&D expenditures"));
    expect(total("2025")).toBe(124425);
    expect(Math.round(total("2025") / 100) / 10).toBe(124.4);                       // "$124.4 billion"
    expect(Math.round((total("2025") - total("2024")) / 100) / 10).toBe(6.8);       // "an increase of $6.8 billion"
    const fed = (fy: string) => Number(cell(t, fy, "Source of funds | Federal government"));
    expect(Math.round((fed("2025") / fed("2024") - 1) * 1000) / 10).toBe(4.2);     // federal "increased by 4.2%"
    // the total equals the sum of the sources, within rounding ("Because of rounding, detail may not add to total")
    const sources = ["Federal government", "State and local government", "Institution funds", "Business", "All other sources"];
    for (const fy of ["2010", "2020", "2024", "2025"]) {
      const sum = sources.reduce((a, c) => a + Number(cell(t, fy, `Source of funds | ${c}`)), 0);
      expect(Math.abs(sum - total(fy))).toBeLessThanOrEqual(sources.length * 0.5);
    }
    expect(t[0]).toMatchObject({ TABLE: "nsf27308-tab001", ROW: "6", ROW_LABEL: "1953", ROW_FLAG: "c", VALUE: "255",
      UNITS: "Dollars in millions" });
    expect(t.find((x) => x.ROW_LABEL === "1954")!.ROW_FLAG).toBe("");
    const notes = csv(s, "ncses", "t1__notes");
    expect(notes.find((n) => n.KIND === "title")!.TEXT).toBe("Higher education R&D expenditures, by source of funds: FYs 1953–2025");
    expect(notes.find((n) => n.KIND === "units")!.TEXT).toBe("Dollars in millions");
    expect(notes.find((n) => n.KIND === "footnote" && n.MARK === "c")!.TEXT).toMatch(/^Data are estimated based on data collected in surrounding years/);
    expect(notes.find((n) => n.KIND === "note")!.TEXT).toBe("Because of rounding, detail may not add to total.");
    expect(notes.find((n) => n.KIND === "source")!.TEXT).toBe("National Center for Science and Engineering Statistics, Higher Education Research and Development Survey.");
    expect(r.citation).toBeTruthy();
  });

  it("finds a table by number through the year page and reads a three-line header with sections", async () => {
    const s = newSession();
    const r = await fetchOk(s, "ncses", { description: "HERD FY 2025 table 2", requests: [
      { name: "t2", endpoint: "table", params: { table: "Table 2", survey: "herd", year: "2025" } }] });
    expect(r.status).toBe("ok");
    const t = csv(s, "ncses", "t2");
    const v = (c: string) => Number(cell(t, "2025", c, "All institutions"));
    expect(v("All R&D expenditures")).toBe(124424631);       // table 1: 124,425 millions
    // all institutions = short form + standard form institutions
    const sub = (pop: string) => Number(cell(t, "2025", "All R&D expenditures", `All institutions > ${pop}`));
    expect(sub("Short form institutions") + sub("Standard form institutions")).toBe(124424631);
    expect(t.find((x) => x.ROW_LABEL === "Short form institutions")).toBeUndefined();  // a heading, in PARENT only
    expect(csv(s, "ncses", "t2__notes").find((n) => n.KIND === "footnote")!.MARK).toBe("a");
    // the parts of institution funds and the sources each sum exactly to their total in thousands
    expect(v("Source of funds | Institution funds | Institutionally financed research") + v("Source of funds | Institution funds | Cost sharing") +
      v("Source of funds | Institution funds | Unrecovered indirect costs")).toBe(v("Source of funds | Institution funds | Total"));
    const parts = ["Federal government", "State and local government", "Institution funds | Total", "Business", "Nonprofit organizations", "All other sources"];
    expect(parts.reduce((a, c) => a + v(`Source of funds | ${c}`), 0)).toBe(v("All R&D expenditures"));
    expect(t.find((x) => x.PARENT === "All institutions" && x.ROW_LABEL === "2025")!.LEVEL).toBe("1");
  });

  it("keeps flag columns and footnote marks of an institution table, and filters rows and columns", async () => {
    const s = newSession();
    await fetchOk(s, "ncses", { description: "HERD FY 2025 table 20", requests: [
      { name: "t20", endpoint: "table", params: { table: "nsf27308-tab020" } },
      { name: "um", endpoint: "table", params: { table: "nsf27308-tab020", rows: ["U. Michigan, Ann Arbor"], columns: ["All R&D expenditures"] } }] });
    const t = csv(s, "ncses", "t20");
    expect(t.some((x) => x.COLUMN.endsWith("_col4") || x.COLUMN.startsWith("column "))).toBe(false);
    expect(t.filter((x) => x.FLAG === "i").length).toBeGreaterThan(0);
    const tyler = t.filter((x) => x.ROW_LABEL === "U. Texas, Tyler");
    expect(tyler.every((x) => x.ROW_FLAG === "a")).toBe(true);
    // the institutions under "All institutions" sum to it (thousands of dollars, as published)
    const kids = t.filter((x) => x.PARENT === "All institutions" && x.COLUMN === "All R&D expenditures");
    const all = Number(cell(t, "All institutions", "All R&D expenditures"));
    expect(kids.length).toBe(427);
    expect(kids.reduce((a, x) => a + Number(x.VALUE), 0)).toBe(all);
    const um = csv(s, "ncses", "um");
    expect(um).toEqual([expect.objectContaining({ ROW_LABEL: "U. Michigan, Ann Arbor", COLUMN: "All R&D expenditures", VALUE: "2213196" })]);
    const legend = csv(s, "ncses", "t20__notes").find((n) => n.KIND === "legend")!;
    expect(legend.TEXT).toBe("i = imputed. NA = not available; data were not provided by institution.");
  });

  it("reads indented sections and several marks on one label (GSS table 1-1)", () => {
    const t = readNcsesWorkbook(fs.readFileSync(path.join(FIX, "nsf26307-tab001-001.xlsx")));
    const row = (label: string, parent = "") => t.rows.find((r) => r.label === label && r.parents.join(" > ") === parent)!;
    const v = (label: string, col: string, parent = "") => Number(row(label, parent).cells.find((c) => c.column === col)!.value);
    expect(row("2010").flag).toBe("c,d");
    expect(v("2024", "Graduate students | All fields")).toBe(818078);
    expect(v("2024", "Graduate students | Science") + v("2024", "Graduate students | Engineering") + v("2024", "Graduate students | Health")).toBe(818078);
    expect(v("2024", "Graduate students | All fields", "Master's students") + v("2024", "Graduate students | All fields", "Doctoral students")).toBe(818078);
    expect(row("1978").cells.find((c) => c.column === "Postdoctoral appointees | All fields")!.value).toBe("na");
  });

  it("writes stored numbers as plain decimals and leaves text alone", () => {
    expect(plainNumber("6.128661E7")).toBe("61286610");
    expect(plainNumber("1.08703229E8")).toBe("108703229");
    expect(plainNumber("255.0")).toBe("255");
    expect(plainNumber("0.13447")).toBe("0.13447");
    expect(plainNumber("1.2E-4")).toBe("0.00012");
    expect(plainNumber("-0.0")).toBe("0");
    expect(plainNumber("NA")).toBe("NA");
  });

  it("says which years exist when a year has no page", async () => {
    const s = newSession();
    const f = await failure(fetchOk(s, "ncses", { description: "HERD 2030", requests: [
      { name: "lst", endpoint: "table_list", params: { survey: "herd", year: "2030" } }] }));
    expect(f.code).toBeTruthy();
    expect(f.fix).toBeTruthy();
    expect(f.message).toContain("2021, 2022, 2023, 2024, 2025");
  });

  it("refuses an unknown survey and a table number without a survey before any request", async () => {
    const s = newSession();
    const f = await failure(fetchOk(s, "ncses", { description: "bad", requests: [
      { name: "a", endpoint: "table_list", params: { survey: "nope" } },
      { name: "b", endpoint: "table", params: { table: "Table 1" } }] }));
    expect(f.code).toBe("invalid_request");
    expect(f.message).toContain("unknown survey");
    expect(f.message).toContain("needs survey");
  });

  it("offers the Excel file for the manual route and reads it on upload", async () => {
    const p = await load("ncses");
    const spec = { description: "t1", requests: [{ name: "t1", endpoint: "table", params: { table: "nsf27308-tab001" } }] };
    const items = p.adapter!.manualItems!(spec, p);
    expect(items[0]).toMatchObject({ url: "https://ncses.nsf.gov/pubs/nsf27308/assets/data-tables/tables/nsf27308-tab001.xlsx",
      filename: "nsf27308-tab001.xlsx" });
    const rows = await p.adapter!.parseUpload!(p, spec.requests[0], [path.join(FIX, "nsf27308-tab001.xlsx")]);
    expect(rows.find((r) => r.ROW_LABEL === "2025" && r.COLUMN === "All R&D expenditures")!.VALUE).toBe("124425");
  });
});
