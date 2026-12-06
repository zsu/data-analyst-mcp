/**
 * PDF text: the text of each page as lines in reading order (top to bottom, then left to right), page by page.
 *
 * pdfjs-dist (legacy Node build) reads the file; this module only places its text pieces. A piece belongs to the line
 * whose baseline it shares (within half a font height), so the cells of a table row come out on one line in column
 * order, however the producer ordered the content stream. Text set vertically (a rotated header) never joins a row: each
 * such run is a line of its own, after the page's horizontal lines. Text is Unicode NFKC (ligatures and full-width
 * forms become plain letters), so a parser's patterns match the printed words.
 *
 * Downloaded PDFs are untrusted. The file is parsed from memory, never from a URL; no script runs (pdfjs runs none
 * without a viewer), no font is installed or fetched, and the character maps it may need are read from the package's
 * own folder. Pages, text size and time are capped (MAX_PAGES, MAX_CHARS, TIME_MS); a file over a cap is refused with
 * a DataError, never cut short silently.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { DataError } from "./http.js";

/** A piece of text on a line: its left and right edges, in points from the page's left edge. */
export type PdfItem = { str: string; x0: number; x1: number };
/** A horizontal line of text: its baseline (points from the page's top) and its pieces, left to right. */
export type PdfRow = { y: number; items: PdfItem[] };
/**
 * One page. lines: its text lines in reading order; text: the lines joined by newlines; rows: the horizontal lines
 * with their pieces (rows[i] is lines[i]; vertical runs follow them in lines and have no row), for a reader that
 * places table cells under their column headings.
 */
export type PdfPage = { page: number; lines: string[]; text: string; rows: PdfRow[] };
export type PdfOptions = { maxPages?: number; maxChars?: number; timeMs?: number; what?: string };

export const MAX_PAGES = 3000;
export const MAX_CHARS = 32 * 1024 * 1024;
export const TIME_MS = 120_000;

type Piece = { str: string; x: number; y: number; w: number; size: number };

let assets: { cmaps: string; fonts: string } | null = null;
function assetDirs() {
  if (!assets) {
    const root = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
    assets = { cmaps: path.join(root, "cmaps") + path.sep, fonts: path.join(root, "standard_fonts") + path.sep };
  }
  return assets;
}

/** [a, b, c, d, e, f] x [a, b, c, d, e, f]: the PDF matrix product m1 * m2 (as pdfjs's Util.transform). */
function mul(m1: number[], m2: number[]): number[] {
  return [m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1], m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3], m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5]];
}

/** Lines and rows of one page from its text pieces, already in display space (y grows downward). */
export function placeLines(flat: Piece[], vertical: Piece[]): { lines: string[]; rows: PdfRow[] } {
  const sorted = [...flat].sort((p, q) => p.y - q.y || p.x - q.x);
  const rows: { y: number; size: number; items: Piece[] }[] = [];
  for (const p of sorted) {
    const row = rows.length ? rows[rows.length - 1] : null;
    if (row && Math.abs(p.y - row.y) <= 0.5 * Math.min(row.size, p.size)) {
      row.items.push(p);
      if (p.size > row.size) row.size = p.size;
    } else rows.push({ y: p.y, size: p.size, items: [p] });
  }
  const all = rows.map((r) => tidy(joinPieces(r.items.sort((p, q) => p.x - q.x))));
  const kept: PdfRow[] = rows.filter((_, i) => all[i]).map((r) => ({ y: r.y,
    items: r.items.filter((p) => p.str.trim()).map((p) => ({ str: tidy(p.str), x0: p.x, x1: p.x + p.w })) }));
  const lines = all.filter(Boolean);
  // vertical runs: one line each, pieces in order along the run
  const runs = new Map<number, Piece[]>();
  for (const p of vertical) {
    const k = Math.round(p.x);
    if (!runs.has(k)) runs.set(k, []);
    runs.get(k)!.push(p);
  }
  // read upward, as a header turned 90 degrees counterclockwise is read
  for (const k of [...runs.keys()].sort((a, b) => a - b)) {
    const ln = tidy(joinPieces(runs.get(k)!.sort((p, q) => q.y - p.y), true));
    if (ln) lines.push(ln);
  }
  return { lines, rows: kept };
}

