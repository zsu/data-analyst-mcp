/**
 * census-geocoder: one row per address match (or per point), with the geographies flattened into columns. The
 * geocoder returns each geography layer as a list ("States": [{GEOID, NAME, ...}], "Census Tracts": [...]); a
 * point lies in one feature of each layer, so the row carries `<layer>.GEOID` and `<layer>.NAME` for every layer
 * (layer names follow the vintage, e.g. "120th Congressional Districts"), plus the convenient join keys
 * state_fips, county_fips (5 digits), tract_geoid (11) and block_geoid (15) when those layers are present.
 *
 * The geography and boundary endpoints read TIGERweb (_tigerweb.ts): a GEOID's name, land and water area and
 * internal point in the vintage asked for, and its boundary as a GeoJSON file beside the table. The vintage of every
 * request is named in the citation.
 */
import fs from "node:fs";
import path from "node:path";
import * as gr from "../core/generic-rest.js";
import { DataError } from "../core/http.js";
import type { Adapter, FetchExtra, Pack, Row, Spec, SpecRequest, Tables } from "../core/packs.js";
import { pyStr, pyUrlencode } from "../core/py.js";
import {
  boundaryRows, checkTiger, DEFAULT_BOUNDARIES, DEFAULT_ROWS, geographyRows, serviceOf, Tiger, TIGERWEB, uploadRows,
  whereClauses,
} from "./_tigerweb.js";

const KEYS: [RegExp, string][] = [
  [/^States$/, "state_fips"],
  [/^Counties$/, "county_fips"],
  [/^Census Tracts$/, "tract_geoid"],
  [/Census Blocks$/, "block_geoid"],
];

/** The join keys first (state_fips, state_usps, county_fips, tract_geoid, block_geoid), then every layer. */
function geoColumns(geographies: Record<string, any[]> | undefined): Row {
  const keys: Row = { state_fips: "", state_usps: "", county_fips: "", tract_geoid: "", block_geoid: "" };
  const layers: Row = {};
  for (const [layer, features] of Object.entries(geographies || {})) {
    const f = Array.isArray(features) ? features[0] : undefined;
    if (!f) continue;
    layers[`${layer}.GEOID`] = f.GEOID ?? "";
    layers[`${layer}.NAME`] = f.NAME ?? f.BASENAME ?? "";
    for (const [rx, col] of KEYS) if (rx.test(layer) && keys[col] === "") keys[col] = f.GEOID ?? "";
    if (/^States$/.test(layer)) keys.state_usps = f.STUSAB ?? "";
  }
  return { ...keys, ...layers };
}

function addressRow(req: SpecRequest, m: any): Row {
  return {
    input: String(req.params?.address ?? ""),
    matched_address: m.matchedAddress ?? "",
    lon: m.coordinates?.x ?? "",
    lat: m.coordinates?.y ?? "",
    tiger_line_id: m.tigerLine?.tigerLineId ?? "",
    tiger_side: m.tigerLine?.side ?? "",
    ...geoColumns(m.geographies),
  };
}

const isTiger = (r: SpecRequest) => r.endpoint === "geography" || r.endpoint === "boundary";

function checkSpec(spec: Spec): string[] {
  return (spec.requests || []).filter(isTiger).flatMap(checkTiger);
}

/** The geocoder's own benchmark and vintage of a request, for the citation. */
function geocoderVintage(pack: Pack, r: SpecRequest): string {
  const [, p] = gr.resolve(pack, r);
  return p.vintage ? `Census Geocoder benchmark ${pyStr(p.benchmark)}, vintage ${pyStr(p.vintage)}`
    : p.benchmark ? `Census Geocoder benchmark ${pyStr(p.benchmark)}` : "";
}

async function fetch(spec: Spec, pack: Pack): Promise<[Tables, string[], FetchExtra]> {
  const rest = spec.requests.filter((r) => !isTiger(r));
  const [tables, notes]: [Tables, string[]] = rest.length ? await gr.fetchSpec(pack, { ...spec, requests: rest }) : [{}, []];
  const vintages = rest.map((r) => geocoderVintage(pack, r));
  const files: Record<string, Buffer> = {};
  const t = new Tiger(gr.clientFor(pack));
  for (const r of spec.requests.filter(isTiger)) {
    const boundary = r.endpoint === "boundary";
    const max = Math.trunc(Number(r.max_rows || (boundary ? DEFAULT_BOUNDARIES : DEFAULT_ROWS)));
    let got;
    try {
      got = boundary ? await boundaryRows(t, r, max) : await geographyRows(t, r, max);
    } catch (e) {
      if (!(e instanceof DataError)) throw e;
      throw new DataError(`request '${r.name}' (${r.endpoint}): ${e.message}`, e.kind, e.status);
    }
    if (!got.rows.length && !r.allow_empty) {
      throw new DataError(`request '${r.name}' (${r.endpoint}): no ${pyStr(r.params?.geography)} matches in ${got.vintage}: ` +
        "check the GEOID against the vintage (tract and block codes change with each census; Connecticut's counties " +
        "became planning regions in 2022). If none is a correct answer, add \"allow_empty\": true.", "bad_request");
    }
    tables[r.name] = got.rows;
    if (got.geojson) files[`${r.name}.geojson`] = got.geojson;
    notes.push(...got.notes, `${r.name}: ${got.vintage}`);
    if (got.truncated) notes.push(`${r.name}: stopped at ${max.toLocaleString("en-US")} rows (max_rows); more features match. Narrow geoid or within, or raise max_rows.`);
    vintages.push(got.vintage);
  }
  return [tables, notes, { files, vintage: [...new Set(vintages.filter(Boolean))].join("; ") }];
}

