import type { DetectReply, DetectRequest } from "./detect.worker";
import { searchTile, type TileSearch, type TileSearchRequest } from "./search-tile";

/** What the detector needs of a worker, which is also all a test has to stand in for. */
export interface DetectorWorker {
  postMessage(message: DetectRequest): void;
  addEventListener(type: "message", listener: (event: { data: DetectReply }) => void): void;
  addEventListener(type: "error" | "messageerror", listener: () => void): void;
  terminate(): void;
}

function createWorker(): DetectorWorker | null {
  if (typeof Worker === "undefined") return null;
  try {
    return new Worker(new URL("./detect.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
}

interface PendingSearch {
  request: TileSearchRequest;
  resolve: (result: TileSearch | null) => void;
}

/**
 * The main thread's end of the detector worker: one worker for the life of the
 * trees mode, started on the first search, with each search a promise that
 * settles on the worker's reply.
 *
 * A worker that cannot be started, fails, or garbles a message is given up for
 * good: the searches it held and every later one run on the main thread
 * instead, slower for the map but never silently empty.
 */
export class TreeDetector {
  private worker: DetectorWorker | null = null;
  private workerFailed = false;
  private stopped = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingSearch>();
  private readonly create: () => DetectorWorker | null;
  private readonly inline: (request: TileSearchRequest) => Promise<TileSearch | null>;

  constructor(
    create: () => DetectorWorker | null = createWorker,
    inline: (request: TileSearchRequest) => Promise<TileSearch | null> = searchTile,
  ) {
    this.create = create;
    this.inline = inline;
  }

  /** Null when the tile could not be read, or the detector was stopped first. */
  search(request: TileSearchRequest): Promise<TileSearch | null> {
    if (this.stopped) return Promise.resolve(null);
    const worker = this.start();
    if (!worker) return this.inline(request);
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, { request, resolve });
      worker.postMessage({ id, request });
    });
  }

  /** End the worker; searches still out resolve to null. */
  stop(): void {
    this.stopped = true;
    this.worker?.terminate();
    this.worker = null;
    for (const { resolve } of this.pending.values()) resolve(null);
    this.pending.clear();
  }

  private start(): DetectorWorker | null {
    if (this.worker || this.workerFailed) return this.worker;
    const worker = this.create();
    if (!worker) {
      this.workerFailed = true;
      return null;
    }
    worker.addEventListener("message", ({ data }) => {
      const search = this.pending.get(data.id);
      this.pending.delete(data.id);
      search?.resolve(data.result);
    });
    const giveUp = () => {
      if (this.worker === worker) this.abandonWorker();
    };
    worker.addEventListener("error", giveUp);
    worker.addEventListener("messageerror", giveUp);
    this.worker = worker;
    return worker;
  }

  /** Finish what the worker held on the main thread, and stay there. */
  private abandonWorker(): void {
    this.worker?.terminate();
    this.worker = null;
    this.workerFailed = true;
    const held = [...this.pending.values()];
    this.pending.clear();
    for (const { request, resolve } of held) {
      void this.inline(request).then(resolve, () => resolve(null));
    }
  }
}
