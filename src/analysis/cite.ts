/**
 * Snapshots of the pages a method record cites, so "opened": true is a fact a tool wrote, not a claim (a port of
 * scripts/core/cite.py).
 *
 * Each call saves <workspace>/references/<id>.<ext> and records it in references/opened.json:
 * {"<id>": {"url", "file", "sha256", "bytes", "opened" (UTC time), "via": "download" | "file", "content_type"}}.
 * The method audit accepts "opened": true on a reference only with such a record whose file still has that hash,
 * and looks for the reference's "quote" in it. `text` is what the model's own fetch tool returned (via "file", as
 * Python's --from-file); without it the page is downloaded through core/http.ts.
 *
 * Remote mode: a download never reaches a private or loopback address. The host is resolved first and every
 * address checked (10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, 0/8, 100.64/10, 198.18/15, documentation,
 * multicast and reserved; ::1, ::, every IPv6 address outside 2000::/3, Teredo, and the IPv4 address inside an
 * IPv4-mapped, IPv4-compatible, NAT64 or 6to4 address), and the connection itself uses a lookup that refuses them
 * again (no DNS rebinding), on every redirect.
 *
 * The snapshot and its log are written through wspath.ts (no symlink out of the workspace) and scrubbed of keys.
 */
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { mode } from "../core/env.js";
import { Client, DataError, UA } from "../core/http.js";
import { restricted, scrubBytes } from "../core/keys.js";
import { readProblem, writeProblem, writeWorkspaceFile } from "./wspath.js";

export const ID_RE = /^[A-Za-z0-9_-]+$/;
export const MAX_BYTES = 30 * 1024 * 1024;
const EXT: [string, string][] = [["html", ".html"], ["pdf", ".pdf"], ["json", ".json"], ["xml", ".xml"], ["text/plain", ".txt"],
  ["markdown", ".md"]];

export class CiteError extends Error {
  constructor(message: string, public url?: string) {
    super(message);
  }
}

function ext(contentType: string, body: Buffer): string {
  const ct = (contentType || "").toLowerCase();
  for (const [k, e] of EXT) if (ct.includes(k)) return e;
  if (body.subarray(0, 5).toString("latin1") === "%PDF-") return ".pdf";
  const head = body.subarray(0, 300).toString("latin1").trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") ? ".html" : ".txt";
}

export type OpenedRecord = { url: string; file: string; sha256: string; bytes: number; opened: string; via: string;
  content_type: string };

/** Save the snapshot and its log entry. A key in the page or its URL is replaced with [REDACTED] before anything is
 * written (the hash is of the file as saved); `redacted` names the files that held one. */
function record(ws: string, refId: string, url: string, raw: Buffer, e: string, via: string, contentType: string):
  OpenedRecord & { redacted: string[] } {
  const rel = `references/${refId}${e}`;
  const logRel = "references/opened.json";
  for (const r of [rel, logRel]) {
    const why = writeProblem(ws, r);
    if (why) throw new CiteError(`will not write ${r}: ${why}`);
  }
  const [data, hitPage] = scrubBytes(raw);
  const [cleanUrl, hitUrl] = scrubBytes(Buffer.from(url, "utf8"));
  const d = path.join(ws, "references");
  if (fs.existsSync(d)) {
    for (const f of fs.readdirSync(d)) {                // one snapshot per reference: drop an earlier one in another format
      if (path.parse(f).name === refId && f !== refId + e && f !== "opened.json") fs.rmSync(path.join(d, f));
    }
  }
  writeWorkspaceFile(ws, rel, data, (m) => new CiteError(m));
  let log: Record<string, OpenedRecord> = Object.create(null);
  if (fs.existsSync(path.join(ws, logRel)) && !readProblem(ws, logRel)) {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(ws, logRel), "utf8"));
      if (v && typeof v === "object" && !Array.isArray(v)) for (const k of Object.keys(v)) log[k] = v[k];
    } catch {
      log = Object.create(null);
    }
  }
  const rec: OpenedRecord = { url: cleanUrl.toString("utf8"), file: rel, sha256: crypto.createHash("sha256").update(data).digest("hex"),
    bytes: data.length, opened: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), via, content_type: contentType };
  log[refId] = rec;
  const [logText, hitLog] = scrubBytes(Buffer.from(JSON.stringify(log, null, 2), "utf8"));
  writeWorkspaceFile(ws, logRel, logText, (m) => new CiteError(m));
  return { ...rec, redacted: [...(hitPage ? [rel] : []), ...(hitUrl || hitLog ? [logRel] : [])] };
}

// ---------------------------------------------------------------------- private addresses
function v4(a: string): number[] | null {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(a)) return null;
  const p = a.split(".").map(Number);
  return p.every((x) => x >= 0 && x <= 255) ? p : null;
}

