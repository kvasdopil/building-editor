import { useRef, useState } from "react";
import { FiX } from "react-icons/fi";
import type { TreeLeaf } from "@/lib/osm/parse";
import { describeTagChange } from "@/lib/trees/tree-edit";
import {
  type AcceptedTreePatch,
  MAX_TREE_CROWN_M,
  MAX_TREE_HEIGHT_M,
  type SelectedTree,
} from "@/lib/trees/tree-mode";
import { HeightDragButton } from "./TagRows";

const LEAF_OPTIONS: readonly { value: TreeLeaf | ""; label: string }[] = [
  { value: "", label: "not set" },
  { value: "broad", label: "broadleaved" },
  { value: "needle", label: "needleleaved" },
  { value: "palm", label: "palm" },
];

function isLeafOption(value: string): value is TreeLeaf | "" {
  return LEAF_OPTIONS.some((option) => option.value === value);
}

interface TreePropsProps {
  tree: SelectedTree;
  /** Change the tree. `save: false` while a drag is still moving. */
  onChange: (patch: AcceptedTreePatch, save?: boolean) => void;
  /** A drag ended: store what it left. */
  onCommit: () => void;
  /** An accepted tree goes back to the proposals; a tree in OSM loses its pending change. */
  onReturn: () => void;
  onClose: () => void;
}

/**
 * What was typed as a length: a number of metres up to `max`, nothing, or
 * null for what is not a length the tree can take.
 */
function typedLength(text: string, max: number): number | "empty" | null {
  const trimmed = text.trim().replace(",", ".");
  if (trimmed === "") return "empty";
  const value = Number(trimmed);
  return Number.isFinite(value) && value > 0 && value <= max ? value : null;
}

/** One length of the tree: a grip to drag it by half metres, and a field to type it. */
function LengthRow({
  tagKey,
  value,
  max,
  onChange,
  onCommit,
}: {
  tagKey: "height" | "diameter_crown";
  value: number;
  /** The most the length can be, metres. */
  max: number;
  onChange: (value: number, save?: boolean) => void;
  onCommit: () => void;
}) {
  const text = value > 0 ? String(Math.round(value * 10) / 10) : "";
  // What is being typed, kept as typed while the field has the focus: "0." is
  // on its way to a length and must not be rewritten from the tree under it.
  const [draft, setDraft] = useState<string | null>(null);
  // A pointer drag stores once, at its end; an arrow key on the grip has no
  // end, so it stores at once.
  const dragging = useRef(false);
  // What is typed and cannot be taken stays in the field, marked, and the tree
  // keeps the value it had.
  const refused = draft !== null && typedLength(draft, max) === null;
  return (
    <li className="flex items-center gap-1.5">
      <HeightDragButton
        tagKey={tagKey}
        value={text}
        edited
        onChange={(next) => onChange(Number(next), !dragging.current)}
        onReset={() => undefined}
        onBeginGesture={() => {
          dragging.current = true;
        }}
        onEndGesture={() => {
          dragging.current = false;
          onCommit();
        }}
      />
      <span className="font-mono text-[11px] text-slate-600">{tagKey}</span>
      <input
        type="text"
        inputMode="decimal"
        value={draft ?? text}
        placeholder="not written"
        aria-label={`${tagKey} in metres`}
        aria-invalid={refused}
        title={refused ? `A number of metres up to ${max}, or nothing` : undefined}
        onFocus={() => setDraft(text)}
        onBlur={() => setDraft(null)}
        onChange={(event) => {
          setDraft(event.target.value);
          const typed = typedLength(event.target.value, max);
          if (typed !== null) onChange(typed === "empty" ? 0 : typed);
        }}
        className={`ml-auto w-20 rounded border px-1.5 py-0.5 text-right text-xs tabular-nums ${
          refused ? "border-red-400 bg-red-50 text-red-700" : "border-slate-200"
        }`}
      />
      <span className="text-[11px] text-slate-400">m</span>
    </li>
  );
}

/**
 * The properties of one tree, an accepted proposal or a tree in OSM: its kind,
 * height and crown width, each changeable before the upload, and the tags the
 * upload will write.
 */
export function TreeProps({ tree, onChange, onCommit, onReturn, onClose }: TreePropsProps) {
  return (
    <section
      aria-label="Selected tree"
      className="flex flex-col gap-1.5 border-t border-slate-100 pt-1.5"
    >
      <header className="flex items-center gap-1.5">
        <h3 className="text-xs font-semibold text-slate-800">Selected tree</h3>
        <span className="text-[11px] text-slate-500">
          {tree.source === "osm" ? `in OSM, ${tree.key}` : `${tree.confidence} confidence`}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close the tree's properties"
          className="ml-auto rounded p-0.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
        >
          <FiX className="h-3.5 w-3.5" aria-hidden />
        </button>
      </header>
      <ul className="flex flex-col gap-1">
        <li className="flex items-center gap-1.5">
          <span className="w-5" aria-hidden />
          <span className="font-mono text-[11px] text-slate-600">leaf_type</span>
          <select
            value={tree.leaf ?? ""}
            aria-label="leaf_type"
            onChange={(event) => {
              const next = event.target.value;
              if (isLeafOption(next)) onChange({ leaf: next === "" ? null : next });
            }}
            className="ml-auto rounded border border-slate-200 px-1 py-0.5 text-xs"
          >
            {LEAF_OPTIONS.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </li>
        <LengthRow
          tagKey="height"
          value={tree.height}
          max={MAX_TREE_HEIGHT_M}
          onChange={(height, save) => onChange({ height }, save)}
          onCommit={onCommit}
        />
        <LengthRow
          tagKey="diameter_crown"
          value={tree.crown}
          max={MAX_TREE_CROWN_M}
          onChange={(crown, save) => onChange({ crown }, save)}
          onCommit={onCommit}
        />
      </ul>
      <p className="font-mono text-[10px] leading-snug break-words text-slate-500">
        {tree.source === "osm" && !tree.edited
          ? "No changes"
          : Object.entries(tree.tags)
              .map(([key, value]) =>
                tree.source === "osm"
                  ? describeTagChange(key, tree.before?.[key], value)
                  : `${key}=${value}`,
              )
              .join(" · ")}
      </p>
      {(tree.source === "accepted" || tree.edited) && (
        <button
          type="button"
          onClick={onReturn}
          className="self-start rounded border border-slate-200 px-1.5 py-0.5 text-[11px] text-slate-600 hover:bg-slate-50"
        >
          {tree.source === "osm" ? "Discard changes" : "Return to proposals"}
        </button>
      )}
    </section>
  );
}
