import sys, glob, numpy as np, laspy
from pyproj import Transformer
laz_dir, out = sys.argv[1], sys.argv[2]
BBOX = (18.0842, 59.2978, 18.1119, 59.3083)
PAD = 30.0
tf = Transformer.from_crs(4326, 3006, always_xy=True)
xs, ys = tf.transform([BBOX[0], BBOX[2], BBOX[0], BBOX[2]], [BBOX[1], BBOX[1], BBOX[3], BBOX[3]])
x0, x1, y0, y1 = min(xs) - PAD, max(xs) + PAD, min(ys) - PAD, max(ys) + PAD
print("box", x0, x1, y0, y1, "size", x1 - x0, y1 - y0)
parts = []
for f in sorted(glob.glob(laz_dir + "/*.laz")):
    las = laspy.read(f)
    x, y = np.asarray(las.x), np.asarray(las.y)
    m = (x >= x0) & (x <= x1) & (y >= y0) & (y <= y1)
    print(f.split("/")[-1], len(x), "->", m.sum())
    parts.append(dict(x=x[m], y=y[m], z=np.asarray(las.z)[m].astype(np.float32),
        cls=np.asarray(las.classification)[m].astype(np.uint8),
        rn=np.asarray(las.return_number)[m].astype(np.uint8),
        nr=np.asarray(las.number_of_returns)[m].astype(np.uint8),
        inten=np.asarray(las.intensity)[m].astype(np.uint16),
        src=np.asarray(las.point_source_id)[m].astype(np.uint16),
        ang=np.asarray(las.scan_angle)[m].astype(np.float32) * 0.006,
        t=np.asarray(las.gps_time)[m]))
d = {k: np.concatenate([p[k] for p in parts]) for k in parts[0]}
n = len(d["x"])
print("points", n, "density", n / ((x1 - x0) * (y1 - y0)))
print("classes", dict(zip(*np.unique(d["cls"], return_counts=True))))
print("num returns", dict(zip(*np.unique(d["nr"], return_counts=True))))
print("z", d["z"].min(), d["z"].max(), "flightlines", np.unique(d["src"]))
import datetime
g = d["t"]; print("gps time", g.min(), g.max(), [str(datetime.datetime(1980,1,6)+datetime.timedelta(seconds=float(v)+1e9)) for v in (g.min(), g.max())])
np.savez(out, box=np.array([x0, x1, y0, y1]), **d)
