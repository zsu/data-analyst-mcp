# FJC Integrated Database: federal civil cases, criminal defendants, appeals and bankruptcy cases, one record each
Depth: standard. Key: none. The Federal Judicial Center's Integrated Database (IDB): one record per civil case
(statistical year 1988 on), criminal defendant (FY 1996 on), appeal (FY 2008 on) and bankruptcy case (FY 2008 on),
from the data the courts report to the Administrative Office of the U.S. Courts (AO). Read from the files on
www.fjc.gov/research/idb: a SAS dataset per year, and for civil and appeals a cumulative tab-delimited file.

## When to use
- Counts the AO's tables do not give: civil cases by nature of suit and disposition in one district, appeals by
  agency or type, criminal defendants by offense and disposition, bankruptcy cases by debtor type; and the case
  records themselves (docket, dates, codes).
- Not here: the AO's published caseload tables (uscourts: the official counts, by circuit and district; use them
  for a published figure); case documents and dockets (not covered); civil cases before SY 1988 (the FJC's
  1970-1987 dataset is not read); crimes and arrests (fbi), victimization and prisoners (bjs).

## Endpoints
| Endpoint | Returns | Parameters |
|---|---|---|
| `datasets` | the files a dataset's page links: `DATASET`, `KIND` (codebook, cumulative, year, years), `YEAR`, `LABEL`, `DESCRIPTION`, `URL`, `FORMAT` | `dataset` (required) |
| `codebook` | variables in file order: `VARIABLE`, `TITLE`, `DESCRIPTION`, `FORMAT`, `CODEBOOK`; `<name>__values`: `VARIABLE`, `CODE`, `LABEL`, `SOURCE` | `dataset` (required), `variables`, `labels` |
| `cases` | records (`columns`) and/or counts (`count_by`, `sum`): `<name>`, `<name>__counts` | `dataset` (required), `year`, `file`, `year_basis`, `circuit`, `district`, `nos`, `offense`, `where`, `columns`, `count_by`, `sum`, `decode` |

`dataset`: `civil`, `criminal`, `appeals`, `bankruptcy`.

What a year's file holds (`file: "year"`, the default; checked 2026-12-06):
- civil: cases terminated in that statistical or fiscal year (`TAPEYEAR` = the year). cv25.sas7bdat: 407,539.
- appeals: cases terminated in the fiscal year and cases pending at its end (`TAPEYEAR` 2099), though the page
  says terminated only. ap25_0: 40,411 terminated, 33,748 pending.
- criminal: a snapshot of every defendant filed, terminated or pending in the fiscal year, with 0/1 count flags:
  `CTFILTRN` filed and `CTTRTRN` terminated (both including inter-district transfers), `CTPNWOF` pending at the
  year's end without long-term fugitives (`CTPN` with them). Sum the flags.
- bankruptcy: a snapshot of every case filed, closed or pending in the fiscal year: `SNAPFILE`, `SNAPCLOS`,
  `SNAPPEND` (0/1). Counts are cases (petitions).

`file: "cumulative"` (civil and appeals only) reads the tab-delimited file of all years: civil 333 MB (2.0 GB
unpacked, about 11 million records, several minutes), appeals 36 MB. `year` then selects fiscal years by
`year_basis`: `terminated` (`TAPEYEAR`), `filed` (civil `FDATEUSE`, appeals `DKTDATE`), or `pending` (pending when
the file was made). It adds `FISCAL_YEAR`. The criminal and bankruptcy cumulative files are Deflate64 zips of 3.5
GB and more, which this server cannot unpack: use one request per year.

