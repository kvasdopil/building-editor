"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { FiArrowRight, FiEdit2, FiTrash2, FiX, FiXCircle } from "react-icons/fi";
import type { EditMap } from "@/lib/edits";
import type { CreatedPartMap, GeometryEditMap } from "@/lib/geometry-edits";
import type { PendingTreeChanges } from "@/lib/trees/tree-mode";
import { useEscapeKey } from "@/lib/use-escape-key";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  SavedChangesets,
  type SavedChangesetQuestion,
  type SavedChangesetsProps,
} from "./SavedChangesets";
import { ValueEditDialog } from "./ValueEditDialog";
import { WhenNear } from "./WhenNear";

interface ChangeEntry {
  entity: string;
  property: string;
  original?: string;
  pending: string;
  /** A tree whose node is not loaded: what the tag says now is not known. */
  originalUnknown?: boolean;
  /** False for the geometry rows, whose value is not a tag anyone can type. */
  editable: boolean;
  /** Why this row cannot be removed on its own, or null when it can. */
  locked: string | null;
}

interface ChangeGroup {
  entity: string;
  changes: Omit<ChangeEntry, "entity">[];
}

/** How the changes list names each kind of new tree. */
const NEW_TREE_KINDS = [
  ["unspecified", "no leaf type"],
  ["broad", "broadleaved"],
  ["needle", "needleleaved"],
  ["palm", "palm"],
] as const;

/** The changed tags of trees already in OSM, as rows like any other entity's. */
function treeEntries(trees: PendingTreeChanges): ChangeEntry[] {
  return trees.edits.flatMap(({ id, rows, at }) =>
    rows.map((row) => ({
      entity: id,
      ...row,
      originalUnknown: at === undefined,
      // A tree's values are typed in its properties, where they are held to their limits.
      editable: false,
      locked: null,
    })),
  );
}

/** `localeCompare` sets this up again on every call, which thousands of rows add up. */
const { compare: compareText } = new Intl.Collator();

function changeEntries(
  edits: EditMap,
  geometryEdits: GeometryEditMap,
  createdParts: CreatedPartMap,
): ChangeEntry[] {
  const tags = Object.entries(edits).flatMap(([entity, edit]) =>
    Object.entries(edit.changed).map(([property, pending]) => ({
      entity,
      property,
      original: edit.original[property],
      pending,
      editable: true,
      locked: null,
    })),
  );
  const geometries = Object.entries(geometryEdits).map(([entity, override]) => {
    const labels =
      override.kind === "hole"
        ? { original: "building outline", pending: "hole cut" }
        : override.kind === "slice"
          ? { original: "part outline", pending: "part sliced" }
          : override.kind === "add-part"
            ? { original: "building outline", pending: "outline expanded" }
            : override.kind === "add-node"
              ? { original: "footprint", pending: "node added" }
              : override.kind === "glue"
                ? { original: "shared wall", pending: "corner shared" }
                : { original: "footprint", pending: "footprint reshaped" };
    return {
      entity,
      property: "geometry",
      ...labels,
      editable: false,
      locked: null,
    };
  });
  const creations = Object.entries(createdParts).flatMap(([entity, feature]) => [
    {
      entity,
      property: "geometry",
      original: undefined,
      pending: "new building part",
      editable: false,
      // The drawn part *is* this row, so removing it removes the part, which is
      // what the entity action does — with its confirmation.
      locked: "the whole part" as string | null,
    },
    ...Object.entries((feature.properties.tags ?? {}) as Record<string, string>).map(
      ([property, pending]) => ({
        entity,
        property,
        original: undefined,
        pending,
        editable: true,
        // Without it the way is not a building part at all.
        locked: property === "building:part" ? ("what makes this a part" as string | null) : null,
      }),
    ),
  ]);
  const merged = new Map<string, ChangeEntry>();
  // A manual override on a new part replaces that part's generated tag row;
  // it must not appear as a second change for the same property.
  for (const entry of [...creations, ...geometries, ...tags]) {
    const key = `${entry.entity}\u0000${entry.property}`;
    const previous = merged.get(key);
    merged.set(key, { ...entry, original: previous ? previous.original : entry.original });
  }
  return [...merged.values()].sort(
    (a, b) => compareText(a.entity, b.entity) || compareText(a.property, b.property),
  );
}

