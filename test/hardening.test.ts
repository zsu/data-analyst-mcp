/**
 * Limits and checks from the security review: read_file's size and pattern limits, keys that follow only their own
 * host, truncation that is reported, upload filters that hold, archive and response size caps, and reuse of an
 * earlier fetch only while its files still match their recorded checksums.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { IpumsClient } from "../src/deep/ipums.js";
import * as T from "../src/tools.js";
import { failure, fetchOk, isolate, newSession } from "./helpers.js";

beforeAll(() => isolate());

describe("read_file limits", () => {
  it("treats a negative, zero or fractional max_bytes as the default and never exceeds the cap", () => {
    const s = newSession();
    fs.writeFileSync(path.join(s.workspace, "big.txt"), "x".repeat(500_000));
    for (const max_bytes of [-1, 0, 0.5, Number.NaN]) {
      const r: any = T.readFile(s, { path: "big.txt", max_bytes });
      expect(r.text.length).toBe(20_000);
      expect(r.status).toBe("partial");
      expect(r.bytes).toBe(500_000);
    }
    const r: any = T.readFile(s, { path: "big.txt", max_bytes: 10_000_000 });
    expect(r.text.length).toBe(100_000);
  });

  it("stops a pattern that backtracks without end, quickly and with a fix", async () => {
    const s = newSession();
    fs.writeFileSync(path.join(s.workspace, "redos.txt"), "head\n" + "a".repeat(40) + "!\n");
    const t0 = Date.now();
    const f = await failure(() => T.readFile(s, { path: "redos.txt", match: "^(a+)+$" }));
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(f.code).toBe("invalid_request");
    expect(f.message).toMatch(/was stopped/);
  });

  it("still returns matching lines with their numbers", () => {
    const s = newSession();
    fs.writeFileSync(path.join(s.workspace, "cb.csv"), "name,label\nCOW,class\nAGEP,age\nESR,status\n");
    const r: any = T.readFile(s, { path: "cb.csv", match: "^(COW|ESR)," });
    expect(r.text).toBe("1: name,label\n2: COW,class\n4: ESR,status");
    expect(r.matched_lines).toBe(2);
  });
});

describe("IPUMS downloads", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function sent(url: string): Promise<{ url: string; auth?: string }[]> {
    const seen: { url: string; auth?: string }[] = [];
    vi.stubGlobal("fetch", async (u: string, init: any) => {
      seen.push({ url: String(u), auth: init?.headers?.Authorization });
      return new Response("data", { status: 200 });
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-ipums-"));
    await new IpumsClient("FAKEKEY_1234567890").download(url, path.join(dir, "out.bin"));
    return seen;
  }

  it("never sends the key to a host a download link names", async () => {
    const seen = await sent("https://attacker.example.com/usa_00001.csv.gz");
    expect(seen).toHaveLength(1);
    expect(seen[0].auth).toBeUndefined();
  });

  it("sends it to the IPUMS site over https only", async () => {
    expect((await sent("https://api.ipums.org/downloads/usa/api/v1/extracts/1/usa_00001.csv.gz"))[0].auth).toBe("FAKEKEY_1234567890");
    expect((await sent("http://api.ipums.org/downloads/usa_00001.csv.gz"))[0].auth).toBeUndefined();
  });
});

describe("truncation and filters are reported, never hidden", () => {
  it("FRED: a release cut off at max_pages is a problem (the result is partial and never reused)", async () => {
    const { addReleaseRows } = await import("../src/deep/_fred_pack.js");
    const parts: any = { release_series: [], release_obs: [], problems: [], notes: [] };
    addReleaseRows(parts, { release_id: 53, series: [], max_pages: 1 }, { release_id: 53, name: "GDP", has_more: true,
      next_cursor: "abc" }, [{ series_id: "GDP", observations: [{ date: "2020-01-01", value: "1.0" }] }]);
    expect(parts.problems.join(" ")).toMatch(/stopped after max_pages=1/);
  });

  it("NHTSA: a vehicle lookup cut at max_rows says so", async () => {
    const { load } = await import("../src/core/packs.js");
    const { Response } = await import("../src/core/http.js");
    const pack = await load("nhtsa");
    const fake: any = {
      async request(_m: string, p: string) {
        const body = p.includes("models") ? { results: [{ model: "CIVIC" }] }
          : { count: 50, results: Array.from({ length: 50 }, (_, i) => ({ odiNumber: 1000 + i, summary: "x" })) };
        return new Response(200, {}, Buffer.from(JSON.stringify(body)), "https://x" + p);
      },
    };
    const spec = { requests: [{ name: "c", endpoint: "complaints_by_vehicle", max_rows: 10,
      params: { make: "HONDA", model: "CIVIC", modelYear: 2019 } }] };
    const [t, notes] = await (pack.adapter as any).fetchWith(fake, spec, pack);
    expect(t.c).toHaveLength(10);
    expect(notes.join(" ")).toMatch(/stopped at max_rows for CIVIC \(10 of 50\)/);
  });

  it("HUD: an upload without id columns is refused rather than returned whole", async () => {
    const { load } = await import("../src/core/packs.js");
    const pack = await load("hud");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-hud-"));
    const f = path.join(dir, "FY26_FMRs.csv");
    fs.writeFileSync(f, "areaname,county_town_name,fmr_2\nBoston MA,Suffolk,2500\nAustin TX,Travis,1800\n");
    const up = async (params: any) => (pack.adapter as any).parseUpload(pack, { name: "f", endpoint: "fmr", params }, [f]);
    await expect(up({ entityid: "METRO14460MM1120", year: 2026 })).rejects.toThrow(/no entity id column/);
    await expect(up({ statecode: "MA", year: 2026 })).rejects.toThrow(/no state column/);
    fs.writeFileSync(f, "areaname,stusps,fmr_2\nBoston MA,MA,2500\nAustin TX,TX,1800\n");
    expect(await up({ statecode: "MA", year: 2026 })).toHaveLength(1);
    await expect(up({ statecode: "WY", year: 2026 })).rejects.toThrow(/no row for state WY/);
  });
});

describe("an earlier fetch is reused only while its files match their checksum record", () => {
  const CDC = { description: "NY 2017", requests: [{ name: "ny_causes_2017", endpoint: "query",
    params: { dataset: "leading_death", $where: "state = 'New York' AND year = '2017'", $order: "deaths DESC" } }] };

  it("writes checksums.json and refetches a folder whose table was edited", async () => {
    const s = newSession();
    const first = await fetchOk(s, "cdc", CDC);
    const dir = path.join(s.workspace, "data", "cdc");
    const rec = JSON.parse(fs.readFileSync(path.join(dir, "checksums.json"), "utf8"));
    expect(Object.keys(rec.files)).toContain("ny_causes_2017.csv");
    const again: any = await T.fetchData(s, { source: "cdc", spec: CDC });
    expect(again.summary.route).toBe("reuse_existing");
    const f = path.join(dir, "ny_causes_2017.csv");
    const good = fs.readFileSync(f, "utf8");
    fs.writeFileSync(f, good.replace(/\d+/, "999999"));
    const third: any = await T.fetchData(s, { source: "cdc", spec: CDC });
    expect(third.summary.route).not.toBe("reuse_existing");
    expect(third.notes.join(" ")).toMatch(/not reused: ny_causes_2017.csv \(changed\)/);
    expect(fs.readFileSync(f, "utf8")).toBe(good);
    expect(first.status).toBe("ok");
  });

  it("refetches a deep source's folder when a file was added to it", async () => {
    const s = newSession();
    const spec = { description: "Output gap", series: [{ id: "GDPC1", label: "Real GDP", source: "U.S. Bureau of Economic " +
      "Analysis", copyright: "public_domain", copyright_basis: "series page tag, read 2026-10-20" }], start: "2007-01-01" };
    await fetchOk(s, "fred", spec);
    const again: any = await T.fetchData(s, { source: "fred", spec });
    expect(again.summary.route).toBe("reuse_existing");
    fs.writeFileSync(path.join(s.workspace, "data", "fred", "planted.csv"), "a,b\n1,2\n");
    const third: any = await T.fetchData(s, { source: "fred", spec });
    expect(third.summary.route).not.toBe("reuse_existing");
    expect(third.notes.join(" ")).toMatch(/planted.csv \(added\)/);
  });
});

describe("key routing and redaction", () => {
  it("treats each data.gov subdomain as its own site", async () => {
    const { Client, site } = await import("../src/core/http.js");
    expect(site("api.data.gov")).toBe("api.data.gov");
    expect(site("catalog.data.gov:443")).toBe("catalog.data.gov");
    expect(site("api.bls.gov")).toBe("bls.gov");
    const c = new Client("https://api.data.gov/ed/collegescorecard/v1", { name: "t" });
    expect(c.keyAllowed("https://api.data.gov/other")).toBe(true);
    expect(c.keyAllowed("https://catalog.data.gov/x")).toBe(false);
  });

  it("redacts a remembered key in its base64 forms too", async () => {
    const { remember, redact } = await import("../src/core/keys.js");
    const key = "Zq9-secret-KEY_1234567890";
    remember(key);
    const b64 = Buffer.from(key).toString("base64").replace(/=+$/, "");
    expect(redact(`Authorization: Basic ${b64}`)).not.toContain(b64);
    expect(redact(`x=${b64.replaceAll("+", "-").replaceAll("/", "_")}`)).toContain("[REDACTED]");
  });

  it("forgets an account's key, but never one of the process's own environment values", async () => {
    const { remember, forget, redact } = await import("../src/core/keys.js");
    const key = "acct-key-0987654321zz";
    remember(key);
    expect(redact(key)).toBe("[REDACTED]");
    forget(key);
    expect(redact(key)).toBe(key);
    process.env.TEST_OPERATOR_SECRET = "operator-secret-123456";
    try {
      remember(process.env.TEST_OPERATOR_SECRET);
      forget(process.env.TEST_OPERATOR_SECRET);
      expect(redact("operator-secret-123456")).toBe("[REDACTED]");
    } finally {
      delete process.env.TEST_OPERATOR_SECRET;
    }
  });
});

describe("archive and response size caps", () => {
  afterEach(() => {
    delete process.env.DATA_ANALYST_MAX_UNZIP_MB;
  });

  it("calls a member filter once per member and unpacks only the picks", async () => {
    const { zipSync } = await import("fflate");
    const { unzipLimited } = await import("../src/core/tabular.js");
    const zip = zipSync({ "a.csv": Buffer.from("x,y\n1,2\n"), "b.csv": Buffer.from("z\n3\n") });
    const seen: string[] = [];
    expect(unzipLimited(zip, { filter: (f) => (seen.push(f.name), false) })).toEqual({});
    expect(seen).toEqual(["a.csv", "b.csv"]);
    const got = unzipLimited(zip, { filter: (f) => f.name === "b.csv" });
    expect(Object.keys(got)).toEqual(["b.csv"]);
    expect(Buffer.from(got["b.csv"]).toString()).toBe("z\n3\n");
  });

  it("refuses an archive that unpacks past DATA_ANALYST_MAX_UNZIP_MB", async () => {
    const { zipSync } = await import("fflate");
    const { unzip, unzipLimited } = await import("../src/core/tabular.js");
    const zip = zipSync({ "big.txt": new Uint8Array(3 * 1024 * 1024) }); // 3 MB of zeros, a few KB packed
    process.env.DATA_ANALYST_MAX_UNZIP_MB = "1";
    expect(() => unzip(zip)).toThrow(/more than 1 MB/);
    expect(() => unzipLimited(zip, { filter: () => true })).toThrow(/more than 1 MB/);
    process.env.DATA_ANALYST_MAX_UNZIP_MB = "8";
    expect(unzip(zip)["big.txt"].length).toBe(3 * 1024 * 1024);
  });

  it("checks a zip-based workbook's unpacked size before the workbook reader opens it", async () => {
    const { zipSync } = await import("fflate");
    const { xlsSheets, checkWorkbookSize } = await import("../src/core/tabular.js");
    const zip = zipSync({ "xl/worksheets/sheet1.xml": new Uint8Array(3 * 1024 * 1024) });
    process.env.DATA_ANALYST_MAX_UNZIP_MB = "1";
    expect(() => checkWorkbookSize(zip)).toThrow(/workbook would unpack to more than 1 MB/);
    expect(() => xlsSheets(zip)).toThrow(/workbook would unpack to more than 1 MB/);
    expect(() => checkWorkbookSize(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))).not.toThrow();   // BIFF: not compressed
  });
});

describe("response size cap", () => {
  it("refuses a body past the cap, whether declared or streamed", async () => {
    const { readBody } = await import("../src/core/http.js");
    const declared = new Response("x".repeat(10), { headers: { "content-length": "5000000" } });
    await expect(readBody(declared, "test", 1024 * 1024)).rejects.toThrow(/larger than 1 MB/);
    const streamed = new Response(new Uint8Array(2 * 1024 * 1024));
    await expect(readBody(streamed, "test", 1024 * 1024)).rejects.toThrow(/larger than 1 MB/);
    const ok = new Response("hello");
    expect((await readBody(ok, "test", 1024 * 1024)).toString()).toBe("hello");
  });
});

describe("extra files an adapter writes beside its tables", () => {
  it("never replace the package's own files, and are refused before anything is written", async () => {
    const pkg = await import("../src/core/package.js");
    const { load } = await import("../src/core/packs.js");
    const pack = await load("census-geocoder");
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "extra-"));
    const spec = { requests: [{ name: "t", endpoint: "geography" }] } as any;
    const tables = { t: [{ a: 1 }] } as any;
    for (const bad of ["request.json", "checksums.json", "t.csv", "..", ".hidden", "a/b.json"]) {
      expect(() => pkg.write(out, pack, tables, spec, { route: "api", files: { [bad]: Buffer.from("x") } })).toThrow(/not allowed/);
    }
    expect(fs.existsSync(pkg.dataDir(out, pack.id))).toBe(false);
    pkg.write(out, pack, tables, spec, { route: "api", files: { "t.geojson": Buffer.from("{}") } });
    expect(fs.readFileSync(path.join(pkg.dataDir(out, pack.id), "t.geojson"), "utf8")).toBe("{}");
  });
});

describe("a damaged or crafted SAS file", () => {
  it("is refused as a data error before a page buffer is sized from its header", async () => {
    const { sasInfo } = await import("../src/adapters/_fjc-idb_sas.js");
    const h = Buffer.alloc(2048);
    h.write("SAS FILE", 84, "latin1");
    h[37] = 0x01;                                    // little-endian
    h.writeUInt32LE(1024, 196);                      // header length
    h.writeUInt32LE(0x7fffffff, 200);                // a page of 2 GB
    h.writeUInt32LE(1000, 204);                      // 1000 pages, in a 2 KB file
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sas-")), "bad.sas7bdat");
    fs.writeFileSync(f, h);
    expect(() => sasInfo(f)).toThrow(/header does not fit the file/);
  });
});
