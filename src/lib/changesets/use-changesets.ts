"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  deleteChangeset,
  listChangesets,
  type PendingChanges,
  readChangeset,
  saveChangeset,
} from "./client";
import {
  type ChangesetContent,
  contentFingerprint,
  EMPTY_CONTENT,
  isEmptyContent,
} from "./content";
import type { Bounds } from "../geometry";
import { ChangesetError, type ChangesetMeta, isChangesetMeta, isRecord, UNREACHABLE } from "./meta";

/** The saved changeset the pending changes came from, or were last saved to. */
export interface ActiveChangeset {
  meta: ChangesetMeta;
  /** Fingerprint of the content as saved, to tell whether it has changed since. */
  fingerprint: string;
}

/** The active link while its changeset is listed: kept in this browser, it can outlast that or the account. */
export const linkedIn = (saved: ChangesetMeta[] | null, active: ActiveChangeset | null) =>
  saved?.some(({ id }) => id === active?.meta.id) ? active : null;

/** Whether the pending changes would be lost if they were put away. */
export const isUnsaved = (pending: boolean, linked: ActiveChangeset | null, fingerprint: string) =>
  pending && linked?.fingerprint !== fingerprint;

const ACTIVE_KEY = "building-explorer:active-changeset";

function readActive(): ActiveChangeset | null {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(ACTIVE_KEY) ?? "null");
    return isRecord(stored) &&
      isChangesetMeta(stored.meta) &&
      typeof stored.fingerprint === "string"
      ? { meta: stored.meta, fingerprint: stored.fingerprint }
      : null;
  } catch {
    return null;
  }
}

