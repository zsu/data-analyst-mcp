"""A small stratified cluster sample: 4 strata, PSU ids repeated across strata (nested), zero weights, gaps."""
import sys
import numpy as np

rng = np.random.default_rng(20261206)
rows = []
psus = {1: 3, 2: 2, 3: 4, 4: 2}
for h, n in psus.items():
    for p in range(1, n + 1):
        for _ in range(int(rng.integers(2, 6))):
            w = round(float(rng.uniform(50, 300)), 2)
            x = round(float(rng.uniform(1, 10)), 3)
            y = round(float(2 * x + rng.normal(0, 3) + h), 3)
            g = ["A", "B", "C"][int(rng.integers(0, 3))]
            flag = int(rng.uniform() < 0.3 + 0.1 * h)
            rows.append([h, p, w, y, x, g, flag])
# zero weights (kept in the design), and gaps in y
rows[3][2] = 0
rows[17][2] = 0
rows[5][3] = None
rows[22][3] = None
with open(sys.argv[1], "w", newline="") as f:
    f.write("STRAT,PSU,WT,Y,X,G,FLAG\r\n")
    for r in rows:
        f.write(",".join("" if v is None else str(v) for v in r) + "\r\n")
print(len(rows), "rows")
