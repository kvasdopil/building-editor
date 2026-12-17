import assert from "node:assert/strict";
import { planSliceGeometry } from "../../src/lib/geometry-transaction.ts";
import { applyGeometryEdits } from "../../src/lib/geometry-edits.ts";
import { selectFromOsm } from "../../src/lib/osm/select.ts";
import { sliceBuilding } from "../../src/lib/slice.ts";

// Import after registering ts-hooks.mjs. Slices `target` as drafted along `cut`, as the editor would.
export function sliceDraft(features, state, target, cut) {
  const selection = selectFromOsm(
    applyGeometryEdits(features, state.geometryEdits, state.createdParts),
    target,
  );
  const result = sliceBuilding(selection.building, selection.parts, cut, false);
  assert.ok(result, "slice must partition the fixture");
  const planned = planSliceGeometry(state, selection.building, selection.parts, result, 1);
  return {
    edits: state.edits,
    geometryEdits: planned.geometryEdits,
    createdParts: planned.createdParts,
  };
}
