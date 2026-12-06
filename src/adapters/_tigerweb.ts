/**
 * TIGERweb (tigerweb.geo.census.gov, ArcGIS REST, verified 2026-12-06): the Census Bureau's boundaries by vintage.
 * Each vintage is a map service, TIGERweb/tigerWMS_<vintage> (Current, ACS2012-ACS2026 without ACS2020,
 * Census2010, Census2020, ECON2012), whose layers are the geography types; layer ids and names change between
 * services ("118th Congressional Districts" in ACS2023, "120th ..." in Current), so the layer is found by name from
 * the service's own list. A layer answers `query` with attributes (f=json) or GeoJSON in longitude/latitude
 * (f=geojson, outSR 4326), at most maxRecordCount features a page (100,000 here), paged with resultOffset; a query
 * error comes back as HTTP 200 with {"error": ...}.
 *
 * Attributes are kept as published: AREALAND and AREAWATER in square meters (the Gazetteer's ALAND and AWATER),
 * INTPTLAT/INTPTLON as signed text ("+39.1373815"). STGEOMETRY_Area and _Length are in Web Mercator meters, not
 * areas on the ground, so they are left out, as are OBJECTID and OID.
 */
import { type Client, DataError } from "../core/http.js";
import type { Row, SpecRequest } from "../core/packs.js";
import { pyStr } from "../core/py.js";
import { withColumns } from "../core/tabular.js";

export const TIGERWEB = "https://tigerweb.geo.census.gov/arcgis/rest/services";
const ATTR_PAGE = 2000;
const GEOM_PAGE = 10;
const IN_CHUNK = 100;
export const MAX_VERTICES = 5_000_000;
export const DEFAULT_VERTICES = 250_000;
export const DEFAULT_ROWS = 5000;
export const DEFAULT_BOUNDARIES = 500;

/** geography -> layer names it reads (a union for place, school_district and cbsa). */
export const GEOGRAPHIES: Record<string, RegExp> = {
  state: /^States$/,
  county: /^Counties$/,
  county_subdivision: /^County Subdivisions$/,
  tract: /^Census Tracts$/,
  block_group: /^Census Block Groups$/,
  block: /^(2020 )?Census Blocks$/,
  place: /^(Incorporated Places|Census Designated Places)$/,
  congressional_district: /Congressional Districts$/,
  state_legislative_upper: /State Legislative Districts - Upper$/,
  state_legislative_lower: /State Legislative Districts - Lower$/,
  school_district: /^(Unified|Secondary|Elementary) School Districts$/,
  school_district_unified: /^Unified School Districts$/,
  school_district_secondary: /^Secondary School Districts$/,
  school_district_elementary: /^Elementary School Districts$/,
  zcta: /ZIP Code Tabulation Areas$/i,
  puma: /Public Use Microdata Areas$/,
  cbsa: /^(Metropolitan|Micropolitan) Statistical Areas$/,
  csa: /^Combined Statistical Areas$/,
};
const UNION = new Set(["place", "school_district", "cbsa"]);
const DROP = /^(OBJECTID|OID|STGEOMETRY.*|Shape.*|SHAPE.*|AREA|LEN)$/;
const FIRST = ["GEOID", "NAME", "AREALAND", "AREAWATER", "INTPTLAT", "INTPTLON"];

export type Layer = { id: number; name: string; description: string; fields: string[]; maxRecordCount: number };

