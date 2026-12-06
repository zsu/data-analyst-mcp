/** core/pdf.ts: reading order, page numbers and the limits on untrusted PDFs, on small PDFs written here. */
import { describe, expect, it } from "vitest";
import { DataError } from "../src/core/http.js";
import { pdfText } from "../src/core/pdf.js";

/** A PDF with one page per content stream (Helvetica as F1; an OpenAction script that must never run). */
function makePdf(contents: string[]): Uint8Array {
  const objs: string[] = [];
  const n = contents.length;
  const kids = contents.map((_, i) => `${4 + 2 * i} 0 R`).join(" ");
  objs.push("<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> >>");
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  contents.forEach((c, i) => {
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> ` +
      `/Contents ${5 + 2 * i} 0 R >>`);
    objs.push(`<< /Length ${c.length} >>\nstream\n${c}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const offs: number[] = [];
  objs.forEach((o, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}

const text = (x: number, y: number, s: string, m = "1 0 0 1") => `BT /F1 10 Tf ${m} ${x} ${y} Tm (${s}) Tj ET`;

async function refusal(p: Promise<unknown>): Promise<DataError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DataError) return e;
    throw e;
  }
  throw new Error("expected a DataError");
}

describe("core/pdf", () => {
  it("lines in reading order, whatever order the file draws them in; vertical text on a line of its own", async () => {
    const page1 = [text(300, 700, "B2"), text(100, 650, "Second line"), text(100, 700.8, "A1"), text(40, 500, "Up", "0 1 -1 0"),
      text(200, 700, "x")].join("\n");
    const page2 = text(72, 720, "Page two");
    const pages = await pdfText(makePdf([page1, page2]));
    expect(pages.map((p) => p.page)).toEqual([1, 2]);
    expect(pages[0].lines).toEqual(["A1 x B2", "Second line", "Up"]); // a baseline 0.8 pt off is the same line
    expect(pages[0].text).toBe("A1 x B2\nSecond line\nUp");
    expect(pages[0].rows[0].items.map((i) => i.str)).toEqual(["A1", "x", "B2"]);
    expect(pages[0].rows[0].items[2].x0).toBeCloseTo(300, 0);
    expect(pages[1].lines).toEqual(["Page two"]);
  });

  it("an empty page has no lines", async () => {
    const pages = await pdfText(makePdf(["", text(72, 720, "after")]));
    expect(pages.map((p) => p.lines)).toEqual([[], ["after"]]);
  });

  it("refuses what is not a PDF, a PDF over the page or text caps, and a read past its time", async () => {
    expect((await refusal(pdfText(new Uint8Array(Buffer.from("<html>Access Denied</html>"))))).message).toContain("not a PDF");
    expect((await refusal(pdfText(new Uint8Array(Buffer.from("%PDF-1.4\ngarbage")))))).toBeInstanceOf(DataError);
    const two = makePdf([text(72, 720, "one"), text(72, 720, "two")]);
    expect((await refusal(pdfText(two, { maxPages: 1 }))).message).toContain("has 2 pages, over the 1");
    expect((await refusal(pdfText(two, { maxChars: 4 }))).message).toContain("MB of text");
    expect((await refusal(pdfText(two, { timeMs: 0 }))).message).toMatch(/took (longer|too long)/);
    // the caller's bytes are left as they were
    const copy = Buffer.from(two);
    await pdfText(two);
    expect(Buffer.from(two).equals(copy)).toBe(true);
  });
});
