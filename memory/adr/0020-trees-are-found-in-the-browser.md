# ADR 0020 - Trees are found in the browser, tile by tile

Status: Draft (2026-12-19)

Records where the trees mode gets its two kinds of tree from, and why neither added a new upstream
read or a server job.

Related documents:

- [Trees mode spec](../spec/domain/trees.md): What the mode shows and the detection rules. Read it
  before changing either.
- [ADR 0002 - Cached, rate-limited OSM proxy](0002-cached-rate-limited-osm-proxy.md): The one path
  to OSM that mapped trees now share with buildings.
- [ADR 0005 - National laser data read on demand](0005-national-laser-data-read-on-demand.md): The
  Skog tiles the search reads.

## Context

Tree detection was first done offline in Python over two whole Laserdata Skog files for Hammarby
Sjöstad, with OSM context from Overpass. It proposed 6,020 trees there. The editor needed the same
thing as a mode of the map, anywhere the national scan reaches, without a precomputed file per area.

## Decision

- The detector is ported to TypeScript as a pure function of one laser tile plus the footprints,
  woods and mapped trees around it (`src/lib/trees/detect.ts`), and runs in the browser, one z16
  tile at a time, in a web worker that also reads and decodes the tile
  (`src/lib/trees/detect.worker.ts`, reached through `detector.ts`; the work itself is
  `search-tile.ts`). Where a worker cannot start, fails or garbles a message it is given up and the
  same search runs on the main thread.
- It reads the Skog point tile the 3D view already uses. Only that survey is searched.
- Mapped trees and woods are extracted from the `/map.json` response the building tile is built
  from and stored in that tile (schema v4), not fetched through a route of their own. Every writer
  of that cache, the route and `yarn advice` alike, builds the body with `osmToTile`.
- The map side is one class, `TreeMode` (`src/lib/trees/tree-mode.ts`), that owns its source, layer,
  icons, search queue and accepted trees. `MapView` only creates it, feeds it the loader's data and
  forwards clicks while the mode is on.
- Accepted trees live in `localStorage`, apart from the building edit stores.

## Why

- A tile takes 110–180 ms to search, so the browser can afford it and the server need not run or
  cache anything new. The inputs the search needs are already in the browser.
- A second OSM route for trees would repeat the same bbox read for every tile, doubling the traffic
  ADR 0002 exists to keep down.
- The search leans on what Skog does and does not label: ground is classified, roofs and canopy
  are not, and the return count separates them. IGN and the imported city scans label vegetation
  and buildings themselves, so they need different, simpler rules rather than these.
- Keeping the mode in its own class keeps a 5,000-line map component from growing with it, and
  keeping accepted trees out of the edit stores means the building changeset builder cannot pick
  them up. Trees are uploaded on their own ([ADR 0024](0024-trees-are-uploaded-on-their-own.md)).

## Consequences

- No proposals outside Laserdata Skog coverage.
- The offline rules that needed more OSM context (tram wires, street lamps, piers, water) are not
  in the live search; shape tests catch part of what they did.
- A wood mapped as a relation larger than the tile is not known, so trees inside it are proposed.
- A tile is searched with the buildings loaded at that moment and not again in the session.
- One worker serves the mode, so tiles are searched one after another while up to two are being
  read. On the main-thread fallback each search holds up the map for its 0.1–0.2 s.
- A tile that cannot be read is asked for again when the map next settles. A tile the detector
  fails on counts as searched and proposes nothing, with a console warning as its only trace: the
  same points would fail the same way, so asking again would only download them again.
