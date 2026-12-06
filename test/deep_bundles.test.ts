/**
 * Manual bundles of deep packs (DeepPack.writeBundle) through manual_bundle, and the reproduce scripts a report
 * package gets for a definition_only deep pack (DeepPack.writeReproduce). Offline: the OPM listing and Parquet head
 * are the recorded data.opm.gov fixtures (real public data); the IPUMS rows are the SYNTHETIC fixture (the IPUMS
 * terms forbid redistributing extracts), with the real DDI codebook. The download scripts run against local stand-ins
 * for data.opm.gov and api.ipums.org; a fake key is planted to show it reaches no bundle file and no output.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { unzipSync } from "fflate";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as keys from "../src/core/keys.js";
import { load } from "../src/core/packs.js";
import { buildBody } from "../src/deep/ipums.js";
import { buildReportTool } from "../src/report/tools.js";
import * as T from "../src/tools.js";
import { csv, failure, fakeKeys, fixtures, isolate, newSession, prepare, TEST_DIR } from "./helpers.js";

const FAKE = "FAKE-ipums-bundle-key-0123456789abcdef";
const IPUMS_SPEC = { collection: "cps",
  description: "Employment and wages of people ages 25-54 by sex and education, CPS ASEC 2023 (bundle test)",
  samples: ["cps2023_03s"], variables: ["AGE", "SEX", "EDUC", "EMPSTAT", "CLASSWLY", "INCWAGE", "WKSWORK1", "UHRSWORKLY"],
  case_selections: { AGE: { min: 25, max: 54 } } };
const OPM_SPEC = { description: "Separations by category, August 2026 file",
  datasets: { separations: { periods: ["2026-08"] } },
  columns: ["department_code", "department", "agency_code", "agency", "separation_category_code",
    "separation_category", "annualized_adjusted_basic_pay"] };
const IPUMS_FIX = path.join(TEST_DIR, "packs", "ipums", "fixtures");
const OPM_FIX = path.join(TEST_DIR, "packs", "opm", "fixtures");

const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash";
const hasBash = spawnSync(bash, ["-c", "command -v curl"]).status === 0;

function walk(d: string): string[] {
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
}
const leaks = (files: string[]) => files.filter((f) => keys.holdsSecret(fs.readFileSync(f)) || fs.readFileSync(f, "latin1").includes(FAKE));

/** A local HTTP server for one test; returns its base URL and a closer. */
async function serve(handler: http.RequestListener): Promise<[string, () => void]> {
  const srv = http.createServer(handler);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return [`http://127.0.0.1:${(srv.address() as any).port}`, () => srv.close()];
}

