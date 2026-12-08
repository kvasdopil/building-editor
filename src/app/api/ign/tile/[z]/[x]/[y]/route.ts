import { ignLidarPointsForBounds } from "@/lib/ign/copc";
import { IgnLidarUnavailableError } from "@/lib/ign/upstream";
import { encodeTile, LIDAR_SOURCE_ID } from "@/lib/lidar-format";
import { tileBounds } from "@/lib/osm/tiles";
import { servePointTile } from "@/lib/point-tile-route";
import { tileRoute } from "@/lib/tile-route";

/**
 * Serve France's classified IGN LiDAR HD by range-reading public COPC files.
 * A failed read answers a `no-store` empty tile; a produced one is cached (ADR 0014).
 */

const IGN_TILES = {
  namespace: "ign",
  header: "x-ign-lidar",
  unavailable: IgnLidarUnavailableError,
};

export const GET = tileRoute(async (tile) =>
  servePointTile(IGN_TILES, [String(tile.z), String(tile.x), String(tile.y)], async () => {
    const bounds = tileBounds(tile);
    const points = await ignLidarPointsForBounds(bounds);
    return {
      bytes: encodeTile(points, bounds, LIDAR_SOURCE_ID.IGN_LIDAR_HD),
      read: `${points.files} files, ${points.pages} pages, ${points.nodes} nodes, ${Math.round(
        points.bytes / 1024,
      )} KB${points.thinned ? ", thinned" : ""}${points.capped ? ", capped" : ""}`,
    };
  }),
);
