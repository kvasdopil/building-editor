# ADR 0014 - Assembled laser tiles are cached in a private Vercel Blob store

Status: Active (2026-12-08)

Records where the tiles that `/api/skog` and `/api/ign` assemble on demand are kept in production,
how long they count as fresh, and why a failed read is never cached.

Related documents:

- [National laser data is read on demand](0005-national-laser-data-read-on-demand.md): The Skog
  route whose tiles this cache keeps. Read it for why tiles are assembled rather than imported.
- [IGN LiDAR HD is read on demand](0009-ign-lidar-hd-read-on-demand.md): The French route that shares
  the same cache.
- [All upstream OSM traffic goes through a cached, rate-limited proxy](0002-cached-rate-limited-osm-proxy.md):
  The OSM cache, which still has no shared store. Read it before assuming this one covers OSM.
- [Production deployment](../spec/operations/production-deployment.md): The environment variable
  and the filesystem rule this decision answers.

## Decision

- **Three layers per point tile**, in `src/lib/point-tile-cache.ts`: an in-memory LRU per instance
  (96 tiles), then a durable store shared by all instances, then the producer. Concurrent requests
  on one instance share one store read and one producer run, and a stale tile is served when the
  producer fails. A stale tile in memory gives way to a fresher one another instance put in the store.
- **The durable store is a private Vercel Blob store** when `BLOB_READ_WRITE_TOKEN` is set,
  `.cache/<namespace>` on disk off Vercel (development and the `yarn advice` tool), and nothing on a
  Vercel deployment without the token, which logs a warning once
  (`src/lib/point-tile-store.ts`). Keys are deterministic,
  `point-tiles/v1/<namespace>/<z>/<x>/<y>.bin`, so every instance and every deployment finds the
  same tile. **The `v1` is bumped by any change to how a tile is produced or encoded**: Blob outlives
  deployments, so without it the old tiles would be served for their whole freshness. A Blob read or
  write that fails is logged and treated as a miss; it never fails a tile.
- **One route helper owns the rules below** (`servePointTile` in `src/lib/point-tile-route.ts`); a
  route supplies its namespace, diagnostic header, error class and producer, so a new survey cannot
  forget one.
- **The Blob write follows the response**: the helper hands it to Next's `after()`, so a cold tile
  is answered as soon as it is assembled. Memory is updated at once.
- **A laser tile is fresh for 30 days and may be served stale for 60** when upstream fails. Blob
  deletes a tile 60 days after its upload (`ttlDays`), so the store never keeps a tile the cache
  would refuse, and areas nobody looks at drop out. Sixty is one started TTL period, the fewest
  operations a TTL costs. A stale tile is rewritten in place.
- **A failure is cached nowhere.** Only bytes a producer returns are stored; a producer that throws
  leaves every layer unchanged. The empty tile a route then answers carries `cache-control: no-store`,
  with the reason in `x-skog` / `x-skog-error` or `x-ign-lidar` / `x-ign-lidar-error`. An empty tile
  a producer _returns_ means the survey does not cover that area, and is cached like any other.
- **The CDN keeps a tile longer than browsers.** `Vercel-CDN-Cache-Control: max-age` is the tile's
  remaining freshness (at least an hour); `Cache-Control: public, max-age` is at most a day.
- **Tile bodies are streamed**, because Vercel refuses a buffered function response over 4.5 MB.

## Why

- Production runs on ephemeral, horizontally scaled instances with no writable disk, so the disk
  layer silently did nothing there. Each instance assembled its own copy, and a restart or a new
  deployment (which starts with an empty CDN cache) paid again. A cold Skog z16 tile measured
  12.4 s and 4.5 MB of upstream reads; a CDN hit, 0.7 s. mapgen's `/api/building-lidar` reads every
  tile through these routes too, so the cache lives here rather than in a store both projects share,
  which would tie mapgen to this key format and these freshness rules.
- **Private, not public.** Access is fixed per store. A public store's deterministic URLs would make
  every tile fetchable without the app. Both licences would allow it — Skog is CC0, IGN LiDAR HD is
  Licence Ouverte 2.0 — but the Skog tiles are read with this project's Geotorget account, and a
  public mirror would also bill its data transfer to the project for whoever found the URLs.
- **30 days, not OSM's 6 hours.** Surveys are flown years apart and republished rarely; refreshing
  every few hours would only repeat multi-megabyte reads of unchanged data. A month bounds how far
  behind a republished area can be.
- **A cached failure outlives the outage.** Before this, a failed read answered `public, max-age=86400`,
  so the CDN and every browser that saw it kept an empty tile for a day after upstream recovered.

## Trade-offs

- Blob is billed: one simple operation per cache-missing read, two advanced operations per write
  (the write and its TTL), storage at about 2-4 MB a Skog tile and up to 4.5 MB an IGN tile, and data
  transfer twice for a private blob (store to function, function to browser). Hobby includes 1 GB,
  roughly 300 tiles, and 2,000 advanced operations a month, about 1,000 new tiles; past either the
  store is blocked rather than charged, and tiles fall back to being assembled.
- Instances still assemble the same cold tile in parallel until the first write lands; single-flight
  is per instance. A Blob overwrite takes up to 60 s to reach every reader.
- Vercel's CDN caches function responses up to 10 MB. An IGN tile is capped at 4,500,016 bytes and
  Skog tiles measured up to 4 MB, so both fit; a larger tile would be served from Blob on every
  request, never from the CDN.
- A CDN hit replays the headers of the response it stored, so `x-skog: upstream` and `x-skog-read`
  on a hit describe the original assembly; `x-vercel-cache: HIT` tells the two apart.
- The OSM tile cache and limiter of ADR 0002 still have no shared store.
