/** snapqc: a blank household size or benefit is not counted as 0 in the weighted summary. */
import { describe, expect, it } from "vitest";
import { Database, summaryRows } from "../src/adapters/snapqc.js";

function db(rows: Record<string, string>[]): Database {
  return Object.assign(Object.create(Database.prototype), { db: "qc_pub_fy2024", fy: 2024, months: ["202310"], header: [], rows });
}
const row = (size: string, ben: string) => ({ STATE: "66", YRMONTH: "202310", HWGT: "10", FYWGT: "10", FSUSIZE: size, FSBEN: ben });

describe("snapqc summary with blank cells", () => {
  it("leaves persons and benefits empty, with a note, when a sample unit has them blank", () => {
    const [rows, notes] = summaryRows(db([row("2", "300"), row("", "")]), null, null);
    const v = new Map(rows.filter((r) => r.get("state_abbr") === "GU").map((r) => [r.get("measure"), r.get("value")]));
    expect(v.get("units")).toBe("20.0");
    expect(v.get("persons")).toBe("");
    expect(v.get("benefits")).toBe("");
    expect(notes.join(" ")).toContain("blank");
  });
  it("complete cells give the weighted sums", () => {
    const [rows] = summaryRows(db([row("2", "300"), row("1", "100")]), null, null);
    const v = new Map(rows.filter((r) => r.get("state_abbr") === "GU").map((r) => [r.get("measure"), r.get("value")]));
    expect(v.get("persons")).toBe("30.0");
    expect(v.get("benefits")).toBe("4000.0");
  });
});
