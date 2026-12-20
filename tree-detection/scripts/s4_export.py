import sys, json, pickle, os, numpy as np
from scipy import ndimage as ndi
from pyproj import Transformer
pts_f, lab_f, trees_f, out = sys.argv[1:5]
d = dict(np.load(pts_f)); L = dict(np.load(lab_f)); T = pickle.load(open(trees_f, "rb"))
x0, x1, y0, y1 = d["box"]; PAD = 30
ax0, ax1, ay0, ay1 = x0 + PAD, x1 - PAD, y0 + PAD, y1 - PAD
x, y, z, lab, top = d["x"], d["y"], d["z"], T["lab"], T["tree_of_point"]
trees = T["trees"]; inv = Transformer.from_crs(3006, 4326, always_xy=True)
os.makedirs(out + "/demo", exist_ok=True)

def png_pack(raw, path, width=4096):
    """Bytes as an 8-bit greyscale PNG, one unfiltered row per 4096 bytes."""
    import zlib, struct
    rows = -(-len(raw) // width)
    raw = raw + bytes(rows * width - len(raw))
    body = b"".join(b"\x00" + raw[r * width:(r + 1) * width] for r in range(rows))
    def chunk(kind, data): return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, rows, 8, 0, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(body, 6)) + chunk(b"IEND", b""))

ZMIN = -5.0
inside = (x >= ax0) & (x <= ax1) & (y >= ay0) & (y <= ay1) & (lab != 6) & (z > ZMIN)
inten = d["inten"].astype(float); p = np.percentile(inten[::50], 98)
shade = (np.clip(inten / p, 0, 1) ** 0.6 * 255).astype(np.uint8)
STATUS = {"proposed": 1, "in OSM": 2, "woodland": 3, "tree_row": 4}
tstat = np.array([0] + [STATUS[t["status"]] for t in trees], np.uint8)
rng = np.random.default_rng(7); thue = np.r_[0, rng.integers(1, 256, len(trees))].astype(np.uint8)
def write(name, m, b, c, keep=1.0):
    idx = np.nonzero(m & inside)[0]
    if keep < 1: idx = idx[np.random.default_rng(1).random(len(idx)) < keep]
    n = len(idx)
    q = lambda v, lo, hi: np.clip((v - lo) / (hi - lo) * 65535, 0, 65535).round().astype("<u2")
    raw = (np.uint32(n).tobytes() + q(x[idx], ax0, ax1).tobytes() + q(y[idx], ay0, ay1).tobytes()
           + np.clip((z[idx] - ZMIN) * 100, 0, 65535).round().astype("<u2").tobytes()
           + shade[idx].tobytes() + b[idx].astype(np.uint8).tobytes() + c[idx].astype(np.uint8).tobytes())
    png_pack(raw, f"{out}/demo/{name}.png")
    print(name, n, "points", round(os.path.getsize(f"{out}/demo/{name}.png") / 1e6, 1), "MB")
    return n
zero = np.zeros(len(x), np.uint8)
counts = {}
counts["ground"] = write("ground", (lab == 0) | (lab == 2), (lab == 2).astype(np.uint8), zero, 0.34)
counts["building"] = write("building", lab == 1, zero, zero, 0.5)
counts["vegetation"] = write("vegetation", lab == 8, tstat[top], thue[top])
code = np.select([lab == 4, lab == 3, lab == 7], [0, 1, 2], 0)
counts["other"] = write("other", (lab == 4) | (lab == 3) | (lab == 7), code, zero)

rows = []
for t in trees:
    if not (ax0 <= t["x"] <= ax1 and ay0 <= t["y"] <= ay1): continue
    rows.append([round(t["x"] - ax0, 2), round(t["y"] - ay0, 2), round(t["ground"], 2), round(t["height"], 1), round(t["crown"], 1),
                 STATUS[t["status"]], {"high": 2, "medium": 1, "low": 0}[t["confidence"]], t["n"], round(t["lon"], 7), round(t["lat"], 7), t["osm"] or 0])
dtm = L["dtm"]
for u in T["unmatched"]:
    g = float(dtm[int(u["y"] - y0), int(u["x"] - x0)]); lon, lat = inv.transform(u["x"], u["y"])
    rows.append([round(u["x"] - ax0, 2), round(u["y"] - ay0, 2), round(g, 2), 6.0, 0, 5, 2, 0, round(lon, 7), round(lat, 7), u["id"]])
meta = dict(width=ax1 - ax0, depth=ay1 - ay0, zmin=ZMIN, counts=counts, total_points=int(inside.sum()),
            scan="2021-03-23", source="Lantmäteriet Laserdata Skog")
with open(out + "/demo/trees.json", "w") as f:
    f.write("[\n" + ",\n".join(json.dumps(r) for r in rows) + "\n]\n")
json.dump(meta, open(out + "/demo/meta.json", "w"))

def feature(t):
    return dict(type="Feature", geometry=dict(type="Point", coordinates=[round(t["lon"], 7), round(t["lat"], 7)]),
                properties=dict(natural="tree", height=round(t["height"], 1), diameter_crown=round(t["crown"], 1), confidence=t["confidence"],
                                lidar_points=t["n"], status=t["status"], **({"osm_node": t["osm"]} if t["osm"] else {})))
def dump(name, ts):
    with open(f"{out}/{name}", "w") as f:
        f.write('{"type":"FeatureCollection","features":[\n' + ",\n".join(json.dumps(feature(t)) for t in ts) + "\n]}\n")
order = {"high": 0, "medium": 1, "low": 2}
prop = sorted([t for t in trees if t["status"] == "proposed"], key=lambda t: (order[t["confidence"]], -t["height"]))
dump("proposed_trees.geojson", prop); dump("all_detected_trees.geojson", trees)
hi = [t for t in prop if t["confidence"] == "high"]
with open(out + "/proposed_trees_high_confidence.osm", "w") as f:
    f.write("<?xml version='1.0' encoding='UTF-8'?>\n<osm version='0.6' generator='lidar-tree-detection'>\n")
    for i, t in enumerate(hi):
        f.write(f"  <node id='{-i - 1}' action='modify' visible='true' lat='{t['lat']:.7f}' lon='{t['lon']:.7f}'>\n    <tag k='natural' v='tree' />\n    <tag k='height' v='{round(t['height'])}' />\n  </node>\n")
    f.write("</osm>\n")
import collections
print("rows", len(rows), collections.Counter(r[5] for r in rows), "proposed", len(prop), "high", len(hi))
print(collections.Counter((r[5], r[6]) for r in rows))
