"use client";

import type { Feature, FeatureCollection } from "geojson";
import type { Bounds } from "../geometry";
import { idbGet, idbPut, TILE_STORE } from "../idb";
import { relationMemberWays } from "./member-way";
import { mergeTileReads } from "./parse";
import { OSM_TILE_SCHEMA, type TileId, tileKey, tilesInBounds } from "./tiles";

/**
 * Browser-side half of the OSM read path. Tiles are cached in IndexedDB so
 * panning back and reloading cost nothing, and only a couple of fetches are
 * ever in flight. Combined with the server cache and limiter this is what keeps
 * upstream traffic near zero (ADR 0002).
 */

/** Matches the server TTL; a tile older than this is refetched. */
const TILE_TTL_MS = 6 * 60 * 60 * 1000;

/** Tiles fetched per viewport, nearest the center first. */
const MAX_TILES_PER_VIEW = 12;

const MAX_CONCURRENT_FETCHES = 2;

/** Parsed tile generations must not share an IndexedDB entry. */
const storedTileKey = (tile: TileId) => `${OSM_TILE_SCHEMA}/${tileKey(tile)}`;

/**
 * Tiles a single refresh may refetch. Higher than the per-viewport cap because a
 * refresh is asked for by element, not by viewport: dropping one of those tiles
 * would leave the map showing data the upload has already replaced.
 */
const MAX_REFRESH_TILES = 24;

/**
 * Delays before retrying a failed post-upload refetch. Once they run out the
 * tile stays marked (see `PendingRefresh`), so the next viewport that needs it
 * refetches it fresh rather than reading the caches the upload made stale.
 */
const REFRESH_RETRY_MS = [5_000, 15_000, 45_000];

interface QueuedTile {
  tile: TileId;
  fresh: boolean;
  /** The tile's generation when this read was asked for; see `generations`. */
  generation: number;
  attempt: number;
}

interface StoredTile {
  fetchedAt: number;
  data: FeatureCollection;
}

/**
 * Stored in place of a tile an upload changed, until its refetch lands. It
 * outlives a reload, which would otherwise drop the queued refetch and leave the
 * tile to the ordinary read: answered from the server copy the upload replaced,
 * then kept here as current for a full TTL.
 */
interface PendingRefresh {
  refreshPending: true;
}

type TileRecord = StoredTile | PendingRefresh;

/** Where the loader keeps tiles; IndexedDB in the browser, a stand-in in tests. */
export interface TileStorage {
  get(key: string): Promise<TileRecord | null>;
  put(key: string, record: TileRecord): Promise<unknown>;
}

const browserStorage: TileStorage = {
  get: (key) => idbGet<TileRecord>(TILE_STORE, key),
  put: (key, record) => idbPut(TILE_STORE, key, record),
};

export interface TileLoader {
  /** Queue the tiles covering `bounds`; already-known tiles are skipped. */
  load(bounds: Bounds): void;
  /**
   * Refetch the tiles covering `bounds`, past every cache. Used once an upload
   * lands: the cached tiles still describe the data it replaced.
   */
  refresh(bounds: Bounds): void;
  /** Load missing multipolygon members before an outline-changing gesture. */
  ensureCompleteRelation(id: string): Promise<void>;
  /** Whether this tile's data has arrived, so work that needs all of it can start. */
  has(tile: TileId): boolean;
  stop(): void;
}

/** Tile features that are not buildings: what the map says about trees. */
const isTreeContext = (feature: Feature) =>
  feature.properties?.role === "tree" || feature.properties?.role === "wood";

function completeRelation(feature: Feature | undefined): boolean {
  const properties = feature?.properties;
  const ways = relationMemberWays(properties?.member_ways);
  const members = properties?.members;
  return (
    Array.isArray(members) &&
    members.length > 0 &&
    members.every(
      (member) =>
        member.type !== "way" ||
        !["", "outer", "inner"].includes(member.role) ||
        ways.some((way) => way.id === member.ref && way.version > 0),
    )
  );
}

export interface LoaderStatus {
  tiles: number;
  pending: number;
  failed: number;
}

/**
 * Create a loader that fetches tiles for a viewport and reports the merged
 * feature collection. Features are keyed by OSM id, so a way appearing in two
 * tiles is stored once — and a relation appearing in two tiles is stored as the
 * union of what each of them saw of it.
 */
