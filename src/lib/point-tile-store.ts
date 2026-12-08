import { get, put } from "@vercel/blob";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CachedTile } from "./osm/cache";

/**
 * The durable layer behind the point-tile memory cache: a private Vercel Blob
 * store when `BLOB_READ_WRITE_TOKEN` is set, otherwise `.cache/<namespace>` on
 * disk. Production has no writable disk and many short-lived instances, so only
 * Blob makes an assembled tile outlive the instance that built it and reach the
 * others. See ADR 0014.
 */

export type CachedBytes = CachedTile<Uint8Array>;

/** Where one tile is kept: its source namespace and its z/x/y segments. */
export interface TileAddress {
  namespace: string;
  key: string[];
}

export interface DurableTileStore {
  /** Reported in logs and tests; "blob" or "disk". */
  readonly kind: string;
  /** The stored tile and when it was written, or null when absent or unreadable. */
  read(address: TileAddress): Promise<CachedBytes | null>;
  /** Best-effort: a failed write is logged, never thrown. */
  write(address: TileAddress, data: Uint8Array): Promise<void>;
}

/**
 * Days after which Blob deletes a tile on its own. It matches the longest a
 * stale tile may still be served, so the store never pays to keep a tile the
 * cache would refuse, and areas nobody looks at any more drop out.
 */
const BLOB_TTL_DAYS = 90;

/** `point-tiles/skog/16/36062/19281.bin`: deterministic, so every instance finds the same tile. */
export function blobPathname({ namespace, key }: TileAddress): string {
  return ["point-tiles", namespace, ...key].join("/") + ".bin";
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
  return {
    kind: "blob",
    async read(address) {
      const pathname = blobPathname(address);
      try {
        // Private: the tiles are assembled with server-side credentials, and a
        // public store's deterministic URLs would let anyone fetch them directly.
        const result = await client.get(pathname, { access: "private" });
        if (!result || result.statusCode !== 200) return null;
        const data = new Uint8Array(await new Response(result.stream).arrayBuffer());
        return { fetchedAt: result.blob.uploadedAt.getTime(), data };
      } catch (error) {
        // An unreachable store is a miss, not a failed tile: the producer still works.
        console.warn(`point tile blob read failed for ${pathname}: ${reason(error)}`);
        return null;
      }
    },
    async write(address, data) {
      const pathname = blobPathname(address);
      try {
        await client.put(pathname, Buffer.from(data.buffer, data.byteOffset, data.byteLength), {
          access: "private",
          addRandomSuffix: false,
          // A stale tile is rewritten in place under the same key.
          allowOverwrite: true,
          contentType: "application/octet-stream",
          ttlDays: BLOB_TTL_DAYS,
        });
      } catch (error) {
        console.warn(`point tile blob write failed for ${pathname}: ${reason(error)}`);
      }
    },
  };
}

function diskPath({ namespace, key }: TileAddress, root: string): string {
  return path.join(root, namespace, ...key.slice(0, -1), `${key.at(-1)}.bin`);
}

/** `.cache/<namespace>/<z>/<x>/<y>.bin`, for development and the CLI tools. */
export function diskTileStore(root = path.join(process.cwd(), ".cache")): DurableTileStore {
  return {
    kind: "disk",
    async read(address) {
      const file = diskPath(address, root);
      try {
        const [bytes, info] = await Promise.all([readFile(file), stat(file)]);
        return { fetchedAt: info.mtimeMs, data: new Uint8Array(bytes) };
      } catch {
        return null;
      }
    },
    async write(address, data) {
      const file = diskPath(address, root);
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

/** Blob when the deployment has a store connected, disk otherwise. */
export function durableTileStore(
  environment: Record<string, string | undefined> = process.env,
): DurableTileStore {
  return environment.BLOB_READ_WRITE_TOKEN ? blobTileStore() : diskTileStore();
}
