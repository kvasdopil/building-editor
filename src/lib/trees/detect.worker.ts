import { searchTile, type TileSearch, type TileSearchRequest } from "./search-tile";

/**
 * The tree search of one laser tile, off the main thread: reading the tile,
 * decoding it and running the detector all happen here, so a tile of a million
 * points never holds up the map. Only the trees found cross back.
 */

export interface DetectRequest {
  /** Echoed in the reply, which is how the caller tells its searches apart. */
  id: number;
  request: TileSearchRequest;
}

export interface DetectReply {
  id: number;
  result: TileSearch | null;
}

self.addEventListener("message", ({ data }: MessageEvent<DetectRequest>) => {
  void searchTile(data.request).then((result) => {
    const reply: DetectReply = { id: data.id, result };
    self.postMessage(reply);
  });
});
