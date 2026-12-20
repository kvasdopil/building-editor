import sys, json, pickle, numpy as np
from pyproj import Transformer
from scipy import ndimage as ndi
from scipy.spatial import cKDTree
from shapely.geometry import Polygon, LineString, Point
from shapely.ops import unary_union, polygonize
from shapely import contains_xy, distance, points as shp_points
from skimage.segmentation import watershed
pts_f, lab_f, osm_f, wood_f, out_f = sys.argv[1:6]
d = dict(np.load(pts_f)); L = dict(np.load(lab_f)); geom = pickle.load(open(lab_f + ".geom.pkl", "rb"))
x0, x1, y0, y1 = d["box"]; x, y, z, nr = d["x"], d["y"], d["z"], d["nr"]
lab, hag, gap = L["lab"].copy(), L["hag"], L["gap"]
GROUND, BUILDING, WATER, BRIDGE, LOW, HIGH, NOISE, STRUCT, VEG = range(9)
tf = Transformer.from_crs(4326, 3006, always_xy=True); inv = Transformer.from_crs(3006, 4326, always_xy=True)
def proj(g):
    xs, ys = tf.transform([p["lon"] for p in g], [p["lat"] for p in g]); return list(zip(xs, ys))

# ---- hard surfaces the map does not know: where single returns dominate ----
C = 1.0
cw, ch = int(np.ceil((x1 - x0) / C)), int(np.ceil((y1 - y0) / C))
hi = lab == HIGH
cell = np.clip(((y - y0) / C).astype(int), 0, ch - 1) * cw + np.clip(((x - x0) / C).astype(int), 0, cw - 1)
n_all = np.bincount(cell[hi], minlength=cw * ch).reshape(ch, cw).astype(float)
n_single = np.bincount(cell[hi & (nr == 1)], minlength=cw * ch).reshape(ch, cw).astype(float)
k = np.ones((5, 5))
share = ndi.convolve(n_single, k) / np.maximum(ndi.convolve(n_all, k), 1)
hard = (share > 0.5) & (ndi.convolve(n_single, k) >= 4)
hard = ndi.binary_opening(hard, np.ones((2, 2)))
hard = ndi.binary_dilation(hard, iterations=1)
lab[hi & hard.ravel()[cell]] = STRUCT
lab[(lab == HIGH)] = VEG
veg = lab == VEG
print("structure pts", int((lab == STRUCT).sum()), "vegetation pts", int(veg.sum()))

# ---- canopy height model, 0.5 m ----
R = 0.5
W, H = int(np.ceil((x1 - x0) / R)), int(np.ceil((y1 - y0) / R))
ci = np.clip(((x - x0) / R).astype(int), 0, W - 1); ri = np.clip(((y - y0) / R).astype(int), 0, H - 1)
chm = np.zeros(H * W, np.float32)
np.maximum.at(chm, ri[veg] * W + ci[veg], hag[veg])
chm = chm.reshape(H, W)
cnt = np.bincount(ri[veg] * W + ci[veg], minlength=H * W).reshape(H, W)
# close the pin-holes a 2.5 pts/m2 scan leaves, without growing crowns much
filled = np.where(chm > 0, chm, ndi.grey_dilation(chm, size=(3, 3)))
occupied = ndi.binary_closing(chm > 0, np.ones((3, 3))) | (chm > 0)
filled = np.where(occupied, np.maximum(filled, chm), 0)
sm = ndi.gaussian_filter(filled, 1.0)  # sigma 0.5 m
mask = occupied & (sm > 1.5)

# ---- treetops: local maxima in a window that grows with height ----
tops = np.zeros((H, W), bool)
for lo_h, hi_h, rad_m in ((2.5, 6, 1.5), (6, 10, 2.0), (10, 15, 2.5), (15, 22, 3.0), (22, 99, 3.5)):
    r = int(round(rad_m / R)); yy, xx = np.ogrid[-r:r + 1, -r:r + 1]
    fp = xx * xx + yy * yy <= r * r
    mx = ndi.maximum_filter(sm, footprint=fp)
    tops |= (sm == mx) & (filled >= lo_h) & (filled < hi_h) & mask
markers, nm = ndi.label(tops, structure=np.ones((3, 3)))
print("treetop candidates", nm)
seg = watershed(-sm, markers, mask=mask)
# a crown does not reach further from its top than its height allows
ty, tx = np.array(ndi.center_of_mass(tops, markers, np.arange(1, nm + 1))).T
top_h = ndi.maximum(filled, markers, np.arange(1, nm + 1))
gy, gx = np.nonzero(seg)
sid = seg[gy, gx]
far = np.hypot(gy - ty[sid - 1], gx - tx[sid - 1]) * R > np.clip(0.45 * top_h[sid - 1] + 1.0, 2.0, 9.0)
low = sm[gy, gx] < 0.3 * top_h[sid - 1]
seg[gy[far | low], gx[far | low]] = 0

