/**
 * irs-soi tax_gap: Table 1 of the IRS tax gap report (Publication 5869), read from the PDF.
 *
 * Fixtures (test/packs/irs-soi/fixtures/taxgap, recorded 2026-12-06 from irs.gov with this server's client): the
 * 10-2024 release (p5869.pdf, TY 2022 projections) and the 10-2023 release (irs-prior/p5869--2023.pdf, TY 2020 and
 * 2021), each trimmed to its cover, executive summary and Table 1 pages, with images and embedded font programs
 * removed (the text and its positions, as core/pdf.ts reads them, were checked to be identical to the full files').
 * irs-the-tax-gap_excerpt.html is the paragraph of https://www.irs.gov/statistics/irs-the-tax-gap that states the
 * TY 2022 figures (same day), kept to check the table against the agency's own text.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { taxGapRows } from "../../src/adapters/_irs-soi_taxgap.js";
import { DataError } from "../../src/core/http.js";
import { pdfText } from "../../src/core/pdf.js";
import * as T from "../../src/tools.js";
import { csv, failure, isolate, newSession, prepare, TEST_DIR } from "../helpers.js";

const SRC = "irs-soi";
const FX = path.join(TEST_DIR, "packs", "irs-soi", "fixtures", "taxgap");
const P24 = "p5869_p1_p4_p11.pdf", P23 = "p5869--2023_p1_p4_p10.pdf";

beforeAll(() => isolate());

const pages = (f: string) => pdfText(new Uint8Array(fs.readFileSync(path.join(FX, f))));

async function fetchTaxGap(spec: any): Promise<[any, any]> {
  const s = newSession();
  await prepare(s, SRC, spec);
  process.env.DATA_ANALYST_FIXTURES = FX;
  return [s, await T.fetchData(s, { source: SRC, spec })];
}

const colKey = (r: Record<string, any>) => `${r.tax_years}${r.revised === "True" ? " revised" : ""}`;
/** {tax_years[ revised]: {measure: value_num}} */
function byColumn(rows: Record<string, any>[]): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const r of rows) (out[colKey(r)] ??= {})[r.measure] = r.value_num;
  return out;
}
/** The columns in printed order (left to right). */
const order = (rows: Record<string, any>[]) =>
  [...new Set([...rows].sort((a, b) => Number(a.column) - Number(b.column)).map(colKey))];

