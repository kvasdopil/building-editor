"use client";

import { useState } from "react";
import { FiSave, FiTrash2 } from "react-icons/fi";
import type { ChangesetMeta } from "@/lib/changesets/meta";
import { MAX_NAME_LENGTH } from "@/lib/changesets/meta";
import { type ChangesetsApi, isUnsaved, linkedIn } from "@/lib/changesets/use-changesets";
import type { OsmAuth } from "@/lib/osm/use-osm-auth";
import { ConfirmDialog } from "./ConfirmDialog";
import { pluralize } from "@/lib/osm/changeset-comment";
import { Account } from "./SubmitDialog";

/** A press that would lose something, waiting for a second one. */
export type SavedChangesetQuestion =
  | { action: "open" | "delete"; changeset: ChangesetMeta }
  | { action: "close" };

export interface SavedChangesetsProps {
  auth: OsmAuth;
  changesets: ChangesetsApi;
  /** Pending changes, buildings and trees together. */
  pendingCount: number;
  /** Fingerprint of the pending changes; read only while a changeset is active. */
  fingerprint: string;
  /** False while the editor is still reading what it had stored. */
  ready: boolean;
}

const BUTTON =
  "rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50";

const savedAt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function contents({ buildings, trees, updatedAt }: ChangesetMeta): string {
  return [
    buildings > 0 && pluralize(buildings, "building change"),
    trees > 0 && pluralize(trees, "tree change"),
    savedAt.format(updatedAt),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The part of the Changes sidebar that keeps pending changes on the server
 * without sending them to OSM. The question is held by the sidebar, whose
 * Escape has to answer it before it closes anything.
 */
export function SavedChangesets({
  auth,
  changesets,
  pendingCount,
  fingerprint,
  ready,
  question,
  onAsk,
}: SavedChangesetsProps & {
  question: SavedChangesetQuestion | null;
  onAsk: (question: SavedChangesetQuestion | null) => void;
}) {
  const [name, setName] = useState("");
  const { saved, error } = changesets;
  // Both are null while signed out.
  const active = linkedIn(saved, changesets.active);
  const unsaved = isUnsaved(pendingCount > 0, active, fingerprint);
  const blocked = changesets.busy || !ready;

  const open = (changeset: ChangesetMeta) => {
    if (unsaved) onAsk({ action: "open", changeset });
    else void changesets.open(changeset.id);
  };

  const ask = (): { title: string; confirmLabel: string; body: string; run: () => unknown } => {
    const discarded =
      "The pending changes are not saved, and will be discarded. This cannot be undone.";
    switch (question?.action) {
      case "delete":
        return {
          title: `Delete “${question.changeset.name}”?`,
          confirmLabel: "Delete",
          body: "It is removed from the server and cannot be brought back. Changes that are open in the editor stay there.",
          run: () => changesets.remove(question.changeset),
        };
      case "open":
        return {
          title: `Open “${question.changeset.name}”?`,
          confirmLabel: "Discard and open",
          body: discarded,
          run: () => changesets.open(question.changeset.id),
        };
      default:
        return {
          title: "Close without saving?",
          confirmLabel: "Discard",
          body: discarded,
          run: () => changesets.close(),
        };
    }
  };
  const asked = ask();

  return (
    <section
      aria-label="Saved changesets"
      className="max-h-1/2 shrink-0 space-y-2 overflow-y-auto border-b border-slate-200 px-3 py-2 text-xs"
    >
      <h3 className="font-semibold text-slate-900">Saved changesets</h3>
      {auth.status !== "signed-in" && (
        <>
          <p className="text-[11px] text-slate-500">
            Log in to save changes on the server without submitting them to OSM.
          </p>
          <Account auth={auth} />
        </>
      )}

      {active && (
        <div className="flex items-center gap-1.5 rounded-lg border border-violet-200 bg-violet-50 px-2 py-1.5">
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold text-violet-900" title={active.meta.name}>
              {active.meta.name}
            </p>
            <p className="text-[11px] text-slate-500">
              {pendingCount === 0 ? "Nothing pending" : unsaved ? "Unsaved changes" : "Saved"}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void changesets.save()}
            disabled={blocked || !unsaved}
            className={BUTTON}
          >
            Save
          </button>
          <button
            type="button"
            onClick={() => (unsaved ? onAsk({ action: "close" }) : void changesets.close())}
            disabled={blocked}
            title="Clear these changes from the map; the changeset stays saved"
            className={BUTTON}
          >
            Close
          </button>
        </div>
      )}

      {saved && pendingCount > 0 && (
        <form
          className="flex gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void changesets.saveAs(name.trim()).then((done) => {
              if (done) setName("");
            });
          }}
        >
          <input
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={MAX_NAME_LENGTH}
            aria-label="Name of the new changeset"
            placeholder="Name of the new changeset"
            className="min-w-0 flex-1 rounded-md border border-slate-300 px-2 py-1 text-slate-900 outline-none focus:border-violet-500"
          />
          <button
            type="submit"
            disabled={blocked || name.trim() === ""}
            className={`${BUTTON} flex items-center gap-1`}
          >
            <FiSave className="h-3.5 w-3.5" aria-hidden />
            {active ? "Save as new" : "Save"}
          </button>
        </form>
      )}

      {error && (
        <p role="alert" className="text-[11px] text-rose-700">
          {error}
        </p>
      )}

      {auth.status === "signed-in" && !saved && !error && (
        <p className="text-[11px] text-slate-500">Loading…</p>
      )}
      {saved?.length === 0 && (
        <p className="text-[11px] text-slate-500">
          Nothing saved yet. A saved changeset is kept on the server, only for you, until you submit
          or delete it.
        </p>
      )}
      {saved && saved.length > 0 && (
        <ul className="divide-y divide-slate-100">
          {saved.map((changeset) => (
            <li key={changeset.id} className="flex items-center gap-1.5 py-1">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-slate-900" title={changeset.name}>
                  {changeset.name}
                </p>
                <p className="truncate text-[11px] text-slate-500">{contents(changeset)}</p>
              </div>
              <button
                type="button"
                onClick={() => open(changeset)}
                disabled={blocked}
                aria-label={`Open ${changeset.name}`}
                className={BUTTON}
              >
                {changeset.id === active?.meta.id ? "Reopen" : "Open"}
              </button>
              <button
                type="button"
                onClick={() => onAsk({ action: "delete", changeset })}
                disabled={blocked}
                aria-label={`Delete ${changeset.name}`}
                title={`Delete ${changeset.name}`}
                className="rounded-md p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50"
              >
                <FiTrash2 className="h-3.5 w-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}

      <ConfirmDialog
        open={question !== null}
        tone="danger"
        title={asked.title}
        confirmLabel={asked.confirmLabel}
        onCancel={() => onAsk(null)}
        onConfirm={() => {
          onAsk(null);
          asked.run();
        }}
      >
        <p>{asked.body}</p>
      </ConfirmDialog>
    </section>
  );
}
