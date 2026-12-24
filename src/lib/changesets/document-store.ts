import { BlobPreconditionFailedError, del, get, put } from "@vercel/blob";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { localDataDir } from "../local-data";

/**
 * Where saved changesets are kept: the project's private Vercel Blob store when
 * `BLOB_READ_WRITE_TOKEN` is set, and the local data directory off Vercel. This
 * is the user's work and not a cache, so unlike the point tiles nothing expires
 * and a failed read or write is thrown, never taken for a miss. See ADR 0027.
 */
export interface DocumentStore {
  /** The latest text at `key` with the tag that names this version of it, or null. */
  read(key: string): Promise<{ text: string; etag: string } | null>;
  /**
   * Write `key` if it still is the version `expected` names, or does not exist
   * when that is null. False when it is not, and then nothing was written.
   */
  write(key: string, text: string, expected: string | null): Promise<boolean>;
  remove(key: string): Promise<void>;
}

/** The `@vercel/blob` calls the store makes, passed in so tests can stand in for the service. */
export interface DocumentBlobClient {
  get: typeof get;
  put: typeof put;
  del: typeof del;
}

const BLOB_PREFIX = "changesets/v1";

export function blobDocumentStore(client: DocumentBlobClient = { get, put, del }): DocumentStore {
  const pathname = (key: string) => `${BLOB_PREFIX}/${key}`;
  const read: DocumentStore["read"] = async (key) => {
    // Past the CDN, which may answer with an overwritten blob for a minute.
    const result = await client.get(pathname(key), {
      access: "private",
      useCache: false,
      headers: { "accept-encoding": "identity" },
    });
    if (!result || result.statusCode !== 200) return null;
    // A compressed answer, sent once a document passes about 1 KB, has a weak
    // tag (`W/"…"`), and a conditional write never matches one. So none is asked
    // for, and the mark is dropped if the tag comes with it all the same.
    const etag = result.blob.etag.replace(/^W\//, "");
    return { text: await new Response(result.stream).text(), etag };
  };
  return {
    read,
    async write(key, text, expected) {
      try {
        await client.put(pathname(key), text, {
          access: "private",
          addRandomSuffix: false,
          contentType: "application/json",
          ...(expected === null ? { allowOverwrite: false } : { ifMatch: expected }),
        });
        return true;
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError) return false;
        // Blob has no error of its own for a blob that already exists, so look.
        if (expected === null && (await read(key))) return false;
        throw error;
      }
    },
    remove: (key) => client.del(pathname(key)),
  };
}

const isMissingFile = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** One file per document, for development: a single process, so a queue makes a write atomic. */
export function diskDocumentStore(root = path.join(localDataDir(), "changesets")): DocumentStore {
  let queue: Promise<unknown> = Promise.resolve();
  const read: DocumentStore["read"] = async (key) => {
    try {
      const text = await readFile(path.join(root, key), "utf8");
      return { text, etag: createHash("sha256").update(text).digest("hex") };
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  };
  return {
    read,
    write(key, text, expected) {
      const run = async () => {
        if (((await read(key))?.etag ?? null) !== expected) return false;
        const file = path.join(root, key);
        await mkdir(path.dirname(file), { recursive: true });
        const temporary = `${file}.${randomUUID()}.tmp`;
        await writeFile(temporary, text);
        await rename(temporary, file);
        return true;
      };
      const result = queue.then(run, run);
      queue = result.catch(() => undefined);
      return result;
    },
    remove: (key) => rm(path.join(root, key), { force: true }),
  };
}

let shared: DocumentStore | undefined;

/** The environment's store, or null on a Vercel deployment that has none connected. */
export function documentStore(): DocumentStore | null {
  if (!shared) {
    if (process.env.BLOB_READ_WRITE_TOKEN) shared = blobDocumentStore();
    // One for the process, or two requests would not share its write queue.
    else if (!process.env.VERCEL) shared = diskDocumentStore();
  }
  return shared ?? null;
}