describe("irs-soi: tax gap (Publication 5869 Table 1)", () => {
  it("the latest release, checked against the IRS tax gap page and the report's executive summary", async () => {
    const spec = { requests: [{ name: "gap", endpoint: "tax_gap" }] };
    const [s, r] = await fetchTaxGap(spec);
    expect(r.status).toBe("ok");
    expect(r.citation).toBeTruthy();
    const rows = csv(s, SRC, "gap");
    expect(rows.length).toBe(45); // 5 columns x 9 measures
    expect(Object.keys(rows[0])).toEqual(["release", "report_title", "table", "table_title", "page", "column", "tax_years",
      "first_tax_year", "last_tax_year", "annual_average", "estimate_type", "revised", "column_heading", "measure", "value",
      "value_num", "unit"]);
    expect([rows[0].release, rows[0].report_title]).toEqual(["10-2024", "Tax Gap Projections for Tax Year 2022"]);
    const c = byColumn(rows);
    expect(order(rows)).toEqual(["2014-2016", "2017-2019 revised", "2020 revised", "2021 revised", "2022"]);
    // the IRS tax gap page states the TY 2022 figures in its text
    const page = fs.readFileSync(path.join(FX, "irs-the-tax-gap_excerpt.html"), "utf8").replace(/<[^>]+>/g, " ");
    const said = (re: RegExp) => re.exec(page)![1];
    expect(c["2022"].gross_tax_gap).toBe(said(/gross tax gap for TY 2022 is \$ ?(\d+) billion/));
    expect(c["2022"].voluntary_compliance_rate).toBe(said(/projected VCR is ([\d.]+) percent/));
    expect(c["2022"].nonfiling_tax_gap).toBe(said(/Nonfiling \([^)]*\) \$(\d+) billion/));
    expect(c["2022"].underreporting_tax_gap).toBe(said(/Underreporting \([^)]*\) \$(\d+) billion/));
    expect(c["2022"].underpayment_tax_gap).toBe(said(/Underpayment \([^)]*\) \$(\d+) billion/));
    // the report's own executive summary (its page 4) states the net figures
    const summary = (await pages(P24))[1].text;
    expect(summary).toContain(`Net Tax Gap: $${c["2022"].net_tax_gap}B`);
    expect(summary).toContain(`Net Compliance Rate: ${c["2022"].net_compliance_rate}%`);
    expect(summary).toContain(`Enforced & Other Late Payments: $${c["2022"].enforced_and_other_late_payments}B`);
    expect(c["2022"]).toEqual({ total_true_tax: "4635", gross_tax_gap: "696", nonfiling_tax_gap: "63", underreporting_tax_gap: "539",
      underpayment_tax_gap: "94", voluntary_compliance_rate: "85.0", enforced_and_other_late_payments: "90", net_tax_gap: "606",
      net_compliance_rate: "86.9" });
    expect(c["2014-2016"].gross_tax_gap).toBe("496");
    const est = rows.find((x) => x.tax_years === "2014-2016")!;
    expect([est.estimate_type, est.annual_average, est.revised]).toEqual(["estimate", "True", "False"]);
    const ty22 = rows.find((x) => x.tax_years === "2022" && x.measure === "voluntary_compliance_rate")!;
    expect([ty22.estimate_type, ty22.value, ty22.unit]).toEqual(["projection", "85.0%", "percent"]);
  });

  it("the 10-2023 release: the original and the revised TY 2017-2019 projections are told apart", async () => {
    const spec = { requests: [{ name: "gap23", endpoint: "tax_gap", params: { release: "10-2023",
      measure: ["gross_tax_gap", "net_tax_gap", "voluntary_compliance_rate", "net_compliance_rate"] } }] };
    const [s] = await fetchTaxGap(spec);
    const rows = csv(s, SRC, "gap23"), c = byColumn(rows);
    expect(order(rows)).toEqual(["2014-2016", "2017-2019", "2017-2019 revised", "2020", "2021"]);
    expect(c["2017-2019"]).toEqual({ gross_tax_gap: "540", voluntary_compliance_rate: "85.1", net_tax_gap: "470", net_compliance_rate: "87.0" });
    expect(c["2017-2019 revised"].gross_tax_gap).toBe("550");
    // the executive summary of that release: TY 2021 gross $688B, VCR 84.9%, net $625B, NCR 86.3%
    const summary = (await pages(P23))[1].text;
    for (const s2 of ["Gross Tax Gap: $688B", "Voluntary Compliance Rate: 84.9%", "Net Tax Gap: $625B", "Net Compliance Rate: 86.3%"]) {
      expect(summary).toContain(s2);
    }
    expect(c["2021"]).toEqual({ gross_tax_gap: "688", voluntary_compliance_rate: "84.9", net_tax_gap: "625", net_compliance_rate: "86.3" });
  });

  it("a column that does not add up is refused, never shifted", async () => {
    const ps = await pages(P24);
    const row = ps[2].rows.find((r) => r.items[0].str === "Gross Tax Gap")!;
    [row.items[1].str, row.items[2].str] = [row.items[2].str, row.items[1].str]; // two cells swapped
    expect(() => taxGapRows(ps, { name: "x" }, P24, [])).toThrow(/does not add up/);
  });

  it("a release that is no longer at its address is not read as another", async () => {
    const ps = await pages(P24);
    let err: unknown;
    try {
      taxGapRows(ps, { name: "x", params: { release: "10-2023" } }, P24, []);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DataError);
    expect((err as DataError).kind).toBe("not_found");
    expect((err as DataError).message).toContain("now the 10-2024 release");
  });

  it("a bad release or measure is invalid_request", async () => {
    const s = newSession();
    const spec = { requests: [{ name: "x", endpoint: "tax_gap", params: { release: "2019", measure: "gap" } }] };
    await prepare(s, SRC, spec);
    process.env.DATA_ANALYST_FIXTURES = FX;
    const f = await failure(T.fetchData(s, { source: SRC, spec }));
    expect(f.code).toBe("invalid_request");
    expect(f.message).toContain("release '2019' is not one of latest, 10-2024, 10-2023");
  });

  it("manual bundle and ingest of the PDF", async () => {
    const spec = { requests: [{ name: "gap", endpoint: "tax_gap" }] };
    const b: any = await T.manualBundle(newSession(), { sources: [{ source: SRC, spec }] });
    expect(b.items.map((i: any) => [i.url, i.filename])).toEqual([["https://www.irs.gov/pub/irs-pdf/p5869.pdf", "p5869.pdf"]]);
    const s = newSession();
    delete process.env.DATA_ANALYST_FIXTURES;
    await prepare(s, SRC, spec);
    const up = fs.mkdtempSync(path.join(os.tmpdir(), "irs-up-"));
    fs.copyFileSync(path.join(FX, P24), path.join(up, "p5869.pdf"));
    const r: any = await T.ingest(s, { source: SRC, spec, files: [up] });
    expect(r.summary.route).toBe("manual_download");
    expect(byColumn(csv(s, SRC, "gap"))["2022"].gross_tax_gap).toBe("696");
  });
});
