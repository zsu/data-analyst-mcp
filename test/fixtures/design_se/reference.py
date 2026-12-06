"""Reference values for compute's design_se: samplics (TaylorEstimator) where it covers the case, and an
independent numpy computation of the same Taylor-linearization variance (ultimate clusters) for every case; the
two must agree wherever both apply. Writes expected.json.

Run with samplics 0.6.1, numpy 2.5.5 and pandas 3.1.2 (in a virtualenv, not the repository's):
    python reference.py test/fixtures/design_se
"""
import json
import sys
import warnings

import numpy as np
import pandas as pd

warnings.filterwarnings("ignore")
from samplics.estimation import TaylorEstimator  # noqa: E402
from samplics.utils.types import PopParam, SinglePSUEst  # noqa: E402

fx = sys.argv[1]
synth = pd.read_csv(f"{fx}/synthetic.csv")
st = pd.read_csv(f"{fx}/apistrat.csv")
cl = pd.read_csv(f"{fx}/apiclus1.csv")
out = {}


# ---------------------------------------------------------------- numpy: linearization by hand
def ul_var(z, strata, psu, singleton="fail", popsize=None):
    """V = sum_h (1 - n_h/N_h) n_h/(n_h - 1) sum_i (z_hi - zbar_h)^2 over PSU totals z_hi (PSUs nested in strata)."""
    strata = np.asarray(strata if strata is not None else np.zeros(len(z)), dtype=object)
    psu = np.asarray(psu if psu is not None else np.arange(len(z)), dtype=object)
    tot = {}
    for zi, h, p in zip(z, strata, psu):
        tot[(h, p)] = tot.get((h, p), 0.0) + zi
    by_h = {}
    for (h, p), t in tot.items():
        by_h.setdefault(h, []).append(t)
    grand = sum(tot.values()) / len(tot)
    v = 0.0
    for h, ts in by_h.items():
        ts = np.array(ts)
        n = len(ts)
        f = 1.0
        if popsize is not None:
            N = popsize[h]
            f = (N - n) / N
        if n == 1:
            if singleton == "certainty":
                continue
            if singleton == "centered":
                v += f * (ts[0] - grand) ** 2
                continue
            raise ValueError(f"singleton stratum {h}")
        v += f * n / (n - 1) * ((ts - ts.mean()) ** 2).sum()
    return v


def lin(w, ys, f, grad):
    """f over totals T_k = sum w*y_k, its linearized variable z = sum_k df/dT_k w*y_k."""
    T = [float((w * y).sum()) for y in ys]
    g = grad(T)
    z = sum(gk * w * y for gk, y in zip(g, ys))
    return f(T), z


def total(w, y):
    return lin(w, [y], lambda T: T[0], lambda T: [1.0])


def ratio(w, y, x):
    return lin(w, [y, x], lambda T: T[0] / T[1], lambda T: [1 / T[1], -T[0] / T[1] ** 2])


def mean(w, y):
    return ratio(w, y, np.ones_like(y, dtype=float))


def hand(est, strata, psu, **kw):
    val, z = est
    return val, float(np.sqrt(ul_var(z, strata, psu, **kw)))


# ---------------------------------------------------------------- samplics
def sam(param, y, w, stratum=None, psu=None, x=None, domain=None, fpc=1.0, single_psu=SinglePSUEst.error):
    e = TaylorEstimator(param)
    kw = dict(y=np.asarray(y, dtype=float), samp_weight=np.asarray(w, dtype=float), fpc=fpc, remove_nan=False,
              single_psu=single_psu)
    if stratum is not None:
        kw["stratum"] = np.asarray(stratum)
    if psu is not None:
        kw["psu"] = np.asarray(psu)
    if x is not None:
        kw["x"] = np.asarray(x, dtype=float)
    if domain is not None:
        kw["domain"] = np.asarray(domain)
    e.estimate(**kw)
    return e


def scalar(v):
    if isinstance(v, dict):
        assert len(v) == 1, v
        v = list(v.values())[0]
    return float(np.asarray(v).ravel()[0]) if np.ndim(v) else float(v)


def agree(name, s_val, s_se, h_val, h_se):
    assert abs(s_val - h_val) <= 1e-9 * max(1, abs(h_val)), (name, s_val, h_val)
    assert abs(s_se - h_se) <= 1e-9 * max(1, abs(h_se)), (name, s_se, h_se)


def record(key, val, se, n, df, source):
    out[key] = {"estimate": val, "se": se, "n": n, "df": df, "source": source}


