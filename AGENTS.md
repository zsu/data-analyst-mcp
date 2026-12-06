# data-analyst-mcp (maintainers)

A TypeScript/Node MCP server for U.S. government data, over stdio (local) and streamable HTTP (hosted). This repo
owns its pack data, code and recorded fixtures.

- **Layout.**
  - `packs/<id>/`: data only (policy.json, endpoints.json, source.md, docs/, assets/).
  - `src/core/`: the engine (keys, http, policy, packs, generic-rest, tabular, package).
  - `src/adapters/<id>.ts`: a standard pack's adapter. `src/deep/<id>.ts`: a deep pack. Both are registered in
    `src/adapters/index.ts`.
  - `src/tools.ts`: tool logic. `src/server.ts`: MCP registration and instructions. `src/session.ts`: the gate.
  - `guide/WORKFLOW.md`: the method, served by the `guide` tool, with `guide/references/`.
  - `test/packs/<id>/fixtures/`: recorded responses, unchanged.
- **Commands.**
  - `npm test`: offline, fixtures only.
  - `npm run typecheck`, `npm run build`.
  - `npm run smoke`: live, over stdio. `npm run smoke:http`: live, over HTTP.
  - Release: bump the version in package.json, package-lock.json, server.json and `VERSION` in src/server.ts, and
    merge to main. .github/workflows/publish.yml tags it and publishes to npm and the MCP Registry with GitHub OIDC
    (npm trusted publishing; no token is stored). A push to main without a new version publishes nothing.
- **Adding or changing a pack.**
  1. Write its adapter hooks (see the `Adapter` type in `src/core/packs.ts`), or a deep pack (`DeepPack`).
  2. Register it in `src/adapters/index.ts`.
  3. Record fixtures (`DATA_ANALYST_RECORD=<dir>` saves live responses) and add tests in `test/packs/`.
  `packs/port.json` lists the packs that need code beyond endpoints.json. A pack is `ready` once that code is
  registered. Until then `fetch` refuses it with `not_supported`, so nothing is guessed.
- **Python-compatible text, on purpose.**
  - URLs are encoded as urllib does (`pyUrlencode`), so the recorded fixture keys match.
  - API JSON is parsed with `parsePyJson`. A published `4.0` stays `"4.0"`, and big integers stay exact, so CSVs
    are exactly as published. Use `Number()` before arithmetic on such values.
  - CSVs are written with CRLF line ends and minimal quoting. Booleans are written `True`/`False`.
- **Invariants (tests enforce them).**
  - No tool output contains a key: every result goes through `redact`, and test/mcp.test.ts injects fake keys.
  - A path a model supplies goes through `src/core/guard.ts` (`checkReadable`, `checkFiles`, `workspaceFile`,
    `reportPathProblems`): never a key file, never a file holding a key. test/secrets.test.ts checks every tool path.
  - No written file keeps a key: `package.write` and `result()` scrub with `scrubFile`/`takeScrubbed`, the cache and
    the replication ZIP never take one, and remote `/files` refuses one.
  - A key goes only to its client's own site (`Client.keyAllowed`): never along a link from a response. On a
    cross-host redirect, query and header keys are dropped; a body key (BLS) follows a 307/308 wherever it points.
  - `fetch` is gated on `source_brief`, `request_schema` and `record_decisions`.
  - Every fetch and ingest writes `data/<id>/checksums.json` (sha256 of each file). A reuse checks it first: a
    changed, missing or added file means the data are fetched again, and the result says why.
  - Limits keep one hosted process serving everyone: a response body is capped (DATA_ANALYST_MAX_RESPONSE_MB), an
    archive's unpacked size too (DATA_ANALYST_MAX_UNZIP_MB, `unzipLimited`; gunzip gets `maxOutputLength`), and a
    `read_file` match runs at most 2 s over at most 64 MB. Never call fflate `unzipSync` on downloaded data directly.
  - Every success carries a `citation`, and every failure a `code` and `fix`.
  - Every number an audit passes is backed by a file: a fact's table cell, an expression over facts, a cited page
    that shows it, or an `audit_allow` entry with a reason. A prose derivation without such evidence fails, and an
    `se` must name its cell (`se_source`).
  - Each audit writes `audit/<UTC>-answer|report.json` (verdict, checks, server version, sha256 of every file it
    relied on) and checks every `data/<id>/` folder against its `checksums.json`.
  - Audit state is per call (`withTrail`): one process serves many users, so nothing module-level may hold notes.
  - Never write inside the package folder at run time.
  - Never invent data.
- **Do not mention** third-party government-data services or projects, or where this code came from, in code, docs
  or commits.

