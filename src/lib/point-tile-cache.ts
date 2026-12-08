import { singleFlight, touchLru } from "./osm/cache";
import {
  type CachedBytes,
  type DurableTileStore,
  durableTileStore,
  POINT_TILE_MAX_STALE_DAYS,
  type TileAddress,
} from "./point-tile-store";

/**
 * Shared byte cache for the on-demand point-cloud producers (Skog, IGN): an
 * in-memory LRU per instance in front of a durable store shared by all of them
 * (Blob in production, disk in development). One store read and at most one
 * upstream assembly per tile at a time on an instance, and a stale copy is
 * served when upstream fails.
 *
 * Only a produced tile is ever stored. A producer that throws leaves every
 * layer as it was, so a failure is retried by the next request instead of
 * being remembered; an empty tile that a producer *returns* means the survey
 * has no coverage there and is cached like any other.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a laser tile is served without asking upstream again. Surveys are
 * flown years apart and republished rarely, so OSM's six hours would only buy
 * repeated 4 MB reads of data that has not changed; a month keeps a republished
 * area at most a month behind.
 */
export const POINT_TILE_FRESH_MS = 30 * DAY_MS;

const MAX_STALE_MS = POINT_TILE_MAX_STALE_DAYS * DAY_MS;

const MEMORY_LIMIT = 96;

interface CacheState {
  memory: Map<string, CachedBytes>;
  store?: DurableTileStore;
}

const globalScope = globalThis as typeof globalThis & { __pointTileCache?: CacheState };

function cache(): CacheState {
  globalScope.__pointTileCache ??= { memory: new Map() };
  return globalScope.__pointTileCache;
}

/** The environment's store, chosen once per instance. */
function defaultStore(): DurableTileStore {
  const state = cache();
  state.store ??= durableTileStore();
  return state.store;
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
  return Date.now() - entry.fetchedAt < MAX_STALE_MS;
}

function newer(a: CachedBytes | null, b: CachedBytes | null): CachedBytes | null {
  if (!a || !b) return a ?? b;
  return b.fetchedAt > a.fetchedAt ? b : a;
}

/**
 * The deferred write, built outside `cachedPointTile` so the closure handed to
 * `after()` holds the new tile only, not that call's scope with the old one.
 */
function writeTask(store: DurableTileStore, address: TileAddress, data: Uint8Array) {
  return () => store.write(address, data);
}

export interface PointTileOptions {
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
  { defer = (task) => task(), store = defaultStore() }: PointTileOptions = {},
): Promise<PointTileResult> {
  const address = { namespace, key };
  const hot = cache().memory.get(memoryKey(address)) ?? null;
  if (hot && isFresh(hot)) {
    remember(address, hot);
    return { ...hot, cached: true };
  }

  return singleFlight([namespace, ...key], async () => {
    // A stale copy in memory may have been refreshed by another instance.
    const existing = newer(hot, await store.read(address));
    if (existing) remember(address, existing);
    if (existing && isFresh(existing)) return { ...existing, cached: true };

    let produced: Uint8Array;
    try {
      produced = await load();
    } catch (error) {
      if (existing && isUsableStale(existing)) return { ...existing, cached: true };
      throw error;
    }
    const entry: CachedBytes = { fetchedAt: Date.now(), data: produced };
    remember(address, entry);
    await defer(writeTask(store, address, produced));
    return { ...entry, cached: false };
  });
}
