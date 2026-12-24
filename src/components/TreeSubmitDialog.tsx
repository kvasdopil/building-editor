"use client";

import { useMemo, useState } from "react";
import { FiUploadCloud, FiX } from "react-icons/fi";
import { errorIn } from "@/lib/json-request";
import type { OsmAuth } from "@/lib/osm/use-osm-auth";
import type { UploadResult } from "@/lib/osm/upload";
import { changesetTagProblems } from "@/lib/osm/changeset-tags";
import { useEscapeKey } from "@/lib/use-escape-key";
import {
  buildTreeChangeset,
  countTreeKinds,
  isUploadResult,
  uploadedEdits,
  uploadedTrees,
} from "@/lib/trees/tree-changeset";
import { describeTagChange } from "@/lib/trees/tree-edit";
import type { TreeUploadCandidates } from "@/lib/trees/tree-mode";
import { Account, DEFAULT_SOURCE } from "./SubmitDialog";

interface TreeSubmitDialogProps {
  auth: OsmAuth;
  /** The accepted trees, sorted for upload. The dialog is mounted for one review of them. */
  candidates: TreeUploadCandidates;
  onClose: () => void;
  /** The upload was refused and nothing was written, while it held changed trees. */
  onRefused: () => void;
  /**
   * The trees that are in OSM now, with the node id each was given, and the
   * changed ones with the version each now has.
   */
  onUploaded: (
    trees: { key: string; nodeId: number }[],
    edited: {
      id: string;
      version: number;
      tags: Record<string, string>;
      lon: number;
      lat: number;
    }[],
  ) => void;
}

const KIND_LABELS = {
  unspecified: "no leaf type",
  broad: "broadleaved",
  needle: "needleleaved",
  palm: "palm",
} as const;

const plural = (count: number) => `${count} ${count === 1 ? "tree" : "trees"}`;

/** "3 new trees and 2 changed trees", with whichever part is empty left out. */
function summary(added: number, changed: number): string {
  const parts = [
    added > 0 ? `${added} new ${added === 1 ? "tree" : "trees"}` : null,
    changed > 0 ? `${changed} changed ${changed === 1 ? "tree" : "trees"}` : null,
  ].filter((part) => part !== null);
  return parts.length > 0 ? parts.join(" and ") : "no trees";
}

/**
 * The review before accepted trees are uploaded: how many of each kind, the
 * account they will be attributed to, and the changeset's comment and source.
 */