/** "ACS2023", "tigerWMS_ACS2023" or "TIGERweb/tigerWMS_ACS2023" -> the service name; null when it is no vintage. */
export function serviceOf(v: unknown): string | null {
  const s = pyStr(v ?? "").trim().replace(/^TIGERweb\//i, "").replace(/^tigerWMS_/i, "");
  const m = /^(current|acs20\d\d|census20[12]0|econ2012)$/i.exec(s);
  if (!m) return null;
  const key = s.toLowerCase() === "current" ? "Current" : s.toUpperCase().replace(/^CENSUS/, "Census").replace(/^ECON/, "ECON");
  return `TIGERweb/tigerWMS_${key}`;
}

const list = (v: unknown): string[] => (v === undefined || v === null || v === "" ? [] : Array.isArray(v) ? v : [v])
  .map((x) => pyStr(x).trim()).filter(Boolean);

/** Problems with a TIGERweb request's parameters, before any request. */
export function checkTiger(r: SpecRequest): string[] {
  const p = r.params || {}, n = JSON.stringify(r.name), bad: string[] = [];
  if (!serviceOf(p.vintage)) {
    bad.push(`request ${n}: vintage is required and names a TIGERweb service: Current, ACS2012-ACS2026 (no ACS2020), ` +
      "Census2010, Census2020 or ECON2012 (e.g. \"ACS2023\" for boundaries joined to 2023 ACS data)");
  }
  if (!(pyStr(p.geography ?? "") in GEOGRAPHIES)) bad.push(`request ${n}: geography is one of ${Object.keys(GEOGRAPHIES).join(", ")}`);
  for (const g of list(p.geoid)) if (!/^[0-9A-Za-z]{1,20}$/.test(g)) bad.push(`request ${n}: geoid ${JSON.stringify(g)} is not a GEOID`);
  const w = pyStr(p.within ?? "").trim();
  if (w && !/^\d{2}(\d{3})?$/.test(w)) bad.push(`request ${n}: within is a state FIPS code (2 digits) or a county (5 digits)`);
  if (p.name !== undefined && !/^[\p{L}\p{N} .,'()/-]{1,100}$/u.test(pyStr(p.name))) bad.push(`request ${n}: name is a place name as published`);
  if (r.endpoint === "boundary") {
    if (!list(p.geoid).length && !w && !p.name) bad.push(`request ${n}: a boundary request names geoid, within or name`);
    const mv = p.max_vertices;
    if (mv !== undefined && !(Number.isInteger(Number(mv)) && Number(mv) > 0 && Number(mv) <= MAX_VERTICES)) {
      bad.push(`request ${n}: max_vertices is a whole number up to ${MAX_VERTICES.toLocaleString("en-US")}`);
    }
    const off = p.max_allowable_offset;
    if (off !== undefined && !(Number(off) > 0 && Number(off) < 1)) {
      bad.push(`request ${n}: max_allowable_offset is in degrees, above 0 and below 1 (0.001 is about 100 m)`);
    }
  }
  return bad;
}

/** ArcGIS answers a failed query with HTTP 200 and {"error": {...}}. */
function arcgis(body: any, what: string): any {
  if (body && typeof body === "object" && body.error) {
    const code = Number(body.error.code);
    throw new DataError(`${what}: TIGERweb answered "${pyStr(body.error.message)}"` +
      (body.error.details?.length ? ` (${body.error.details.join("; ")})` : ""), code === 404 ? "not_found" : "api", code || undefined);
  }
  return body;
}

/** The services and layers read during one fetch, each read once. */
export class Tiger {
  private layerLists = new Map<string, Layer[]>();
  constructor(public c: Client) {}

  async vintages(): Promise<string[]> {
    const j = arcgis((await this.c.get(`${TIGERWEB}/TIGERweb`, { f: "json" })).json(), "the TIGERweb folder");
    return (j.services || []).map((s: any) => String(s.name)).filter((n: string) => /tigerWMS_/.test(n))
      .map((n: string) => n.replace(/^TIGERweb\/tigerWMS_/, ""));
  }

  /**
   * The service's layers by id and name. The service summary is read, not /layers: that one carries every layer's
   * fields and runs past 200 KB, and only the layers a request reads need theirs (detail()).
   */
  async layers(svc: string): Promise<Layer[]> {
    if (!this.layerLists.has(svc)) {
      let j: any;
      try {
        j = arcgis((await this.c.get(`${TIGERWEB}/${svc}/MapServer`, { f: "json" })).json(), svc);
      } catch (e) {
        if (!(e instanceof DataError) || e.kind !== "not_found") throw e;
        const known = await this.vintages().catch(() => [] as string[]);
        throw new DataError(`${svc} is not a TIGERweb service` + (known.length ? ` (vintages: ${known.join(", ")})` : ""), "not_found");
      }
      this.layerLists.set(svc, (j.layers || []).filter((l: any) => l.type === "Feature Layer" && !/Labels/.test(l.name))
        .map((l: any) => ({ id: Number(l.id), name: String(l.name), description: "", fields: [],
          maxRecordCount: Number(j.maxRecordCount) || 1000 })));
    }
    return this.layerLists.get(svc)!;
  }

  /** A layer's description (its vintage date), fields and page size. */
  async detail(svc: string, l: Layer): Promise<Layer> {
    const j = arcgis((await this.c.get(`${TIGERWEB}/${svc}/MapServer/${l.id}`, { f: "json" })).json(), `${svc} layer ${l.name}`);
    return { ...l, description: String(j.description || ""), fields: (j.fields || []).map((f: any) => String(f.name)),
      maxRecordCount: Number(j.maxRecordCount) || l.maxRecordCount };
  }

  /** The layer(s) a request reads: by `layer` (id or exact name) or by geography; one, unless the geography is a union. */
  async pick(svc: string, geography: string, layer: unknown): Promise<Layer[]> {
    const hit = await this.match(svc, geography, layer);
    const out: Layer[] = [];
    for (const l of hit) out.push(await this.detail(svc, l));
    return out;
  }

  private async match(svc: string, geography: string, layer: unknown): Promise<Layer[]> {
    const all = await this.layers(svc);
    const want = pyStr(layer ?? "").trim();
    if (want) {
      const hit = all.filter((l) => String(l.id) === want || l.name.toLowerCase() === want.toLowerCase());
      if (!hit.length) throw new DataError(`no layer ${JSON.stringify(want)} in ${svc} (layers: ${all.map((l) => l.name).join(", ")})`, "bad_request");
      return hit;
    }
    const hit = all.filter((l) => GEOGRAPHIES[geography].test(l.name));
    if (!hit.length) {
      throw new DataError(`${svc} has no ${geography} layer (layers: ${all.map((l) => l.name).join(", ")})`, "not_found");
    }
    if (hit.length > 1 && !UNION.has(geography)) {
      throw new DataError(`${svc} has ${hit.length} ${geography} layers (${hit.map((l) => l.name).join("; ")}): name one with layer`, "bad_request");
    }
    return hit;
  }
}

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** The where clauses of a request for one layer (several when a long GEOID list is split). */
export function whereClauses(p: Record<string, unknown>, layer: Layer): string[] {
  const conds: string[] = [];
  const w = pyStr(p.within ?? "").trim();
  if (w) {
    if (!layer.fields.includes("STATE")) throw new DataError(`${layer.name} has no STATE field, so within cannot select from it: give geoid`, "bad_request");
    conds.push(`STATE=${q(w.slice(0, 2))}`);
    if (w.length === 5) {
      if (!layer.fields.includes("COUNTY")) throw new DataError(`${layer.name} has no COUNTY field: within takes a state (2 digits) for it`, "bad_request");
      conds.push(`COUNTY=${q(w.slice(2))}`);
    }
  }
  if (p.name !== undefined && p.name !== "") {
    const nm = q(pyStr(p.name).trim().toUpperCase());
    conds.push(`(UPPER(NAME)=${nm} OR UPPER(BASENAME)=${nm})`);
  }
  const ids = list(p.geoid);
  const base = conds.join(" AND ");
  if (!ids.length) return [base || "1=1"];
  const out: string[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const inList = `GEOID IN (${ids.slice(i, i + IN_CHUNK).map(q).join(",")})`;
    out.push(base ? `${base} AND ${inList}` : inList);
  }
  return out;
}

/** "January 1, 2023 vintage" from a layer's description, if it says. */
export function layerDate(l: Layer): string {
  const m = /([A-Z][a-z]+ \d{1,2}, \d{4}) vintage/.exec(l.description);
  return m ? m[1] : "";
}

function attrRow(geography: string, svc: string, layer: Layer, a: Record<string, unknown>): Row {
  const o: Row = { geography, vintage: svc.replace(/^TIGERweb\//, ""), layer: layer.name };
  for (const k of FIRST) o[k] = a[k] ?? "";
  for (const [k, v] of Object.entries(a)) if (!(k in o) && !DROP.test(k)) o[k] = v ?? "";
  return o;
}

export type Fetched = { rows: Row[]; notes: string[]; truncated: boolean; vintage: string; geojson?: Buffer };

/** geography: one row per feature, the attributes as published. */
export async function geographyRows(t: Tiger, r: SpecRequest, maxRows: number): Promise<Fetched> {
  const p = r.params || {};
  const svc = serviceOf(p.vintage)!, geo = pyStr(p.geography);
  const layers = await t.pick(svc, geo, p.layer);
  const rows: Row[] = [];
  let truncated = false;
  for (const l of layers) {
    for (const where of whereClauses(p, l)) {
      const size = Math.min(ATTR_PAGE, l.maxRecordCount);
      for (let off = 0; !truncated; off += size) {
        const j = arcgis((await t.c.get(`${TIGERWEB}/${svc}/MapServer/${l.id}/query`, { where, outFields: "*",
          returnGeometry: "false", orderByFields: "GEOID", resultOffset: off, resultRecordCount: size, f: "json" })).json(),
        `${svc} ${l.name}`);
        for (const f of j.features || []) {
          if (rows.length >= maxRows) {
            truncated = true;
            break;
          }
          rows.push(attrRow(geo, svc, l, f.attributes || {}));
        }
        if (!j.exceededTransferLimit && (j.features || []).length < size) break;
      }
    }
  }
  return { rows: withColumns(rows, columns(rows)), notes: [], truncated, vintage: vintageText(svc, layers) };
}

function columns(rows: Row[]): string[] {
  const cols: string[] = ["geography", "vintage", "layer", ...FIRST];
  for (const r of rows) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k);
  return cols;
}

function vintageText(svc: string, layers: Layer[]): string {
  const dated = layers.map((l) => (layerDate(l) ? `${l.name}, ${layerDate(l)} vintage` : l.name));
  return `TIGERweb ${svc.replace(/^TIGERweb\//, "")} (${dated.join("; ")})`;
}

/** The vertices of a GeoJSON geometry, and its parts (polygons or lines). */
export function vertices(g: any): [number, number] {
  if (!g || !g.coordinates) return [0, 0];
  let n = 0;
  const walk = (c: any): void => {
    if (typeof c[0] === "number") n++;
    else for (const x of c) walk(x);
  };
  walk(g.coordinates);
  const parts = g.type === "MultiPolygon" ? g.coordinates.length : g.type === "Polygon" ? 1 : g.coordinates.length;
  return [n, parts];
}

/**
 * boundary: the features as GeoJSON (longitude/latitude, as TIGERweb gives them with outSR 4326), one FeatureCollection
 * for the request, built page by page; rows carry the attributes, vertices and parts. Refused, before any geometry is
 * read, when more features match than maxRows; stopped when the vertices pass the cap.
 */
export async function boundaryRows(t: Tiger, r: SpecRequest, maxRows: number): Promise<Fetched> {
  const p = r.params || {};
  const svc = serviceOf(p.vintage)!, geo = pyStr(p.geography);
  const cap = Number(p.max_vertices ?? DEFAULT_VERTICES);
  const offset = p.max_allowable_offset !== undefined ? Number(p.max_allowable_offset) : null;
  const layers = await t.pick(svc, geo, p.layer);
  const plan: [Layer, string][] = layers.flatMap((l) => whereClauses(p, l).map((w) => [l, w] as [Layer, string]));
  let count = 0;
  for (const [l, where] of plan) {
    const j = arcgis((await t.c.get(`${TIGERWEB}/${svc}/MapServer/${l.id}/query`, { where, returnCountOnly: "true", f: "json" })).json(),
      `${svc} ${l.name}`);
    count += Number(j.count) || 0;
  }
  if (count > maxRows) {
    throw new DataError(`${count.toLocaleString("en-US")} ${geo} boundaries match, more than max_rows ` +
      `(${maxRows.toLocaleString("en-US")}): narrow geoid or within, or raise max_rows`, "bad_request");
  }
  const features: any[] = [];
  const rows: Row[] = [];
  let total = 0;
  for (const [l, where] of plan) {
    const size = Math.min(GEOM_PAGE, l.maxRecordCount);
    for (let off = 0; ; off += size) {
      const resp = await t.c.get(`${TIGERWEB}/${svc}/MapServer/${l.id}/query`, { where, outFields: "*", returnGeometry: "true",
        outSR: 4326, orderByFields: "GEOID", resultOffset: off, resultRecordCount: size,
        ...(offset !== null ? { maxAllowableOffset: offset } : {}), f: "geojson" });
      const j = arcgis(JSON.parse(resp.body.toString("utf8").replace(/^﻿/, "")), `${svc} ${l.name}`);
      const page = j.features || [];
      for (const f of page) {
        const [n, parts] = vertices(f.geometry);
        total += n;
        if (total > cap) {
          throw new DataError(`the ${geo} boundaries hold more than ${cap.toLocaleString("en-US")} vertices (max_vertices; ` +
            `${features.length} of ${count} features read): set max_allowable_offset to generalize them (0.001 degrees is ` +
            `about 100 m), narrow the selection, or raise max_vertices (at most ${MAX_VERTICES.toLocaleString("en-US")})`, "bad_request");
        }
        const props: Record<string, unknown> = { ...(f.properties || {}) };
        for (const k of Object.keys(props)) if (DROP.test(k)) delete props[k];
        features.push({ type: "Feature", properties: { ...props, layer: l.name }, geometry: f.geometry });
        rows.push({ ...attrRow(geo, svc, l, props), vertices: n, parts });
      }
      if (!(j.exceededTransferLimit || j.properties?.exceededTransferLimit) && page.length < size) break;
    }
  }
  const fc = { type: "FeatureCollection", name: r.name, crs: { type: "name", properties: { name: "urn:ogc:def:crs:OGC:1.3:CRS84" } },
    features };
  const notes = [`${r.name}: ${features.length} boundar${features.length === 1 ? "y" : "ies"}, ${total.toLocaleString("en-US")} vertices, written to ` +
    `${r.name}.geojson (longitude/latitude, WGS 84)` + (offset !== null
    ? `; generalized by TIGERweb with maxAllowableOffset ${offset} degrees, so the shapes are approximate: use AREALAND ` +
      "and AREAWATER for areas, not the geometry" : "; full resolution as TIGERweb serves it")];
  return { rows: withColumns(rows, [...columns(rows), "vertices", "parts"].filter((c, i, a) => a.indexOf(c) === i)),
    notes, truncated: false, vintage: vintageText(svc, layers), geojson: Buffer.from(JSON.stringify(fc)) };
}

/** Rows from a saved query answer (f=json attributes, or f=geojson properties), for ingest. */
export function uploadRows(r: SpecRequest, text: string): Row[] {
  const p = r.params || {};
  const svc = serviceOf(p.vintage) || "TIGERweb", geo = pyStr(p.geography);
  const j = arcgis(JSON.parse(text.replace(/^﻿/, "")), "the uploaded file");
  const layer: Layer = { id: -1, name: pyStr(p.layer ?? ""), description: "", fields: [], maxRecordCount: 0 };
  const rows = (j.features || []).map((f: any) => {
    const a = f.attributes || f.properties || {};
    return f.geometry && f.properties ? { ...attrRow(geo, svc, layer, a), vertices: vertices(f.geometry)[0], parts: vertices(f.geometry)[1] }
      : attrRow(geo, svc, layer, a);
  });
  return withColumns(rows, columns(rows));
}
