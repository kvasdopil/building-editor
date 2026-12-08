import { cachedPointTile, type PointTileResult } from "../point-tile-cache";

/**
 * The point-tile cache, under the `skog` namespace.
 *
 * The OSM cache next door stores parsed JSON tiles; this one stores bytes,
 * because what is expensive here is an assembled point tile — a few megabytes
 * of upstream range reads and a LAZ decode per z16 tile. Memory, then Blob in
 * production or `.cache/skog` in development (ADR 0014), with single-flight so
 * one tile is never assembled twice at once on an instance.
 */

/**
 * Cached bytes for `key`, produced by `load` on a miss. A stale entry is served
 * when `load` fails, which is what makes an upstream outage invisible.
 */
export async function cachedBlob(
  key: string[],
  load: () => Promise<Uint8Array>,
  options?: Parameters<typeof cachedPointTile>[3],
): Promise<PointTileResult> {
  return cachedPointTile("skog", key, load, options);
}