# ---- per-tree measurements from the points themselves ----
pseg = np.where(veg, seg[ri, ci], 0)
o = np.argsort(pseg, kind="stable"); ps = pseg[o]
starts = np.searchsorted(ps, np.arange(1, nm + 2))
m_bld = geom["bld"]; water = geom["water"]
woods = []
for e in json.load(open(wood_f))["elements"]:
    t = e["tags"]
    if t.get("natural") == "wood" or t.get("landuse") == "forest":
        if e["type"] == "way":
            g = proj(e["geometry"])
            if len(g) >= 4: woods.append(Polygon(g).buffer(0))
        else:
            outs = [LineString(proj(m["geometry"])) for m in e["members"] if m.get("role") != "inner" and "geometry" in m]
            inns = [LineString(proj(m["geometry"])) for m in e["members"] if m.get("role") == "inner" and "geometry" in m]
            po = unary_union(list(polygonize(unary_union(outs))))
            if inns: po = po.difference(unary_union(list(polygonize(unary_union(inns)))))
            woods.append(po)
wood = unary_union(woods)
osm = json.load(open(osm_f))["elements"]
rail = unary_union([LineString(proj(e["geometry"])) for e in osm if e["type"] == "way" and e.get("tags", {}).get("railway") in ("light_rail", "tram")])
piers = unary_union([LineString(proj(e["geometry"])).buffer(4) for e in osm if e["type"] == "way" and e.get("tags", {}).get("man_made") == "pier"])
rows = unary_union(geom["rows"]) if geom["rows"] else None
lamps = cKDTree(L["lamps"]) if len(L["lamps"]) else None

cand = []
tree_of_point = np.zeros(len(x), np.int32)
for s in range(nm):
    idx = o[starts[s]:starts[s + 1]]
    n = len(idx)
    if n < 5: continue
    h = hag[idx]
    H99 = float(np.percentile(h, 99)) if n >= 20 else float(h.max())
    if H99 < 3.0: continue
    wgt = np.maximum(h, 0.1) ** 2
    cx, cy = float(np.average(x[idx], weights=wgt)), float(np.average(y[idx], weights=wgt))
    area = float((seg == s + 1).sum() * R * R)
    spread = float(np.percentile(h, 90) - np.percentile(h, 10))
    single = float((nr[idx] == 1).mean())
    # horizontal shape: thin lines are wires and facade edges, not crowns
    cov = np.cov(np.vstack([x[idx] - cx, y[idx] - cy])) if n > 2 else np.eye(2)
    ev = np.sort(np.linalg.eigvalsh(cov))
    elong = float(np.sqrt(ev[1] / max(ev[0], 1e-3)))
    cand.append(dict(id=s + 1, x=cx, y=cy, height=H99, n=n, area=area, spread=spread, single=single, elong=elong,
                     minor=float(np.sqrt(max(ev[0], 0)) * 2), ground=float(z[idx].max() - h[np.argmax(z[idx])])))
print("segments with >=5 pts and >=3 m:", len(cand))
cx = np.array([c["x"] for c in cand]); cy = np.array([c["y"] for c in cand])
P = shp_points(cx, cy)
d_bld = distance(P, m_bld); d_rail = distance(P, rail); in_water = contains_xy(water, cx, cy) if water is not None else np.zeros(len(cand), bool)
in_wood = contains_xy(wood, cx, cy); on_pier = contains_xy(piers, cx, cy)
d_row = distance(P, rows) if rows is not None else np.full(len(cand), 1e9)
gy_, gx_ = np.clip(((cy - y0) / 1.0).astype(int), 0, L["dtm"].shape[0] - 1), np.clip(((cx - x0) / 1.0).astype(int), 0, L["dtm"].shape[1] - 1)
gapc = ndi.distance_transform_edt(np.isnan(np.where(np.bincount((np.clip(((y[lab == GROUND] - y0)).astype(int), 0, L["dtm"].shape[0] - 1)) * L["dtm"].shape[1] + np.clip((x[lab == GROUND] - x0).astype(int), 0, L["dtm"].shape[1] - 1), minlength=L["dtm"].size).reshape(L["dtm"].shape) > 0, 1.0, np.nan)))[gy_, gx_]
d_lamp = lamps.query(np.c_[cx, cy])[0] if lamps is not None else np.full(len(cand), 1e9)
inside = (cx > x0 + 30) & (cx < x1 - 30) & (cy > y0 + 30) & (cy < y1 - 30)

