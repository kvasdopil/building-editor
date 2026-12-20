import { type TreeFilter, type TreeModeState, TREE_CONFIDENCES } from "@/lib/trees/tree-mode";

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

interface TreesPanelProps {
  state: TreeModeState;
  filter: TreeFilter;
  /** False below the zoom where trees are read at all. */
  live: boolean;
  /** The approve brush: whether it is on, and its radius in screen pixels. */
  brush: boolean;
  brushRadius: number;
  onFilter: (filter: TreeFilter) => void;
  onClearAccepted: () => void;
  onBrush: (brush: boolean) => void;
  onBrushRadius: (radius: number) => void;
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
  brushRadius,
  onFilter,
  onClearAccepted,
  onBrush,
  onBrushRadius,
}: TreesPanelProps) {
  const status = !live
    ? "Zoom in to see and find trees"
    : state.detecting > 0
      ? `Searching the laser scan: ${state.detecting} ${state.detecting === 1 ? "tile" : "tiles"} left`
      : state.uncovered > 0
        ? "No laser scan covers part of this view, so nothing is proposed there"
        : brush
          ? "Drag over proposals to accept them; hold Alt to take them back. Nothing is uploaded yet."
          : "Click a proposed tree to accept it. Nothing is uploaded yet.";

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
        </li>
      </ul>
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-pressed={brush}
          disabled={!live}
          title="Drag over the map to accept every proposal the brush touches"
          onClick={() => onBrush(!brush)}
          className={`rounded border px-2 py-0.5 text-xs font-medium transition-colors disabled:opacity-40 ${
            brush
              ? "border-purple-700 bg-purple-700 text-white"
              : "border-slate-200 text-slate-700 hover:bg-slate-50"
          }`}
        >
          Approve brush
        </button>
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
    </div>
  );
}