/** Entities built together as the list scrolls. A few screens of rows, never thousands. */
const BLOCK_ENTITIES = 15;

function inBlocks(groups: ChangeGroup[]): ChangeGroup[][] {
  return Array.from({ length: Math.ceil(groups.length / BLOCK_ENTITIES) }, (_, index) =>
    groups.slice(index * BLOCK_ENTITIES, (index + 1) * BLOCK_ENTITIES),
  );
}

/** About how tall a block's entities are, in the row heights the styles below give. */
const estimatedHeight = (block: ChangeGroup[]) =>
  block.reduce((height, { changes }) => height + 26 + 29 * changes.length, 0);

function groupChanges(entries: ChangeEntry[]): ChangeGroup[] {
  const groups = new Map<string, ChangeGroup["changes"]>();
  for (const { entity, ...change } of entries) {
    const changes = groups.get(entity) ?? [];
    changes.push(change);
    groups.set(entity, changes);
  }
  return [...groups].map(([entity, changes]) => ({ entity, changes }));
}

function Value({ value, muted }: { value?: string; muted?: boolean }) {
  return value === undefined ? (
    <span className="text-slate-400 italic">not set</span>
  ) : (
    <span className={muted ? "text-slate-500" : undefined} title={value}>
      {value}
    </span>
  );
}

const UNDOABLE = "You can undo this action afterward.";

/** One property being retyped in the panel. */
interface PropertyDraft {
  entity: string;
  property: string;
  value: string;
  original: string;
}

/** What the confirm dialog is about: every pending change, or one entity's. */
type ConfirmTarget = { all: true } | { entity: string } | { newTrees: true };

/**
 * What discarding an entity's changes does. A part drawn in this session exists
 * only as a pending change, so discarding it deletes the part; an upstream entity
 * keeps existing and only loses its overrides.
 */
function entityAction(entity: string, createdParts: CreatedPartMap): string {
  return entity in createdParts ? "Delete new part" : "Revert every change on";
}

/** The trees mode's side of the list: what it shows and what its rows do. */
export interface TreeChangesProps {
  pending: PendingTreeChanges;
  /** Show a changed tree on the map with its properties open. */
  onNavigate: (id: string) => void;
  /** Drop the whole pending change to one tree in OSM. */
  onDiscard: (id: string) => void;
  /** Drop what a pending change says about one tag. */
  onRemoveTag: (id: string, tag: string) => void;
  /** Return every accepted tree to the proposals. */
  onClearAdded: () => void;
  /** Open the review that uploads the trees, in a changeset of their own. */
  onSubmit: () => void;
}

