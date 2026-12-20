/** Fixed Mapterhorn DEM zoom used by the 3D preview and its proxy route; at Stockholm roughly 5 m per sample. */
export const MAPTERHORN_ZOOM = 13;

/**
 * The finest zoom Mapterhorn publishes anywhere. Where a region stops short of
 * it the tile is simply absent, which is how a reader finds the finest zoom
 * that region has: Stockholm ends at z16, about 0.6 m per sample.
 */
export const MAPTERHORN_MAX_ZOOM = 17;
