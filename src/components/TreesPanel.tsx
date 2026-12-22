import { useState } from "react";
import { FiCheck, FiChevronDown, FiUploadCloud } from "react-icons/fi";
import {
  type AcceptedTreePatch,
  type TreeBrushMode,
  type TreeFilter,
  type TreeModeState,
  TREE_CONFIDENCES,
} from "@/lib/trees/tree-mode";
import { TreeProps } from "./TreeProps";

const CONFIDENCE_LABELS = { high: "High", medium: "Medium", low: "Low" } as const;

/** The map's own marks, redrawn small for the legend. */
function Mark({
  shape,
  fill,
  stroke,
}: {
  shape: "down" | "up" | "palm";
  fill: string;
  stroke: string;
}) {
  const points =
    shape === "down" ? "1,2 13,2 7,13" : shape === "up" ? "1,12 13,12 7,1" : "7,1 13,7 7,13 1,7";
  return (
    <svg viewBox="0 0 14 14" className="h-3 w-3 shrink-0" aria-hidden>
      <polygon
        points={points}
        fill={fill}
        stroke={stroke}
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** The brush's modes, in menu order: what each does and the mark it leaves. */
const BRUSH_MODES: readonly {
  mode: TreeBrushMode;
  label: string;
  title: string;
  shape?: "down" | "up" | "palm";
}[] = [
  {
    mode: "approve",
    label: "Approve",
    title: "Accept every proposal the brush touches, without saying what kind of tree it is",
  },
  {
    mode: "broad",
    label: "Leaf",
    title: "Accept as broadleaved, and make accepted trees under the brush broadleaved",
    shape: "down",
  },
  {
    mode: "needle",
    label: "Cone",
    title: "Accept as conifers, and make accepted trees under the brush conifers",
    shape: "up",
  },
  {
    mode: "palm",
    label: "Palm",
    title: "Accept as palms, and make accepted trees under the brush palms",
    shape: "palm",
  },
];

function BrushModeIcon({ shape, active }: { shape?: "down" | "up" | "palm"; active: boolean }) {
  if (!shape) return <FiCheck className="h-3 w-3 shrink-0" aria-hidden />;
  return active ? (
    <Mark shape={shape} fill="#ffffff" stroke="#ffffff" />
  ) : (
    <Mark shape={shape} fill="#7b2cbf" stroke="#4c1d95" />
  );
}

interface TreesPanelProps {
  state: TreeModeState;
  filter: TreeFilter;
  /** False below the zoom where trees are read at all. */
  live: boolean;
  /** The brush: whether it is on, what it does, and its radius in screen pixels. */
  brush: boolean;
  brushMode: TreeBrushMode;
  brushRadius: number;
  onFilter: (filter: TreeFilter) => void;
  onClearAccepted: () => void;
  /** Drop every pending change to a tree in OSM. */
  onClearEdits: () => void;
  onBrush: (brush: boolean) => void;
  onBrushMode: (mode: TreeBrushMode) => void;
  onBrushRadius: (radius: number) => void;
  /** Open the review that uploads the accepted trees. */
  onSubmit: () => void;
  /** Change, store, return or close the selected tree, `state.selected`. */
  onTreeChange: (key: string, patch: AcceptedTreePatch, save?: boolean) => void;
  onTreeCommit: () => void;
  /** An accepted tree goes back to the proposals; a tree in OSM loses its pending change. */
  onTreeReturn: (key: string, source: "accepted" | "osm") => void;
  onTreeClose: () => void;
}

/** The brush's smallest and largest radius, screen pixels. */
const BRUSH_RADIUS = { min: 10, max: 120, step: 5 } as const;

/**
 * The trees mode's row of the map toolbar: what the marks mean, how many of
 * each there are, which proposals are shown, and what the search is doing.
 */
export function TreesPanel({
  state,
  filter,
  live,
  brush,
  brushMode,
  brushRadius,
  onFilter,
  onClearAccepted,
  onClearEdits,
  onBrush,
  onBrushMode,
  onBrushRadius,
  onSubmit,
  onTreeChange,
  onTreeCommit,
  onTreeReturn,
  onTreeClose,
}: TreesPanelProps) {
  const selected = state.selected;
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const shownMode = BRUSH_MODES.find(({ mode }) => mode === brushMode) ?? BRUSH_MODES[0];
  const status = !live
    ? "Zoom in to see and find trees"
    : state.detecting > 0
      ? `Searching the laser scan: ${state.detecting} ${state.detecting === 1 ? "tile" : "tiles"} left`
      : state.uncovered > 0
        ? "No laser scan covers part of this view, so nothing is proposed there"
        : brush
          ? brushMode === "approve"
            ? "Drag over proposals to accept them; hold Alt to take them back."
            : `Drag to accept proposals as ${shownMode.label.toLowerCase()} trees and retype accepted ones; hold Alt to take them back.`
          : "Click a proposed tree to accept it, an accepted or mapped one to change it. Submit uploads the accepted and changed trees.";

  return (
    <div className="flex w-64 flex-col gap-1.5 border-t border-slate-100 px-1 pt-1.5 pb-1 text-xs text-slate-700">
      <ul className="flex flex-col gap-1">
        <li className="flex items-center gap-1.5">
          <Mark shape="down" fill="#2f9e44" stroke="#186428" />
          <Mark shape="up" fill="#2f9e44" stroke="#186428" />
          <Mark shape="palm" fill="#2f9e44" stroke="#186428" />
          <span>In OSM: tree, conifer, palm</span>
          <span className="ml-auto tabular-nums">{state.mapped}</span>
        </li>
        <li className="flex items-center gap-1.5">
          <Mark shape="down" fill="#ffffff" stroke="#334155" />
          <span>Proposed from the laser scan</span>
        </li>
        {TREE_CONFIDENCES.map((confidence) => (
          <li key={confidence} className="pl-[18px]">
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                className="accent-slate-700"
                checked={filter.confidence[confidence]}
                onChange={(event) =>
                  onFilter({
                    ...filter,
                    confidence: { ...filter.confidence, [confidence]: event.target.checked },
                  })
                }
              />
              <span>{CONFIDENCE_LABELS[confidence]} confidence</span>
              <span className="ml-auto tabular-nums">{state.proposed[confidence]}</span>
            </label>
          </li>
        ))}
        <li>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              className="accent-slate-700"
              checked={filter.woodland}
              onChange={(event) => onFilter({ ...filter, woodland: event.target.checked })}
            />
            <Mark shape="down" fill="#cbd5e1" stroke="#64748b" />
            <span>Inside mapped woodland</span>
            <span className="ml-auto tabular-nums">{state.woodland}</span>
          </label>
        </li>
        {state.edited > 0 && (
          <li className="flex items-center gap-1.5">
            <Mark shape="down" fill="#2f9e44" stroke="#7b2cbf" />
            <span>In OSM, changed</span>
            <span className="ml-auto tabular-nums">{state.edited}</span>
            <button
              type="button"
              onClick={onClearEdits}
              title="Discard every pending change to a tree in OpenStreetMap"
              className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] text-slate-600 hover:bg-slate-50"
            >
              Clear
            </button>
          </li>
        )}
        <li className="flex items-center gap-1.5">
          <Mark shape="down" fill="#7b2cbf" stroke="#4c1d95" />
          <span>Accepted, new</span>
          <span className="ml-auto tabular-nums">{state.accepted}</span>
          {state.accepted > 0 && (
            <button
              type="button"
              onClick={onClearAccepted}
              className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] text-slate-600 hover:bg-slate-50"
            >
              Clear
            </button>
          )}
          {state.accepted + state.edited > 0 && (
            <button
              type="button"
              onClick={onSubmit}
              title="Review and upload the accepted and changed trees to OpenStreetMap"
              className="flex items-center gap-1 rounded border border-violet-700 bg-violet-700 px-1.5 py-0.5 text-[11px] font-semibold text-white hover:bg-violet-800"
            >
              <FiUploadCloud className="h-3 w-3" aria-hidden />
              Submit
            </button>
          )}
        </li>
      </ul>
      <div className="flex items-center gap-2">
        <div
          className="relative flex"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setModeMenuOpen(false);
          }}
        >
          <button
            type="button"
            aria-pressed={brush}
            disabled={!live}
            title={`${shownMode.title}. Drag over the map; hold Alt to take trees back.`}
            onClick={() => onBrush(!brush)}
            className={`flex items-center gap-1 rounded-l border px-2 py-0.5 text-xs font-medium transition-colors disabled:opacity-40 ${
              brush
                ? "border-purple-700 bg-purple-700 text-white"
                : "border-slate-200 text-slate-700 hover:bg-slate-50"
            }`}
          >
            <BrushModeIcon shape={shownMode.shape} active={brush} />
            {shownMode.label} brush
          </button>
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={modeMenuOpen}
            aria-label="Choose what the brush does"
            disabled={!live}
            onClick={() => setModeMenuOpen((open) => !open)}
            className={`flex items-center rounded-r border border-l-0 px-1 py-0.5 transition-colors disabled:opacity-40 ${
              brush
                ? "border-purple-700 bg-purple-700 text-white"
                : "border-slate-200 text-slate-700 hover:bg-slate-50"
            }`}
          >
            <FiChevronDown className="h-3 w-3" aria-hidden />
          </button>
          {modeMenuOpen && (
            <ul
              role="menu"
              className="absolute top-full left-0 z-30 mt-1 w-28 rounded-md border border-slate-200 bg-white py-1 shadow-lg"
            >
              {BRUSH_MODES.map(({ mode, label, title, shape }) => (
                <li key={mode} role="none">
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={mode === brushMode}
                    title={title}
                    onClick={() => {
                      onBrushMode(mode);
                      onBrush(true);
                      setModeMenuOpen(false);
                    }}
                    className={`flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs hover:bg-slate-50 ${
                      mode === brushMode ? "font-semibold text-purple-800" : "text-slate-700"
                    }`}
                  >
                    <BrushModeIcon shape={shape} active={false} />
                    {label}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {brush && (
          <label className="flex flex-1 items-center gap-1.5 text-[11px] text-slate-500">
            Size
            <input
              type="range"
              min={BRUSH_RADIUS.min}
              max={BRUSH_RADIUS.max}
              step={BRUSH_RADIUS.step}
              value={brushRadius}
              onChange={(event) => onBrushRadius(Number(event.target.value))}
              className="w-full accent-purple-700"
            />
          </label>
        )}
      </div>
      <output className="block text-[11px] leading-snug text-slate-500">{status}</output>
      {selected && (
        <TreeProps
          tree={selected}
          onChange={(patch, save) => onTreeChange(selected.key, patch, save)}
          onCommit={onTreeCommit}
          onReturn={() => onTreeReturn(selected.key, selected.source)}
          onClose={onTreeClose}
        />
      )}
    </div>
  );
}
