import { get, put } from "@vercel/blob";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CachedTile } from "./osm/cache";

/**
 * The durable layer behind the point-tile memory cache: a private Vercel Blob
 * store when `BLOB_READ_WRITE_TOKEN` is set, `.cache/<namespace>` on disk off
 * Vercel, and nothing on a Vercel deployment without a store. Production has no
 * writable disk and many short-lived instances, so only Blob makes an assembled
 * tile outlive the instance that built it and reach the others. See ADR 0014.
 */

export type CachedBytes = CachedTile<Uint8Array>;

/** Where one tile is kept: its source namespace and its z/x/y segments. */
export interface TileAddress {
  namespace: string;
  key: string[];
}

export interface DurableTileStore {
  /** "blob", "disk" or "none"; named in the warning when Vercel has no store, and in tests. */
  readonly kind: string;
  /** The stored tile and when it was written, or null when absent or unreadable. */
  read(address: TileAddress): Promise<CachedBytes | null>;
  /** Best-effort: a failed write is logged or ignored, never thrown. */
  write(address: TileAddress, data: Uint8Array): Promise<void>;
}

/**
 * Days a tile may still be served while upstream fails. Blob deletes a tile
 * after the same number of days, so the store never keeps a tile the cache
 * would refuse. Sixty is one started TTL period, the fewest Advanced Operations
 * a TTL can cost.
 */
export const POINT_TILE_MAX_STALE_DAYS = 60;

/**
 * Part of every Blob key. Blob outlives deployments, so a change to how a tile
 * is produced or encoded (density target, thinning cap, LDR1 layout) must bump
 * it, or the old tiles keep being served for their whole freshness.
 */
const BLOB_FORMAT_VERSION = "v1";

/** `skog/16/36062/19281.bin`: deterministic, so every instance finds the same tile. */
function tileFile({ namespace, key }: TileAddress): string {
  return `${[namespace, ...key].join("/")}.bin`;
}

/** The two `@vercel/blob` calls the store makes, passed in so tests can stand in for the service. */
export interface BlobClient {
  get: typeof get;
  put: typeof put;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function blobTileStore(client: BlobClient = { get, put }): DurableTileStore {
  const pathname = (address: TileAddress) =>
    `point-tiles/${BLOB_FORMAT_VERSION}/${tileFile(address)}`;
  return {
    kind: "blob",
    async read(address) {
      try {
        // Private: the tiles are assembled with server-side credentials, and a
        // public store's deterministic URLs would let anyone fetch them directly.
        const result = await client.get(pathname(address), { access: "private" });
        if (!result || result.statusCode !== 200) return null;
        const data = new Uint8Array(await new Response(result.stream).arrayBuffer());
        return { fetchedAt: result.blob.uploadedAt.getTime(), data };
      } catch (error) {
        // An unreachable store is a miss, not a failed tile: the producer still works.
        console.warn(`point tile blob read failed for ${pathname(address)}: ${reason(error)}`);
        return null;
      }
    },
    async write(address, data) {
      try {
        await client.put(
          pathname(address),
          Buffer.from(data.buffer, data.byteOffset, data.byteLength),
          {
            access: "private",
            addRandomSuffix: false,
            // A stale tile is rewritten in place under the same key.
            allowOverwrite: true,
            contentType: "application/octet-stream",
            ttlDays: POINT_TILE_MAX_STALE_DAYS,
          },
        );
      } catch (error) {
        console.warn(`point tile blob write failed for ${pathname(address)}: ${reason(error)}`);
      }
    },
  };
}

/** `.cache/<namespace>/<z>/<x>/<y>.bin`, for development and the CLI tools. */
export function diskTileStore(root = path.join(process.cwd(), ".cache")): DurableTileStore {
  return {
    kind: "disk",
    async read(address) {
      const file = path.join(root, tileFile(address));
      try {
        const [bytes, info] = await Promise.all([readFile(file), stat(file)]);
        return { fetchedAt: info.mtimeMs, data: new Uint8Array(bytes) };
      } catch {
        return null;
      }
    },
    async write(address, data) {
      const file = path.join(root, tileFile(address));
      try {
        await mkdir(path.dirname(file), { recursive: true });
        // Write then rename, so a crash mid-write cannot leave a torn tile.
        const temporary = `${file}.${process.pid}.tmp`;
        await writeFile(temporary, data);
        await rename(temporary, file);
      } catch {
        // A read-only disk leaves the memory layer standing on its own.
      }
    },
  };
}

const noStore: DurableTileStore = {
  kind: "none",
  read: async () => null,
  write: async () => {},
};

/**
 * Blob when the deployment has a store connected; disk off Vercel; otherwise
 * memory alone, said once, since a Vercel disk write would fail unseen.
 */
export function durableTileStore(
  environment: Record<string, string | undefined> = process.env,
): DurableTileStore {
  if (environment.BLOB_READ_WRITE_TOKEN) return blobTileStore();
  if (!environment.VERCEL) return diskTileStore();
  console.warn("BLOB_READ_WRITE_TOKEN is not set: point tiles are cached in memory only");
  return noStore;
}
