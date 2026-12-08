import { singleFlight, touchLru } from "./osm/cache";
import {
  type CachedBytes,
  type DurableTileStore,
  durableTileStore,
  type TileAddress,
} from "./point-tile-store";

/**
 * Shared byte cache for the on-demand point-cloud producers (Skog, IGN): an
 * in-memory LRU per instance in front of a durable store shared by all of them
 * (Blob in production, disk in development). One upstream assembly per tile at
 * a time, and a stale copy is served when upstream fails.
 *
 * Only a produced tile is ever stored. A producer that throws leaves every
 * layer as it was, so a failure is retried by the next request instead of
 * being remembered; an empty tile that a producer *returns* means the survey
 * has no coverage there and is cached like any other.
 */

/**
 * How long a laser tile is served without asking upstream again. Surveys are
 * flown years apart and republished rarely, so OSM's six hours would only buy
 * repeated 4 MB reads of data that has not changed; a month keeps a republished
 * area at most a month behind.
 */
export const POINT_TILE_FRESH_MS = 30 * 24 * 60 * 60 * 1000;

/** Beyond freshness a tile is still served while upstream fails, up to this age. */
const POINT_TILE_MAX_STALE_MS = 90 * 24 * 60 * 60 * 1000;

const MEMORY_LIMIT = 96;

interface CacheState {
  memory: Map<string, CachedBytes>;
}

const globalScope = globalThis as typeof globalThis & { __pointTileCache?: CacheState };

function cache(): CacheState {
  globalScope.__pointTileCache ??= { memory: new Map() };
  return globalScope.__pointTileCache;
}

/** Forget every tile this instance holds in memory. For tests standing in for a new instance. */
export function clearPointTileMemory(): void {
  cache().memory.clear();
}

function memoryKey({ namespace, key }: TileAddress): string {
  return `${namespace}/${key.join("/")}`;
}

function remember(address: TileAddress, entry: CachedBytes): void {
  touchLru(cache().memory, memoryKey(address), entry, MEMORY_LIMIT);
}

function isFresh(entry: CachedBytes): boolean {
  return Date.now() - entry.fetchedAt < POINT_TILE_FRESH_MS;
}

function isUsableStale(entry: CachedBytes): boolean {
  return Date.now() - entry.fetchedAt < POINT_TILE_MAX_STALE_MS;
}

async function read(address: TileAddress, store: DurableTileStore): Promise<CachedBytes | null> {
  const hot = cache().memory.get(memoryKey(address));
  if (hot) {
    remember(address, hot);
    return hot;
  }
  const stored = await store.read(address);
  if (stored) remember(address, stored);
  return stored;
}

interface PointTileOptions {
  /**
   * Runs the durable write. Routes pass Next's `after`, so the write to Blob
   * follows the response instead of delaying it; by default it is awaited.
   */
  defer?: (task: () => Promise<void>) => void | Promise<void>;
  /** The durable layer; chosen from the environment unless given. */
  store?: DurableTileStore;
}

export interface PointTileResult {
  data: Uint8Array;
  /** True when no upstream read was made for this answer. */
  cached: boolean;
  /** When the tile was assembled, which bounds how long it may be cached downstream. */
  fetchedAt: number;
}

/** Cached bytes for one source tile, with stale-on-upstream-error behavior. */
export async function cachedPointTile(
  namespace: string,
  key: string[],
  load: () => Promise<Uint8Array>,
  { defer = (task) => task(), store = durableTileStore() }: PointTileOptions = {},
): Promise<PointTileResult> {
  const address = { namespace, key };
  const existing = await read(address, store);
  if (existing && isFresh(existing)) return { ...existing, cached: true };

  return singleFlight([namespace, ...key], async () => {
    let produced: Uint8Array;
    try {
      produced = await load();
    } catch (error) {
      if (existing && isUsableStale(existing)) return { ...existing, cached: true };
      throw error;
    }
    const entry: CachedBytes = { fetchedAt: Date.now(), data: produced };
    remember(address, entry);
    await defer(() => store.write(address, produced));
    return { ...entry, cached: false };
  });
}
