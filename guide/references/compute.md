# compute: steps, expressions and survey standard errors

`compute` runs declarative steps over full workspace tables (`data/<id>/<table>.csv` or `.parquet`, earlier
exhibits, `published/*.csv`) and saves `exhibits/<name>.csv` with its lineage, so the rerun gate can replay it.

## Steps
Each step is an object with one verb:
- `{filter: expr}`, `{derive: {col: expr, ...}}` (a later name may use an earlier one in the same step),
  `{select: [cols]}`, `{rename: {old: new}}`.
- `{groupby: [keys], rollup: {col: aggregate expr}}`. `groupby` also goes with `derive` or `filter`: per-group
  windows and shares.
- `{join: alias, on: [keys] | {left: right}, how: inner|left, suffix?: ["_x", "_y"]}`.
- `{pivot_wider: {names_from, values_from, id_cols?, fill?}}`, `{pivot_longer: {cols, names_to, values_to}}`.
- `{orderby: [col, "-col" for descending]}`, `{slice: n | [start, end]}`, `{dedupe: true | [cols]}`,
  `{concat: [aliases]}`.
- `{as: name}` keeps the current table under a name; `{from: name}` switches to a table.
- `packs` (optional) names the result's source packs; by default they are inferred from the inputs. A pack none
  of the inputs came from is refused (a `data/<id>/` input is `<id>`; an exhibit input carries the packs of its
  lineage; a `published/` input may name a pack this workspace fetched from).
- Combine helpers:
  - `{fiscal_year: {date, as?}}`.
  - `{to_fiscal: {date, value, how: sum|mean|last, freq: M|Q}}` adds `periods` and `complete`; incomplete years
    are flagged, never full.
  - `{state_codes: col}` adds `state_usps`, `state_fips`, `state_name`.
  - `{deflate: {value, period, index: alias, index_period?, index_value, name: "CPI-U, BLS CUUR0000SA0", base?: "2024", as?}}`.
  - `{align_check: {tables: [aliases or "this"], on: [keys], units: {alias: "billions of dollars, nominal, fiscal years"}}}`
    refuses repeated keys, missing units and no overlap. Run it before a join of two sources.

## Expressions
Column names (`col("a b")` for odd names), numbers, `"text"`, `true`/`false`/`null`, `+ - * / % **`,
`== != < <= > >=`, `&& || !` (and/or/not), `c ? a : b`. Nothing else runs: no property access, no other calls.
CSV cells that are plain numbers are numbers; `"1,234"` stays text until `number()`; an empty cell is null (a
gap). Parquet cells are typed the same way. A `True`/`False` column counts as 1/0 against a number, in `==` and
`!=` as in `sum()`: `flag == 1` matches the True rows. The functions, aggregates and windows are listed at the end.

Limits, so one recipe cannot stall the server for everyone: a text value a function makes (`concat`, `replace`,
`zfill`, `+` on text, `upper`) holds at most 100,000 characters, and one compute makes at most 200 million
characters of text in all; `zfill` widths are 0 to 100,000; `round(x, digits)` and fact formats take digits from
-20 to 20.

## Big inputs
Read only the columns needed: `{alias: {path, columns: [...]}}`. compute also reads only the columns a recipe
names when it can tell them from the steps. A file over the cell cap is refused: name its columns, or use the
Parquet file when the fetch wrote one.

## Survey standard errors (replicate weights)
`{groupby?: [keys], replicate_se: {estimates: {rate: "sum(PWGTP * (HICOV == 2)) / sum(PWGTP)"}, weight: "PWGTP",
replicates: "PWGTP1:PWGTP80" | [cols], method: sdr|fay|jk1|brr|custom, rho? (fay), scale? (custom),
also?: {n: "count()"}, confidence?: 90|95|99}}`

It recomputes each weighted estimate with every replicate weight in place of the weight, and adds `<name>_se`
and `<name>_moe` (90 percent by default, as Census publishes).
- SE = sqrt(c × Σ_r (estimate_r − estimate)²).
- c = 4/R for sdr (ACS PUMS 4/80, CPS ASEC 4/160); 1/(R(1−rho)²) for fay; (R−1)/R for jk1; 1/R for brr.
  Use the method the pack's notes name.
- An SE of a difference or ratio needs it as one estimate, e.g.
  `"sum(W*(YEAR==2024)*X)/sum(W*(YEAR==2024)) - sum(W*(YEAR==2023)*X)/sum(W*(YEAR==2023))"`.
- Write the weight into the estimate itself. Only the weight column is replaced by each replicate weight, so a
  column made from the weight in an earlier step (`derive: {WX: "W * X"}`, then `sum(WX) / sum(W)`) would keep
  the full-sample weight in every replicate and the SE would come out far too small. compute records where each
  column comes from and refuses an estimate that reads a column made from the weight or a replicate weight, or a
  column whose origin is not recorded (an exhibit made before compute recorded it: remake it with compute).
  Columns made from other columns (`derive: {poor: "POVPIP < 100"}`) are fine.

`{replicate_se: {estimate: col, replicates, method, as?}}` instead reads a table that already holds replicate
estimates (one row per estimate) and adds `<as>_se` and `<as>_moe` to each row.