/** An IPv6 address as its eight 16-bit groups (:: expanded, a trailing dotted IPv4 part read), or null. */
function v6(a: string): number[] | null {
  if (!net.isIPv6(a)) return null;
  let s = a;
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const q = v4(dotted[2]);
    if (!q) return null;
    s = `${dotted[1]}${((q[0] << 8) | q[1]).toString(16)}:${((q[2] << 8) | q[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (x: string) => (x ? x.split(":").map((h) => parseInt(h, 16)) : []);
  const head = part(halves[0]), tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 0) return null;
  const g = [...head, ...new Array(halves.length === 2 ? fill : 0).fill(0), ...tail];
  return g.length === 8 && g.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? g : null;
}

/** Is an IPv4 address (as four bytes) private, loopback, link-local, shared, reserved or otherwise not a public host? */
function privateV4([x, y, z]: number[]): boolean {
  return x === 0 || x === 10 || x === 127 ||                                   // this network, private, loopback
    (x === 100 && y >= 64 && y <= 127) ||                                      // 100.64/10 carrier-grade NAT
    (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) ||           // link-local, private
    (x === 192 && y === 0 && (z === 0 || z === 2)) ||                          // IETF assignments, documentation
    (x === 192 && y === 88 && z === 99) || (x === 192 && y === 168) ||         // 6to4 relay, private
    (x === 198 && (y === 18 || y === 19)) ||                                   // 198.18/15 benchmarking
    (x === 198 && y === 51 && z === 100) || (x === 203 && y === 0 && z === 113) || // documentation
    x >= 224;                                                                  // multicast, reserved, broadcast
}

/** The IPv4 address an IPv6 address carries, when it is a form that reaches it: IPv4-mapped (::ffff:0:0/96),
 * IPv4-compatible (::/96), IPv4-translated (::ffff:0:0:0/96), NAT64 (64:ff9b::/96) or 6to4 (2002::/16). */
function embeddedV4(g: number[]): number[] | null {
  const tail = [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255];
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zero(0, 5) && (g[5] === 0xffff || g[5] === 0)) return tail;           // ::ffff:a.b.c.d, ::a.b.c.d
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return tail;             // ::ffff:0:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return tail;          // 64:ff9b::a.b.c.d
  if (g[0] === 0x2002) return [g[1] >> 8, g[1] & 255, g[2] >> 8, g[2] & 255]; // 2002:aabb:ccdd::
  return null;
}

/** Is an address private, loopback, link-local or otherwise not a public host? Any IPv6 address outside global
 * unicast (2000::/3) is refused, and so is one that carries a refused IPv4 address. */
export function privateAddress(addr: string): boolean {
  const a = addr.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const p = v4(a);
  if (p) return privateV4(p);
  const g = v6(a);
  if (!g) return true;                                     // not an address at all: refuse
  if (g.every((x) => x === 0) || (g.slice(0, 7).every((x) => x === 0) && g[7] === 1)) return true;   // ::, ::1
  const inner = embeddedV4(g);
  if (inner) return privateV4(inner);
  if (g[0] === 0x64 && g[1] === 0xff9b) return true;       // 64:ff9b:1::/48, local NAT64
  if ((g[0] & 0xe000) !== 0x2000) return true;             // outside 2000::/3: ULA, link-local, multicast, reserved
  if (g[0] === 0x2001 && g[1] === 0) return true;          // Teredo: the IPv4 address inside is hidden
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true;      // documentation
  if (g[0] === 0x2001 && g[1] >= 0x10 && g[1] <= 0x2f) return true; // ORCHID
  return false;
}

const OWN_HOSTS = new Set<string>();
/** Hosted mode: this server's own public host, whose pages (the keys page, signed links) are never opened. */
export function setOwnHost(publicUrl: string): void {
  OWN_HOSTS.add(new URL(publicUrl).hostname.toLowerCase());
}

/** Refuse a URL whose host is or resolves to a private address, or is this server itself. */
export async function checkPublicHost(url: string): Promise<void> {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    throw new CiteError(`not a valid URL: ${url}`);
  }
  if (OWN_HOSTS.has(host.toLowerCase())) throw new CiteError("refused: this server's own pages are never opened", url);
  if (net.isIP(host)) {
    if (privateAddress(host)) throw new CiteError(`refused: ${host} is a private or loopback address; this server opens public pages only`, url);
    return;
  }
  let addrs: dns.LookupAddress[];
  try {
    addrs = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch (e: any) {
    throw new CiteError(`could not resolve ${host} (${e?.code || e?.message || e})`, url);
  }
  const bad = addrs.filter((a) => privateAddress(a.address));
  if (!addrs.length || bad.length) {
    throw new CiteError(`refused: ${host} resolves to a private or loopback address (${bad.map((a) => a.address).join(", ") || "none"}); ` +
      "this server opens public pages only", url);
  }
}

const guardedLookup: net.LookupFunction = (hostname, options, cb) => {
  dns.lookup(hostname, { ...options, all: true, verbatim: true }, (err, addrs) => {
    if (err) return (cb as any)(err);
    const list = addrs as unknown as dns.LookupAddress[];
    const bad = list.find((a) => privateAddress(a.address));
    if (bad || !list.length) return (cb as any)(new Error(`refused private address ${bad?.address ?? "(none)"} for ${hostname}`));
    if ((options as any).all) return (cb as any)(null, list);
    (cb as any)(null, list[0].address, list[0].family);
  });
};

/** GET with redirects followed by hand, every connection through the guarded lookup (remote mode). */
export async function guardedGet(url: string, timeout: number): Promise<{ status: number; body: Buffer; contentType: string }> {
  let cur = url;
  for (let hop = 0; hop < 6; hop++) {
    await checkPublicHost(cur);
    const u = new URL(cur);
    const lib = u.protocol === "https:" ? https : u.protocol === "http:" ? http : null;
    if (!lib) throw new CiteError(`refused: ${u.protocol} is not http(s)`, url);
    const res = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = lib.request(u, { method: "GET", headers: { "User-Agent": UA, Accept: "*/*" }, lookup: guardedLookup, timeout: timeout * 1000 },
        (r) => {
          const chunks: Buffer[] = [];
          let n = 0;
          r.on("data", (c: Buffer) => {
            n += c.length;
            if (n <= MAX_BYTES + 1) chunks.push(c);
            if (n > MAX_BYTES + 1) r.destroy();
          });
          r.on("end", () => resolve({ status: r.statusCode || 0, headers: r.headers, body: Buffer.concat(chunks) }));
          r.on("close", () => resolve({ status: r.statusCode || 0, headers: r.headers, body: Buffer.concat(chunks) }));
          r.on("error", reject);
        });
      req.on("timeout", () => req.destroy(new Error("timed out")));
      req.on("error", reject);
      req.end();
    });
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      cur = new URL(String(res.headers.location), cur).toString();
      continue;
    }
    return { status: res.status, body: res.body, contentType: String(res.headers["content-type"] || "") };
  }
  throw new CiteError(`too many redirects opening ${url}`, url);
}

export type CiteResult = { status: "ok"; id: string; next: string; redacted: string[] } & OpenedRecord;

/** Save the page and record it. Throws CiteError with cite.py's messages. */
export async function cite(workspace: string, a: { url: string; id: string; text?: string; timeout?: number }): Promise<CiteResult> {
  const { url, id } = a;
  if (!ID_RE.test(id || "")) throw new CiteError(`id ${JSON.stringify(id)}: letters, digits, _ and - only (the [@id] you cite)`);
  if (!/^https?:\/\//i.test(url || "")) throw new CiteError("cite needs the page's http(s) URL (the url in references)");
  let rec: OpenedRecord & { redacted: string[] };
  if (a.text !== undefined && a.text !== null) {
    const data = Buffer.from(a.text, "utf8").subarray(0, MAX_BYTES);
    if (!a.text.trim()) throw new CiteError("text is empty: pass the text your fetch tool returned for the page");
    rec = record(workspace, id, url, data, ext("", data), "file", "");
  } else {
    let body: Buffer, ctype: string;
    try {
      if (mode() === "remote" && !process.env.DATA_ANALYST_FIXTURES) {
        if (restricted()) throw new CiteError("network access is switched off (DATA_ACCESS_FORCE=restricted)", url);
        const r = await guardedGet(url, a.timeout ?? 30);
        if (r.status !== 200) {
          throw new CiteError(`HTTP ${r.status} opening ${url}: check the URL; never cite a page you could not open`, url);
        }
        [body, ctype] = [r.body, r.contentType];
      } else {
        if (mode() === "remote") await checkPublicHost(url);
        const c = new Client("", { name: "cite", retries: 1, timeout: a.timeout ?? 30 });
        const r = await c.get(url);
        [body, ctype] = [r.body, r.headers["content-type"] || ""];
      }
    } catch (e: any) {
      if (e instanceof CiteError && (e.message.startsWith("refused") || e.message.startsWith("HTTP"))) throw e;
      if (e instanceof DataError && e.status && e.status >= 400) {
        throw new CiteError(`HTTP ${e.status} opening ${url}: check the URL; never cite a page you could not open`, url);
      }
      throw new CiteError(`could not open ${url} from here (${e?.message || e}). If your own fetch tool can read the page, call ` +
        "cite again with text: the text it returned; otherwise do not mark the reference opened", url);
    }
    if (body.length > MAX_BYTES) body = body.subarray(0, MAX_BYTES);
    rec = record(workspace, id, url, body, ext(ctype, body), "download", ctype);
  }
  return { status: "ok", id, ...rec,
    next: `in decisions.json references: {"id": "${id}", "citation": ..., "url": "${url}", "accessed": "${rec.opened.slice(0, 10)}", ` +
      '"opened": true, "used_for": ..., "quote": "<a sentence from the page that supports the use>"}' };
}
