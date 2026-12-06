/** census-geocoder (fixtures recorded live 2026-11-07; TIGERweb 2026-12-06). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import * as gr from "../../src/core/generic-rest.js";
import { load } from "../../src/core/packs.js";
import * as T from "../../src/tools.js";
import { csv, failure, fetchOk, fixtures, isolate, newSession, prepare, TEST_DIR } from "../helpers.js";

const SPEC = { description: "geocoder fixtures", requests: [
  { name: "white_house", endpoint: "address", params: { address: "1600 Pennsylvania Ave NW, Washington, DC 20500" } },
  { name: "no_match", endpoint: "address", params: { address: "1 Nowhere Lane, Nowhere, ZZ 00000" }, allow_empty: true },
  { name: "baltimore_point", endpoint: "coordinates", params: { x: -76.6122, y: 39.2904, vintage: "Census2020_Current" } },
  { name: "location_only", endpoint: "address_location", params: { address: "1600 Pennsylvania Ave NW, Washington, DC 20500" } },
  { name: "benchmarks", endpoint: "benchmarks", params: {} }] };

beforeAll(() => isolate());

describe("census-geocoder", () => {
  it("geocodes an address to its join keys and every layer", async () => {
    const s = newSession();
    const r = await fetchOk(s, "census-geocoder", SPEC);
    expect(r.status).toBe("ok");
    const [wh] = csv(s, "census-geocoder", "white_house");
    expect(wh.matched_address).toBe("1600 PENNSYLVANIA AVE NW, WASHINGTON, DC, 20500");
    expect([wh.state_fips, wh.state_usps, wh.county_fips]).toEqual(["11", "DC", "11001"]);
    expect(wh.tract_geoid).toMatch(/^11001\d{6}$/);
    expect(wh.block_geoid.startsWith(wh.tract_geoid)).toBe(true);
    expect(Object.keys(wh).slice(0, 9)).toEqual(["input", "matched_address", "lon", "lat", "tiger_line_id", "tiger_side",
      "state_fips", "state_usps", "county_fips"]);
    expect(Number(wh.lon)).toBeCloseTo(-77.035, 2);
  });

  it("an unmatched address is an empty table, a point gets its geographies, other endpoints pass through", async () => {
    const s = newSession();
    await fetchOk(s, "census-geocoder", SPEC);
    expect(csv(s, "census-geocoder", "no_match")).toEqual([]);
    const [pt] = csv(s, "census-geocoder", "baltimore_point");
    expect([pt.state_fips, pt.county_fips]).toEqual(["24", "24510"]);
    expect(pt.tract_geoid).toMatch(/^24510\d{6}$/);
    const [loc] = csv(s, "census-geocoder", "location_only");
    expect(loc.matched_address).toContain("1600 PENNSYLVANIA");
    expect(loc.state_fips).toBe("");
    expect(csv(s, "census-geocoder", "benchmarks").map((b) => b.benchmarkName)).toContain("Public_AR_Current");
  });

  it("briefs with its cross-checks and the Census notice", async () => {
    const b: any = await T.sourceBrief(newSession(), { source: "census-geocoder" });
    expect(b.rules.notices[0]).toContain("not endorsed or certified");
    expect(b.questions_to_ask.length).toBe(1);
    expect(b.paired_with.map((p: any) => p.primary[0])).toContain("census-geocoder");
  });
});

// TIGERweb fixtures r006-r010 (tigerWMS_ACS2023, recorded 2026-12-06): the service's layer list, the Counties layer,
// four counties' attributes, and the District of Columbia's boundary generalized at 0.001 degrees.
// 2023_Gaz_counties_slice.txt: the header and those five counties' lines of the 2023 Gazetteer counties file
// (www2.census.gov/geo/docs/maps-data/data/gazetteer/2023_Gazetteer/2023_Gaz_counties_national.zip), as published.
const TIGER = { description: "Counties and the District of Columbia's boundary, ACS 2023 vintage", requests: [
  { name: "counties", endpoint: "geography", params: { vintage: "ACS2023", geography: "county", geoid: ["24031", "06037", "09110", "02013"] } },
  { name: "dc", endpoint: "boundary", params: { vintage: "ACS2023", geography: "county", geoid: "11001", max_allowable_offset: 0.001 } }] };

function gazetteer(): Record<string, string>[] {
  const [head, ...lines] = fs.readFileSync(path.join(TEST_DIR, "packs", "census-geocoder", "2023_Gaz_counties_slice.txt"), "utf8")
    .split("\n").filter((l) => l.trim());
  const cols = head.split("\t").map((c) => c.trim());
  return lines.map((l) => Object.fromEntries(l.split("\t").map((v, i) => [cols[i], v.trim()])));
}

describe("census-geocoder TIGERweb", () => {
  it("gives a county's GEOID, land and water area as the Gazetteer of the same vintage publishes them", async () => {
    const s = newSession();
    const r = await fetchOk(s, "census-geocoder", TIGER);
    expect(r.status).toBe("ok");
    const rows = csv(s, "census-geocoder", "counties");
    expect(Object.keys(rows[0]).slice(0, 9)).toEqual(["geography", "vintage", "layer", "GEOID", "NAME", "AREALAND",
      "AREAWATER", "INTPTLAT", "INTPTLON"]);
    const gaz = gazetteer().filter((g) => g.GEOID !== "11001");
    expect(rows.map((x) => x.GEOID)).toEqual(gaz.map((g) => g.GEOID));
    for (const g of gaz) {
      const t = rows.find((x) => x.GEOID === g.GEOID)!;
      expect([t.NAME, t.AREALAND, t.AREAWATER]).toEqual([g.NAME, g.ALAND, g.AWATER]);
      // the Gazetteer rounds the internal point to 6 decimals
      expect(Number(t.INTPTLAT)).toBeCloseTo(Number(g.INTPTLAT), 6);
      expect(Number(t.INTPTLON)).toBeCloseTo(Number(g.INTPTLONG), 6);
    }
    expect(rows.find((x) => x.GEOID === "09110")!.NAME).toBe("Capitol Planning Region");
    expect(r.citation.text).toContain("TIGERweb tigerWMS_ACS2023 (Counties, January 1, 2023 vintage)");
  });

  it("writes the boundary as GeoJSON beside the table, with the Gazetteer's areas", async () => {
    const s = newSession();
    const r = await fetchOk(s, "census-geocoder", TIGER);
    const file = path.join(s.workspace, "data", "census-geocoder", "dc.geojson");
    expect(r.files).toContain(file);
    const fc = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(fc.type).toBe("FeatureCollection");
    expect(fc.features.map((f: any) => [f.properties.GEOID, f.geometry.type])).toEqual([["11001", "Polygon"]]);
    const [lon, lat] = fc.features[0].geometry.coordinates[0][0];
    expect([lon > -77.2 && lon < -76.9, lat > 38.7 && lat < 39.0]).toEqual([true, true]);
    const [dc] = csv(s, "census-geocoder", "dc");
    const g = gazetteer().find((x) => x.GEOID === "11001")!;
    expect([dc.AREALAND, dc.AREAWATER, dc.vertices, dc.parts]).toEqual([g.ALAND, g.AWATER, "35", "1"]);
    expect(r.notes.join(" ")).toContain("maxAllowableOffset 0.001");
    const req = JSON.parse(fs.readFileSync(path.join(s.workspace, "data", "census-geocoder", "request.json"), "utf8"));
    expect(req.files).toEqual(["dc.geojson"]);
    // the same spec again reuses the folder, the GeoJSON and the vintage included
    const again = await T.fetchData(s, { source: "census-geocoder", spec: TIGER });
    expect(again.summary.route).toBe("reuse_existing");
    expect(again.files).toContain(file);
    expect(again.citation.text).toContain("tigerWMS_ACS2023");
  });

  it("stops at the vertex cap and refuses a request without a vintage before any request", async () => {
    let s = newSession();
    const capped = { requests: [{ ...TIGER.requests[1], params: { ...TIGER.requests[1].params, max_vertices: 10 } }] };
    let f = await failure(() => fetchOk(s, "census-geocoder", capped));
    expect(f.message).toContain("more than 10 vertices");
    expect(fs.existsSync(path.join(s.workspace, "data", "census-geocoder", "dc.geojson"))).toBe(false);
    s = newSession();
    const novintage = { requests: [{ name: "c", endpoint: "geography", params: { geography: "county", geoid: "24031" } }] };
    f = await failure(() => fetchOk(s, "census-geocoder", novintage));
    expect(f.code).toBe("invalid_request");
    expect(f.message).toContain("vintage is required");
    const p = await load("census-geocoder");
    expect(gr.checkSpec(p, { requests: [{ name: "b", endpoint: "boundary", params: { vintage: "ACS2023", geography: "county" } }] }))
      .toEqual(['request "b": a boundary request names geoid, within or name']);
  });

  it("gives the layer's query link for the manual route and reads the saved answer", async () => {
    fixtures("census-geocoder");
    const b: any = await T.manualBundle(newSession(), { sources: [{ source: "census-geocoder", spec: TIGER }] });
    const man = JSON.parse(fs.readFileSync(path.join(b.bundle, "manifest.json"), "utf8"));
    expect(man.items.map((i: any) => i.filename)).toEqual(["counties.json", "dc.geojson"]);
    expect(man.items[1].url).toContain("tigerWMS_ACS2023/MapServer/82/query?where=GEOID+IN+%28%2711001%27%29");
    const up = fs.mkdtempSync(path.join(os.tmpdir(), "geo-up-"));
    fs.copyFileSync(path.join(TEST_DIR, "packs", "census-geocoder", "fixtures", "r010.json"), path.join(up, "dc.geojson"));
    const spec = { requests: [TIGER.requests[1]] };
    const s = newSession();
    delete process.env.DATA_ANALYST_FIXTURES;
    await prepare(s, "census-geocoder", spec);
    await T.ingest(s, { source: "census-geocoder", spec, files: [up] });
    const [dc] = csv(s, "census-geocoder", "dc");
    expect([dc.GEOID, dc.AREALAND, dc.vertices]).toEqual(["11001", "158316184", "35"]);
  });
});