# ---------------------------------------------------------------- synthetic stratified cluster sample
S = synth
w = S["WT"].to_numpy(float)
X = S["X"].to_numpy(float)
Yraw = S["Y"].to_numpy(float)
ok = ~np.isnan(Yraw)
Y = np.where(ok, Yraw, 0.0)
Y1 = np.where(ok, Yraw, 1.0)  # what samplics reads for an unanswered row (outside the domain it reports)
FLAG = (S["FLAG"] == 1).to_numpy(float)
h_, p_ = S["STRAT"].to_numpy(), S["PSU"].to_numpy()
npsu = len(set(zip(h_, p_)))
df = npsu - len(set(h_))
pos = w > 0


def both(key, param, est, y, x=None, domain_mask=None, dom_label=None, dom_all=None, n=None):
    hv, hs = hand(est, h_, p_)
    if param is not None:
        e = sam(param, y, w, stratum=h_, psu=p_, x=x, domain=dom_all)
        if dom_all is not None:
            sv, ss = float(e.point_est[dom_label]), float(e.stderror[dom_label])
        else:
            sv, ss = scalar(e.point_est), scalar(e.stderror)
        agree(key, sv, ss, hv, hs)
        record(key, sv, ss, n, df, "samplics TaylorEstimator; numpy agrees")
    else:
        record(key, hv, hs, n, df, "numpy linearization by hand")


both("synthetic.total_x", PopParam.total, total(w, X), X, n=int(pos.sum()))
both("synthetic.mean_x", PopParam.mean, mean(w, X), X, n=int(pos.sum()))
both("synthetic.prop_flag", PopParam.mean, mean(w, FLAG), FLAG, n=int(pos.sum()))
both("synthetic.ratio_flagx_x", PopParam.ratio, ratio(w, FLAG * X, X), FLAG * X, x=X, n=int(pos.sum()))
G = S["G"].to_numpy()
for g in ["A", "B", "C"]:
    d = (G == g).astype(float)
    nd = int((pos & (G == g)).sum())
    both(f"synthetic.by_G.{g}.total_x", PopParam.total, total(w, d * X), X, dom_label=g, dom_all=G, n=nd)
    both(f"synthetic.by_G.{g}.mean_x", PopParam.mean, ratio(w, d * X, d), X, dom_label=g, dom_all=G, n=nd)
    both(f"synthetic.by_G.{g}.prop_flag", PopParam.mean, ratio(w, d * FLAG, d), FLAG, dom_label=g, dom_all=G, n=nd)
# a gap in Y: the row is outside that estimate (its design kept); samplics gets it as a domain of the answered rows
okl = np.where(ok, "1", "0")
both("synthetic.mean_y_exclude", PopParam.mean, ratio(w, Y, ok.astype(float)), Y1, dom_label="1", dom_all=okl,
     n=int((pos & ok).sum()))
both("synthetic.ratio_y_x_exclude", PopParam.ratio, ratio(w, Y, np.where(ok, X, 0.0)), Y1, x=X,
     dom_label="1", dom_all=okl, n=int((pos & ok).sum()))
for g in ["A", "B", "C"]:
    d = ((G == g) & ok).astype(float)
    lab = np.char.add(G.astype(str), okl)
    both(f"synthetic.by_G.{g}.mean_y_exclude", PopParam.mean, ratio(w, d * Y, d), Y1, dom_label=g + "1", dom_all=lab,
         n=int((pos & (G == g) & ok).sum()))
# a difference of two domain means: a function of four totals (numpy only)
a, b = (G == "A").astype(float), (G == "B").astype(float)
est = lin(w, [a * X, a, b * X, b], lambda T: T[0] / T[1] - T[2] / T[3],
          lambda T: [1 / T[1], -T[0] / T[1] ** 2, -1 / T[3], T[2] / T[3] ** 2])
both("synthetic.diff_mean_x_A_B", None, est, None, n=int(pos.sum()))

