/** sec: an EDGAR full-text search cut short (max_rows, or the index's 10,000 limit) is reported as partial. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import * as T from "../src/tools.js";
import { isolate, newSession, prepare, TEST_DIR } from "./helpers.js";

const FTS = { name: "goodwill_8k", endpoint: "full_text_search",
  params: { q: "\"goodwill impairment\"", forms: "8-K", startdt: "2024-01-01", enddt: "2024-01-05" } };
const F4 = { name: "aapl_form4", endpoint: "insider_filings", params: { cik: "320193", startdt: "2025-01-01", enddt: "2025-03-31" } };

beforeAll(() => isolate());

async function run(dir: string, requests: any[]): Promise<any> {
  process.env.DATA_ANALYST_FIXTURES = dir;
  const s = newSession();
  const spec = { description: "sec search cut", requests };
  await prepare(s, "sec", spec);
  return T.fetchData(s, { source: "sec", spec });
}

const recorded = () => path.join(TEST_DIR, "packs", "sec", "fixtures");

/** The recorded fixtures plus a search whose index reports 10,000 hits ("gte"), served 100 at a time. */
function fullIndex(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "da-sec-gte-"));
  for (const f of fs.readdirSync(recorded())) fs.copyFileSync(path.join(recorded(), f), path.join(d, f));
  const idx = JSON.parse(fs.readFileSync(path.join(d, "index.json"), "utf8"));
  const base = "GET https://efts.sec.gov/LATEST/search-index?q=merger&forms=8-K";
  for (let from = 0; from < 10000; from += 100) {
    const hits = Array.from({ length: 100 }, (_, i) => ({ _id: `0000000001-24-${String(from + i).padStart(6, "0")}:a.htm`,
      _source: { ciks: ["0000000001"], form: "8-K", file_date: "2024-01-02", adsh: `0000000001-24-${String(from + i).padStart(6, "0")}` } }));
    const f = `gte${from}.json`;
    fs.writeFileSync(path.join(d, f), JSON.stringify({ hits: { total: { value: 10000, relation: "gte" }, hits } }));
    idx[from ? `${base}&from=${from}` : base] = f;
  }
  fs.writeFileSync(path.join(d, "index.json"), JSON.stringify(idx));
  return d;
}

describe("sec search cuts", () => {
  it("full_text_search under max_rows is partial", async () => {
    const r = await run(recorded(), [{ ...FTS, max_rows: 3 }]);
    expect(r.status).toBe("partial");
  });
  it("insider_filings under max_rows is partial", async () => {
    const r = await run(recorded(), [{ ...F4, max_rows: 5 }]);
    expect(r.status).toBe("partial");
    expect(JSON.stringify(r)).toContain("5 of 14 matching filings");
  });
  it("a search that fills the index's 10,000 limit is partial", async () => {
    const r = await run(fullIndex(), [{ name: "mergers", endpoint: "full_text_search", params: { q: "merger", forms: "8-K" } }]);
    expect(r.summary.tables[0].rows).toBe(10000);
    expect(r.status).toBe("partial");
  });
  it("the whole recorded search is ok", async () => {
    const r = await run(recorded(), [FTS, F4]);
    expect(r.status).toBe("ok");
  });
});