/** Run a bundle script with extra environment; resolves with its exit code and output. */
function run(cmd: string[], env: Record<string, string>): Promise<[number, string]> {
  return new Promise((resolve) => {
    const p = spawn(cmd[0], cmd.slice(1), { env: { ...process.env, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", ...env },
      stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (b) => (out += b));
    p.stderr.on("data", (b) => (out += b));
    p.on("close", (c) => resolve([c ?? 1, out]));
  });
}

beforeAll(() => isolate());
beforeEach(() => {
  delete process.env.IPUMS_API_KEY;
  delete process.env.DATA_ACCESS_FORCE;
  process.env.OPM_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opm-cache-"));
});

describe("ipums manual bundle", () => {
  it("manual_bundle writes the extract definition and scripts, never the key", async () => {
    fixtures("ipums");
    await fakeKeys("ipums", FAKE);
    keys.remember(FAKE);
    const s = newSession();
    const r: any = await T.manualBundle(s, { sources: [{ source: "ipums", spec: IPUMS_SPEC }], reason: "network" });
    expect(r.status).toBe("ok");
    expect(r.bundle).toBe(path.join(s.workspace, "manual_download", "ipums"));
    expect(Object.keys(r.download_scripts).sort()).toEqual(["bash", "powershell"]);
    expect(r.user_commands.bash).toBe("bash ~/Downloads/download_ipums.sh");
    expect(r.ingest).toEqual(expect.objectContaining({ source: "ipums", files: ["manual_download/ipums"] }));
    expect(r.upload).toContain("cps_NNNNN.csv.gz");
    const files = walk(r.bundle);
    expect(files.map((f) => path.basename(f)).sort()).toEqual(["INSTRUCTIONS.md", "download_ipums.ps1", "download_ipums.sh",
      "extract_spec.json", "manifest.json"]);
    expect(leaks(files)).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(FAKE);
    // the definition is the API body; a key exists here, so the API steps come first
    expect(JSON.parse(fs.readFileSync(path.join(r.bundle, "extract_spec.json"), "utf8"))).toEqual(buildBody(IPUMS_SPEC));
    const text = fs.readFileSync(r.instructions, "utf8");
    expect(text).toContain("Option A: the IPUMS API");
    expect(text).toContain("could not be reached from here");
    expect(fs.readFileSync(r.download_scripts.bash, "utf8")).toContain('KEY="${IPUMS_API_KEY:-}"'); // read at run time
  });

  it("no key here: the website steps come first", async () => {
    fixtures("ipums");
    const s = newSession();
    const r: any = await T.manualBundle(s, { sources: [{ source: "ipums", spec: IPUMS_SPEC }] });
    const text = fs.readFileSync(r.instructions, "utf8");
    expect(text).toContain("Option A: the IPUMS website");
    expect(text).toContain("no IPUMS API key was found");
    expect(text).toContain("codes 25 through 54");
  });

  it("an invalid spec is refused before anything is written", async () => {
    const s = newSession();
    const f = await failure(T.manualBundle(s, { sources: [{ source: "ipums", spec: { collection: "cps", samples: [], variables: ["AGE"] } }] }));
    expect(f.code).toBe("invalid_request");
    expect(fs.existsSync(path.join(s.workspace, "manual_download"))).toBe(false);
  });

  it("a bundle file holding a key is never handed out", async () => {
    await fakeKeys("ipums", FAKE);
    keys.remember(FAKE);
    const p = await load("ipums");
    const real = p.deep!.writeBundle!;
    p.deep!.writeBundle = async (ctx) => {
      const b = await real(ctx);
      fs.appendFileSync(b.instructions, `\nkey: ${FAKE}\n`);
      return b;
    };
    try {
      const s = newSession();
      const f = await failure(T.manualBundle(s, { sources: [{ source: "ipums", spec: IPUMS_SPEC }] }));
      expect(f.code).toBe("server_error");
      expect(JSON.stringify(f)).not.toContain(FAKE);
      expect(fs.existsSync(path.join(s.workspace, "manual_download", "ipums"))).toBe(false);
    } finally {
      p.deep!.writeBundle = real;
    }
  });

  it("the bundle scripts are valid bash", async () => {
    fixtures("ipums");
    const r: any = await T.manualBundle(newSession(), { sources: [{ source: "ipums", spec: IPUMS_SPEC }] });
    expect(spawnSync(bash, ["-n", r.download_scripts.bash]).status).toBe(0);
  });

  /** The script submits the built-in definition with the key from the environment, waits, downloads both files;
   * ingest then reads the bundle folder back. */
  it.skipIf(!hasBash)("the download script runs against a stand-in for IPUMS, and ingest reads its files", async () => {
    fixtures("ipums");
    const s = newSession();
    const r: any = await T.manualBundle(s, { sources: [{ source: "ipums", spec: IPUMS_SPEC }] });
    const data = fs.readFileSync(path.join(IPUMS_FIX, "synthetic_cps_00011.csv.gz"));
    const ddi = fs.readFileSync(path.join(IPUMS_FIX, "ddi_cps_00011.xml"));
    const seen: { auth: string[]; body: any } = { auth: [], body: null };
    let base = "";
    const [url, close] = await serve((req, res) => {
      seen.auth.push(String(req.headers.authorization ?? ""));
      let chunks = "";
      req.on("data", (c) => (chunks += c));
      req.on("end", () => {
        const u = req.url || "";
        if (req.method === "POST" && u.startsWith("/extracts?collection=cps&version=2")) {
          seen.body = JSON.parse(chunks);
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ number: 11, status: "queued" }));
        } else if (u === "/extracts/11?collection=cps&version=2") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ number: 11, status: "completed",
            downloadLinks: { data: { url: `${base}/downloads/cps_00011.csv.gz`, sha256: createHash("sha256").update(data).digest("hex") },
              ddiCodebook: { url: `${base}/downloads/cps_00011.xml` } } }));
        } else if (u === "/downloads/cps_00011.csv.gz") res.writeHead(200).end(data);
        else if (u === "/downloads/cps_00011.xml") res.writeHead(200).end(ddi);
        else res.writeHead(404).end("{}");
      });
    });
    base = url;
    try {
      const [code, out] = await run([bash, r.download_scripts.bash.replaceAll("\\", "/")], { IPUMS_API_BASE: url, IPUMS_API_KEY: FAKE });
      expect(code, out).toBe(0);
      expect(out).toContain("Checksum OK");
    } finally {
      close();
    }
    expect(seen.body).toEqual(buildBody(IPUMS_SPEC));              // the definition built into the script
    expect(new Set(seen.auth)).toEqual(new Set([FAKE]));           // the user's key, from their environment
    expect(fs.existsSync(path.join(r.bundle, "cps_00011.csv.gz"))).toBe(true);
    // ingest reads the bundle folder back (the key went into no file there: the guard would refuse it)
    delete process.env.IPUMS_API_KEY;
    await prepare(s, "ipums", IPUMS_SPEC);
    const g: any = await T.ingest(s, { source: "ipums", spec: IPUMS_SPEC, files: [r.ingest.files[0]] });
    expect(g.status).toBe("ok");
    expect(g.summary.route).toBe("manual_download");
    expect(g.summary.tables[0].rows).toBe(3);
    expect(csv(s, "ipums", "ipums_extract")[0].INCWAGE).toBe("52000");
    expect(leaks(walk(s.workspace))).toEqual([]);
  }, 60000);
});