// ---------------------------------------------------------------------- manual route
/**
 * Download links. The geocoder's own come from endpoints.json. A TIGERweb request needs its layer's id, which
 * differs by vintage: it is looked up on the service when the service answers (one query link per layer and
 * GEOID chunk, saved as .json or .geojson), and otherwise the item is the service's layer list with a note.
 */
async function manualItemsAsync(spec: Spec, pack: Pack): Promise<any[]> {
  const rest = (spec.requests || []).filter((r) => !isTiger(r));
  const items: any[] = rest.length ? gr.manualItems(pack, { ...spec, requests: rest }) : [];
  const t = new Tiger(gr.clientFor(pack));
  for (const r of (spec.requests || []).filter(isTiger)) {
    if (checkTiger(r).length) continue;
    const p = r.params || {};
    const svc = serviceOf(p.vintage)!;
    const boundary = r.endpoint === "boundary";
    const ext = boundary ? "geojson" : "json";
    const max = Math.trunc(Number(r.max_rows || (boundary ? DEFAULT_BOUNDARIES : DEFAULT_ROWS)));
    try {
      const plan = (await t.pick(svc, pyStr(p.geography), p.layer)).flatMap((l) => whereClauses(p, l).map((w) => [l, w] as const));
      plan.forEach(([l, where], k) => {
        const q: Record<string, unknown> = { where, outFields: "*", returnGeometry: boundary ? "true" : "false",
          ...(boundary ? { outSR: 4326 } : {}), orderByFields: "GEOID", resultRecordCount: max, f: ext };
        if (boundary && p.max_allowable_offset !== undefined) q.maxAllowableOffset = p.max_allowable_offset;
        items.push({ name: `${r.name}#${k + 1}`, request: r.name, url: `${TIGERWEB}/${svc}/MapServer/${l.id}/query?${pyUrlencode(q)}`,
          filename: plan.length === 1 ? `${r.name}.${ext}` : `${r.name}_${k + 1}.${ext}`, also_ext: [".json", ".geojson"],
          needs_key: false, method: "GET", body: null,
          note: `${svc}, layer ${l.name}: the answer as the browser shows it (JSON)` });
      });
    } catch (e) {
      if (!(e instanceof DataError)) throw e;
      items.push({ name: `${r.name}#1`, request: r.name, url: `${TIGERWEB}/${svc}/MapServer/layers?f=html`,
        filename: `${r.name}.${ext}`, also_ext: [".json", ".geojson"], needs_key: false, method: "GET", body: null,
        note: `the layer could not be looked up here (${e.message}); open the layer list, choose the ${pyStr(p.geography)} ` +
          `layer, use its Query page (where GEOID='...', out fields *, format ${boundary ? "GeoJSON, output spatial reference 4326" : "JSON"}) and save the answer` });
    }
  }
  return items;
}

function parseUpload(pack: Pack, req: SpecRequest, files: string[]): Row[] {
  if (!isTiger(req)) return gr.parseUpload(pack, req, files);
  let rows: Row[] = [];
  for (const f of [...files].sort()) {
    try {
      rows = rows.concat(uploadRows(req, fs.readFileSync(f, "utf8")));
    } catch (e) {
      if (e instanceof SyntaxError) throw new DataError(`${path.basename(f)} is not the JSON a TIGERweb query answers`, "bad_request");
      throw e;
    }
  }
  return rows;
}

const adapter: Adapter = {
  normalize(req, ep, rows) {
    if (ep.path === "/geographies/coordinates") {
      return rows.map((r: any) => ({ lon: req.params?.x ?? "", lat: req.params?.y ?? "", ...geoColumns(r.geographies) }));
    }
    if (ep.path?.endsWith("/onelineaddress")) return rows.map((m) => addressRow(req, m));
    return rows;
  },
  checkSpec, fetch, manualItemsAsync, parseUpload,
};

export default adapter;
