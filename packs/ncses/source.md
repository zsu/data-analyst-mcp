# NSF NCSES survey data tables: R&D spending, doctorates, graduate students, business R&D
Depth: standard. Key: none. The data tables the National Center for Science and Engineering Statistics (NCSES) of
the National Science Foundation publishes for its surveys, read from each table's Excel file on ncses.nsf.gov:
- HERD (Higher Education Research and Development Survey): university R&D expenditures by source of funds, field,
  institution;
- SED (Survey of Earned Doctorates): research doctorates by field, demographics, postgraduation plans;
- GSS (graduate students and postdoctorates in science, engineering and health);
- BERD (Business Enterprise Research and Development Survey, formerly BRDIS): business R&D by industry and size;
- National Patterns of R&D Resources (total U.S. R&D by performer and source of funds, R&D to GDP);
- Federal Funds for R&D, Federal S&E Support, FFRDC R&D, SDR, NSCG and the other NCSES surveys (surveys.json).

## When to use
- National, state or institution R&D spending; doctorates awarded; graduate enrollment and postdocs in S&E;
  business R&D; R&D as a share of GDP.
- Not here: NSF's own grants, one row per award (nsf); all federal grants and contracts by recipient
  (usaspending); patents (uspto); education statistics outside science and engineering (nces); tables NCSES shows
  only in its Table Builder (ncsesdata.nsf.gov), and survey microdata.

## Endpoints
| Endpoint | Returns | Parameters |
|---|---|---|
| `table_list` | one row per table on the survey's year page: `SURVEY`, `YEAR`, `TABLE` (id), `NUMBER`, `TITLE`, `SECTION`, `GROUP`, `XLSX` | `survey` (required), `year` |
| `table` | one row per published cell: `TABLE`, `ROW`, `LEVEL`, `PARENT`, `ROW_LABEL`, `ROW_FLAG`, `COLUMN`, `VALUE`, `FLAG`, `UNITS`; and `<name>__notes`: number, title, units, stub header, legend, footnotes, Note(s), Source(s) | `table` (required: an id, or a number with `survey`), `survey`, `year`, `rows`, `columns`, `sheet`, `header_lines` |

Surveys (`survey`): `herd`, `sed`, `gss`, `berd`, `national-patterns`, `federal-funds`, `federal-support`, `ffrdc`,
`ffrdc-postdocs`, `sdr`, `nscg`, `ecds`, `abs`, `state-rd`, `npra`, `facilities`, `federal-facilities`, `ntews`.

## Spec examples
```json
{"description": "HERD FY 2025: list of tables, then table 1 (R&D expenditures by source of funds)",
 "requests": [{"name": "herd_list", "endpoint": "table_list", "params": {"survey": "herd", "year": "2025"}},
              {"name": "herd_t1", "endpoint": "table", "params": {"table": "nsf27308-tab001"}}]}
```
```json
{"description": "HERD FY 2025 table 20 (public institutions ranked), one university, all R&D expenditures",
 "requests": [{"name": "t20", "endpoint": "table", "params": {"table": "Table 20", "survey": "herd", "year": "2025",
   "rows": ["U. Michigan, Ann Arbor"], "columns": ["All R&D expenditures"]}}]}
```

## Data format and traps
- Table ids: `nsf27308-tab001` is publication nsf27308 (HERD FY 2025), table 1. SED and GSS number tables by
  chapter (`nsf26326-tab002-001` = table 2-1); technical tables are `-taba-` (table A-1). The publication number
  changes every year: get ids from `table_list`, never guess them for another year.
- Survey year: the year on the survey's page. HERD 2025 is fiscal year 2025; National Patterns pages are named by
  a year pair (2023-2024) and their tables run to the later year, the last ones preliminary (footnotes say so).
- Units are the table's third line, in `UNITS` and `__notes` ("Dollars in millions", "Dollars in thousands",
  "Number and percent"). HERD table 1 is in millions, table 2 in thousands: never mix tables without converting.
- Rows are a hierarchy: `LEVEL` is the label's indent, `PARENT` the labels above it ("All institutions > Short form
  institutions"). A total row heads the rows under it; when summing, take one level only. `rows` matches a label or
  a label above it: `rows: ["All institutions"]` keeps that section, everything under it included. "Because of rounding, detail may not add
  to total" (the tables' own note): a sum of components can differ from the published total by a few units.
- Footnote marks are superscripts in the published cell: `1953` with mark `c` is `ROW_LABEL` 1953, `ROW_FLAG` c;
  their text is in `__notes` (kind footnote, `MARK` c). Read them: HERD table 1 says FYs 1953-2002 cover S&E fields
  only and that source detail does not sum to the total for FYs 2003-09.
- `FLAG` also carries the flags NCSES prints beside a value: `i` = imputed (HERD institution tables, BERD); the
  table's legend in `__notes` defines them. Values such as `D` (withheld), `NA`, `na`, `-` stay as published:
  they are not zeros.
- Values are the stored numbers written as plain decimals (the file stores 6.128661E7 for 61,286,610), not
  the rounded display: percents keep their published decimals.
- HERD has two questionnaires: tables "reported by all institutions" (standard and short form) and tables of the
  "standard form survey population" (institutions with $1 million or more of R&D since FY 2012). FY 2025 in table 2
  (thousands): all institutions 124,424,631 = short form 151,171 + standard form 124,273,460. Say which population
  a number covers.
- A later year's publication revises earlier years (the newest table 1 restates the series): use one publication
  for a trend.

## Access
No key. `fetch` reads ncses.nsf.gov: the survey year pages for `table_list` and
`/pubs/<pub>/assets/data-tables/tables/<id>.xlsx` (technical tables: `technical-tables/`) for `table` (verified
2026-12-06). Manual: open the survey's page, choose the year, Data Tables, Download, Excel; then `ingest` (the
uploaded table gives its rows; its notes are in the file's text box). NSF award records are in the nsf source.

## Citation and terms
"National Center for Science and Engineering Statistics, National Science Foundation, Higher Education Research
and Development Survey, FY 2025, Table 1, ncses.nsf.gov, retrieved <date>." Public domain (17 U.S.C. 105).
