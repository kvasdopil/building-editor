import sys, json, numpy as np
from pyproj import Transformer
from scipy import ndimage as ndi
from shapely.geometry import Polygon, LineString, Point
from shapely.ops import unary_union, polygonize
from skimage.draw import polygon as draw_polygon
from PIL import Image
pts_f, osm_f, out_f, png_dir = sys.argv[1:5]
d = dict(np.load(pts_f))
x0, x1, y0, y1 = d["box"]
x, y, z, cls = d["x"], d["y"], d["z"], d["cls"]
tf = Transformer.from_crs(4326, 3006, always_xy=True)
def proj(geom):
    xs, ys = tf.transform([p["lon"] for p in geom], [p["lat"] for p in geom])
    return list(zip(xs, ys))

# ---------------------------------------------------------------- OSM layers
osm = json.load(open(osm_f))["elements"]
def polys_of(e):
    if e["type"] == "way":
        g = proj(e["geometry"])
        if len(g) >= 4 and g[0] == g[-1]:
            p = Polygon(g)
            return [p if p.is_valid else p.buffer(0)]
        return []
    if e["type"] == "relation":
        outers = [LineString(proj(m["geometry"])) for m in e["members"] if m["type"] == "way" and m.get("role") != "inner" and "geometry" in m]
        inners = [LineString(proj(m["geometry"])) for m in e["members"] if m["type"] == "way" and m.get("role") == "inner" and "geometry" in m]
        o = unary_union(list(polygonize(unary_union(outers)))) if outers else None
        if o is None or o.is_empty: return []
        i = unary_union(list(polygonize(unary_union(inners)))) if inners else None
        return [o.difference(i) if i is not None else o]
    return []
bld, water, bridge, trees, rows, lamps = [], [], [], [], [], []
for e in osm:
    t = e.get("tags", {})
    if e["type"] == "node":
        px, py = tf.transform(e["lon"], e["lat"])
        if t.get("natural") == "tree": trees.append((px, py, e["id"]))
        elif t.get("highway") == "street_lamp": lamps.append((px, py))
    elif t.get("natural") == "tree_row": rows.append(LineString(proj(e["geometry"])))
    elif "building" in t or "building:part" in t: bld += polys_of(e)
    elif t.get("natural") == "water": water += polys_of(e)
    elif t.get("man_made") == "bridge": bridge += polys_of(e)
    elif "bridge" in t and e["type"] == "way": bridge.append(LineString(proj(e["geometry"])).buffer(6))
print("osm: buildings", len(bld), "water", len(water), "bridges", len(bridge), "trees", len(trees), "rows", len(rows))

R = 0.25  # mask raster cell
W, H = int(np.ceil((x1 - x0) / R)), int(np.ceil((y1 - y0) / R))
def raster(geoms, buffer):
    m = np.zeros((H, W), bool)
    u = unary_union([g for g in geoms if not g.is_empty])
    if buffer: u = u.buffer(buffer)
    for g in getattr(u, "geoms", [u]):
        if g.geom_type != "Polygon": continue
        ex = np.asarray(g.exterior.coords)
        rr, cc = draw_polygon((ex[:, 1] - y0) / R, (ex[:, 0] - x0) / R, (H, W))
        tmp = np.zeros((H, W), bool); tmp[rr, cc] = True
        for hole in g.interiors:
            hx = np.asarray(hole.coords)
            rr, cc = draw_polygon((hx[:, 1] - y0) / R, (hx[:, 0] - x0) / R, (H, W))
            tmp[rr, cc] = False
        m |= tmp
    return m
m_bld = raster(bld, 1.5)
m_bld0 = raster(bld, 0)
m_water = raster(water, 0) if water else np.zeros((H, W), bool)
m_bridge = raster(bridge, 1.0) if bridge else np.zeros((H, W), bool)
ci = np.clip(((x - x0) / R).astype(int), 0, W - 1); ri = np.clip(((y - y0) / R).astype(int), 0, H - 1)
in_bld, in_water, in_bridge = m_bld[ri, ci], m_water[ri, ci], m_bridge[ri, ci]

# ---------------------------------------------------------------- terrain (1 m)
G = 1.0
gw, gh = int(np.ceil((x1 - x0) / G)), int(np.ceil((y1 - y0) / G))
g = (cls == 2) | (cls == 9)
gi = np.clip(((y[g] - y0) / G).astype(int), 0, gh - 1) * gw + np.clip(((x[g] - x0) / G).astype(int), 0, gw - 1)
s = np.bincount(gi, weights=z[g], minlength=gw * gh); n = np.bincount(gi, minlength=gw * gh)
dtm = np.where(n > 0, s / np.maximum(n, 1), np.nan).reshape(gh, gw)
have = ~np.isnan(dtm)
dist, idx = ndi.distance_transform_edt(~have, return_indices=True)
filled = dtm[idx[0], idx[1]]
# soften the nearest-neighbour fill inside gaps, keep measured cells
sm = ndi.gaussian_filter(filled, 2.0)
dtm = np.where(have, filled, sm).astype(np.float32)
fx, fy = (x - x0) / G - 0.5, (y - y0) / G - 0.5
hag = (z - ndi.map_coordinates(dtm, [fy, fx], order=1, mode="nearest")).astype(np.float32)
gap = ndi.map_coordinates(dist.astype(np.float32), [fy, fx], order=0, mode="nearest")

# ---------------------------------------------------------------- labels
GROUND, BUILDING, WATER, BRIDGE, LOW, HIGH, NOISE = range(7)
lab = np.full(len(x), LOW, np.uint8)
un = cls == 1
lab[un & (hag >= 2.0)] = HIGH
lab[un & in_bld & (hag > 0.3)] = BUILDING
lab[(cls == 17) | (un & in_bridge & (hag > 1.0))] = BRIDGE
lab[cls == 2] = GROUND
lab[cls == 9] = WATER
lab[(cls == 7) | (cls == 18) | (hag > 60) | (hag < -3)] = NOISE
names = ["ground", "building", "water", "bridge", "low", "high", "noise"]
print({names[k]: int(v) for k, v in zip(*np.unique(lab, return_counts=True))})
hv = lab == HIGH
print("high: single-return share", (d["nr"][hv] == 1).mean(), "hag pct", np.percentile(hag[hv], [5, 25, 50, 75, 95, 99.9]))
print("dtm range", np.nanmin(dtm), np.nanmax(dtm), "cells w/o ground", (~have).mean())

np.savez(out_f, lab=lab, hag=hag, gap=gap.astype(np.float32), dtm=dtm, in_water=in_water,
         trees=np.array(trees, float).reshape(-1, 3), lamps=np.array(lamps, float).reshape(-1, 2))
import pickle
pickle.dump(dict(rows=rows, water=unary_union(water) if water else None, bld=unary_union(bld)), open(out_f + ".geom.pkl", "wb"))

# ---------------------------------------------------------------- picture
P = 1.0
pw, ph = int((x1 - x0) / P) + 1, int((y1 - y0) / P) + 1
img = np.zeros((ph, pw, 3), np.uint8) + 20
col = {GROUND: (120, 105, 90), BUILDING: (200, 70, 60), WATER: (60, 110, 200), BRIDGE: (230, 200, 60), LOW: (150, 150, 150), HIGH: (60, 220, 90), NOISE: (255, 0, 255)}
order = np.argsort(hag)
px, py = ((x - x0) / P).astype(int)[order], (ph - 1 - ((y - y0) / P).astype(int))[order]
lo = lab[order]
for k, c in col.items():
    m = lo == k
    img[py[m], px[m]] = c
Image.fromarray(img).save(png_dir + "/classes.png")
