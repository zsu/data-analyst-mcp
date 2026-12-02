# USDA RMA federal crop insurance: Summary of Business (liability, premium, subsidy, indemnity), cause of loss and reinsurance results
Depth: standard. Key: none. The Risk Management Agency's public data files (pubfs-rma.fpac.usda.gov), which
run the Federal Crop Insurance Corporation's program:
- the Summary of Business by commodity year, state, county, crop, insurance plan, coverage category, delivery
  type and coverage level: policies, units, insured quantity, liability, total premium, premium subsidy,
  indemnity and loss ratio (1989 on);
- indemnities by cause of loss (drought, hail, excess moisture, price decline ...) and month of loss, by
  commodity year, state, county, crop, plan and coverage category (1989 on);
- the Standard Reinsurance Agreement results by reinsurance year and fund, national or by state: gross and
  retained liability, premium and indemnity, and the insurance companies' net underwriting gain or loss
  (2014 on).

## When to use
- Crop insurance cost inputs: premium subsidies (the federal share of premium) by state, crop, plan or coverage
  level; indemnities and loss ratios over time; liability and insured acres; the effect of a change in subsidy
  rates by coverage level; companies' underwriting gains, a program cost beside subsidies.
- Indemnity cost drivers: how much of a year's indemnities came from drought, heat, excess moisture, hail or a
  price decline, in which months and states; the indemnity cost of a drought year by crop and state, as an input
  to a loss or outlay projection (`cause_of_loss`).
- Not here: crop insurance outlays by fiscal year as the budget records them (treasury MTS, omb; USDA's
  budget account is the Federal Crop Insurance Corporation Fund); crop production, prices and acreage on all
  farms (usda-nass, usda-outlook); farm commodity program payments.

## Endpoints
| Endpoint | Rows | Filters |
|---|---|---|
| `coverage` (`year`, a commodity year; 3 to 30 MB a year, 150,000 rows recently) | one per year, state, county, crop, plan, coverage category, delivery type and coverage level | `state` (abbreviation or FIPS), `county` (FIPS), `commodity` (name or code), `plan` (abbreviation or code), `coverage_category`, `delivery_type` |
| `cause_of_loss` (`year`, a commodity year; 1 to 6 MB zipped, 150,000 rows recently) | one per year, state, county, crop, plan, coverage category, stage, cause of loss and month of loss | `state`, `county`, `commodity`, `plan`, `coverage_category`, `cause` (description or 2-digit code), `month_of_loss` (`07` or `JUL`) |
| `reinsurance` (`year`, a reinsurance year; `level` National or State) | one per fund (and state), plus the published Total row | `state` |

Columns of `coverage`, as the layout document names them: Commodity Year, Location State Code, Location State
Abbreviation, Location County Code, Location County Name, Commodity Code, Commodity Name, Insurance Plan Code,
Insurance Plan Name Abbreviation, Coverage Category, Delivery Type, Coverage Level, Policies Sold Count,
Policies Earning Premium Count, Policies Indemnified Count, Units Earning Premium Count, Units Indemnified Count,
Quantity Type, Net Reported Quantity, Endorsed/Companion Acres, Liability Amount, Total Premium Amount, Subsidy
Amount, State/Private Subsidy, Additional Subsidy, EFA Premium Discount, Indemnity Amount, Loss Ratio.

Columns of `cause_of_loss` (layout COL_Summary_of_Business_with_Month_All_Years.pdf): Commodity Year, State
Code, State Abbreviation, County Code, County Name, Commodity Code, Commodity Name, Insurance Plan Code,
Insurance Plan Name Abbreviation, Coverage Category, Stage Code, Cause of Loss Code, Cause of Loss Description,
Month of Loss, Month of Loss Name, Year of Loss, Policies Earning Premium, Policies Indemnified, Net Planted
Quantity, Net Endorsed Acres, Liability, Total Premium, Producer Paid Premium, Subsidy, State/Private Subsidy,
Additional Subsidy, EFA Premium Discount, Net Determined Quantity, Indemnity Amount, Loss Ratio.

## Spec examples
```json
{"description": "Iowa corn crop insurance by plan and coverage level, crop year 2024",
 "requests": [{"name": "ia_corn_2024", "endpoint": "coverage", "params": {"year": "2024", "state": "IA", "commodity": "Corn"}}]}
```
```json
{"description": "Kansas wheat crop insurance indemnities by cause and month of loss, crop year 2023",
 "requests": [{"name": "ks_wheat_col_2023", "endpoint": "cause_of_loss", "params": {"year": "2023", "state": "KS", "commodity": "Wheat"}}]}
```
```json
{"description": "Standard Reinsurance Agreement results by fund, national, reinsurance year 2024",
 "requests": [{"name": "sra_2024", "endpoint": "reinsurance", "params": {"year": "2024", "level": "National"}}]}
```

