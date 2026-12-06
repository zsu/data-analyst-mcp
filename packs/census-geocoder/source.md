# Census Geocoder and TIGERweb (addresses and coordinates to census geographies; boundaries by vintage)
Depth: standard. Key: none. Turns a one-line U.S. address into its matched address, coordinates and census
geography codes, or a point (longitude, latitude) into its geography codes. Use it to join an address or a
place to census, cdc, hud, usaspending or fema data by FIPS code. From TIGERweb (tigerweb.geo.census.gov), it
also gives a geography's name, land and water area and internal point in a chosen vintage, and its boundary as
GeoJSON.

## When to use
- "Which census tract, county or congressional district is this address in", "the FIPS codes of these places",
  "the coordinates of an address" (nrel, nws and epa take coordinates).
- "The land area of a county or tract" (for densities), "the boundary of a school district or ZCTA" (for a map),
  "the tracts in a county in the 2020 census" (`geography` or `boundary`).
- Not population or statistics: those come from census (ACS, decennial) with the codes found here.
- Not here: international addresses, PO boxes, and batches of many addresses. The batch form takes up to 10,000
  per file on the geocoder's website: point the user to it; this pack geocodes one address per request.

## Endpoints
| Endpoint | Returns | Parameters |
|---|---|---|
| `address` | one row per match: `input`, `matched_address`, `lon`, `lat`, `tiger_line_id`, `tiger_side`, `state_fips`, `state_usps`, `county_fips` (5 digits), `tract_geoid` (11), `block_geoid` (15), and `<layer>.GEOID` / `<layer>.NAME` for every layer | `address`, `benchmark`, `vintage`, `layers` |
| `address_location` | one row per match with coordinates and TIGER line, no geographies (faster) | `address`, `benchmark` |
| `coordinates` | one row: `lon`, `lat` and the same geography columns | `x` (longitude), `y` (latitude), `benchmark`, `vintage`, `layers` |
| `benchmarks` | the address-range benchmarks served | none |
| `vintages` | the geography vintages of a benchmark | `benchmark` |
| `geography` | TIGERweb: one row per feature: `geography`, `vintage`, `layer`, `GEOID`, `NAME`, `AREALAND`, `AREAWATER` (square meters), `INTPTLAT`, `INTPTLON` (internal point, as published), then the layer's codes (`STATE`, `COUNTY`, `BASENAME`, `LSADC`, `FUNCSTAT`, ...) | `vintage` (required), `geography` (required), `geoid` (one or a list), `within` (state or county FIPS), `name`, `layer` |
| `boundary` | the same rows plus `vertices` and `parts`, and `<name>.geojson` beside the table (FeatureCollection, longitude/latitude) | as `geography`, plus `max_vertices`, `max_allowable_offset` |

TIGERweb `geography` values: `state`, `county`, `county_subdivision`, `tract`, `block_group`, `block`, `place`
(incorporated places and CDPs), `congressional_district`, `state_legislative_upper`, `state_legislative_lower`,
`school_district` (unified, secondary and elementary; or `school_district_unified` ...), `zcta`, `puma`, `cbsa`
(metropolitan and micropolitan), `csa`. `vintage` is the TIGERweb service: `Current`, `ACS2012`-`ACS2026` (no
ACS2020), `Census2010`, `Census2020`, `ECON2012` (verified 2026-12-06). A service has the geographies of its
vintage: ZCTAs and PUMAs are those of the last census, and a layer missing from a service fails with the list of
its layers.

## Spec examples
```json
{"description": "Census geographies of the White House, current boundaries",
 "requests": [{"name": "white_house", "endpoint": "address",
               "params": {"address": "1600 Pennsylvania Ave NW, Washington, DC 20500"}}]}
```
```json
{"description": "Tract and county of a point in Baltimore, 2020 census boundaries",
 "requests": [{"name": "baltimore_point", "endpoint": "coordinates",
               "params": {"x": -76.6122, "y": 39.2904, "benchmark": "Public_AR_Current", "vintage": "Census2020_Current"}}]}
```
```json
{"description": "Montgomery County, MD: land and water area, and the District of Columbia's boundary, ACS 2023 vintage",
 "requests": [{"name": "montgomery", "endpoint": "geography", "params": {"vintage": "ACS2023", "geography": "county", "geoid": "24031"}},
  {"name": "dc", "endpoint": "boundary",
   "params": {"vintage": "ACS2023", "geography": "county", "geoid": "11001", "max_allowable_offset": 0.001}}]}
```
```json
{"description": "Census tracts of Baltimore city, 2020 census", "requests": [{"name": "tracts", "endpoint": "geography",
  "params": {"vintage": "Census2020", "geography": "tract", "within": "24510"}}]}
```

## Units and traps
- **Match the vintage to the data you join.** Tract and block codes change with each decennial census, and
  county codes changed in Connecticut (planning regions from 2022). Joining ACS 2023 data? Use an ACS vintage;
  2020 census counts? `Census2020_Current`. Say which vintage was used.
- **No match is not an error of the data.** An address can fail to match (a new street, a typo, a rural route):
  the request returns no rows. Add `"allow_empty": true` when that is a possible answer, and say the address did
  not match. A fuzzy address can match more than one place: check `matched_address` before using the codes.
- **Coordinates are interpolated** along the street segment's address range, not a rooftop position.
- `x` is longitude and `y` is latitude, in that order.
- **TIGERweb areas are the published ones.** `AREALAND` and `AREAWATER` are square meters, the Gazetteer's
  `ALAND` and `AWATER` for the same vintage (ACS2023 is the January 1, 2023 vintage, the 2023 Gazetteer).
  Divide by 2,589,988.110336 for square miles. Never compute an area from the GeoJSON: it is in degrees, and
  `max_allowable_offset` generalizes it.
- **Boundaries are large.** A state or a coastline county has hundreds of thousands of vertices. A boundary
  request is refused before download when more than `max_rows` features match (default 500), and stopped past
  `max_vertices` (default 250,000; at most 5,000,000). For a map, set `max_allowable_offset` (0.001 degrees is
  about 100 m). The note says when the shapes were generalized.
- `geoid` is matched exactly, `name` against NAME and BASENAME (case ignored); `within` is a state or county FIPS
  code (for tracts, block groups, blocks, county subdivisions; for a place or district, use the state).
- The `vintage` column names the service (`tigerWMS_ACS2023`); the fetch note and the citation add the layer's own
  date ("TIGERweb tigerWMS_ACS2023 (Counties, January 1, 2023 vintage)").
- Layer names carry their year (`120th Congressional Districts`, `2026 State Legislative Districts - Upper`):
  read the column names in the data dictionary.

## Access
The API answers from anywhere without a key. Without network access, use the manual bundle, or the geocoder's
web form (Find Geographies) and save the JSON. TIGERweb: the bundle gives each layer's query link (the layer id is
looked up on the service); save the answer as `.json` (attributes) or `.geojson` (boundaries) and `ingest` it.
By hand: https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb, the vintage's service, the layer, Query.

## Citation and terms
U.S. Census Bureau, Census Geocoder and TIGERweb, <dataset>, <benchmark and vintage, or TIGERweb service and
layer date>, geocoding.geo.census.gov and tigerweb.geo.census.gov, retrieved <date>. Public domain. The
API terms ask for the notice: "This product uses the Census Bureau Data API but is not endorsed or certified by
the Census Bureau."