## Status
- **Checks.** Every test file passes and `npm run typecheck` is clean.
  - test/e2e.test.ts runs the whole answer workflow through MCP to AUDIT PASSED.
- **Readers and their checks** (each against figures the agency publishes; the tests repeat them on fixtures):
  - PDF text: `src/core/pdf.ts` (pdfjs-dist 6, which compiles nothing from a file). Lines in reading order, table rows
    in column order. Pages, text and time are capped; the time limit is checked between pages. The audits read cited
    PDFs (`withPdfText`) so their quotes and figures are checked.
  - usda-fna PDFs: checked on the recorded FY 2023 State Activity Report and 17th State Options Report only
    (www.fna.usda.gov refused this client on 2026-11-25 and 2026-12-06). State rows add up to the printed U.S. row
    within rounding; FY 2023 Table 8's total leaves out Alaska's state share, and fetch says so.
  - irs-soi `tax_gap`: Table 1 of Publication 5869, refused unless its columns add up as the IRS defines them.
  - irs-soi e-file XML (`efile_index`, `efile_return`): index years 2019 on, headline fields of Forms 990, 990-EZ and
    990-PF on schemas 2018v3.0-2023v4.0, read by HTTP byte range from the batch zips; no DTD or entity is expanded.
    The 2012-2017 `.dat` extracts are space-delimited; 2014 990-EZ and 2017 990 differ from their documented record
    counts by 9 and 1. Earlier SOI Bulletin table numbers (1995-2011) map to the current series (`OTHER_NUMBERING`).
  - compute `design_se`: Taylor-linearized SEs (ultimate clusters, optional fpc, singleton fail/certainty/centered),
    on a `data/` file's rows as fetched; checked against an independent implementation and the published api SEs
    (test/fixtures/design_se).
  - census-geocoder TIGERweb (`geography`, `boundary`): areas as published, checked against the 2023 Gazetteer;
    GeoJSON is written beside the table (`FetchExtra.files`) and capped by `max_vertices`.
  - bjs `report_table`: corrections report tables with their notes; summary figures match the tables. A warning
    names value columns that hold words (side-by-side panels, misprints in BJS's own files).
  - ncses: NCSES survey tables (18 surveys); HERD FY 2025 matches its InfoBrief, totals equal their parts.
  - fjc-idb: FJC Integrated Database via its own SAS7BDAT reader (uncompressed and RLE). Terminated and pending
    counts equal Judicial Business 2025 exactly; filings by filing date are within 0.1-0.4%.
  - Deep packs write their own manual bundles (`DeepPack.writeBundle`) and report reproduce scripts
    (`DeepPack.writeReproduce`); `manual_bundle` removes a bundle with a file outside the workspace or holding a key.
  - usda-outlook and actuaries look up their newest links live and keep the pinned links, with a note, when a page
    fails. www.ssa.gov answered this client on 2026-12-06, but SSA fetching stays manual-only.
- **Open:**
  - An eval run with a model (it needs a model API key).
  - Manual only (the sites refuse this server): hud-ahar, cdc-wonder, foreign-assistance, cpsc NEISS. Readers checked
    only on files written in the tests: hud-ahar (huduser.gov refuses scripts) and
    cdc-wonder (wonder.cdc.gov refuses this client). Check them on a real downloaded workbook or export.
  - usda-fna PDF years other than FY 2023 and the 17th edition: check once the site answers, or on uploaded PDFs.
  - irs-soi does not read: tax gap detail by type of tax (report Tables 2-5), Form 990-T and the 990 schedules, e-file
    schemas before 2013. The Corporation Source Book ends with 2013 at the source.
  - `design_se`: the MOE uses a normal z (df is reported); strata built in a step are refused, so NHIS cannot be pooled
    across design periods; no SEs for medians or quantiles. NEISS and NCVS designs are not checked against the
    agencies' own variance methods.
  - fjc-idb: the criminal and bankruptcy cumulative files are Deflate64 (not read; the per-year files are); ORGFLCHP
    is not decoded; the civil 1970-1987 dataset is not read; RDC-compressed SAS files are refused. ncses: tables only
    in the Table Builder are not read, and its ingest returns the main table without `__notes`.
  - TIGERweb is checked against the Gazetteer for ACS2023 counties only.
  - pdfjs parses in the server's own thread: one very slow page can hold it until the page ends.
- **Pack-specific redaction patterns** (`keys.addPattern(re, pack)`) apply only inside that pack's calls
  (`withPackScope`). In one server process every pack is loaded, so a global pattern would redact other packs' data.
