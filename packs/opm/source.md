# OPM Federal Workforce Data (FWD / EHRI)
Depth: deep. Key: none. Record-level files of the federal civilian workforce from OPM's EHRI system:
monthly employment (status) snapshots, accessions (hires) and separations, with redaction-aware pay.

## When to use
- How many federal employees (by department, agency, occupation, grade, state, age, service); hires,
  separations, quits, retirements, RIFs, deferred resignations; hiring and separation rates; GS pay and
  salaries; composition (STEM, IT, veterans, supervisors, probationary tenure); changes since a date.
- Feasibility first: the public files have **no** sex, race, ethnicity, disability, names, performance
  ratings, awards, telework, total compensation, retirement eligibility dates, person identifiers
  (no tracking across months), USPS or intelligence-agency staff, uniformed military. Say so at once and
  offer the closest answerable version (e.g. age bracket and length of service as a retirement proxy).
- Not here: public vs. private pay from survey data (ipums CPS/ACS), federal spending (usaspending,
  treasury), government employment totals including USPS and state/local (bls CES).
- Records of the whole covered workforce, not a sample: no weights, no sampling error, no "statistically
  significant"; uncertainty is coverage, redaction, late reporting and revisions.

## Endpoints and datasets
| Dataset | Content | Rows per file | Size | Periods |
|---|---|---|---|---|
| `employment` | everyone on board on the last day of the month (`snapshot_yyyymm`) | ~2.0-2.3 million | 26-75 MB | quarterly 2005 to March 2011, monthly from June 2011; latest about two months back |
| `accessions` | actions that brought people in, **processed** in the month | 10k-60k | <1 MB | monthly from 2005-01 |
| `separations` | actions that took people out, processed in the month | 10k-120k | 0.1-4 MB | monthly from 2005-01 |

API (`https://data.opm.gov/api/v1/files`, no key): `GET /{dataset}` lists files
`{filename, publishDate, version, current, month, year}`; `GET /{dataset}/{year}/{MM}/{version}/download`
returns one Parquet file (the API serves Parquet only). OPM reissues files (versions 1-5 seen; one has
`current: true`); a first release (`_1`) of the latest month is usually revised later. Current versions have
64 (employment), 68 (accessions) and 69 (separations) columns, all strings. Endpoint details, file
sizes and other OPM tools (Table Builder, dashboards, Data Quality page): `docs/opm_api.md`. Field codes,
the 72-field dictionary and column sets per question: `docs/fields.md` (read sections 1-2 once per
analysis) and `data_dictionary.csv` (copied into every `data/opm/` folder). Precedents, benchmarks and
conventions: `docs/report_patterns.md`.

Tools: `request_schema` (`names: ["employment"]` etc. gives the spec format, columns and the periods available;
a search finds columns in the data dictionary), `fetch` (downloads or reuses the files, filters and packages
them; the spec's `pin`, e.g. `{"employment_202509": 4}`, re-fetches the exact versions recorded in an earlier
`data/opm/manifest.json`), and `ingest` for files the user downloads.

## Spec examples
```json
{"description": "Separations by type, VA and DHS, FY2025",
 "datasets": {"separations": {"from": "2024-10", "to": "2025-09"},
              "employment":  {"from": "2024-09", "to": "2025-09"}},
 "columns": ["department_code", "department", "agency_code", "agency", "separation_category_code",
             "separation_category", "drp_indicator", "nsftp_indicator"],
 "filters": {"department_code": ["VA", "HS"]}}
```
```json
{"description": "Headcount and basic pay, latest snapshot and year-end comparisons",
 "datasets": {"employment": {"periods": ["2024-09", "2025-09", "latest"]}},
 "columns": ["department_code", "department", "agency_code", "agency", "nsftp_indicator", "work_schedule_code",
             "pay_basis_code", "pay_plan_code", "grade", "annualized_adjusted_basic_pay"]}
```
```json
{"description": "September headcount by department, 2015-2025",
 "datasets": {"employment": {"from": "2015-09", "to": "2025-09", "months": [9]}},
 "columns": ["department_code", "department"], "aggregate": {"by": ["department_code", "department"]}}
```
Each dataset takes `from`/`to` (`"latest"` allowed) with optional `months`, or `periods` (single months).
Filter values are strings exactly as in the data (`"08"`, `"0343"`). Request only the columns needed
(always the `*_code` columns for groups); ten September snapshots with all 64 columns are ~20 million rows.
`aggregate` collapses each file to counts, pay sums and redaction counts (no medians then); it keeps only the
`aggregate.by` columns (a column listed elsewhere is refused), and pay_sum / pay_n cover full-time, per-annum
records with reported pay (the pay universe below). Flows need
every month of the period plus the employment snapshots of those months for the denominator; counting by
effective month also needs the next two or three files (late reports).

## Data format and traps
`fetch` writes `data/opm/`: `opm_<dataset>.parquet`, `opm_<dataset>.csv` up to 1,000,000 rows (above that only
the Parquet file; `compute` reads it too: name only the columns you need, `{"path": "data/opm/opm_employment.parquet",
"columns": [...]}`, or narrow the request or use `aggregate`), `manifest.json` (every
source file, version, publish date, SHA-256, rows, missing columns), `request.json`, `data_dictionary.csv`,
`README.md`, `spec_used.json`. Read the result's `notes`: a filter column absent from an older file
means those rows were NOT filtered; missing requested columns are filled with nulls.
- **Redacted pay and location (the big one)**: `annualized_adjusted_basic_pay`, all `duty_station_*`,
  CBSA/CSA, locality pay area, bargaining unit and personnel office are `REDACTED` for every DoD employee,
  for security agencies (FBI, DEA, ATF, Secret Service, CBP, ICE, BOP, ...) and sensitive occupations:
  about 45 to 48 percent of employment records. Never call an average over unredacted records "the
  federal average". Count redacted records by the groups reported (`aggregate` gives `pay_redacted` per
  group), save that coverage table as `exhibits/coverage.csv` (the report audit requires it), quote coverage beside every pay or location figure, and
  discuss redaction in the methods. Headcounts by department, occupation, grade, age and education are complete.