function writeActive(active: ActiveChangeset | null): void {
  try {
    if (active) window.localStorage.setItem(ACTIVE_KEY, JSON.stringify(active));
    else window.localStorage.removeItem(ACTIVE_KEY);
  } catch {
    // Without storage the link lasts for this page, like the changes themselves.
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : UNREACHABLE);

/**
 * The same actions for an agent. Each throws with the reason it was refused,
 * and nothing unsaved is dropped unless `discard` says so.
 */
export interface ChangesetTools {
  list: () => Promise<{
    changesets: ChangesetMeta[];
    open: { id: string; name: string; revision: number } | null;
    pending: { buildings: number; trees: number; unsaved: boolean };
  }>;
  /** Save as a new changeset with a name, or over the open one without. */
  save: (name?: string) => Promise<ChangesetMeta>;
  open: (id: string, discard: boolean) => Promise<ChangesetMeta>;
  close: (discard: boolean) => Promise<void>;
  remove: (id: string, revision: number) => Promise<void>;
}

export interface ChangesetsApi {
  /** The account's saved changesets, or null until they have been read. */
  saved: ChangesetMeta[] | null;
  active: ActiveChangeset | null;
  /** A request is on its way, and another must wait. */
  busy: boolean;
  error: string | null;
  /** Save over the active changeset. */
  save: () => Promise<void>;
  /** Save as a new changeset, which becomes the active one. True once it is saved. */
  saveAs: (name: string) => Promise<boolean>;
  /** Replace the pending changes with a saved changeset's. */
  open: (id: string) => Promise<boolean>;
  /** Clear the pending changes, leaving the active changeset saved as it is. */
  close: () => Promise<boolean>;
  remove: (changeset: ChangesetMeta) => Promise<boolean>;
  /** The pending changes no longer belong to the active changeset. */
  detach: () => void;
  /** Take what was just uploaded out of the active changeset. Returns what to tell the user. */
  afterUpload: () => Promise<string | null>;
  tools: ChangesetTools;
}

/**
 * Saved changesets of the signed-in account. The pending changes stay where the
 * editor keeps them: `capture` reads them, `apply` replaces them.
 */
export function useChangesets({
  account,
  listing,
  capture,
  apply,
}: {
  /** The signed-in user's id, or null. */
  account: number | null;
  /** Whether the list is on screen, so it is worth reading. */
  listing: boolean;
  /** Throws while the editor cannot give its changes up. */
  capture: (previousBounds: Bounds | null) => PendingChanges;
  /** `meta` is the changeset the content is from, or null when it is cleared. */
  apply: (content: ChangesetContent, meta: ChangesetMeta | null) => void;
}): ChangesetsApi {
  const [list, setList] = useState<{ account: number; saved: ChangesetMeta[] } | null>(null);
  const [active, setActive] = useState(readActive);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // An agent can act again before the page has rendered what it did last, so
  // the actions read these and the page reads the state.
  const activeRef = useRef(active);
  const runningRef = useRef<Promise<unknown> | null>(null);

  const activate = useCallback((next: ActiveChangeset | null) => {
    activeRef.current = next;
    setActive(next);
    writeActive(next);
  }, []);

  const detach = useCallback(() => activate(null), [activate]);

  useEffect(() => {
    if (account === null || !listing) return;
    let cancelled = false;
    listChangesets().then(
      (saved) => {
        if (cancelled) return;
        setList({ account, saved });
        setError(null);
      },
      (failure: unknown) => {
        if (!cancelled) setError(messageOf(failure));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [account, listing]);

  const replaceListed = (id: string, meta: ChangesetMeta | null) =>
    setList((current) => {
      if (!current) return null;
      const others = current.saved.filter((changeset) => changeset.id !== id);
      return { ...current, saved: meta ? [meta, ...others] : others };
    });

  const settle = async <T>(task: () => Promise<T>): Promise<T> => {
    setBusy(true);
    setError(null);
    try {
      return await task();
    } catch (failure) {
      setError(messageOf(failure));
      // Refused for what the server has now, so the list shown here is behind it.
      if (failure instanceof ChangesetError && [404, 409].includes(failure.status)) {
        const latest = await listChangesets().catch(() => null);
        if (latest) setList((current) => current && { ...current, saved: latest });
      }
      throw failure;
    } finally {
      setBusy(false);
    }
  };

  /** One request at a time, with its failure kept for the list to show as well. */
  const request = async <T>(task: () => Promise<T>): Promise<T> => {
    if (runningRef.current) throw new Error("Another changeset request is still running.");
    const running = settle(task);
    runningRef.current = running;
    try {
      return await running;
    } finally {
      runningRef.current = null;
    }
  };

  /** For what cannot be asked again later: wait for the running request instead of being refused. */
  const requestInTurn = async <T>(task: () => Promise<T>): Promise<T> => {
    // Another can start before this one is resumed, so look again.
    while (runningRef.current) await runningRef.current.catch(() => null);
    return request(task);
  };

  /** For the page, which shows a failure from the state: whether it went through. */
  const attempt = (task: () => Promise<unknown>): Promise<boolean> =>
    request(task).then(
      () => true,
      () => false,
    );

  const pendingNow = () => capture(activeRef.current?.meta.bounds ?? null);

  const store = async (name: string, target?: ChangesetMeta) => {
    const pending = pendingNow();
    if (isEmptyContent(pending.content)) throw new Error("Nothing is pending, so nothing to save.");
    const meta = await saveChangeset(name, pending, target);
    activate({ meta, fingerprint: contentFingerprint(pending.content) });
    replaceListed(meta.id, meta);
    return meta;
  };

  const load = async (id: string) => {
    const before = contentFingerprint(pendingNow().content);
    const { meta, content } = await readChangeset(id);
    // The map stays usable while the changeset is on its way.
    if (contentFingerprint(pendingNow().content) !== before)
      throw new Error(
        "The pending changes moved on while the changeset was loading. Open it again.",
      );
    apply(content, meta);
    // Taken back from the editor, which holds what it was given to its own limits.
    activate({ meta, fingerprint: contentFingerprint(pendingNow().content) });
    replaceListed(meta.id, meta);
    return meta;
  };

  const clear = () => {
    apply(EMPTY_CONTENT, null);
    activate(null);
  };

  const remove = async (id: string, revision: number) => {
    await deleteChangeset(id, revision);
    replaceListed(id, null);
    if (activeRef.current?.meta.id === id) activate(null);
  };

  /** What the server has, and whether the pending changes are safe in it. */
  const inspect = async () => {
    const changesets = await listChangesets();
    const linked = linkedIn(changesets, activeRef.current);
    const { content, summary } = pendingNow();
    const unsaved = isUnsaved(!isEmptyContent(content), linked, contentFingerprint(content));
    return { changesets, linked, summary, unsaved };
  };

  const refuseUnsaved = async (discard: boolean) => {
    if (!discard && (await inspect()).unsaved)
      throw new Error(
        "The pending changes are not saved. Save them first, or pass discard: true to lose them.",
      );
  };

  return {
    saved: list && list.account === account ? list.saved : null,
    active,
    busy,
    error,
    save: async () => {
      const target = activeRef.current?.meta;
      if (target) await attempt(() => store(target.name, target));
    },
    saveAs: (name) => attempt(() => store(name)),
    open: (id) => attempt(() => load(id)),
    close: () => attempt(async () => clear()),
    remove: ({ id, revision }) => attempt(() => remove(id, revision)),
    detach,
    afterUpload: async () => {
      let name = activeRef.current?.meta.name;
      try {
        return await requestInTurn(async () => {
          // Read in turn: a save that was running has moved the revision, or the link.
          const meta = activeRef.current?.meta;
          if (!meta) return null;
          name = meta.name;
          try {
            if (!isEmptyContent(pendingNow().content)) {
              await store(name, meta);
              return `“${name}” now holds only what was not uploaded.`;
            }
            activate(null);
            await deleteChangeset(meta.id, meta.revision);
            replaceListed(meta.id, null);
            return `“${name}” was uploaded and is no longer saved.`;
          } catch (failure) {
            // Deleted already, or saved by another account: nothing of it is left to update.
            if (failure instanceof ChangesetError && failure.status === 404) return null;
            throw failure;
          }
        });
      } catch (failure) {
        return `“${name}” still holds what was just uploaded: ${messageOf(failure)}`;
      }
    },
    tools: {
      list: async () => {
        const { changesets, linked, summary, unsaved } = await inspect();
        return {
          changesets,
          open: linked && {
            id: linked.meta.id,
            name: linked.meta.name,
            revision: linked.meta.revision,
          },
          pending: { buildings: summary.buildings, trees: summary.trees, unsaved },
        };
      },
      save: (name) =>
        request(() => {
          if (name !== undefined) return store(name);
          const target = activeRef.current?.meta;
          if (!target) throw new Error("No changeset is open. Give a name to save a new one.");
          return store(target.name, target);
        }),
      open: (id, discard) =>
        request(async () => {
          await refuseUnsaved(discard);
          return load(id);
        }),
      close: (discard) =>
        request(async () => {
          await refuseUnsaved(discard);
          clear();
        }),
      remove: (id, revision) => request(() => remove(id, revision)),
    },
  };
}
