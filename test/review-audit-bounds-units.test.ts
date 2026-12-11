/**
 * audit_answer reads a bound ("more than", "over", "less than", "under") as a bound, not as "about": the fact must
 * lie on the stated side. A table cell is read in the unit its column header states ("thousands of dollars"), not at
 * any scale that happens to fit.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkAnswer } from "../src/report/audit_answer.js";

/** The "every number is a fact" result of the answer check: [ok, message]. */
function numbersCheck(answer: string, facts: Record<string, any>): [boolean, string] {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "da-ans-"));
  fs.writeFileSync(path.join(ws, "answer.md"), answer);
  const [res] = checkAnswer(ws, facts, {});
  const r = res.find(([c, , m]) => c === "answer" && /every number in answer\.md|not found among the facts/.test(m));
  expect(r).toBeDefined();
  return [r![1], r![2]];
}
const rate = (v: number) => ({ rate: { value: v, fmt: "pct:1", source: "x", label: "rate" } });

describe("bounds", () => {
  it("fails a bound on the wrong side of the fact", () => {
    expect(numbersCheck("The rate was more than 3 percent.\n", rate(0.026))[0]).toBe(false);
    expect(numbersCheck("The rate was over 3 percent.\n", rate(0.026))[0]).toBe(false);
    expect(numbersCheck("The rate was under 3 percent.\n", rate(0.034))[0]).toBe(false);
    expect(numbersCheck("The rate was less than 3 percent.\n", rate(0.034))[0]).toBe(false);
    expect(numbersCheck("The rate was more than 3 percent.\n", rate(0.03))[0]).toBe(false);
  });

  it("passes a bound on the right side, and keeps about as rounding", () => {
    expect(numbersCheck("The rate was more than 3 percent.\n", rate(0.034))[0]).toBe(true);
    expect(numbersCheck("The rate was under 3 percent.\n", rate(0.026))[0]).toBe(true);
    expect(numbersCheck("The rate was about 3 percent.\n", rate(0.026))[0]).toBe(true);
    expect(numbersCheck("The rate was about 3 percent.\n", rate(0.034))[0]).toBe(true);
    // a fall is a bound on its size
    expect(numbersCheck("The rate fell more than 3 percent.\n",
      { rate: { value: -0.034, fmt: "pct:1", source: "x", label: "rate change" } })[0]).toBe(true);
  });
});

describe("table units", () => {
  const rev = { revenue: { value: 1234000000, fmt: "dollars:0", source: "x", label: "revenue" } };
  const table = (head: string, cell: string) => `Revenue, 2024.\n\n| Item | ${head} |\n|---|---|\n| Revenue | ${cell} |\n`;

  it("fails a cell that the header's unit makes a different amount", () => {
    expect(numbersCheck(table("Revenue (thousands of dollars)", "1,234"), rev)[0]).toBe(false);
    expect(numbersCheck(table("Revenue ($ billions)", "1,234"), rev)[0]).toBe(false);
  });

  it("passes a cell in the header's unit, and a header with no unit as before", () => {
    expect(numbersCheck(table("Revenue (millions of dollars)", "1,234"), rev)[0]).toBe(true);
    expect(numbersCheck(table("Revenue ($ billions)", "1.234"), rev)[0]).toBe(true);
    expect(numbersCheck(table("Revenue", "1,234"), rev)[0]).toBe(true);
    // a rate per thousand is no scale
    expect(numbersCheck(table("Deaths per thousand", "12.3"), { d: { value: 12.3, source: "x", label: "deaths" } })[0]).toBe(true);
    // a fact stored in thousands, shown in a thousands column
    expect(numbersCheck(table("Jobs (thousands)", "1,234"), { jobs: { value: 1234, fmt: "thousands:0", source: "x", label: "jobs" } })[0]).toBe(true);
  });
});