## Spec examples
```json
{"description": "Criminal defendants filed, terminated and pending in FY 2025 by district (as Judicial Business Table D)",
 "requests": [{"name": "crim", "endpoint": "cases", "params": {"dataset": "criminal", "year": 2025,
   "count_by": ["CIRCUIT", "DISTRICT"], "sum": ["CTFILTRN", "CTTRTRN", "CTPNWOF"], "decode": true}}]}
```
```json
{"description": "Civil rights employment cases (NOS 442) terminated in FY 2025 in the Southern District of New York, by disposition",
 "requests": [{"name": "sdny442", "endpoint": "cases", "params": {"dataset": "civil", "year": 2025, "district": "08",
   "nos": 442, "count_by": ["DISP"], "decode": true}}]}
```
```json
{"description": "Appeals filed in the D.C. Circuit by fiscal year of filing, FY 2020-2025",
 "requests": [{"name": "dc", "endpoint": "cases", "params": {"dataset": "appeals", "file": "cumulative",
   "year_basis": "filed", "year": "2020-2025", "circuit": 0, "count_by": ["FISCAL_YEAR"]}}]}
```

## Data format and traps
- Codes, not labels: `DISTRICT` "08" is New York Southern, `NOS` 442 is civil rights employment. `decode: true`
  adds `<VARIABLE>_LABEL` from the FJC's interactive view; `codebook` lists both. Codes compare as numbers when
  both are whole numbers ("01" = 1). Bankruptcy chapters (`ORGFLCHP` 7, 11, 13, 15a ...) are not decoded: the
  interactive view numbers its chapter list differently.
- Missing values: -8 (missing) and -9 (not applicable); dates 01/01/1900 mean none. `sum` skips -8, -9 and blanks
  and says how many.
- Years: statistical years (July-June) to SY 1991; SY 1992 is 15 months (July 1991 to September 1992); federal
  fiscal years (October-September) since FY 1993. `TAPEYEAR` is the year a case was terminated in; 2099 = pending.
- Units: civil and appeals count cases, criminal counts defendants (one case can have several), bankruptcy counts
  cases. Appeals and civil counts include every record; the AO's tables leave out the Federal Circuit (not in the
  IDB appeals file).
- Matching the AO's tables (Judicial Business 2025, uscourts.gov, checked 2026-12-06 on the full files):
  - civil terminated: TAPEYEAR counts equal Table C exactly (FY 2025 407,539; FY 2024 396,635; every district
    of the 1st and 2nd circuits). Filed by `FDATEUSE`: within 0.06% (FY 2025 303,735 vs 303,563; Maine 628 vs 626).
  - appeals: terminated (TAPEYEAR) and pending (a year's file) equal Table B exactly (FY 2025 40,411 and 33,748);
    filed by `DKTDATE`: equal for the D.C. Circuit (1,098 and 1,095 in FY 2024-2025), within 0.4% in total
    (41,982 vs 41,824).
  - criminal: the sums of `CTFILTRN`, `CTTRTRN`, `CTPNWOF` in cr25_0 equal Table D: 79,129 filed, 82,135
    terminated, 109,022 pending, and every district checked.
  - bankruptcy: the sums of `SNAPFILE`, `SNAPCLOS`, `SNAPPEND` in cpbankfy25 equal Table F: 557,376 filed,
    536,590 terminated, 687,517 pending.
- The FJC replaces the files each quarter and later years' files revise earlier records: a count from an older
  download can differ. File names change too (cv25.sas7bdat, cv26.zip, ap25_0.sas7bdat): `datasets` lists them.
- Size: a year's file is 20-340 MB (bankruptcy the largest); a request downloads it whole and reads it from a
  temporary file. The SAS reader takes uncompressed and RLE-compressed files (all the IDB's, checked); RDC is
  refused.

## Access
No key. `fetch` reads www.fjc.gov: the dataset page (`/research/idb/<dataset page>`), the interactive view
(`/research/idb/interactive/24/...`) for labels, and the files under `/sites/default/files/idb/` (verified
2026-12-06). Manual: download the year's SAS file (or its zip) or the cumulative zip from the dataset page and
`ingest` it unchanged with the same request; a file over 2 GB cannot be ingested (upload the zip).
See also uscourts for the AO's published tables these files reproduce.

## Citation and terms
"Federal Judicial Center, Integrated Database, Criminal Snapshot Fiscal Year 2025 (cr25_0.sas7bdat),
fjc.gov/research/idb, retrieved <date>." Public domain (17 U.S.C. 105).
