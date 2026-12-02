/**
 * rma: the reinsurance workbooks are recorded (2026-11-11). The Summary of Business zips (3 MB a year) are over
 * the fixture size limit, so coverage is tested on lines of sobcov_2024.txt (downloaded 2026-11-11), zipped and
 * read through ingest: the same reader as fetch.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import adapter from "../../src/adapters/rma.js";
import { tsvRecords } from "../../src/core/tabular.js";
import * as T from "../../src/tools.js";
import { csv, failure, fetchOk, fixtures, isolate, newSession, prepare } from "../helpers.js";

beforeAll(() => isolate());

const LINES = [
  "2024|19|IA|001|Adair                         |0041|Corn                          |05|ARP       |A    |RBUP|.9000|1|1|0|1|0|Acres                    |12|0|8084|684|301|0|0|0|0|.00",
  "2024|19|IA|001|Adair                         |0041|Corn                          |88|ECO-RP    |A    |RBUP|.9500|23|18|0|79|0|Acres                    |0|8644|636513|354983|156189|0|0|0|0|.00",
  "2024|19|IA|001|Adair                         |0081|Soybeans                      |05|ARP       |A    |RBUP|.9000|1|1|0|1|0|Acres                    |91|0|46364|3385|1489|0|0|0|0|.00",
  "2024|31|NE|001|Adams                         |0041|Corn                          |88|ECO-RP    |A    |RBUP|.9500|9|9|7|45|32|Acres                    |0|2734|269619|136573|60091|0|0|0|85031|.62",
  "2024|01|AL|083|Limestone                     |0081|Soybeans                      |02|RP        |A    |RBUP|.6000|2|1|1|1|1|Acres                    |237|0|101016|2616|1953|0|0|0|-6461|-2.47",
];

describe("rma", () => {
  it("reads the reinsurance results by fund, without the footnotes", async () => {
    const s = newSession();
    const r: any = await fetchOk(s, "rma", { description: "SRA 2024", requests: [
      { name: "sra", endpoint: "reinsurance", params: { year: "2024", level: "National" } },
      { name: "sra_st", endpoint: "reinsurance", params: { year: "2024", level: "State", state: ["ia", "NE"] } }] });
    expect(r.status).toBe("ok");
    const nat = csv(s, "rma", "sra");
    expect(nat.map((x) => x.Fund)).toEqual(["A", "C", "Total"]);
    expect(Object.keys(nat[0])[0]).toBe("Fund");
    expect(nat[2]["Gross Premium"]).toBe("15897885302");
    expect(nat[2]["Net Gain/(Loss) *"]).toBe("1809401390.555");
    const st = csv(s, "rma", "sra_st");
    expect(st.map((x) => `${x.State} ${x.Fund}`)).toEqual(["IA A", "IA C", "NE A", "NE C"]);
  });

  it("names the Summary of Business fields and filters by state, crop and plan", async () => {
    const spec = { description: "Iowa corn 2024", requests: [{ name: "ia_corn", endpoint: "coverage",
      params: { year: "2024", state: "19", commodity: "corn", plan: ["ARP", "88"] } }] };
    const s = newSession();
    fixtures("rma");
    await prepare(s, "rma", spec);
    const up = fs.mkdtempSync(path.join(os.tmpdir(), "rma-up-"));
    fs.writeFileSync(path.join(up, "sobcov_2024.zip"), zipSync({ "sobcov_2024.txt": Buffer.from(LINES.join("\r\n") + "\r\n") }));
    const r: any = await T.ingest(s, { source: "rma", spec, files: [up] });
    expect(r.status).toBe("ok");
    const rows = csv(s, "rma", "ia_corn");
    expect(rows.map((x) => x["Insurance Plan Name Abbreviation"])).toEqual(["ARP", "ECO-RP"]);
    expect(rows[1]).toMatchObject({ "Location County Name": "Adair", "Commodity Code": "0041", "Coverage Level": ".9500",
      "Endorsed/Companion Acres": "8644", "Liability Amount": "636513", "Total Premium Amount": "354983",
      "Subsidy Amount": "156189", "Indemnity Amount": "0", "Loss Ratio": ".00" });
  });

  // lines of colsom_2023.txt (downloaded 2026-12-02; the zip is 6 MB)
  const COL = [
    "2023|19|IA|001|Adair                         |0041|Corn                          |02|RP        |A|H |01|Decline in Price|09|SEP|2023|6|6|1825.4000000000|.0000000000|1871730.0000000000|161426.0000000000|95442.0000000000|65984.0000000000|.0000000000|.0000000000|.0000000000|1825.4000000000|166534.0000000000|1.03",
    "2023|19|IA|001|Adair                         |0041|Corn                          |02|RP        |A|H |01|Decline in Price|10|OCT|2023|4|4|642.0640000000|.0000000000|540669.2000000000|35699.8000000000|15420.0000000000|20279.8000000000|.0000000000|.0000000000|.0000000000|642.0640000000|93752.6000000000|2.63",
    "2023|19|IA|001|Adair                         |0081|Soybeans                      |02|RP        |A|H |01|Decline in Price|08|AUG|2023|3|3|100.0375000000|.0000000000|66697.0000000000|3493.0000000000|1795.0000000000|1698.0000000000|.0000000000|.0000000000|.0000000000|100.0375000000|2914.0000000000|.83",
    "2023|31|NE|001|Adams                         |0011|Wheat                         |02|RP        |A|H |11|Drought|01|JAN|2023|2|2|54.7300000000|.0000000000|16413.0000000000|2958.0000000000|1353.0000000000|1532.0000000000|.0000000000|.0000000000|.0000000000|54.7300000000|6383.0000000000|2.16",
    "2023|01|AL|011|Bullock                       |0041|Corn                          |02|RP        |A|UH|01|Decline in Price|07|JUL|2023|1|1|61.3900000000|.0000000000|29060.0000000000|6553.0000000000|1507.0000000000|5046.0000000000|.0000000000|.0000000000|.0000000000|61.3900000000|-12592.0000000000|-1.92",
  ];

  it("names the cause of loss fields and filters by state, crop, cause and month", async () => {
    const spec = { description: "Iowa corn price losses 2023", requests: [{ name: "ia_corn_col", endpoint: "cause_of_loss",
      params: { year: "2023", state: "ia", commodity: "0041", cause: "decline in price", month_of_loss: ["10", "SEP"] } }] };
    const s = newSession();
    fixtures("rma");
    await prepare(s, "rma", spec);
    const up = fs.mkdtempSync(path.join(os.tmpdir(), "rma-col-"));
    fs.writeFileSync(path.join(up, "colsom_2023.zip"), zipSync({ "colsom_2023.txt": Buffer.from(COL.join("\r\n") + "\r\n") }));
    const r: any = await T.ingest(s, { source: "rma", spec, files: [up] });
    expect(r.status).toBe("ok");
    const rows = csv(s, "rma", "ia_corn_col");
    expect(rows.map((x) => x["Month of Loss Name"])).toEqual(["SEP", "OCT"]);
    expect(rows[0]).toMatchObject({ "State Abbreviation": "IA", "County Name": "Adair", "Stage Code": "H",
      "Cause of Loss Code": "01", "Cause of Loss Description": "Decline in Price", "Year of Loss": "2023",
      "Policies Indemnified": "6", "Total Premium": "161426.0000000000", "Subsidy": "65984.0000000000",
      "Indemnity Amount": "166534.0000000000", "Loss Ratio": "1.03" });
    const neg = adapter.normalize!({ name: "x", endpoint: "cause_of_loss", params: { state: "01", cause: "01" } }, {},
      [{ "State Code": "01", "Cause of Loss Code": "01", "Indemnity Amount": "-12592" },
        { "State Code": "01", "Cause of Loss Code": "11" }]);
    expect(neg).toEqual([{ "State Code": "01", "Cause of Loss Code": "01", "Indemnity Amount": "-12592" }]);
  });

  it("keeps negative indemnities and refuses a layout with more fields", () => {
    const rows = adapter.normalize!({ name: "x", endpoint: "coverage", params: { state: "AL" } }, {},
      [{ "Location State Abbreviation": "AL", "Indemnity Amount": "-6461" }, { "Location State Abbreviation": "IA" }]);
    expect(rows).toEqual([{ "Location State Abbreviation": "AL", "Indemnity Amount": "-6461" }]);
    expect(tsvRecords({ delimiter: "|", columns: ["a", "b"] }, "1|2\n\n3|4\n")).toEqual([{ a: "1", b: "2" }, { a: "3", b: "4" }]);
    expect(() => tsvRecords({ delimiter: "|", columns: ["a", "b"] }, "1|2|3\n")).toThrow(/3 fields, the layout names 2/);
  });

  it("checks the year and level", async () => {
    const s = newSession();
    const spec = { description: "bad", requests: [{ name: "x", endpoint: "reinsurance", params: { year: "24", level: "county" } },
      { name: "y", endpoint: "cause_of_loss", params: { year: "23" } }] };
    const f = await failure(fetchOk(s, "rma", spec));
    expect(f.message).toMatch(/4-digit year/);
    expect(f.message).toMatch(/National or State/);
    expect(f.message).toMatch(/request "y": year is a 4-digit year/);
  });
});
