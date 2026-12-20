import sys, os, requests
sys.path.insert(0, sys.argv[1])
from copcio import credential
out = sys.argv[2]
auth = credential()
for name in ["y21c031-65775_6750_25", "y21c031-65750_6750_25"]:
    url = f"https://dl1.lantmateriet.se/hojd/data/pointcloud/sls/21c031/{name}.copc.laz"
    dst = os.path.join(out, name + ".copc.laz")
    if os.path.exists(dst): continue
    with requests.get(url, auth=auth, stream=True, timeout=300) as r:
        r.raise_for_status()
        with open(dst + ".part", "wb") as f:
            for chunk in r.iter_content(1 << 20): f.write(chunk)
    os.rename(dst + ".part", dst)
    print(name, os.path.getsize(dst) / 1e6, "MB")
