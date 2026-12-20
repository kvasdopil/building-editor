import os
"""Ranged, authenticated, cached reads of Lantmäteriet COPC files."""
import io, os, bisect, base64
from concurrent.futures import ThreadPoolExecutor
import requests

def credential(env_path=os.environ.get("BUILDING_ENV_FILE", ".env")):
    vals = {}
    for line in open(env_path):
        line = line.strip()
        if "=" in line and not line.startswith("#"):
            k, v = line.split("=", 1)
            vals[k.strip()] = v.strip().strip('"').strip("'")
    return (vals["GEOTORGET_LOGIN"], vals["GEOTORGET_PASSWORD"])

class RangeStream(io.RawIOBase):
    def __init__(self, url, auth):
        self.url, self.auth = url, auth
        self.session = requests.Session()
        self.pos = 0
        self.starts, self.blobs = [], []   # sorted cached ranges
        self.bytes_fetched = 0
        r = self.session.head(url, auth=auth, allow_redirects=True, timeout=60)
        r.raise_for_status()
        self.size = int(r.headers["Content-Length"])

    def _get(self, begin, end):
        for attempt in range(5):
            try:
                r = requests.get(self.url, auth=self.auth, headers={"Range": f"bytes={begin}-{end-1}"}, timeout=120)
                r.raise_for_status()
                assert len(r.content) == end - begin, (len(r.content), end - begin)
                return r.content
            except Exception as e:
                err = e
        raise err

    def _store(self, begin, data):
        i = bisect.bisect_left(self.starts, begin)
        self.starts.insert(i, begin); self.blobs.insert(i, data)
        self.bytes_fetched += len(data)

    def prefetch(self, ranges, gap=64 * 1024, workers=12):
        ranges = sorted(ranges)
        merged = []
        for b, e in ranges:
            if merged and b - merged[-1][1] <= gap and e - merged[-1][0] < 32 * 1024 * 1024:
                merged[-1][1] = max(merged[-1][1], e)
            else:
                merged.append([b, e])
        with ThreadPoolExecutor(workers) as pool:
            for (b, e), data in zip(merged, pool.map(lambda r: self._get(*r), merged)):
                self._store(b, data)
        return len(merged)

    def readable(self): return True
    def seekable(self): return True
    def tell(self): return self.pos
    def seek(self, off, whence=0):
        self.pos = off if whence == 0 else self.pos + off if whence == 1 else self.size + off
        return self.pos
    def read(self, n=-1):
        if n < 0: n = self.size - self.pos
        begin, end = self.pos, min(self.size, self.pos + n)
        i = bisect.bisect_right(self.starts, begin) - 1
        if i >= 0 and self.starts[i] + len(self.blobs[i]) >= end:
            o = begin - self.starts[i]
            data = self.blobs[i][o:o + end - begin]
        else:
            # small reads (header, VLRs, hierarchy): fetch a generous block
            e2 = min(self.size, max(end, begin + 256 * 1024))
            blob = self._get(begin, e2)
            self._store(begin, blob)
            data = blob[:end - begin]
        self.pos = end
        return data
    def readinto(self, b):
        d = self.read(len(b)); b[:len(d)] = d; return len(d)