export function createTileLoader(
  onChange: (
    features: FeatureCollection,
    status: LoaderStatus,
    /** Mapped trees and woods, kept apart so nothing mistakes them for buildings. */
    treeContext: FeatureCollection,
  ) => void,
  storage: TileStorage = browserStorage,
): TileLoader {
  const features = new Map<string, Feature>();
  const treeContext = new Map<string, Feature>();
  /** Tiles we have data for. */
  const loaded = new Set<string>();
  /** Tiles already claimed, so a viewport change does not queue them twice. */
  const claimed = new Set<string>();
  /** Queued work; `fresh` tiles bypass every cache on the way out. */
  const queue: QueuedTile[] = [];
  /**
   * Bumped by every refresh. A read asked for under an older generation may
   * carry the data an upload replaced, so its answer is dropped rather than
   * stored over the refetched tile.
   */
  const generations = new Map<string, number>();
  const generationOf = (key: string) => generations.get(key) ?? 0;
  const relationRequests = new Map<string, Promise<void>>();
  let active = 0;
  let failed = 0;
  let stopped = false;

  const emit = () => {
    onChange(
      { type: "FeatureCollection", features: [...features.values()] },
      { tiles: loaded.size, pending: queue.length + active, failed },
      { type: "FeatureCollection", features: [...treeContext.values()] },
    );
  };

  const absorb = (collection: FeatureCollection) => {
    for (const feature of collection.features) {
      const id = feature.properties?.id;
      if (typeof id !== "string") continue;
      if (isTreeContext(feature)) {
        treeContext.set(id, feature);
        continue;
      }
      const known = features.get(id);
      // A relation is read once per tile it touches, and each of those reads
      // only sees the members inside that tile, so overwriting loses the parts
      // the last tile missed. See `mergeTileReads`.
      features.set(id, known ? mergeTileReads(known, feature) : feature);
    }
  };

  const pump = () => {
    while (!stopped && active < MAX_CONCURRENT_FETCHES && queue.length > 0) {
      const next = queue.shift() as QueuedTile;
      active++;
      void fetchTile(next).finally(() => {
        active--;
        // Emit after the count drops, or the last tile would leave the UI
        // reporting work that has already finished.
        emit();
        pump();
      });
    }
  };

  const retryRefresh = (queued: QueuedTile, key: string) => {
    const delay = REFRESH_RETRY_MS[queued.attempt];
    if (delay === undefined) {
      // Allow a later viewport change to retry this tile; the stored marker
      // makes that retry a fresh one too.
      claimed.delete(key);
      return;
    }
    setTimeout(() => {
      if (stopped || generationOf(key) !== queued.generation) return;
      queue.push({ ...queued, attempt: queued.attempt + 1 });
      pump();
    }, delay);
  };

  const fetchTile = async (queued: QueuedTile) => {
    const { tile, fresh } = queued;
    const key = storedTileKey(tile);
    const failure = () => {
      failed++;
      if (generationOf(key) !== queued.generation) return;
      if (fresh) retryRefresh(queued, key);
      // Allow a later viewport change to retry this tile.
      else claimed.delete(key);
    };
    try {
      const response = await fetch(
        `/api/osm/tile/${tile.z}/${tile.x}/${tile.y}?schema=${OSM_TILE_SCHEMA}${fresh ? "&fresh=1" : ""}`,
        // A refresh must reach the server: an HTTP-cached answer to the same
        // URL would be the tile from before this upload.
        fresh ? { cache: "no-store" } : undefined,
      );
      if (!response.ok) return failure();
      const data = (await response.json()) as FeatureCollection;
      // An upload landed while this read was out; the refresh it queued owns the tile.
      if (generationOf(key) !== queued.generation) return;
      absorb(data);
      loaded.add(key);
      await storage.put(key, { fetchedAt: Date.now(), data } satisfies StoredTile);
    } catch {
      failure();
    }
  };

  return {
    async ensureCompleteRelation(id) {
      if (!/^relation\/\d+$/.test(id) || completeRelation(features.get(id))) return;
      if (stopped) throw new Error("The map was closed");
      const pending = relationRequests.get(id);
      if (pending) return pending;
      const request = (async () => {
        const response = await fetch(`/api/osm/element/${id}`);
        if (!response.ok) throw new Error(`Could not load the complete outline of ${id}`);
        const collection = (await response.json()) as FeatureCollection;
        if (!completeRelation(collection.features.find((feature) => feature.properties?.id === id)))
          throw new Error(`The boundary members of ${id} are still incomplete`);
        if (stopped) return;
        absorb(collection);
        emit();
      })();
      relationRequests.set(id, request);
      try {
        await request;
      } finally {
        relationRequests.delete(id);
      }
    },
    load(bounds) {
      if (stopped) return;
      for (const tile of tilesInBounds(bounds, MAX_TILES_PER_VIEW)) {
        const key = storedTileKey(tile);
        if (claimed.has(key)) continue;
        claimed.add(key);
        const generation = generationOf(key);
        void storage.get(key).then((stored) => {
          if (stopped || generationOf(key) !== generation) return;
          if (stored && "refreshPending" in stored) {
            queue.push({ tile, fresh: true, generation, attempt: 0 });
            pump();
            return;
          }
          if (stored && Date.now() - stored.fetchedAt < TILE_TTL_MS) {
            absorb(stored.data);
            loaded.add(key);
            emit();
            return;
          }
          queue.push({ tile, fresh: false, generation, attempt: 0 });
          pump();
        });
      }
    },
    refresh(bounds) {
      if (stopped) return;
      for (const tile of tilesInBounds(bounds, MAX_REFRESH_TILES)) {
        const key = storedTileKey(tile);
        if (queue.some((queued) => queued.fresh && storedTileKey(queued.tile) === key)) continue;
        // Drop every trace of the old tile: the browser copy, which a marker
        // replaces until the refetch lands, and the record that says we already
        // have it. The server copy is bypassed by `fresh`.
        const generation = generationOf(key) + 1;
        generations.set(key, generation);
        claimed.add(key);
        loaded.delete(key);
        void storage.put(key, { refreshPending: true } satisfies PendingRefresh);
        queue.push({ tile, fresh: true, generation, attempt: 0 });
      }
      pump();
    },

    has(tile) {
      return loaded.has(storedTileKey(tile));
    },
    stop() {
      stopped = true;
      queue.length = 0;
    },
  };
}