for i, c in enumerate(cand):
    why = None
    if not inside[i]: why = "outside area"
    elif in_water[i] or on_pier[i]: why = "on water or a pier"
    elif gapc[i] > 6: why = "no ground nearby"
    elif c["single"] > 0.4: why = "hard surface"
    elif d_bld[i] < 2.5 and (c["n"] < 25 or c["elong"] > 2.5): why = "facade edge"
    elif c["height"] > 35 or (c["height"] > 15 and 2 * np.sqrt(c["area"] / np.pi) < 0.15 * c["height"]): why = "mast or crane"
    elif c["height"] > 4 and c["spread"] < max(0.8, 0.12 * c["height"]) and (c["n"] < 40 or c["height"] > 12): why = "suspended object"
    elif d_rail[i] < 5 and c["height"] < 9 and (c["spread"] < 1.5 or c["elong"] > 3 or c["n"] < 12): why = "tram catenary"
    elif c["elong"] > 5 and c["minor"] < 1.0: why = "linear object"
    elif d_lamp[i] < 1.5 and c["n"] < 20: why = "street lamp"
    elif c["n"] < 8 and c["height"] > 8: why = "thin pole"
    c["reject"] = why
    c["d_bld"] = float(d_bld[i]); c["in_wood"] = bool(in_wood[i]); c["on_row"] = bool(d_row[i] < 4.0)
    c["crown"] = float(2 * np.sqrt(c["area"] / np.pi))
import collections
print("rejected:", dict(collections.Counter(c["reject"] for c in cand if c["reject"])))
trees = [c for c in cand if not c["reject"]]
print("trees detected:", len(trees))

# ---- which are already mapped ----
osm_trees = L["trees"]
tx_, ty_ = np.array([t["x"] for t in trees]), np.array([t["y"] for t in trees])
kd = cKDTree(np.c_[tx_, ty_])
pairs = []
for j, (ox, oy, oid) in enumerate(osm_trees):
    for i in kd.query_ball_point([ox, oy], 5.0):
        dd = float(np.hypot(tx_[i] - ox, ty_[i] - oy))
        if dd <= max(3.0, 0.5 * trees[i]["crown"]): pairs.append((dd, i, j))
pairs.sort(); used_t, used_o = {}, {}
for dd, i, j in pairs:
    if i in used_t or j in used_o: continue
    used_t[i] = j; used_o[j] = i
for i, t in enumerate(trees):
    t["osm"] = int(osm_trees[used_t[i]][2]) if i in used_t else None
    iso = len(kd.query_ball_point([t["x"], t["y"]], max(4.0, t["crown"]))) - 1
    score = (t["n"] >= 15) + (t["n"] >= 40) + (t["spread"] >= 2.0) + (iso <= 2) + (t["d_bld"] > 4) + (t["height"] >= 5)
    t["confidence"] = "high" if score >= 5 else "medium" if score >= 3 else "low"
    t["status"] = "in OSM" if t["osm"] else "tree_row" if t["on_row"] else "woodland" if t["in_wood"] else "proposed"
    lon, lat = inv.transform(t["x"], t["y"]); t["lon"], t["lat"] = lon, lat
inbox = (osm_trees[:, 0] > x0 + 30) & (osm_trees[:, 0] < x1 - 30) & (osm_trees[:, 1] > y0 + 30) & (osm_trees[:, 1] < y1 - 30)
print("OSM trees in area:", int(inbox.sum()), "matched:", len(used_o), "unmatched:", int(inbox.sum()) - sum(1 for j in used_o if inbox[j]))
print("status:", dict(collections.Counter(t["status"] for t in trees)))
print("proposed by confidence:", dict(collections.Counter(t["confidence"] for t in trees if t["status"] == "proposed")))
hh = np.array([t["height"] for t in trees if t["status"] == "proposed"]); print("proposed height pct", np.percentile(hh, [5, 25, 50, 75, 95]))
for i, t in enumerate(trees): tree_of_point[pseg == t["id"]] = i + 1
rej_ids = np.array([c["id"] for c in cand if c["reject"]])
lab[veg & np.isin(pseg, rej_ids)] = STRUCT
unmatched = [dict(id=int(oid), x=float(ox), y=float(oy)) for j, (ox, oy, oid) in enumerate(osm_trees) if j not in used_o and inbox[j]]
pickle.dump(dict(trees=trees, cand=cand, lab=lab, tree_of_point=tree_of_point, unmatched=unmatched, osm_trees=osm_trees), open(out_f, "wb"))
