/** replicate_se: a person with a full-sample weight but a blank replicate weight does not silently inflate the SE. */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { compute } from "../src/analysis/compute.js";
import { parseTable } from "../src/analysis/table.js";
import { isolate, newSession } from "./helpers.js";

beforeAll(() => isolate());

function run(data: string): { se?: string; error?: string; notes?: string[] } {
  const w = newSession().workspace;
  fs.mkdirSync(path.join(w, "data/demo"), { recursive: true });
  fs.writeFileSync(path.join(w, "data/demo/p.csv"), data);
  try {
    const res: any = compute(w, { inputs: { t: "data/demo/p.csv" }, save_as: "exhibits/a.csv", steps: [{ replicate_se:
      { estimates: { p: "sum(W * X) / sum(W)" }, weight: "W", replicates: "W1:W3", method: "sdr" } }] } as any);
    return { se: String(parseTable(fs.readFileSync(path.join(w, "exhibits/a.csv"), "utf8")).rows[0].p_se ?? ""), notes: res.notes };
  } catch (e) {
    return { error: String((e as Error).message) };
  }
}

describe("replicate_se with blank replicate weights", () => {
  it("gives no SE, with a note naming the blank replicate weight, rather than an inflated SE", () => {
    const r = run("X,W,W1,W2,W3\r\n1,10,,12,11\r\n0,20,25,15,18\r\n1,30,28,33,31\r\n");
    expect(r.error).toBeUndefined();
    expect(r.se).toBe("");
    expect((r.notes || []).join(" ")).toMatch(/replicate weights are blank where W is not \(W1\)/);
  });
  it("complete replicate weights still give the SE", () => {
    const r = run("X,W,W1,W2,W3\r\n1,10,8,12,11\r\n0,20,25,15,18\r\n1,30,28,33,31\r\n");
    expect(Number(r.se)).toBeCloseTo(0.13618, 4);
  });
});
