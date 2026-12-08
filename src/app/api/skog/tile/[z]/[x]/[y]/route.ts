import { encodeTile, LIDAR_SOURCE_ID } from "@/lib/lidar-format";
import { tileBounds } from "@/lib/osm/tiles";
import { pointTileFailure, servePointTile } from "@/lib/point-tile-route";
import { skogPointsForBounds } from "@/lib/skog/copc";
import { SkogUnavailableError, skogCredential } from "@/lib/skog/upstream";
import { tileRoute } from "@/lib/tile-route";

/**
 * Serves Lantmäteriet's "Laserdata Skog" as point tiles, read on demand.
 *
 * Unlike the local `/api/lidar` route there is nothing on disk to serve: the
 * upstream COPC files cover the country and are far too large to import, so a
 * tile is assembled from range reads the first time it is asked for and cached
 * as bytes afterwards (ADR 0014). The Geotorget credential lives on this side only.
 *
 * Every failure answers an empty tile rather than an error status: the 3D view
 * treats "no points here" as normal, so a missing credential, a missing product
 * permission and an upstream outage all degrade to a view without dots. Those
 * answers are `no-store`, so the next request tries again.
 */

const SKOG_TILES = {
  namespace: "skog",
  header: "x-skog",
  unavailable: SkogUnavailableError,
};

export const GET = tileRoute(async (tile) => {
  if (!skogCredential()) return pointTileFailure({ "x-skog": "no-credential" });

  return servePointTile(SKOG_TILES, ["16", String(tile.x), String(tile.y)], async () => {
    const bounds = tileBounds(tile);
    const points = await skogPointsForBounds(bounds);
    return {
      bytes: encodeTile(points, bounds, LIDAR_SOURCE_ID.LASERDATA_SKOG),
      read: `${points.files} files, ${points.nodes} nodes, ${Math.round(points.bytes / 1024)} KB${
        points.capped ? ", capped" : ""
      }`,
    };
  });
});
