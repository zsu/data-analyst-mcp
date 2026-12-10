/**
 * The download scripts embed each request row as written: "$" sequences that String.replace would expand
 * ($', $`, $&, $$) stay text, in a JSON body and in a URL path.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { writeScripts } from "../src/core/manual.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "da-rows-"));
const count = (text: string, part: string) => text.split(part).length - 1;

describe("download script rows", () => {
  for (const seq of ["$'", "$`", "$&", "$$"]) {
    it(`keeps ${seq} in a body and in a path segment`, () => {
      const d = tmp();
      const s = writeScripts(d, [
        { filename: "a.json", method: "POST", url: "https://example.gov/api", body: { q: `x${seq}y` } },
        { filename: "b.json", method: "GET", url: `https://example.gov/files/p${seq}q/data.json` },
      ]);
      const sh = fs.readFileSync(s.bash, "ascii"), ps = fs.readFileSync(s.powershell, "ascii");
      for (const text of [sh, ps]) {
        expect(text).toContain(`{"q":"x${seq}y"}`);
        expect(text).toContain(`https://example.gov/files/p${seq}q/data.json`);
        expect(text).not.toContain("@ITEMS@");
      }
      // the data block opens once and closes once
      expect(count(sh, "DATA_ANALYST_ITEMS")).toBe(2);
      expect(count(ps, "$Items = @'")).toBe(1);
      expect(count(ps, "\r\n'@\r\n")).toBe(2);
    });
  }

  it("writes a row without those sequences exactly as before", () => {
    const d = tmp();
    const s = writeScripts(d, [
      { filename: "a.csv", method: "GET", url: "https://example.gov/data.csv?x=1&y=two", needs_key: true, key_env: "EXAMPLE_API_KEY",
        key_param: "api_key", signup_url: "https://example.gov/signup" },
      { filename: "b.json", method: "POST", url: "https://example.gov/api", body: { seriesid: ["A1", "B2"], startyear: "2020" } },
    ]);
    const sha = (f: string) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
    // sha256 of the two files as written before this change
    expect(sha(s.bash)).toBe("350cef1774c6848c0035eb309a33544bded54627886d634a043242bdf84d6c93");
    expect(sha(s.powershell)).toBe("574f0430421abdb467c643f2d61232d64b17b6eef7f5c483aa3198b04afa4aca");
  });
});
