import { POINT_TILE_FRESH_MS } from "./point-tile-cache";

/**
 * Responses for the on-demand point-tile routes (`/api/skog`, `/api/ign`).
 *
 * A tile is cached by Vercel's CDN for as long as it stays fresh, and by
 * browsers for at most a day, so the CDN absorbs the repeat traffic while a
 * browser still picks up a refreshed tile soon. A failure is cached nowhere:
 * an empty tile answered because upstream failed would otherwise hide the
 * survey from that area for a day, in the CDN and in every browser that saw it.
 */

const BROWSER_SECONDS = 24 * 60 * 60;

/** The least the CDN keeps a tile, even a stale one served while upstream is down. */
const MIN_CDN_SECONDS = 60 * 60;

function body(bytes: Uint8Array): ReadableStream<Uint8Array> {
  // A copy, so the body is exactly the view even when `bytes` shares a larger
  // buffer. Streamed rather than buffered: Vercel refuses a buffered function
  // response over 4.5 MB, and IGN's capped tiles are 4,500,016 bytes.
  const copy = new Uint8Array(bytes);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  });
}

/** A produced or cached tile, cacheable until its freshness runs out. */
export function pointTileResponse(
  bytes: Uint8Array,
  fetchedAt: number,
  headers: Record<string, string>,
): Response {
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
export function pointTileFailure(empty: Uint8Array, headers: Record<string, string>): Response {
  return new Response(body(empty), {
    headers: {
      "content-type": "application/octet-stream",
      "cache-control": "no-store",
      ...headers,
    },
  });
}