const tidy = (s: string) => s.replace(/[ \t]+/g, " ").trim();

/** One line's pieces joined: a space where a visible gap separates them (a fifth of the font size or more). */
function joinPieces(items: Piece[], vertical = false): string {
  let s = "", end = -Infinity;
  for (const p of items) {
    const start = vertical ? -p.y : p.x;
    if (s && start - end >= 0.2 * p.size && !s.endsWith(" ") && !p.str.startsWith(" ")) s += " ";
    s += p.str;
    end = Math.max(end, start + p.w);
  }
  return s;
}

/**
 * The text of each page of a PDF (body: its bytes). Pages come in file order, numbered from 1; a page with no text
 * has no lines and text "". Throws a DataError (kind "api") for a file that is not a readable PDF, is encrypted, or
 * is over a cap.
 */
export async function pdfText(body: Uint8Array, opts: PdfOptions = {}): Promise<PdfPage[]> {
  const what = opts.what || "the PDF";
  const maxPages = opts.maxPages ?? MAX_PAGES, maxChars = opts.maxChars ?? MAX_CHARS, timeMs = opts.timeMs ?? TIME_MS;
  if (Buffer.from(body.subarray(0, 1024)).indexOf("%PDF-") < 0) throw new DataError(`${what} is not a PDF file`, "api");
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const dirs = assetDirs();
  const task = pdfjs.getDocument({
    data: new Uint8Array(body), // a copy: pdfjs may take over the buffer it is given
    cMapUrl: dirs.cmaps, cMapPacked: true, standardFontDataUrl: dirs.fonts,
    useSystemFonts: false, disableFontFace: true, enableXfa: false, useWasm: false, maxImageSize: 0,
    // pdfjs-dist 6 compiles nothing from a file (no eval or Function for glyph outlines), so a crafted font cannot run script
    isOffscreenCanvasSupported: false, isImageDecoderSupported: false, useWorkerFetch: false,
    disableRange: true, disableStream: true, disableAutoFetch: true, stopAtErrors: false, verbosity: 0,
  });
  const deadline = Date.now() + timeMs;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DataError(`${what} took longer than ${Math.round(timeMs / 1000)} s to read, so ` +
      "it was not read; ask for a smaller file or the pages you need", "api")), timeMs);
  });
  const read = async (): Promise<PdfPage[]> => {
    const doc = await task.promise;
    if (doc.numPages > maxPages) {
      throw new DataError(`${what} has ${doc.numPages} pages, over the ${maxPages} this server reads`, "api");
    }
    const out: PdfPage[] = [];
    let chars = 0;
    for (let n = 1; n <= doc.numPages; n++) {
      if (Date.now() > deadline) throw new DataError(`${what} took too long to read (page ${n} of ${doc.numPages})`, "api");
      const pg = await doc.getPage(n);
      const vt = pg.getViewport({ scale: 1 }).transform;
      const tc = await pg.getTextContent({ disableNormalization: true });
      const flat: Piece[] = [], vertical: Piece[] = [];
      for (const it of tc.items) {
        if (!("str" in it) || !it.str) continue;
        const m = mul(vt, it.transform);
        const size = Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]) || 1;
        const piece = { str: it.str.normalize("NFKC"), x: m[4], y: m[5], w: it.width, size };
        (Math.abs(m[1]) > Math.abs(m[0]) ? vertical : flat).push(piece);
      }
      pg.cleanup();
      const { lines, rows } = placeLines(flat, vertical);
      const text = lines.join("\n");
      chars += text.length;
      if (chars > maxChars) {
        throw new DataError(`${what} holds more than ${Math.round(maxChars / 1024 / 1024)} MB of text, over what this ` +
          "server reads at once", "api");
      }
      out.push({ page: n, lines, text, rows });
    }
    return out;
  };
  try {
    return await Promise.race([read(), late]);
  } catch (e) {
    if (e instanceof DataError) throw e;
    const name = (e as any)?.name || "";
    if (name === "PasswordException") throw new DataError(`${what} is encrypted with a password, so it cannot be read`, "api");
    throw new DataError(`${what} could not be read as a PDF (${name || "error"}: ${String((e as any)?.message || e).slice(0, 200)})`, "api");
  } finally {
    clearTimeout(timer);
    await task.destroy().catch(() => undefined);
  }
}
