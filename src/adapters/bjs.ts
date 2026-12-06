/**
 * Bureau of Justice Statistics. NCVS Select records from api.ojp.gov (Socrata-style SODA) and report table packages
 * (zips of CSVs) from bjs.ojp.gov, both read by core; this adapter keeps requests off the site's bot check and reads
 * report tables into tidy rows (report_table, _bjs_tables.ts).
 *
 * Verified 2026-11-07: plain filtered queries ($where, $select of columns, $limit/$offset) answer JSON; any
 * aggregate ($select with sum(), count(*), with or without $group) gets a Cloudflare "Just a moment..." challenge
 * page (HTTP 403, which core reports as "blocked", or 200 HTML) instead. checkSpec refuses aggregates before a
 * request is sent, and checkError names an HTTP 200 challenge page. The challenge is never answered: aggregate the
 * rows with compute.
 *
 * report_table (verified 2026-12-06 on the corrections packages in endpoints.json): one table of a package (CSV, or
 * .xlsx from Probation and Parole 2024 on) as rows with section, label and footnote letters split off, plus
 * <name>_notes with the title, report, data source, version date and every note and footnote line.
 */
import fs from "node:fs";
import path from "node:path";
import * as gr from "../core/generic-rest.js";
import { type Client, DataError } from "../core/http.js";
import type { Adapter, Pack, Row, Spec, SpecRequest, Tables } from "../core/packs.js";
import { pyStr } from "../core/py.js";
import { headerLines, unzip } from "../core/tabular.js";
import { listTables, memberGrid, pickMember, tableMembers, tidyTable } from "./_bjs_tables.js";