/** Left drawer for reviewing and navigating to pending tag overrides. */
export function ChangesSidebar({
  open,
  selectedId,
  edits,
  geometryEdits,
  createdParts,
  geometryRevertReason,
  trees,
  saved,
  onClose,
  onNavigate,
  onRevertEntity,
  onRemoveProperty,
  onEditProperty,
  onRevertAll,
  onSubmit,
}: {
  open: boolean;
  selectedId: string | null;
  edits: EditMap;
  geometryEdits: GeometryEditMap;
  createdParts: CreatedPartMap;
  geometryRevertReason: (entity: string) => string | null;
  trees: TreeChangesProps;
  /** The changesets kept on the server, and what the pending changes are to them. */
  saved: SavedChangesetsProps;
  onClose: () => void;
  onNavigate: (entity: string) => void;
  /** Discard everything pending on one entity, the drawn part itself included. */
  onRevertEntity: (entity: string) => void;
  /** Drop one pending property: revert an override, or unset a drawn part's tag. */
  onRemoveProperty: (entity: string, property: string) => void;
  /** Change what one pending property will be written as. */
  onEditProperty: (entity: string, property: string, value: string) => void;
  onRevertAll: () => void;
  onSubmit: () => void;
}) {
  // The confirm dialog covers either every change or one entity's changes.
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(null);
  const [savedQuestion, setSavedQuestion] = useState<SavedChangesetQuestion | null>(null);
  const [editing, setEditing] = useState<PropertyDraft | null>(null);
  const buildingEntries = useMemo(
    () => changeEntries(edits, geometryEdits, createdParts),
    [createdParts, edits, geometryEdits],
  );
  const entries = useMemo(
    () => [...buildingEntries, ...treeEntries(trees.pending)],
    [buildingEntries, trees.pending],
  );
  const groups = useMemo(() => groupChanges(entries), [entries]);
  const blocks = useMemo(() => inBlocks(groups), [groups]);
  const listRef = useRef<HTMLDivElement>(null);
  const entityCount = groups.length;
  const treeIds = useMemo(() => new Set(trees.pending.edits.map(({ id }) => id)), [trees.pending]);
  /** The changed trees whose node is loaded, which are the ones the map can go to. */
  const loadedTreeIds = useMemo(
    () => new Set(trees.pending.edits.filter(({ at }) => at).map(({ id }) => id)),
    [trees.pending],
  );
  const newTrees = NEW_TREE_KINDS.map(([kind, label]) => ({
    label,
    count: trees.pending.added[kind],
  })).filter(({ count }) => count > 0);
  const newTreeCount = newTrees.reduce((sum, { count }) => sum + count, 0);
  const treeCount = newTreeCount + treeIds.size;
  const confirmNewTrees = confirmTarget !== null && "newTrees" in confirmTarget;
  const confirmEntity = confirmTarget && "entity" in confirmTarget ? confirmTarget.entity : null;
  const confirmCount = entries.filter((entry) => entry.entity === confirmEntity).length;

  useEscapeKey(
    open && editing === null,
    useCallback(() => {
      if (confirmTarget !== null) setConfirmTarget(null);
      else if (savedQuestion !== null) setSavedQuestion(null);
      else onClose();
    }, [confirmTarget, onClose, savedQuestion]),
  );

  if (!open) return null;

  const renderGroup = (group: ChangeGroup, place: number) => {
    const selected = group.entity === selectedId;
    const revertBlocked = geometryRevertReason(group.entity);
    return (
      <li
        key={group.entity}
        aria-posinset={place}
        aria-setsize={entityCount}
        className={`border-b border-slate-200 ${
          selected ? "border-l-4 border-l-violet-700 bg-violet-50" : ""
        }`}
      >
        <div
          className={`flex items-stretch border-b ${
            selected ? "border-violet-300 bg-violet-200" : "border-slate-200 bg-slate-50"
          }`}
        >
          <a
            href={`#${group.entity}`}
            title={
              treeIds.has(group.entity) && !loadedTreeIds.has(group.entity)
                ? "Not loaded: move the map to this tree to see or change it"
                : undefined
            }
            onClick={(event) => {
              // A tree is a node, which the hash resolver does not open:
              // its link never leaves the page, and goes nowhere while
              // the node is not loaded.
              if (treeIds.has(group.entity)) {
                event.preventDefault();
                if (!loadedTreeIds.has(group.entity)) return;
                onClose();
                trees.onNavigate(group.entity);
                return;
              }
              if (
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              onClose();
              // Real OSM ids follow their ordinary hash link. A newly
              // drawn part has no upstream id for the hash resolver, so
              // select that local entity directly as well.
              if (group.entity in createdParts) {
                event.preventDefault();
                onNavigate(group.entity);
              }
            }}
            aria-current={selected ? "location" : undefined}
            className="group flex min-w-0 flex-1 items-center gap-1.5 px-4 py-1 text-[11px] transition-colors hover:bg-violet-50"
          >
            <span
              className={`truncate font-mono font-medium decoration-violet-300 underline-offset-2 group-hover:text-violet-900 group-hover:underline ${
                selected ? "text-violet-950" : "text-violet-700"
              }`}
            >
              {group.entity}
            </span>
            <span className="shrink-0 text-slate-400" aria-hidden>
              ·
            </span>
            <span className="shrink-0 text-slate-500">
              {group.changes.length} {group.changes.length === 1 ? "change" : "changes"}
            </span>
            {selected && (
              <span className="rounded bg-violet-700 px-1 py-px text-[10px] font-semibold tracking-wide text-white uppercase">
                Selected
              </span>
            )}
            <FiArrowRight
              className="ml-auto h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform group-hover:translate-x-0.5 group-hover:text-violet-700"
              aria-hidden
            />
          </a>
          <button
            type="button"
            onClick={() => setConfirmTarget({ entity: group.entity })}
            disabled={revertBlocked !== null}
            aria-label={`${entityAction(group.entity, createdParts)} ${group.entity}`}
            title={revertBlocked ?? `${entityAction(group.entity, createdParts)} ${group.entity}`}
            className={`border-l px-2 text-slate-400 transition-colors enabled:hover:bg-rose-50 enabled:hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-40 ${
              selected ? "border-violet-300" : "border-slate-200"
            }`}
          >
            <FiTrash2 className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
        {revertBlocked && <p className="px-4 py-1.5 text-[11px] text-slate-500">{revertBlocked}</p>}
        <table className="w-full table-fixed text-xs">
          <tbody>
            {group.changes.map((change) => (
              <tr
                key={change.property}
                className="group border-b border-slate-100 align-top last:border-0"
              >
                <th
                  scope="row"
                  className="w-2/5 px-4 py-1.5 text-left font-medium break-words text-slate-500"
                  title={change.property}
                >
                  {change.property}
                </th>
                <td className="px-4 py-1.5 break-words text-slate-900">
                  <span className="flex flex-wrap items-center gap-1.5">
                    {!change.originalUnknown && (
                      <>
                        <Value value={change.original} muted />
                        <span className="text-slate-400" aria-hidden>
                          →
                        </span>
                      </>
                    )}
                    <span
                      className="rounded bg-amber-100 px-1 font-semibold text-amber-900"
                      title={
                        change.originalUnknown
                          ? "Pending — the tree is not loaded, so what OSM has is not known"
                          : `Pending — OSM has ${change.original ?? "no value"}`
                      }
                    >
                      {change.pending === "" ? (
                        <span className="italic">not set</span>
                      ) : (
                        change.pending
                      )}
                    </span>
                    {change.editable && (
                      <button
                        type="button"
                        onClick={() =>
                          setEditing({
                            entity: group.entity,
                            property: change.property,
                            value: change.pending,
                            original: change.pending,
                          })
                        }
                        aria-label={`Edit ${change.property}`}
                        title={`Edit ${change.property}`}
                        className="text-slate-400 opacity-0 transition-opacity group-hover:opacity-100 hover:text-violet-700 focus:opacity-100"
                      >
                        <FiEdit2 className="h-3.5 w-3.5" aria-hidden />
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={
                        change.locked !== null ||
                        (change.property === "geometry" && revertBlocked !== null)
                      }
                      onClick={() =>
                        treeIds.has(group.entity)
                          ? trees.onRemoveTag(group.entity, change.property)
                          : onRemoveProperty(group.entity, change.property)
                      }
                      aria-label={`Remove ${change.property} from the changeset`}
                      title={
                        change.property === "geometry" && revertBlocked
                          ? revertBlocked
                          : change.locked
                            ? `Cannot be removed on its own — it is ${change.locked}. Use the entity action instead.`
                            : change.original === undefined
                              ? `Drop ${change.property} from the changeset`
                              : `Revert to ${change.original}`
                      }
                      className={
                        change.locked !== null
                          ? "cursor-not-allowed text-slate-200"
                          : "text-slate-400 transition-colors hover:text-rose-600"
                      }
                    >
                      <FiXCircle className="h-4 w-4" aria-hidden />
                    </button>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </li>
    );
  };

  return (
    <aside
      id="changes-sidebar"
      aria-labelledby="changes-title"
      className="absolute inset-y-0 left-0 z-40 flex w-full max-w-md flex-col border-r border-slate-200 bg-white shadow-2xl"
    >
      <header className="flex items-center gap-2 border-b border-slate-200 px-3 py-1.5">
        <div className="min-w-0">
          <h2 id="changes-title" className="truncate text-sm font-semibold text-slate-900">
            Pending changes
          </h2>
          <p className="truncate text-[11px] text-slate-500">
            {(entries.length > 0 || newTreeCount === 0) && (
              <>
                {entries.length} {entries.length === 1 ? "property" : "properties"}
                <span aria-hidden> · </span>
                {entityCount} OSM {entityCount === 1 ? "entity" : "entities"}
              </>
            )}
            {entries.length > 0 && newTreeCount > 0 && <span aria-hidden> · </span>}
            {newTreeCount > 0 && `${newTreeCount} new ${newTreeCount === 1 ? "tree" : "trees"}`}
          </p>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {entries.length + newTreeCount > 0 && (
            <button
              type="button"
              onClick={() => setConfirmTarget({ all: true })}
              className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-rose-600 hover:bg-rose-50"
            >
              Revert all
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close changes sidebar"
            className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
          >
            <FiX className="h-4 w-4" aria-hidden />
          </button>
        </div>
      </header>

      <SavedChangesets {...saved} question={savedQuestion} onAsk={setSavedQuestion} />

      <div ref={listRef} className="flex-1 overflow-y-auto">
        {groups.length === 0 && newTreeCount === 0 && (
          <p className="px-4 py-1.5 text-[11px] text-slate-500">Nothing is pending.</p>
        )}
        {newTreeCount > 0 && (
          <section className="border-b border-slate-200">
            <div className="flex items-stretch border-b border-slate-200 bg-slate-50">
              <p className="flex min-w-0 flex-1 items-center gap-1.5 px-4 py-1 text-[11px]">
                <span className="truncate font-medium text-violet-700">New trees</span>
                <span className="shrink-0 text-slate-400" aria-hidden>
                  ·
                </span>
                <span className="shrink-0 text-slate-500">
                  {newTreeCount} accepted from the laser scan
                </span>
              </p>
              <button
                type="button"
                onClick={() => setConfirmTarget({ newTrees: true })}
                aria-label="Return every accepted tree to the proposals"
                title="Return every accepted tree to the proposals"
                className="border-l border-slate-200 px-2 text-slate-400 transition-colors hover:bg-rose-50 hover:text-rose-600"
              >
                <FiTrash2 className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
            <table className="w-full table-fixed text-xs">
              <tbody>
                {newTrees.map(({ label, count }) => (
                  <tr key={label} className="border-b border-slate-100 last:border-0">
                    <th
                      scope="row"
                      className="w-2/5 px-4 py-1.5 text-left font-medium text-slate-500"
                    >
                      {label}
                    </th>
                    <td className="px-4 py-1.5 text-slate-900">
                      <span className="rounded bg-amber-100 px-1 font-semibold text-amber-900">
                        {count} new
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
        {/* Each entity says its place among all of them, since not all are built. */}
        {blocks.map((block, index) => (
          // By place, not by entity: a discarded entity moves the rest up one.
          <WhenNear
            key={index}
            scroller={listRef}
            estimatedHeight={estimatedHeight(block)}
            contents={block.map(({ entity, changes }) => `${entity} ${changes.length}`).join()}
            always={index === 0 || index === blocks.length - 1}
          >
            {() =>
              block.map((group, place) => renderGroup(group, index * BLOCK_ENTITIES + place + 1))
            }
          </WhenNear>
        ))}
      </div>

      <footer className="flex flex-col gap-1.5 border-t border-slate-200 bg-slate-50 px-3 py-2">
        {(buildingEntries.length > 0 || treeCount === 0) && (
          <button
            type="button"
            onClick={onSubmit}
            disabled={buildingEntries.length === 0}
            className={`w-full rounded-lg px-3.5 py-2 text-sm font-semibold ${
              buildingEntries.length > 0
                ? "bg-violet-700 text-white hover:bg-violet-800"
                : "cursor-not-allowed bg-slate-200 text-slate-500"
            }`}
          >
            Review &amp; submit {treeCount > 0 ? "buildings" : "to OSM"}
          </button>
        )}
        {treeCount > 0 && (
          <button
            type="button"
            onClick={trees.onSubmit}
            className="w-full rounded-lg bg-violet-700 px-3.5 py-2 text-sm font-semibold text-white hover:bg-violet-800"
          >
            Review &amp; submit {treeCount} {treeCount === 1 ? "tree" : "trees"}
          </button>
        )}
        <p className="text-center text-[11px] text-slate-500">
          {treeCount > 0 && buildingEntries.length > 0
            ? "Buildings and trees go in a changeset each. Either review shows it before anything is sent."
            : "Shows the changeset before anything is sent."}
        </p>
      </footer>

      {editing && (
        <ValueEditDialog
          title={`Edit ${editing.property}`}
          subtitle={editing.entity}
          value={editing.value}
          onChange={(value) => setEditing((current) => (current ? { ...current, value } : current))}
          error={editing.value.trim() === "" ? "A value is needed; remove the row instead." : null}
          unchanged={editing.value.trim() === editing.original.trim()}
          onCancel={() => setEditing(null)}
          onApply={() => {
            onEditProperty(editing.entity, editing.property, editing.value.trim());
            setEditing(null);
          }}
        />
      )}

      <ConfirmDialog
        open={confirmTarget !== null}
        tone="danger"
        title={
          confirmNewTrees
            ? "Return every accepted tree?"
            : confirmEntity === null
              ? "Revert all pending changes?"
              : `${entityAction(confirmEntity, createdParts)} ${confirmEntity}?`
        }
        confirmLabel={
          confirmNewTrees ? "Return all" : confirmEntity === null ? "Revert all" : "Discard"
        }
        onCancel={() => setConfirmTarget(null)}
        onConfirm={() => {
          if (confirmNewTrees) {
            trees.onClearAdded();
          } else if (confirmEntity === null) {
            onRevertAll();
            onClose();
          } else if (treeIds.has(confirmEntity)) {
            trees.onDiscard(confirmEntity);
          } else {
            onRevertEntity(confirmEntity);
          }
          setConfirmTarget(null);
        }}
      >
        {confirmNewTrees ? (
          <p>
            This will return {newTreeCount} accepted {newTreeCount === 1 ? "tree" : "trees"} to the
            proposals, with the kind, height and crown width given to them. This is not part of
            undo.
          </p>
        ) : confirmEntity === null ? (
          <p>
            This will{" "}
            {[
              entries.length > 0 &&
                `discard ${entries.length} pending ${entries.length === 1 ? "change" : "changes"} across ${entityCount} OSM ${entityCount === 1 ? "entity" : "entities"}`,
              newTreeCount > 0 &&
                `return ${newTreeCount} accepted ${newTreeCount === 1 ? "tree" : "trees"} to the proposals`,
            ]
              .filter(Boolean)
              .join(", and ")}
            .{" "}
            {treeCount === 0
              ? UNDOABLE
              : buildingEntries.length > 0
                ? "Building changes can be undone afterward; trees cannot."
                : "This is not part of undo."}
          </p>
        ) : (
          <p>
            This will discard {confirmCount} pending {confirmCount === 1 ? "change" : "changes"} on{" "}
            <span className="font-mono">{confirmEntity}</span>
            {confirmEntity in createdParts ? ", removing the drawn part itself" : ""}.{" "}
            {treeIds.has(confirmEntity) ? "This is not part of undo." : UNDOABLE}
          </p>
        )}
      </ConfirmDialog>
    </aside>
  );
}