- **Counting actions**: files hold actions processed in the month; 5-10 percent are effective earlier.
  Effective month (`personnel_action_effective_date_yyyymm`, recent months incomplete) or processing month
  (`file_yyyymm`): state which, show the other as a sensitivity.
- **End-of-month separations** (September 30 retirements, the 2025 Deferred Resignation Program) leave
  the headcount only in the next month's snapshot: show the change to the next snapshot too.
- **Table facts**: group by codes, but register each table cell with `facts` using `where` on the row's label as
  printed (the department name), so the answer gate can tie the cell to its row.
- **Codes, not names**: names change (OPM's dashboards say Department of War; the files label code DOD "DEPARTMENT OF DEFENSE" through 2026-08); group by `*_code`,
  display the latest label of each code. Codes are strings with leading zeros: never cast to integers.
- **Versions**: use current versions; earlier reports may differ because files were reissued; pin to
  reproduce (`pin`). Employment is quarterly before 2011: flag fiscal years with fewer snapshots.
- **Sentinels** `NO DATA REPORTED`, `INVALID`, `UNSPECIFIED`, `*` stay in the data as text: treat them as
  missing and report the missing counts for the fields used. A missing `department_code` with a valid
  `agency_code` (HUD, Dec 2024-Mar 2025: 410-435 employees a month) belongs to the agency's department: fill
  it from the agency and say so; keep `agency_code` in `aggregate.by` so it can be. Agencies that miss a submission show a dip and
  rebound: check the FWD Data Quality page before reporting a one-month change of more than ~5 percent.
- **Pay universe**: full-time (`work_schedule_code` F), per annum (`pay_basis_code` PA), pay > 0;
  basic pay plus locality, not total compensation; screen pay for implausible values; prefer medians.
- **Denominators**: rates divide by the average headcount over the same period, universe and filters;
  small groups (fewer than 30 records) are footnoted or suppressed.
- Coverage exclusions mean totals are below figures that include USPS (~600,000) or the intelligence
  community: say "employees covered by OPM's data".
- Shares: OPM's dashboards divide by all employees, "Data not available" included. Match the dashboard by
  keeping missing categories in the denominator; report the share without them as a sensitivity when the missing count moves (one agency's missing education can jump between snapshots).

Analysis: build tables with `compute` on the CSVs in `data/opm/` (this server has no OPM-specific helpers yet).

## Access
- No key, no account: `fetch` just works when data.opm.gov answers. OPM releases a month's files about five
  weeks after it ends. Raw files are cached in `$OPM_CACHE_DIR` or `<cache root>/opm-fwd` (the shared
  cache root, `~/.cache/data-analyst`; a temp folder in sandboxes) for 30 days, keyed by file name and
  version. `fetch` reuses `data/opm/` when it already holds the same request (`force: true` downloads again,
  for example after OPM publishes revised versions).
- Before a manual task, check whether a simple total is on OPM's own pages (Workforce Insights
  dashboards, Table Builder at https://data.opm.gov/explore-data/data/table-builder; JavaScript apps: use
  browser tools). Quote the page, month and definition, and say it was read, not computed.
- Manual route (sandbox, hosted chat without the host allowed, `agency_unavailable`): `manual_bundle` writes
  `manual_download/opm/` (`INSTRUCTIONS.md`, `download_opm.sh` / `.ps1`, `spec.json`, no key). The scripts list
  OPM's current files on the user's computer and download every month the spec asks for (any month OPM
  publishes, pinned versions as pinned), saved as `<dataset>_<YYYYMM>_<version>.parquet`. Direct links are added
  for each month when the listing can be read here, else for the pinned versions only. Other options: on https://data.opm.gov/get-data/data-downloads the user clicks
  Download > .TXT (or .JSON) per month and keeps the names or renames them like `separations_202608_1.txt`;
  a `data/opm/` folder built by `fetch` elsewhere can be uploaded as a ZIP; Table Builder exports serve
  simple counts (quote them as read, not computed). Then `ingest` with the uploaded files or their folder
  (API Parquet, website TXT/JSON, also .gz or .zip; on a hosted server, `files: ["uploads"]`). A month
  inferred from content must be confirmed with the user; files outside the spec's periods are skipped;
  website files carry no version (`_web`). Say in the methods that the files were downloaded by hand.

## Citation and terms
"U.S. Office of Personnel Management, Federal Workforce Data (FWD), Enterprise Human Resources
Integration (EHRI) <datasets> files, accessed <date> through the FWD API
(https://data.opm.gov/get-data/api-access)." Give file versions from `manifest.json` in the methods.
Source line: "Analyst calculations using data from the Office of Personnel Management's Federal
Workforce Data (EHRI ... files, <months>)." Redistribution: **allowed** (public data under OPM's Public
Data Release Policy); the filtered files may ship in a replication package (files over 50 MB stay out
and are re-downloadable). OPM withholds pay and location for privacy and security (`REDACTED`): disclose
coverage, and never try to infer withheld values.
