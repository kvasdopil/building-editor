import { after } from "next/server";
import { emptyTile } from "./lidar-format";
import { cachedPointTile, POINT_TILE_FRESH_MS, type PointTileOptions } from "./point-tile-cache";

/**
 * The response side of the on-demand point-tile routes (`/api/skog`, `/api/ign`),
 * shared so that neither can forget a rule (ADR 0014):
 *
 * - A tile is cached by Vercel's CDN for as long as it stays fresh, and by
 *   browsers for at most a day, so the CDN absorbs the repeat traffic while a
 *   browser still picks up a refreshed tile soon.
 * - A failure is cached nowhere. The empty tile answered for it is `no-store`;
 *   cached, it would hide the survey from that area for as long as it was kept.
 * - The Blob write goes to `after()`, so it follows the response.
 */

const BROWSER_SECONDS = 24 * 60 * 60;

/** The least the CDN keeps a tile, even a stale one served while upstream is down. */
const MIN_CDN_SECONDS = 60 * 60;

export interface PointTileSource {
  /** Cache namespace: `skog`, `ign`. */
  namespace: string;
  /**
   * Diagnostic header, e.g. `x-skog`: answers `cache`, `upstream` or `unavailable`,
   * with `<header>-read` for what a live read cost and `<header>-error` for why it failed.
   */
  header: string;
  /** The error class whose message is the reason worth reporting. */
  unavailable: abstract new (...args: never[]) => Error;
}

/** What a producer returns: the encoded tile and a summary of the upstream read. */
interface Produced {
  bytes: Uint8Array;
  read: string;
}

function body(bytes: Uint8Array): ReadableStream<Uint8Array> {
  // Streamed rather than buffered: Vercel refuses a buffered function response
  // over 4.5 MB, and IGN's capped tiles are 4,500,016 bytes. A default stream
  // neither copies nor detaches the chunk, so the cached bytes go out as they are.
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function tileResponse(bytes: Uint8Array, fetchedAt: number, headers: Record<string, string>) {
  const freshFor = Math.floor((POINT_TILE_FRESH_MS - (Date.now() - fetchedAt)) / 1000);
  const cdnSeconds = Math.max(freshFor, MIN_CDN_SECONDS);
  return new Response(body(bytes), {
    headers: {
      "content-type": "application/octet-stream",
      "cache-control": `public, max-age=${Math.min(BROWSER_SECONDS, cdnSeconds)}`,
      // Read by Vercel's CDN only, and never forwarded to the browser.
      "vercel-cdn-cache-control": `max-age=${cdnSeconds}`,
      ...headers,
    },
  });
}

/** An empty tile standing in for one that could not be produced. Never cached. */
export function pointTileFailure(headers: Record<string, string>): Response {
  return new Response(body(emptyTile()), {
    headers: {
      "content-type": "application/octet-stream",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

/** Answer one tile from the cache, producing it on a miss; any failure answers an uncached empty tile. */
export async function servePointTile(
  { namespace, header, unavailable }: PointTileSource,
  key: string[],
  produce: () => Promise<Produced>,
  { defer = after, store }: PointTileOptions = {},
): Promise<Response> {
  try {
    let read = "";
    const { data, cached, fetchedAt } = await cachedPointTile(
      namespace,
      key,
      async () => {
        const produced = await produce();
        read = produced.read;
        return produced.bytes;
      },
      { defer, store },
    );
    return tileResponse(data, fetchedAt, {
      [header]: cached ? "cache" : "upstream",
      ...(read ? { [`${header}-read`]: read } : {}),
    });
  } catch (error) {
    // The reason travels in a header because a tile that quietly has no points
    // is indistinguishable from one that failed, and only one of those is a bug.
    const reason = error instanceof unavailable ? error.message : String(error).slice(0, 200);
    return pointTileFailure({ [header]: "unavailable", [`${header}-error`]: reason });
  }
}
