/** Rows cut at max_rows are always reported as cut, whatever the paging kind and whether the API sends a total. */
import { describe, expect, it } from "vitest";
import * as gr from "../src/core/generic-rest.js";

function resp(d: unknown) {
  const body = Buffer.from(JSON.stringify(d));
  return { status: 200, body, text: () => body.toString("utf8"), json: () => JSON.parse(body.toString("utf8")) };
}

/** A source with `n` rows in pages of `size`, page- or cursor-paged, sending no total. */
function source(kind: "page" | "cursor", n: number) {
  return {
    async request(_m: string, _p: string, q: any) {
      const size = Number(q.size);
      const start = kind === "page" ? (Number(q.page) - 1) * size : Number(q.cursor || 0);
      const got = Array.from({ length: Math.max(0, Math.min(size, n - start)) }, (_, i) => ({ id: start + i }));
      return resp({ results: got, ...(kind === "cursor" && start + got.length < n ? { next: start + got.length } : {}) });
    },
  };
}

describe("max_rows cut without a total", () => {
  for (const kind of ["page", "cursor"] as const) {
    it(`${kind} paging: 150 of 160 rows kept is truncated`, async () => {
      const ep = { path: "/x", records: "results", max_rows: 100000,
        paging: kind === "page" ? { type: "page", page_param: "page", size_param: "size", size: 100 }
          : { type: "cursor", cursor_param: "cursor", size_param: "size", size: 100, next: "next" } };
      const [rows, meta] = await gr.fetchRequest(source(kind, 160) as any, ep, {}, 150);
      expect(rows.length).toBe(150);
      expect(meta.truncated).toBe(true);
    });
    it(`${kind} paging: all 120 rows under max_rows 150 is not truncated`, async () => {
      const ep = { path: "/x", records: "results", max_rows: 100000,
        paging: kind === "page" ? { type: "page", page_param: "page", size_param: "size", size: 100 }
          : { type: "cursor", cursor_param: "cursor", size_param: "size", size: 100, next: "next" } };
      const [rows, meta] = await gr.fetchRequest(source(kind, 120) as any, ep, {}, 150);
      expect(rows.length).toBe(120);
      expect(meta.truncated).toBe(false);
    });
  }
});
