import { decodeTile } from "../lidar-format";
import { type DetectedTree, type DetectInput, detectTrees } from "./detect";

/**
 * The search of one laser tile from its address to its trees: read, decode,
 * detect. It runs in the detector's worker, and on the main thread where no
 * worker can be had.
 */

export interface TileSearchRequest extends Omit<DetectInput, "tile"> {
  /** Where the tile's points are read from, as a path on this origin. */
  url: string;
}

export interface TileSearch {
  trees: DetectedTree[];
  /** False when the survey has no points here, so nothing could be searched. */
  covered: boolean;
}

/** Null when the tile could not be read, which is worth asking for again. */
export async function searchTile({ url, ...input }: TileSearchRequest): Promise<TileSearch | null> {
  let buffer: ArrayBuffer;
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    buffer = await response.arrayBuffer();
  } catch {
    return null;
  }
  try {
    const tile = decodeTile(buffer);
    if (!tile || tile.count === 0) return { trees: [], covered: false };
    return { trees: detectTrees({ ...input, tile }), covered: true };
  } catch (error) {
    // The same points fail the same way next time, so the tile counts as
    // searched: asking again would only download it again.
    console.warn(`tree search failed for ${url}`, error);
    return { trees: [], covered: true };
  }
}
