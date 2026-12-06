"""apistrat.csv and apiclus1.csv from data/api.rda of R's survey package (survey_4.4-2.tar.gz), read with the
Python package rdata: the columns the tests use, values as stored ("." in names written "_").

    python api_fixtures.py survey/data/api.rda test/fixtures/design_se
"""
import sys

import rdata

COLS = ["stype", "dnum", "pw", "fpc", "api00", "api99", "enroll", "api.stu", "sch.wide", "awards"]
INTS = {"dnum", "api00", "api99", "enroll", "api.stu"}

data = rdata.conversion.convert(rdata.parser.parse_file(sys.argv[1]))
for name in ["apistrat", "apiclus1"]:
    df = data[name]
    with open(f"{sys.argv[2]}/{name}.csv", "w", newline="") as f:
        f.write(",".join(c.replace(".", "_") for c in COLS) + "\r\n")
        for _, r in df.iterrows():
            vals = []
            for c in COLS:
                v = r[c]
                vals.append(str(int(v)) if c in INTS else repr(float(v)) if c in ("pw", "fpc") else str(v))
            f.write(",".join(vals) + "\r\n")
    print(name, len(df))
