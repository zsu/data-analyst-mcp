/** fred: a series named for a whole-release download that is not in the pages read is a problem, not a silent gap. */
import { describe, expect, it } from "vitest";
import { addReleaseRows, newParts } from "../src/deep/_fred_pack.js";

const series = (...ids: string[]) => ids.map((id) => ({ series_id: id, title: id, observations: [{ date: "2024-01-01", value: "1" }] }));

describe("fred release_observations, named series", () => {
  it("one of several named series missing from a complete walk is reported", () => {
    const parts = newParts([]);
    addReleaseRows(parts, { release_id: 53, series: ["A191RL1Q225SBEA", "GDPC1"], max_pages: 2 },
      { release_id: 53, name: "GDP", has_more: false }, series("A191RL1Q225SBEA", "GDP"));
    expect(parts.problems.join(" ")).toContain("GDPC1");
  });
  it("every named series present: no problem", () => {
    const parts = newParts([]);
    addReleaseRows(parts, { release_id: 53, series: ["GDP"], max_pages: 2 },
      { release_id: 53, name: "GDP", has_more: false }, series("A191RL1Q225SBEA", "GDP"));
    expect(parts.problems).toEqual([]);
  });
  it("a named series that ends the pages read while more pages exist is named as possibly cut", () => {
    const parts = newParts([]);
    addReleaseRows(parts, { release_id: 53, series: ["GDP"], max_pages: 1 },
      { release_id: 53, name: "GDP", has_more: true, next_cursor: "x" }, series("A191RL1Q225SBEA", "GDP"));
    expect(parts.problems.join(" ")).toMatch(/GDP\b.*cut|cut.*\bGDP\b/);
  });
});