const AGGREGATE = /\(|\*/;
const TIDY = "report_table";
const isTidy = (r: SpecRequest) => r.endpoint === TIDY;

function checkSpec(spec: Spec): string[] {
  const bad: string[] = [];
  const names = new Set((spec.requests || []).map((r) => String(r.name)));
  for (const r of spec.requests || []) {
    if (isTidy(r)) {
      const p = r.params || {};
      if (names.has(`${r.name}_notes`)) {
        bad.push(`request ${JSON.stringify(r.name)}: its notes are written as ${r.name}_notes; rename the other request`);
      }
      if (p.report !== undefined && !/^[A-Za-z0-9_]+$/.test(pyStr(p.report))) {
        bad.push(`request ${JSON.stringify(r.name)}: report is a package code (cpus23st, p23st) or a catalog alias`);
      }
      if (p.header_lines !== undefined && p.header_lines !== null && p.header_lines !== "") {
        try {
          headerLines(p.header_lines);
        } catch (e) {
          bad.push(`request ${JSON.stringify(r.name)}: ${(e as Error).message}`);
        }
      }
      continue;
    }
    if ((r.endpoint ?? "query") !== "query") continue;
    const p = r.params || {};
    if ("$group" in p || "$having" in p || AGGREGATE.test(pyStr(p.$select ?? ""))) {
      bad.push(`request ${JSON.stringify(r.name)}: BJS's API answers aggregate queries (sum, count, $group) with a bot ` +
        "check, not data. Select plain columns (e.g. \"year, newcrime, newoff, newwgt\") with a $where filter and sum the " +
        "weights with compute.");
    }
  }
  return bad;
}

function checkError(status: number, body: Buffer): string | null {
  const head = body.subarray(0, 4096).toString("latin1");
  if (/<title>Just a moment|challenges\.cloudflare\.com|cf-chl/i.test(head)) {
    return `BJS's site answered with a bot-check page (HTTP ${status}) instead of data. Aggregate queries always get ` +
      "it; for a plain query, wait a minute and fetch again with fewer requests, or use manual_bundle to download the " +
      "file in a browser.";
  }
  return null;
}

// ---------------------------------------------------------------------- report_table
function packageZip(data: Uint8Array, what: string): Record<string, Uint8Array> {
  if (!(data[0] === 0x50 && data[1] === 0x4b)) throw new DataError(`${what} is not a ZIP file (an HTML page in its place?)`, "api");
  return unzip(data);
}

type Tidy = { rows: Row[]; notes: Row[] | null; said: string[] };

/** One request's rows from a package (or the member itself, uploaded on its own). */
function tidyFrom(z: Record<string, Uint8Array>, r: SpecRequest, label: string): Tidy {
  const p = r.params || {};
  if (pyStr(p.table ?? "").trim().toLowerCase() === "list") {
    const rows = listTables(z);
    return { rows, notes: null, said: [`${r.name}: the ${rows.length} tables of ${label} (member, title)`] };
  }
  const members = tableMembers(z);
  const member = members.length === 1 && !p.table ? members[0] : pickMember(members, p.table);
  const hl = p.header_lines !== undefined && p.header_lines !== null && p.header_lines !== "" ? headerLines(p.header_lines) : undefined;
  const t = tidyTable(memberGrid(member, z[member]), member, hl);
  const said = [`${r.name}: ${path.basename(member)} of ${label}: ${t.title}` + (t.report ? ` (${t.report})` : "") +
    `; header line(s) ${t.headerLines.join(",")}; ${t.notes.length} note line(s) in ${r.name}_notes. Footnote letters are ` +
    "in label_marks and the column names, marks beside a value (†, %) in the \"| mark\" columns: keep them with any " +
    "number quoted"];
  if (t.texty.length) {
    said.push(`${r.name}: column(s) ${t.texty.map((c) => JSON.stringify(c)).join(", ")} hold words where values ` +
      "belong (a second panel beside the first, a text column, or a misprint in the published file): check them " +
      "against the numbered lines (statistical_table without header_lines)");
  }
  return { rows: t.rows, notes: t.notes, said };
}

async function fetchTidy(pack: Pack, reqs: SpecRequest[], client: Client, tables: Tables, notes: string[]): Promise<void> {
  const zips = new Map<string, Record<string, Uint8Array>>();
  for (const r of reqs) {
    const [ep, p, probs] = gr.resolve(pack, r);
    if (probs.length) throw new DataError(probs.join("; "), "bad_request");
    const code = pyStr(p.report);
    const url = String(ep.path).replace("{report}", encodeURIComponent(code));
    try {
      if (!zips.has(url)) zips.set(url, packageZip((await client.get(url)).body, `${code}.zip`));
      const t = tidyFrom(zips.get(url)!, r, `${code}.zip`);
      if (!t.rows.length && !r.allow_empty) throw new DataError(`table ${pyStr(r.params?.table)} has no rows`, "bad_request");
      tables[r.name] = t.rows;
      if (t.notes) tables[`${r.name}_notes`] = t.notes;
      notes.push(...t.said);
    } catch (e) {
      if (!(e instanceof DataError)) throw e;
      if (e.kind === "not_found" && r.allow_empty && !zips.has(url)) {
        tables[r.name] = [];
        notes.push(`${r.name}: ${code}.zip was not found at bjs.ojp.gov (404); kept as an empty table (allow_empty).`);
        continue;
      }
      throw new DataError(`request '${r.name}' (${TIDY}): ${e.message}` + (e.kind === "not_found" && !zips.has(url)
        ? ` (the package code is the zip's name on the report page, e.g. cpus23st; ${code}.zip does not exist)` : ""),
      e.kind, e.status);
    }
  }
}

async function fetch(spec: Spec, pack: Pack): Promise<[Tables, string[]]> {
  const rest = spec.requests.filter((r) => !isTidy(r));
  const [tables, notes]: [Tables, string[]] = rest.length ? await gr.fetchSpec(pack, { ...spec, requests: rest }) : [{}, []];
  const mine = spec.requests.filter(isTidy);
  if (mine.length) await fetchTidy(pack, mine, gr.clientFor(pack), tables, notes);
  return [tables, notes];
}

/** An uploaded package ZIP, or one table (CSV or .xlsx) taken out of it. */
function parseUpload(pack: Pack, req: SpecRequest, files: string[]): Row[] {
  if (!isTidy(req)) return gr.parseUpload(pack, req, files);
  let rows: Row[] = [];
  for (const f of [...files].sort()) {
    const data = fs.readFileSync(f);
    const z = /\.zip$/i.test(f) ? packageZip(data, path.basename(f)) : { [path.basename(f)]: new Uint8Array(data) };
    rows = rows.concat(tidyFrom(z, req, path.basename(f)).rows);
  }
  return rows;
}

const adapter: Adapter = { checkSpec, checkError, fetch, parseUpload };
export default adapter;
