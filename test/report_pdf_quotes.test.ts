/**
 * The audits read the text of a cited PDF (core/pdf.ts) so its quotes and figures are checked like a web page's,
 * and a PDF whose text cannot be read is never taken as showing anything.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as MA from "../src/report/method_audit.js";

const PDF = path.join(__dirname, "packs/irs-soi/fixtures/taxgap/p5869_p1_p4_p11.pdf");

function workspace(pdf: Buffer): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "pdfq-"));
  fs.mkdirSync(path.join(ws, "references"));
  fs.writeFileSync(path.join(ws, "references/tg.pdf"), pdf);
  const sha256 = crypto.createHash("sha256").update(pdf).digest("hex");
  fs.writeFileSync(path.join(ws, "references/opened.json"), JSON.stringify({
    tg: { url: "https://www.irs.gov/pub/irs-pdf/p5869.pdf", file: "references/tg.pdf", sha256, via: "download", opened: "2026-12-06" } }));
  return ws;
}

describe("cited PDFs in the audits", () => {
  it("reads a cited PDF's text, so a figure it prints is found and one it does not print is not", async () => {
    const ws = workspace(fs.readFileSync(PDF));
    const snap = await MA.withPdfText(ws, async () => MA.snapshot(ws, "tg"));
    if (typeof snap === "string") throw new Error(snap);
    expect(snap.text).toMatch(/tax gap/i);
    expect(MA.pageShows(snap, "696")).toBe(true);          // TY 2022 gross tax gap, $696 billion (Table 1)
    expect(MA.pageShows(snap, "697")).toBe(false);
  });

  it("outside an audit, or for an unreadable PDF, there is no text, so nothing is taken as shown", async () => {
    const ws = workspace(fs.readFileSync(PDF));
    const outside = MA.snapshot(ws, "tg");
    expect(typeof outside !== "string" && outside.text).toBe(null);
    const broken = workspace(Buffer.from("%PDF-1.7\nnot really a pdf"));
    const trail = MA.newTrail();
    const snap = await MA.withTrail(trail, () => MA.withPdfText(broken, async () => MA.snapshot(broken, "tg")));
    expect(typeof snap !== "string" && snap.text).toBe(null);
    expect(trail.notes.join(" ")).toMatch(/text could not be read/);
  });
});
