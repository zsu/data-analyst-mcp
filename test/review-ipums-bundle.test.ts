/**
 * The IPUMS manual bundle embeds the extract description and the reason as written: "$" sequences that
 * String.replace would expand ($', $`, $&, $$) stay text in download_ipums.sh, download_ipums.ps1 and INSTRUCTIONS.md.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { writeManualBundle } from "../src/deep/_ipums_bundle.js";
import { buildBody, specProblems } from "../src/deep/ipums.js";

const count = (text: string, part: string) => text.split(part).length - 1;

function bundle(description: string, reason: string) {
  const spec = { collection: "usa", description, samples: ["us2023a"], variables: ["AGE", "SEX"] };
  expect(specProblems(spec)).toEqual([]);
  const d = writeManualBundle("usa", buildBody(spec), fs.mkdtempSync(path.join(os.tmpdir(), "da-ipums-")), reason, null, false);
  const read = (f: string) => fs.readFileSync(path.join(d, f), "utf8");
  return { d, sh: read("download_ipums.sh"), ps: read("download_ipums.ps1"), md: read("INSTRUCTIONS.md") };
}

describe("IPUMS bundle templates", () => {
  for (const seq of ["$'", "$`", "$&", "$$"]) {
    it(`keeps ${seq} in the description and the reason`, () => {
      const { sh, ps, md } = bundle(`Wages ${seq} true && echo INJECTED #`, `asked ${seq} by the user`);
      const desc = `"description": "Wages ${seq} true && echo INJECTED #"`;
      expect(sh).toContain(desc);
      expect(ps).toContain(desc);
      // the spec block opens once and closes once, and the script is not repeated
      expect(count(sh, "IPUMS_EXTRACT_SPEC")).toBe(2);
      expect(count(ps, "$SpecJson = @'")).toBe(1);
      expect(count(ps, "\r\n'@\r\n")).toBe(count(fs.readFileSync(path.join(__dirname, "..", "packs", "ipums", "assets",
        "download_ipums.ps1"), "utf8").replace(/\r?\n/g, "\r\n"), "\r\n'@\r\n"));
      expect(count(sh, 'echo "  $DDI_FILE"')).toBe(1);
      expect(md).toContain(`Add the description "Wages ${seq} true && echo INJECTED #" and click`);
      expect(md).toContain(`asked ${seq} by the user`);
      for (const t of [sh, ps, md]) expect(t).not.toMatch(/@[A-Z_]+@/);
    });
  }

  it("writes an ordinary bundle exactly as before", () => {
    const { d } = bundle("Prime-age employment by nativity", "requested");
    const sha = (f: string) => crypto.createHash("sha256").update(fs.readFileSync(path.join(d, f))).digest("hex");
    // sha256 of the three files as written before this change
    expect(sha("download_ipums.sh")).toBe("411f05a27c5d09f24699611d1aa7dd64bcedab9bb237286f81bf378347a415f9");
    expect(sha("download_ipums.ps1")).toBe("91fb7d7db017c8250c9d41a51fa43da50bf4da890103a6e0a51f632c6a7a7fc2");
    expect(sha("INSTRUCTIONS.md")).toBe("c27cd6284dacd617ae31d95ab43dd838dd21228f055cc51ffe92951b5a585151");
  });
});
