import { randomUUID } from "node:crypto";
import type { DocumentStore } from "./document-store";
import {
  ChangesetError,
  type ChangesetMeta,
  type ChangesetSummary,
  isChangesetMeta,
  isRecord,
} from "./meta";

/**
 * One account's saved changesets. An index document lists them, and each save
 * writes its content under a new key before the index points at it. The index is
 * only ever replaced as the version that was read, so a save either lands whole
 * or not at all, and two at once cannot lose each other.
 */

const MAX_CHANGESETS = 200;
const INDEX_ATTEMPTS = 5;

interface IndexEntry extends ChangesetMeta {
  contentKey: string;
}

export interface ChangesetInput {
  name: string;
  summary: ChangesetSummary;
  /** The pending changes, which only the browser reads. */
  content: unknown;
}

function isIndexEntry(value: unknown): value is IndexEntry {
  return isChangesetMeta(value) && "contentKey" in value && typeof value.contentKey === "string";
}

function parseIndex(text: string): IndexEntry[] {
  const index: unknown = JSON.parse(text);
  // Dropping what does not parse would delete it at the next save.
  if (!isRecord(index) || !Array.isArray(index.changesets) || !index.changesets.every(isIndexEntry))
    throw new Error("The list of saved changesets is not readable");
  return index.changesets;
}

function metaOf({ contentKey: _contentKey, ...meta }: IndexEntry): ChangesetMeta {
  return meta;
}

function findEntry(entries: IndexEntry[], id: string): IndexEntry {
  const entry = entries.find((candidate) => candidate.id === id);
  if (!entry) throw new ChangesetError(404, "This changeset is no longer saved.");
  return entry;
}

function entryAt(entries: IndexEntry[], id: string, revision: number): IndexEntry {
  const entry = findEntry(entries, id);
  if (entry.revision !== revision)
    throw new ChangesetError(
      409,
      "This changeset was saved from somewhere else since you opened it.",
    );
  return entry;
}

/** `owner` is the account's folder in the store: the OSM host and the user id. */
export function changesetStore(documents: DocumentStore, owner: string) {
  const indexKey = `${owner}/index.json`;

  const readIndex = async () => {
    const stored = await documents.read(indexKey);
    return { entries: stored ? parseIndex(stored.text) : [], etag: stored?.etag ?? null };
  };

  /** Returns the entries that were replaced. */
  const changeIndex = async (change: (entries: IndexEntry[]) => IndexEntry[]) => {
    for (let attempt = 0; attempt < INDEX_ATTEMPTS; attempt++) {
      const { entries, etag } = await readIndex();
      const text = JSON.stringify({ changesets: change(entries) });
      if (await documents.write(indexKey, text, etag)) return entries;
    }
    throw new ChangesetError(503, "The saved changesets are busy. Try again.");
  };

  /** Remove content no index points at. Left behind it is only clutter, so a failure is logged. */
  const discardContent = async (key: string) => {
    try {
      await documents.remove(key);
    } catch (error) {
      console.warn("saved changeset content was not removed", error);
    }
  };

  /** Write the content, then let the index point at it; take it back if the index refuses. */
  const commit = async (
    id: string,
    content: unknown,
    change: (entries: IndexEntry[], contentKey: string) => IndexEntry[],
  ) => {
    const contentKey = `${owner}/${id}/${randomUUID()}.json`;
    if (!(await documents.write(contentKey, JSON.stringify(content), null)))
      throw new Error("A new changeset key was already in use");
    try {
      await changeIndex((entries) => change(entries, contentKey));
    } catch (error) {
      // A write that threw may still have landed, and then the index needs this content.
      if (error instanceof ChangesetError) await discardContent(contentKey);
      throw error;
    }
  };

  return {
    /** Every saved changeset, the last saved first. */
    async list(): Promise<ChangesetMeta[]> {
      const { entries } = await readIndex();
      return entries.map(metaOf).toSorted((a, b) => b.updatedAt - a.updatedAt);
    },

    async read(id: string): Promise<{ meta: ChangesetMeta; content: unknown }> {
      // A save between the two reads removes the content the index named, so look again once.
      for (let attempt = 0; attempt < 2; attempt++) {
        const entry = findEntry((await readIndex()).entries, id);
        const stored = await documents.read(entry.contentKey);
        if (stored) {
          const content: unknown = JSON.parse(stored.text);
          return { meta: metaOf(entry), content };
        }
      }
      throw new Error("The content of this changeset is missing");
    },

    async create({ name, summary, content }: ChangesetInput): Promise<ChangesetMeta> {
      const now = Date.now();
      const meta: ChangesetMeta = {
        ...summary,
        id: randomUUID(),
        name,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      await commit(meta.id, content, (entries, contentKey) => {
        if (entries.length >= MAX_CHANGESETS)
          throw new ChangesetError(
            400,
            `No more than ${MAX_CHANGESETS} changesets can be saved. Delete one first.`,
          );
        return [...entries, { ...meta, contentKey }];
      });
      return meta;
    },

    /** Save over `revision`; refused when the changeset has been saved since. */
    async update(
      id: string,
      revision: number,
      { name, summary, content }: ChangesetInput,
    ): Promise<ChangesetMeta> {
      const previous = entryAt((await readIndex()).entries, id, revision);
      const meta: ChangesetMeta = {
        ...summary,
        id,
        name,
        revision: revision + 1,
        createdAt: previous.createdAt,
        updatedAt: Date.now(),
      };
      await commit(id, content, (entries, contentKey) => {
        const current = entryAt(entries, id, revision);
        return entries.map((entry) => (entry === current ? { ...meta, contentKey } : entry));
      });
      await discardContent(previous.contentKey);
      return meta;
    },

    async remove(id: string, revision: number): Promise<void> {
      const replaced = await changeIndex((entries) => {
        const current = entryAt(entries, id, revision);
        return entries.filter((entry) => entry !== current);
      });
      await discardContent(findEntry(replaced, id).contentKey);
    },
  };
}

export type ChangesetStore = ReturnType<typeof changesetStore>;