export function TreeSubmitDialog({
  auth,
  candidates,
  onClose,
  onRefused,
  onUploaded,
}: TreeSubmitDialogProps) {
  const trees = candidates.ready;
  const changeset = useMemo(
    () => buildTreeChangeset(trees, candidates.edits),
    [trees, candidates.edits],
  );
  const changed = changeset.modified.size;
  const count = changeset.keys.size;
  const total = count + changed;
  const [comment, setComment] = useState(
    [
      count > 0 ? `Add ${plural(count)} found in the laser scan and reviewed` : null,
      changed > 0
        ? `${count > 0 ? "update" : "Update"} leaf type, height or crown width of ${plural(changed)}`
        : null,
    ]
      .filter((part) => part !== null)
      .join("; "),
  );
  // The laser scan is the source of new trees. A change to a tree in OSM comes
  // from wherever the user got the value, which only they can say.
  const [source, setSource] = useState(count > 0 ? DEFAULT_SOURCE : "");
  /** The real OSM asks twice: an upload there can be reverted, never unpublished. */
  const [confirming, setConfirming] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  /**
   * The upload was sent and nothing usable came back, so it may have landed.
   * Sending it again could add every tree twice: nothing in a new node
   * conflicts with its copy. The review stops here until somebody has looked.
   */
  const [unanswered, setUnanswered] = useState(false);
  const [uploaded, setUploaded] = useState<
    (UploadResult & { trees: number; edited: number }) | null
  >(null);

  useEscapeKey(!uploading, onClose);

  const kinds = countTreeKinds(trees.slice(0, count));
  const tagProblems = changesetTagProblems({ comment, source });
  const blocked = unanswered
    ? "Check your changesets before uploading again."
    : total === 0
      ? "No tree here can be uploaded."
      : auth.status === "loading"
        ? "Checking your OpenStreetMap session…"
        : auth.status !== "signed-in"
          ? "Sign in to OpenStreetMap to upload."
          : (tagProblems.comment ?? tagProblems.source);

  const upload = async () => {
    if (blocked !== null || uploading) return;
    if (auth.production && !confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    setUploading(true);
    setUploadError(null);
    try {
      const response = await fetch("/api/osm/changeset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: changeset.plan, comment, source }),
      });
      const body: unknown = await response.json().catch(() => null);
      const refused = response.ok ? null : errorIn(body);
      if (refused !== null) {
        // Our route said why, which it only does when nothing was written.
        setUploadError(refused);
        if (changed > 0) onRefused();
      } else if (response.ok && isUploadResult(body)) {
        const created = uploadedTrees(changeset, body);
        const edited = uploadedEdits(changeset, body);
        setUploaded({ ...body, trees: created.length, edited: edited.length });
        onUploaded(created, edited);
      } else {
        setUnanswered(true);
      }
    } catch {
      setUnanswered(true);
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        aria-label="Close tree upload"
        onClick={uploading ? undefined : onClose}
        className="absolute inset-0 bg-slate-950/45"
      />
      <dialog
        open
        aria-modal="true"
        aria-labelledby="tree-submit-title"
        className="relative m-0 flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-slate-200 bg-white p-0 shadow-2xl"
      >
        <header className="flex items-start justify-between gap-4 border-b border-slate-200 px-5 py-3">
          <div>
            <h2 id="tree-submit-title" className="text-lg font-semibold text-slate-900">
              {uploaded ? "Trees uploaded to OpenStreetMap" : "Submit trees to OpenStreetMap"}
            </h2>
            <p className="text-xs text-slate-500">
              {uploaded
                ? `Changeset ${uploaded.changesetId} on ${uploaded.host}`
                : `${summary(count, changed)}. A new tree is a natural=tree node with its height and diameter_crown; a changed one keeps every other tag it has.`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={uploading}
            aria-label="Close tree upload"
            className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-40"
          >
            <FiX className="h-5 w-5" aria-hidden />
          </button>
        </header>

        {uploaded ? (
          <div className="space-y-3 px-5 py-4 text-sm text-slate-700">
            <p>
              {summary(uploaded.trees, uploaded.edited)} written. New trees are drawn as mapped
              trees from now on, and stop being proposed.
            </p>
            <a
              href={`https://${uploaded.host}/changeset/${uploaded.changesetId}`}
              target="_blank"
              rel="noreferrer"
              className="font-semibold text-violet-700 hover:underline"
            >
              Open changeset {uploaded.changesetId}
            </a>
          </div>
        ) : (
          <div className="space-y-3 overflow-y-auto px-5 py-4 text-sm text-slate-700">
            <ul className="grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs">
              {(["unspecified", "broad", "needle", "palm"] as const)
                .filter((kind) => kinds[kind] > 0)
                .map((kind) => (
                  <li key={kind} className="flex justify-between">
                    <span>{KIND_LABELS[kind]}</span>
                    <span className="tabular-nums">{kinds[kind]}</span>
                  </li>
                ))}
            </ul>
            {candidates.edits.length > 0 && (
              <div className="text-xs">
                <p className="font-semibold text-slate-600">Changed in OpenStreetMap</p>
                <ul className="max-h-32 overflow-y-auto font-mono text-[11px] text-slate-600">
                  {candidates.edits.slice(0, changed).map((edit) => (
                    <li key={edit.id}>
                      {edit.id}:{" "}
                      {Object.entries(edit.changes)
                        .map(([key, value]) => describeTagChange(key, edit.before[key], value))
                        .join(", ")}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {candidates.uncheckedEdits > 0 && (
              <p className="text-xs text-amber-700">
                {plural(candidates.uncheckedEdits)} with a change left out: the tree is not in the
                map data loaded now. Go to it and submit from there.
              </p>
            )}
            {candidates.unchecked > 0 && (
              <p className="text-xs text-amber-700">
                {plural(candidates.unchecked)} left out: the map data around them is not loaded, so
                nothing says whether they have been mapped since. Go to them and submit from there.
              </p>
            )}
            {candidates.alreadyMapped > 0 && (
              <p className="text-xs text-amber-700">
                {plural(candidates.alreadyMapped)} dropped: OpenStreetMap already has a tree there.
              </p>
            )}
            {changeset.remaining > 0 && (
              <p className="text-xs text-amber-700">
                A changeset holds 10,000 elements. The other {plural(changeset.remaining)} stay for
                the next upload.
              </p>
            )}
            <Account auth={auth} />
            <label className="block text-xs font-semibold text-slate-600">
              Comment
              <input
                type="text"
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                aria-invalid={tagProblems.comment !== null}
                aria-describedby={tagProblems.comment ? "tree-comment-problem" : undefined}
                className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm font-normal text-slate-900 aria-invalid:border-rose-400 aria-invalid:bg-rose-50"
              />
            </label>
            {tagProblems.comment && (
              <p id="tree-comment-problem" className="text-xs font-medium text-rose-700">
                {tagProblems.comment}
              </p>
            )}
            <label className="block text-xs font-semibold text-slate-600">
              Source
              <input
                type="text"
                value={source}
                onChange={(event) => setSource(event.target.value)}
                aria-invalid={tagProblems.source !== null}
                aria-describedby={tagProblems.source ? "tree-source-problem" : undefined}
                className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm font-normal text-slate-900 aria-invalid:border-rose-400 aria-invalid:bg-rose-50"
              />
            </label>
            {tagProblems.source && (
              <p id="tree-source-problem" className="text-xs font-medium text-rose-700">
                {tagProblems.source}
              </p>
            )}
            {unanswered && (
              <p role="alert" className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">
                The upload was sent, but no answer came back, so it may or may not have landed. Look
                at your changesets on {auth.host} before trying again: sending new trees twice would
                add each of them twice. If the changeset is there, reload the page and clear the
                accepted trees it covers.
              </p>
            )}
            {uploadError && (
              <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-800">
                {uploadError}
                {changed > 0 &&
                  " Nothing was written. If a changed tree was edited by someone else since it was read, it is being read again now: close this review and submit again, or discard that change."}
              </p>
            )}
          </div>
        )}

        <footer className="flex items-center justify-between gap-3 border-t border-slate-200 px-5 py-3">
          <p className="text-xs text-slate-500">
            {uploaded
              ? ""
              : (blocked ??
                (auth.production
                  ? `Uploads to ${auth.host} are public and attributed to ${auth.user?.name ?? "this account"}.`
                  : `Uploading to ${auth.host}.`))}
          </p>
          {uploaded ? (
            <button
              type="button"
              onClick={onClose}
              className="rounded-md bg-slate-900 px-3 py-1.5 text-sm font-semibold text-white hover:bg-slate-700"
            >
              Done
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void upload()}
              disabled={blocked !== null || uploading}
              className="flex shrink-0 items-center gap-1.5 rounded-md bg-violet-700 px-3 py-1.5 text-sm font-semibold text-white hover:bg-violet-800 disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              <FiUploadCloud className="h-4 w-4" aria-hidden />
              {uploading
                ? "Uploading…"
                : confirming
                  ? `Confirm: write ${plural(total)} to the public map`
                  : `Upload ${plural(total)}`}
            </button>
          )}
        </footer>
      </dialog>
    </div>
  );
}