describe("opm manual bundle", () => {
  it("every requested month from OPM's own listing, with the scripts", async () => {
    fixtures("opm");
    const s = newSession();
    const r: any = await T.manualBundle(s, { sources: [{ source: "opm", spec: OPM_SPEC }] });
    expect(r.status).toBe("ok");
    expect(r.bundle).toBe(path.join(s.workspace, "manual_download", "opm"));
    expect(r.items).toEqual([{ source: "opm", filename: "separations_202608_1.parquet",
      url: "https://data.opm.gov/api/v1/files/separations/2026/08/1/download", needs_key: false, optional: false }]);
    for (const k of ["bash", "powershell"]) {
      expect(fs.readFileSync(r.download_scripts[k], "ascii")).toContain("separations\tperiods\t202608");
    }
    expect(spawnSync(bash, ["-n", r.download_scripts.bash]).status).toBe(0);
    const text = fs.readFileSync(r.instructions, "utf8");
    expect(text).toContain("bash ~/Downloads/download_opm.sh");
    expect(text).toContain("**separations_202608_1.parquet**: https://data.opm.gov/api/v1/files/separations/2026/08/1/download");
    expect(JSON.parse(fs.readFileSync(r.request_spec, "utf8"))).toEqual(OPM_SPEC);
  });

  it("a month OPM has not published is named, not guessed", async () => {
    fixtures("opm");
    const spec = { datasets: { separations: { periods: ["2026-08", "2031-01"] } } };
    const r: any = await T.manualBundle(newSession(), { sources: [{ source: "opm", spec }] });
    expect(r.items.map((i: any) => i.filename)).toEqual(["separations_202608_1.parquet"]);
    expect(r.notes.join(" ")).toContain("Not published by OPM (separations): 2031-01");
  });

  it("no listing here (restricted sandbox): the scripts still cover every month; links only for pinned versions", async () => {
    delete process.env.DATA_ANALYST_FIXTURES;
    process.env.DATA_ACCESS_FORCE = "restricted";
    const spec = { datasets: { separations: { from: "2025-06", to: "latest", months: [8] } }, pin: { separations_202508: 3 } };
    const r: any = await T.manualBundle(newSession(), { sources: [{ source: "opm", spec }] });
    expect(r.status).toBe("ok");
    expect(r.items.map((i: any) => i.url)).toEqual(["https://data.opm.gov/api/v1/files/separations/2025/08/3/download"]);
    expect(r.notes.join(" ")).toContain("could not be read here");
    expect(fs.readFileSync(r.download_scripts.bash, "ascii")).toContain("separations\trange\t202506\tlatest\t8");
  });

  it("a pin must name a file as OPM does", async () => {
    const p = await load("opm");
    const base = { datasets: { separations: { periods: ["2025-08"] } } };
    expect(p.deep!.checkSpec!({ ...base, pin: { separations_202508: 3 } }, p)).toEqual([]);
    expect(p.deep!.checkSpec!({ ...base, pin: { separations_2025_08: 3 } }, p).join(" ")).toContain("<dataset>_<YYYYMM>");
    expect(p.deep!.checkSpec!({ ...base, pin: { employment_202508: 3 } }, p).join(" ")).toContain("a dataset of this spec");
    expect(p.deep!.checkSpec!({ ...base, pin: { separations_202513: 3 } }, p).length).toBe(1);
    expect(p.deep!.checkSpec!({ ...base, pin: { separations_202508: "latest" } }, p).join(" ")).toContain("whole number");
    const f = await failure(T.manualBundle(newSession(), { sources: [{ source: "opm", spec: { ...base, pin: { x: 1 } } }] }));
    expect(f.code).toBe("invalid_request");
  });

  /** The script lists OPM's current files, downloads the month; ingest reads the folder back: the same rows as the API
   * route (the first rows of the real separations_202608_1 file). */
  it.skipIf(!hasBash)("the download script runs against a stand-in for data.opm.gov, and ingest reads its files", async () => {
    fixtures("opm");
    const s = newSession();
    const r: any = await T.manualBundle(s, { sources: [{ source: "opm", spec: OPM_SPEC }] });
    const listing = JSON.parse(fs.readFileSync(path.join(OPM_FIX, "list_separations.json"), "utf8")).filter((f: any) => f.current);
    const pq = fs.readFileSync(path.join(OPM_FIX, "separations_202608_1_head.parquet"));
    const [url, close] = await serve((req, res) => {
      const u = req.url || "";
      if (u === "/api/v1/files/separations?current=true") res.writeHead(200).end(JSON.stringify(listing));
      else if (u === "/api/v1/files/separations/2026/08/1/download") res.writeHead(200).end(pq);
      else res.writeHead(404).end("");
    });
    try {
      const [code, out] = await run([bash, r.download_scripts.bash.replaceAll("\\", "/")], { OPM_API_BASE: `${url}/api/v1/files` });
      expect(code, out).toBe(0);
    } finally {
      close();
    }
    expect(fs.readdirSync(r.bundle).filter((f) => f.endsWith(".parquet"))).toEqual(["separations_202608_1.parquet"]);
    fixtures("opm");
    await prepare(s, "opm", OPM_SPEC);
    const g: any = await T.ingest(s, { source: "opm", spec: OPM_SPEC, files: [r.ingest.files[0]] });
    expect(g.status).toBe("ok");
    expect(g.summary.route).toBe("manual_download");
    expect(g.notes.join(" ")).not.toContain("cannot tell the dataset");      // the bundle's own JSON files are not data
    const rows = csv(s, "opm", "opm_separations");
    expect(rows.length).toBe(6);
    expect(rows[0].department_code).toBe("SZ");
    expect(rows[0].separation_category).toBe("QUIT");
    expect(rows[0].annualized_adjusted_basic_pay).toBe("72738");
    expect(rows[2].annualized_adjusted_basic_pay).toBe("REDACTED");
    expect(rows[0].source_file).toBe("separations_202608_1");
  }, 60000);
});

