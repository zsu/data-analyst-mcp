# IRS exempt organizations: eo_bmf, eo_extract, efile_index and efile_return

From the irs-soi playbook's "Exempt organizations (`eo_bmf`, `eo_extract`, `efile_index`, `efile_return`)" section.

- `eo_bmf`: `https://www.irs.gov/pub/irs-soi/eo_{st}.csv` (one per state, PR, XX = international; updated monthly,
  1,975,975 organizations on 2026-10-13), 28 columns. Filters: `ntee` (prefix), `subsection` (`03` = 501(c)(3)),
  `ein`, `name`, `columns`. EIN and ZIP stay text. ASSET_AMT, INCOME_AMT, REVENUE_AMT are whole dollars from the
  latest return on file (TAX_PERIOD differs by organization). Codes: https://www.irs.gov/pub/foia/ig/tege/eo-info.pdf.
- `eo_extract`: the SOI annual extract of Form 990 (`form: 990`), 990-EZ (`990ez`) or 990-PF (`990pf`) data,
  `{yy}eoextract990.zip` etc. (2018-2025; `{yy}eofinextract...` 2012-2017; no 990-PF file for 2017-2019), listed on
  soi-tax-stats-annual-extract-of-tax-exempt-organization-financial-data. The 2024 Form 990 zip is 57 MB holding a
  247 MB CSV of 246 columns; it is read as a stream keeping only `ein` or the organizations of `state` (their EINs
  from the current EO BMF, so an organization that moved or lost exemption is missed). The 990-PF CSV drops EIN
  leading zeros: they are restored. Field definitions: `{yy}eofinextractdoc.xls` (2012-2017) or `.xlsx`.
- The `.dat` files of 2012-2017 (`py12_990pf.dat`, ...): the layout workbook calls them "space-delimited, ASCII",
  and so they are: a header line of field names, then one line per return, fields separated by one space (an empty
  field leaves two spaces in a row, and is written blank). Every line of the 17 files splits into the header's
  field count (checked 2026-12-06). Each read is checked against the "Total record count" the year's layout
  workbook states for the form, and the result says whether they agree. They do, except 2014 990-EZ (234,820 lines
  against 234,829 stated) and 2017 990 (300,910 against 300,911): the files hold those counts.

## Form 990 e-file XML (`efile_index`, `efile_return`)
The IRS posts e-filed Form 990-series returns as XML on "Form 990 series downloads"
(https://www.irs.gov/charities-non-profits/form-990-series-downloads): a yearly index
`https://apps.irs.gov/pub/epostcard/990/xml/{yyyy}/index_{yyyy}.csv` (2019 on; 50-93 MB, 400,000-730,000 returns)
and zip batches of single returns (`{yyyy}_TEOS_XML_{mm}{A-D}.zip`; 2019-2020 also `download990xml_{yyyy}_{n}.zip`;
0.1-3.7 GB each, ZIP64 from 2021).
- `efile_index`: search one to four index years by `ein`, `name` (text in TAXPAYER_NAME), `tax_period` (YYYYMM or
  YYYY) and `form` (990, 990EZ, 990PF, 990T). The index year is the year the IRS posted the return, not the tax
  year. `OBJECT_ID` names the return; `XML_BATCH_ID` (2024 on) names its zip.
- `efile_return`: `object_id` (up to 20) or `ein` + `year`. The batch is found from XML_BATCH_ID, else by the
  object id's first four digits (the processing year: the 2020 index lists returns that sit in the 2019 batches),
  then the index year. Only the zip's directory and the one member are read, by HTTP byte range; the member's
  declared size is capped (DATA_ANALYST_MAX_UNZIP_MB), inflated no further than that size and checked by CRC-32.
  The XML is read without a DTD: a return declaring one is refused, and no entity is expanded or fetched.
- Fields, by element name (the names of the schemas of 2013 on; checked on returns of schemas 2018v3.0, 2018v3.1,
  2020v4.1, 2022v5.0 and 2023v4.0): Form 990 Part I, current year (`CYContributionsGrantsAmt` line 8,
  `CYProgramServiceRevenueAmt` 9, `CYInvestmentIncomeAmt` 10, `CYOtherRevenueAmt` 11, `CYTotalRevenueAmt` 12,
  `CYTotalExpensesAmt` 18, `CYRevenuesLessExpensesAmt` 19), `TotalAssetsEOYAmt`, `TotalLiabilitiesEOYAmt`,
  `NetAssetsOrFundBalancesEOYAmt`, `TotalEmployeeCnt` (line 5); 990-EZ Part I lines 1-9 (`TotalRevenueAmt`,
  `TotalExpensesAmt`, ...) and Part II (`Form990TotalAssetsGrp/EOYAmt`, `SumOfTotalLiabilitiesGrp/EOYAmt`);
  990-PF Part I column (a) (`TotalRevAndExpnssAmt`, ...) and Part II end of year. `part: officers`: 990 Part VII
  Section A, 990-EZ Part IV, 990-PF Part VIII.
- A line the return leaves out is blank, never 0 (e-file omits empty lines). Each read checks that the total
  revenue equals the sum of the revenue lines the return states, and says so.
- Checked: the American Red Cross's returns posted in 2024 (schema 2022v5.0) and 2020 (2018v3.1) give the same
  revenue, contributions, program service revenue, expenses, assets, liabilities and employees as SOI's
  `24eoextract990` and `19eoextract990` rows for those returns (test/packs/irs-soi-efile.test.ts).
- Not read: Form 990-T (listed in the index only), schedules, and returns before the 2013 schemas.