## Data format and traps
- Dollars, as published (whole dollars in `coverage`; reinsurance sheets carry decimals). Loss Ratio is
  indemnity / total premium, as a decimal (`.33`); recompute it from summed dollars, never average it.
- Total Premium Amount is the full premium. The federal premium subsidy is Subsidy Amount. The farmer-paid
  premium is total premium less Subsidy Amount, State/Private Subsidy, Additional Subsidy (the 2021-2022
  Pandemic Cover Crop Program) and EFA Premium Discount. The subsidy rate (subsidy / premium) is set by law for
  each coverage level and unit structure; read it from the data, never assume it.
- The Summary of Business holds premium, subsidy and indemnity only. The program's full cost also includes
  delivery expense (A&O) reimbursements to companies and their underwriting gains under the reinsurance
  agreement (`reinsurance`: Net Gain/Loss, positive is a company gain), which are not in `coverage`.
- Years: commodity (crop) year in `coverage`; reinsurance year (July to June) in `reinsurance`. Neither is the
  federal fiscal year. Open years (the current and next crop years) are updated every week and late years still
  change as claims settle; give the file date (the zip's member date) with the numbers.
- Quantity Type is the unit of Net Reported Quantity (Acres, Colonies, Trees, Vines, NotReported...): never add
  quantities across types. Insured acres are counted once per plan line, so acres across crops add, but the
  Endorsed/Companion Acres of an SCO, STAX or ECO endorsement are on top of the underlying policy's acres.
- Indemnities can be negative (adjustments: 25 rows in the 2024 file of 2026-11-11). Sum them with the rest.
- Policy and unit counts are not available for CLIP and some area plans (zeros), so counts do not add across
  plans to a farm count.
- County 999 (All Other Counties) and commodity 9999 (All Other Crops) are published groupings; keep them in
  totals.
- `reinsurance` has a Total row (sum of the funds; State: all states): drop it before summing. Retained figures
  include the 6.5 percent net book quota share (the sheet's footnote). Fund A is assigned (mostly ceded to
  FCIC), fund C commercial.
- `cause_of_loss` indemnities add up to the `coverage` indemnities for the year (checked on 2023: both
  $17,795,024,846 in the files of 2026-11-30). Its Liability, premium and subsidy columns are only those of the
  indemnified units, split across their causes and months (hence fractions of a dollar): never sum them as
  program totals or divide indemnity by them for a program loss ratio; take liability and premium from
  `coverage`. Its money and quantity columns are published with 10 decimals (`166534.0000000000`); round once.
- Cause descriptions are RMA's (Drought, Heat, Excess Moisture/Precipitation/Rain, Hail, Freeze, Decline in
  Price ...). One cause is not a peril: "ARPI/SCO/ECO/STAX/MP/HIP-WI/PACE Crops Only" groups area and
  endorsement plans that pay on an area or revenue index (about $3.2 billion of 2023's indemnities); say so when
  splitting a year by peril. Decline in Price is a revenue-guarantee loss from the harvest price, not a crop loss.
- Month and Year of Loss are when the loss occurred (Year of Loss can differ from the commodity year for winter
  crops); Stage Code is the stage of the loss (H harvested, UH unharvested, R replanted, FL final loss payment;
  the codes vary by crop and year: Stage_Code_Listing.pdf beside the files).
- Other files on the server: by type, practice and unit structure (sobtpu, 1999 on), livestock (LRP, LGM, DRP).
  Not read here.

## Access
No key. `fetch` reads pubfs-rma.fpac.usda.gov/pub/Web_Data_Files (verified 2026-11-11: sobcov zips up to
3 MB compressed, 28 MB of text; colsom zips (verified 2026-12-02) up to 6 MB, 45 MB of text; reinsurance .xls
30 to 50 KB) and filters the rows here. Manual: the same
folders in a browser, then `ingest` the zip or workbook. The layout documents sit beside the files
(SOB_State_County_Crop_with_Coverage_Level_1989_Forward.pdf; cause_of_loss/COL_Summary_of_Business_with_Month_All_Years.pdf).

## Citation and terms
"U.S. Department of Agriculture, Risk Management Agency, Summary of Business (State/County/Crop with Coverage
Level), sobcov_<year>.zip, pubfs-rma.fpac.usda.gov, retrieved <date>." For cause of loss: "..., Cause of Loss
Summary of Business with Month, colsom_<year>.zip ...". For reinsurance: "..., Standard
Reinsurance Agreement Report, <year> <National|State> ...". Public domain (17 U.S.C. 105).