describe("generic and deep bundles together", () => {
  it("one call writes both, each in its own folder", async () => {
    fixtures("opm");
    const s = newSession();
    const cdc = { description: "NY 2017", requests: [{ name: "ny_causes_2017", endpoint: "query",
      params: { dataset: "leading_death", $where: "state = 'New York' AND year = '2017'", $order: "deaths DESC" } }] };
    const r: any = await T.manualBundle(s, { sources: [{ source: "cdc", spec: cdc }, { source: "opm", spec: OPM_SPEC }] });
    expect(r.bundle).toBe(path.join(s.workspace, "manual_download"));
    expect(r.items.map((i: any) => i.source)).toEqual(["cdc"]);
    expect(r.source_bundles.map((b: any) => [b.source, b.bundle])).toEqual([["opm", path.join(s.workspace, "manual_download", "opm")]]);
    expect(fs.existsSync(path.join(r.bundle, "download_data.sh"))).toBe(true);
  });
});

describe("ipums report package", () => {
  it("carries the reproduce scripts with the extract definition built in, and no key", async () => {
    fixtures("ipums");
    const s = newSession();
    await prepare(s, "ipums", IPUMS_SPEC);
    const up = fs.mkdtempSync(path.join(os.tmpdir(), "ipums-up-"));
    fs.copyFileSync(path.join(IPUMS_FIX, "synthetic_cps_00011.csv.gz"), path.join(up, "cps_00011.csv.gz"));
    fs.copyFileSync(path.join(IPUMS_FIX, "ddi_cps_00011.xml"), path.join(up, "cps_00011.xml"));
    expect(((await T.ingest(s, { source: "ipums", spec: IPUMS_SPEC, files: [up] })) as any).status).toBe("ok");
    await fakeKeys("ipums", FAKE);
    keys.remember(FAKE);
    const R = { mode: "paper", title: "Synthetic IPUMS Extract", date: "2026-10-20", sources: ["ipums"],
      sections: [{ heading: "Data", body: "A synthetic extract used to test the replication package." }] };
    const b: any = await buildReportTool(s, { report: R });
    expect(b.status).toBe("ok");
    const zip = unzipSync(fs.readFileSync(path.join(s.workspace, "replication_package.zip")));
    const names = Object.keys(zip);
    for (const f of ["REPRODUCE.md", "DOWNLOAD.md", "download_ipums.sh", "download_ipums.ps1", "extract_spec.json", "spec.json"]) {
      expect(names).toContain(`reproduce/ipums/${f}`);
    }
    expect(names).not.toContain("data/ipums/ipums_extract.csv");                  // definition_only: no microdata
    expect(names.some((n) => n.startsWith("reproduce/ipums/manual/"))).toBe(false);
    const text = (n: string) => Buffer.from(zip[n]).toString("utf8");
    expect(text("reproduce/ipums/download_ipums.sh")).toContain('"cps2023_03s"');
    expect(JSON.parse(text("reproduce/ipums/extract_spec.json"))).toEqual(buildBody(IPUMS_SPEC));
    const rep = text("reproduce/ipums/REPRODUCE.md");
    expect(rep).toContain("bash reproduce/ipums/download_ipums.sh");
    expect(rep).toContain('"files": ["reproduce/ipums"]');
    expect(text("REPLICATION.md")).toContain("bash reproduce/ipums/download_ipums.sh");
    expect(spawnSync(bash, ["-n", path.join(s.workspace, "reproduce", "ipums", "download_ipums.sh")]).status).toBe(0);
    for (const n of names) expect(keys.holdsSecret(Buffer.from(zip[n])), n).toBe(false);
    expect(fs.readFileSync(path.join(s.workspace, "report.html"), "utf8")).not.toContain(FAKE);
  }, 60000);
});