# ---------------------------------------------------------------- apistrat: stratified by stype, schools as PSUs
w = st["pw"].to_numpy(float)
h_, p_ = st["stype"].to_numpy(), None
df = len(st) - st["stype"].nunique()
api00 = st["api00"].to_numpy(float)
popsize = dict(zip(st["stype"], st["fpc"]))
fpcd = {k: 1 - (st["stype"] == k).sum() / popsize[k] for k in sorted(popsize)}
for key, param, est, y, x, fpc in [
    ("apistrat.mean_api00", PopParam.mean, mean(w, api00), api00, None, None),
    ("apistrat.mean_api00_fpc", PopParam.mean, mean(w, api00), api00, None, popsize),
    ("apistrat.total_enroll", PopParam.total, total(w, st["enroll"].to_numpy(float)), st["enroll"], None, None),
    ("apistrat.ratio_api00_api99", PopParam.ratio, ratio(w, api00, st["api99"].to_numpy(float)), api00, st["api99"], None),
    ("apistrat.prop_sch_wide_yes", PopParam.mean, mean(w, (st["sch_wide"] == "Yes").to_numpy(float)),
     (st["sch_wide"] == "Yes").astype(float), None, None),
]:
    hv, hs = hand(est, h_, p_, popsize=fpc)
    e = sam(param, y, w, stratum=h_, x=x, fpc=fpcd if fpc else 1.0)
    agree(key, scalar(e.point_est), scalar(e.stderror), hv, hs)
    record(key, scalar(e.point_est), scalar(e.stderror), int((w > 0).sum()), int(df), "samplics TaylorEstimator; numpy agrees")
for g in ["No", "Yes"]:
    d = (st["awards"] == g).to_numpy(float)
    hv, hs = hand(ratio(w, d * api00, d), h_, p_)
    e = sam(PopParam.mean, api00, w, stratum=h_, domain=st["awards"])
    agree(g, float(e.point_est[g]), float(e.stderror[g]), hv, hs)
    record(f"apistrat.by_awards.{g}.mean_api00", float(e.point_est[g]), float(e.stderror[g]), int(d.sum()), int(df),
           "samplics TaylorEstimator (domain); numpy agrees")

# ---------------------------------------------------------------- apiclus1: one-stage cluster sample of districts
w = cl["pw"].to_numpy(float)
h_, p_ = None, cl["dnum"].to_numpy()
df = cl["dnum"].nunique() - 1
api00 = cl["api00"].to_numpy(float)
N = {0: float(cl["fpc"].iloc[0])}
fpc1 = 1 - cl["dnum"].nunique() / N[0]
for key, param, est, y, x, fpc in [
    ("apiclus1.mean_api00", PopParam.mean, mean(w, api00), api00, None, None),
    ("apiclus1.mean_api00_fpc", PopParam.mean, mean(w, api00), api00, None, N),
    ("apiclus1.total_enroll_fpc", PopParam.total, total(w, cl["enroll"].to_numpy(float)), cl["enroll"], None, N),
    ("apiclus1.ratio_apistu_enroll_fpc", PopParam.ratio, ratio(w, cl["api_stu"].to_numpy(float), cl["enroll"].to_numpy(float)),
     cl["api_stu"], cl["enroll"], N),
]:
    hv, hs = hand(est, h_, p_, popsize=fpc)
    e = sam(param, y, w, psu=p_, x=x, fpc=fpc1 if fpc else 1.0)
    agree(key, scalar(e.point_est), scalar(e.stderror), hv, hs)
    record(key, scalar(e.point_est), scalar(e.stderror), len(cl), int(df), "samplics TaylorEstimator; numpy agrees")
for g in ["E", "H", "M"]:
    d = (cl["stype"] == g).to_numpy(float)
    hv, hs = hand(ratio(w, d * api00, d), h_, p_, popsize=N)
    e = sam(PopParam.mean, api00, w, psu=p_, domain=cl["stype"], fpc=fpc1)
    agree(g, float(e.point_est[g]), float(e.stderror[g]), hv, hs)
    record(f"apiclus1.by_stype.{g}.mean_api00_fpc", float(e.point_est[g]), float(e.stderror[g]), int(d.sum()), int(df),
           "samplics TaylorEstimator (domain); numpy agrees")

# ---------------------------------------------------------------- apiclus1 stratified by district, schools as PSUs:
# district 413 has one school (a singleton stratum). samplics has no "centered" and its "certainty" re-splits the
# PSU, so these are by hand; R's survey package prints SE 5.8058 (certainty) and 5.8281 (adjust) for this design.
h_, p_ = cl["dnum"].to_numpy(), None
df = len(cl) - cl["dnum"].nunique()
for opt in ["certainty", "centered"]:
    hv, hs = hand(mean(w, api00), h_, p_, singleton=opt)
    record(f"apiclus1_by_dnum.mean_api00_{opt}", hv, hs, len(cl), int(df), "numpy linearization by hand")

json.dump(out, open(f"{fx}/expected.json", "w"), indent=1, sort_keys=True)
for k, v in out.items():
    print(f"{k:45s} {v['estimate']!r:>24} {v['se']!r:>24} n={v['n']} df={v['df']}")