## Survey standard errors (strata and PSUs)
`{groupby?: [keys], design_se: {estimates: {rate: "sum(WTFA_A * (X == 1)) / sum(WTFA_A)"}, weight: "WTFA_A",
strata: "PSTRAT", psu: "PPSU", fpc?, singleton?: fail|certainty|centered|adjust, domain?: expr,
missing?: fail|exclude, also?: {n: "count()"}, confidence?: 90|95|99}}`

Which step:
- `replicate_se` when the file has replicate weights (ACS PUMS, CPS ASEC, IPUMS `REPWTP`): use the agency's own
  replicates and method.
- `design_se` when it has a stratum, a PSU and a weight and no replicates: NHIS (`PSTRAT`, `PPSU`, `WTFA_A` for
  sample adults; IPUMS NHIS `STRATA`, `PSU`, `SAMPWEIGHT`), MEPS (`VARSTR`, `VARPSU`, `PERWT22F`; IPUMS MEPS
  `STRATANN`, `PSUANN`, `PERWEIGHT`). The pack's notes or the survey's variance documentation name the columns.

It linearizes each estimate (Taylor series) and adds `<name>_se`, `<name>_moe` (95 percent by default, as NCHS
and AHRQ publish), `<name>_n` (the unweighted rows the estimate covers: in the group and domain, no gap, weight
above 0) and one `df` column (PSUs minus strata, for a t-based interval or a reliability rule).
- An estimate is built from `sum(W * ...)` and `weighted_mean(x, W)` with `+ - * /` and numbers: a total
  `sum(W * X)`, a mean or proportion `sum(W * (X == 1)) / sum(W)`, a ratio of totals `sum(W * Y) / sum(W * X)`,
  a difference of two of them. Each sum must be the weight times values that do not read it. Other aggregates
  (median, count) have no SE here: put them in `also`.
- Variance: PSUs with replacement within strata (ultimate clusters), V = Σ_h n_h/(n_h−1) Σ_i (z_hi − z̄_h)²,
  z the linearized variable (for R = Y/X: z = w(y − R x)/X) summed to PSU totals. PSUs are numbered within their
  stratum. No `strata`: one stratum; no `psu`: every row is a PSU. `fpc` (rarely needed for these surveys) is the
  stratum's number of PSUs in the population and multiplies by 1 − n_h/N_h.
- Subgroups: use `groupby` or `domain` (or the condition in the estimate). They are estimated on the full design,
  rows outside counting as zero. Never filter rows first: a subset drops the PSUs with no member of the subgroup
  and the SE comes out wrong. design_se refuses a table whose rows are not the file's as fetched (an earlier
  filter or slice that dropped rows, dedupe, an inner join, rollup, an exhibit input); derive, select, orderby, a
  left join that keeps one row per row, and concat of different fetched files are fine (PSUs are matched by their
  stratum and PSU values, so pool years only as the survey's guidance says).
- `domain`: a row expression; a row it does not hold for (a gap included) is outside the domain.
- The strata, PSU and fpc columns must be the file's own: one made or changed in a step is refused. A weight may
  be made in a step (e.g. divided by the number of pooled years), but an estimate may not read a column made from
  the weight (`sum(WX)` after `derive: {WX: "W * X"}`).
- `singleton`: a stratum with one PSU has no measurable variance. `fail` (the default) names it; read the survey's
  documentation, then `certainty` (it adds no variance) or `centered` (its PSU total is measured against the mean
  PSU total of all strata; `adjust` is the same, under R's name).
- `missing`: a row in the group and domain with a gap in a column the estimate reads is refused (`fail`, the
  default); `exclude` leaves it out of that estimate, keeping the design, so the estimate covers the answered
  rows (say so). Recode survey codes for refused or unknown (7, 8, 9, 97 ...) before: they are not gaps.
- Rows with weight 0 contribute nothing, stay in the design, and are not counted in `<name>_n`.
- The MOE is z × SE (normal). For a small `df` the survey's own guidance may call for a t interval.

## Facts
`facts` registers every number an answer or report cites.
- A table fact (`add`) is one cell: `{name, table, where, column}`. Its value is read from the cell. An `exhibits/`
  table must be one compute saved and nobody changed since (the audits check its hash in `exhibits/lineage.json`); a
  table typed in with `write_table` is no source for a fact.
- A derived fact (`derived`) has a derivation. Written as an expression over fact names (`"d2024 / d2020 - 1"`),
  it is computed (leave value out) and the rerun recomputes it. An expression that names a fact that is not
  registered (a typo, a removed fact) is refused, never taken as prose. A prose derivation needs value.
- A fact that another fact's derivation uses cannot be removed alone: remove both in the same call.
- A standard error is read from a cell, never typed: `se_column: "rate_se"` (the same row of a table fact, e.g.
  the `_se` column replicate_se adds) or `se: {table, where, column}`. The fact records the cell (`se_source`) and
  the rerun reads it again; a typed `se` number is refused.
- `pack` (or the call's default) must be a pack the fact's source came from: the `data/<id>/` folder, the
  exhibit's lineage, the facts its derivation uses, or, for prose or a `published/` figure, a pack this workspace
  fetched from.
- Names starting with `__`, and `constructor`, `prototype`, `hasOwnProperty`, `toString`, `valueOf`, are refused.

Every path these tools read or write stays inside the workspace: a symlink that leads out of it is refused, and a
key typed into a recipe, a table row, a label or a cited page is replaced with `[REDACTED]` in the saved file (the
result says so).
