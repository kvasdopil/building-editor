import type { FeatureCollection } from "geojson";
import { NextResponse } from "next/server";
import {
  type CachedTile,
  isFresh,
  isUsableStale,
  readCachedTile,
  singleFlight,
  writeCachedTile,
} from "@/lib/osm/cache";
import { fetchUpstream, UpstreamUnavailableError } from "@/lib/osm/limiter";
import { type OsmMapResponse, osmToBuildings, osmToTreeContext } from "@/lib/osm/parse";
import { OSM_TILE_SCHEMA, type TileId, tileBounds } from "@/lib/osm/tiles";
import { tileRoute } from "@/lib/tile-route";

/**
 * Serves buildings, and the mapped trees and woods beside them, for one z16 tile, read from OpenStreetMap through the
 * cache and limiter. This is the only path to an upstream OSM host: the browser
 * never calls one directly (ADR 0002).
 */

const OSM_API = process.env.OSM_API_BASE ?? "https://api.openstreetmap.org";

function upstreamUrl(tile: TileId): string {
  const [west, south, east, north] = tileBounds(tile);
  const bbox = [west, south, east, north].map((n) => n.toFixed(7)).join(",");
  return `${OSM_API}/api/0.6/map.json?bbox=${bbox}`;
}

async function loadTile(tile: TileId, key: string[]): Promise<CachedTile<FeatureCollection>> {
  const body = await fetchUpstream(upstreamUrl(tile));
  const parsed = JSON.parse(body) as OsmMapResponse;
  // Mapped trees and woods ride in the same tile as the buildings: they come
  // out of the one upstream read, and a second route would double it.
  const buildings = osmToBuildings(parsed);
  return writeCachedTile(key, {
    ...buildings,
    features: [...buildings.features, ...osmToTreeContext(parsed)],
  });
}

function tileResponse(
  entry: CachedTile<FeatureCollection>,
  status: "hit" | "miss" | "stale",
): NextResponse {
  return NextResponse.json(entry.data, {
    headers: {
      "x-cache": status,
      "x-fetched-at": new Date(entry.fetchedAt).toISOString(),
      // The browser keeps tiles in IndexedDB, which an upload can invalidate. An
      // HTTP-cached copy it cannot reach: after an upload it would keep answering
      // with the data that upload replaced, for the rest of its max-age.
      "cache-control": "no-store",
    },
  });
}

export const GET = tileRoute(async (tile, { fresh }) => {
  const key = [OSM_TILE_SCHEMA, String(tile.z), String(tile.x), String(tile.y)];
  const cached = await readCachedTile<FeatureCollection>(key);
  if (!fresh && cached && isFresh(cached)) return tileResponse(cached, "hit");

  try {
    // A fresh read joins no other load: any one already out, fresh or not, may
    // have been sent before this upload landed. The limiter still bounds them,
    // and the client asks once per tile per upload.
    const entry = fresh
      ? await loadTile(tile, key)
      : await singleFlight(key, () => loadTile(tile, key));
    return tileResponse(entry, "miss");
  } catch (error) {
    // Stale data beats hammering an upstream that is refusing us, except when
    // the caller asked past the cache: after an upload the cached tile is the
    // very data it replaced, and the browser would keep it as current.
    if (!fresh && cached && isUsableStale(cached)) return tileResponse(cached, "stale");
    const unavailable = error instanceof UpstreamUnavailableError;
    return NextResponse.json(
      { error: unavailable ? error.message : "Failed to read upstream OSM data" },
      // A fresh read is retried on the client's own schedule (5, 15, 45 s).
      { status: 503, headers: fresh ? {} : { "retry-after": "60" } },
    );
  }
});
