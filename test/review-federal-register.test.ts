/** federal-register: a document repeated across pages (so another was skipped) makes the list partial, not complete. */
import { describe, expect, it } from "vitest";
import * as gr from "../src/core/generic-rest.js";
import { load } from "../src/core/packs.js";

function resp(d: unknown) {
  const body = Buffer.from(JSON.stringify(d));
  return { status: 200, body, text: () => body.toString("utf8"), json: () => JSON.parse(body.toString("utf8")) };
}

describe("federal-register page repeats", () => {
  it("a repeat across pages is dropped with a note marked incomplete", async () => {
    const pack = await load("federal-register");
    const ep = (pack as any).endpoints.endpoints.documents;
    const fake: any = {
      async request(_m: string, _p: string, q: any) {
        const page = Number(q.page);
        // page 2 repeats document 999 and so never returns document 1999
        const ids = page === 1 ? Array.from({ length: 1000 }, (_, i) => i) : Array.from({ length: 1000 }, (_, i) => 999 + i);
        return resp({ count: 2000, results: ids.map((i) => ({ document_number: `2024-${i}`, title: "t" })) });
      },
    };
    const [rows0, meta] = await gr.fetchRequest(fake, ep, {}, null);
    const [rows, note] = gr.dedupePages(rows0, ep, meta, "docs");
    expect(rows.length).toBe(1999);
    expect(note ?? "").toContain(gr.INCOMPLETE);
  });
});
