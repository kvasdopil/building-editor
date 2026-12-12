import type { FeatureCollection, Polygon } from "geojson";
import type { BuildingElement, BuildingSelection, LngLat } from "./buildings";
import type { MaterializedEditState } from "./edit-history";
import { applyEditsToSelection } from "./edits";
import { closeRing, elementFeature, toFootprints } from "./geometry";
import {
  createPartFeature,
  geometryVertices,
  ringIsSimple,
  weldVerticesIntoGeometries,
  type EditableGeometry,
} from "./geometry-edits";
import { geometryTransactionIssue } from "./geometry-transaction";
import { NODE_REUSE_METERS } from "./osm/nodes";
import { roundToOsmGrid } from "./osm/precision";
import { drawnRef } from "./osm/ref";
import { firstPartTags, inheritedPartTags, PART_ROOF_KEYS } from "./part-tags";
import { belongsToBuilding } from "./parts";

type Tags = Record<string, string>;
export interface GatewayOperation {
  action: "create_part" | "replace_outline" | "remove_part" | "set_tags";
  id?: string;
  geometry?: Polygon;
  tags?: Tags;
}

const shapes = [
  "flat",
  "pyramidal",
  "hipped",
  "mansard",
  "dome",
  "onion",
  "gabled",
  "gambrel",
  "round",
  "skillion",
];
const keys = ["height", "min_height", "building:levels", "building:min_level", ...PART_ROOF_KEYS];
function checkedTags(input?: Tags): Tags {
  if (!input || typeof input !== "object" || !Object.keys(input).length)
    throw Error("Provide tags.");
  for (const [key, value] of Object.entries(input)) {
    if (!keys.includes(key) || typeof value !== "string")
      throw Error("Unsupported tag or non-string value: " + key);
    if (!value) continue;
    const valid =
      key === "roof:shape"
        ? shapes.includes(value)
        : key === "roof:orientation"
          ? ["along", "across"].includes(value)
          : /^-?\d+(\.\d+)?$/.test(value) &&
            Number.isFinite(Number(value)) &&
            (key === "roof:direction"
              ? +value >= 0 && +value < 360
              : key === "height" || key === "building:levels"
                ? +value > 0
                : key !== "roof:height" || +value >= 0);
    if (!valid) throw Error("Invalid " + key + " value.");
  }
  return input;
}

function checkedGeometry(parent: BuildingElement, geometry?: Polygon): Polygon {
  if (geometry?.type !== "Polygon" || geometry.coordinates.length !== 1)
    throw Error("Provide a simple GeoJSON Polygon with one ring.");
  const ring = closeRing(
    geometry.coordinates[0].map((point) => {
      if (
        point.length !== 2 ||
        !point.every(Number.isFinite) ||
        Math.abs(point[0]) > 180 ||
        Math.abs(point[1]) > 90
      )
        throw Error("Expected [longitude, latitude].");
      return roundToOsmGrid(point as LngLat);
    }),
  );
  const result: Polygon = { type: "Polygon", coordinates: [ring] };
  if (
    !ringIsSimple(ring) ||
    !belongsToBuilding({ id: "candidate", properties: {}, polygons: toFootprints(result) }, parent)
  )
    throw Error("Part must be simple and belong to the selected building.");
  return result;
}

/** Stage the whole batch off-screen. No change reaches the map until the last check passes. */
export function planGatewayEdits(
  features: FeatureCollection,
  selection: BuildingSelection,
  before: MaterializedEditState,
  nextId: number,
  operations: GatewayOperation[],
) {
  if (!Array.isArray(operations) || !operations.length) throw Error("No operations.");
  const { building, parts } = applyEditsToSelection(selection, before.edits);
  const elements = new Map([building, ...parts].map((e) => [e.id, e]));
  const edits = { ...before.edits },
    createdParts = { ...before.createdParts },
    geometryEdits = { ...before.geometryEdits };
  const created: string[] = [];
  const outlines: Record<string, EditableGeometry> = {};
  const setTags = (element: BuildingElement, tags: Tags) => {
    const { id, properties } = element;
    const drawn = createdParts[id];
    if (drawn) {
      const updated = { ...(drawn.properties.tags as Tags), ...tags };
      for (const key of Object.keys(updated)) if (!updated[key]) delete updated[key];
      createdParts[id] = createPartFeature(id, building.id, drawn.geometry, updated);
      return;
    }
    const previous = edits[id];
    const original = { ...previous?.original },
      changed = { ...previous?.changed };
    for (const [key, value] of Object.entries(tags)) {
      if (!(key in original)) original[key] = (properties.tags as Tags)?.[key];
      if ((original[key] ?? "") === value) {
        delete changed[key];
        delete original[key];
      } else changed[key] = value;
    }
    if (Object.keys(changed).length) edits[id] = { original, changed, updatedAt: Date.now() };
    else delete edits[id];
  };
  for (const op of operations) {
    if (op.action === "create_part") {
      const id = drawnRef("way", nextId++);
      const geometry = checkedGeometry(building, op.geometry);
      const defaults = parts.length
        ? inheritedPartTags(building.properties)
        : firstPartTags(building.properties);
      const tags = { ...defaults, ...(op.tags ? checkedTags(op.tags) : {}) };
      for (const key of Object.keys(tags)) if (!tags[key]) delete tags[key];
      createdParts[id] = createPartFeature(id, building.id, geometry, tags);
      outlines[id] = geometry;
      created.push(id);
      continue;
    }
    const element = op.id && elements.get(op.id);
    if (!element) throw Error("Unknown target in selected building: " + op.id);
    const id = element.id;
    if (op.action === "set_tags") {
      setTags(element, checkedTags(op.tags));
      if (id !== building.id && op.tags?.["roof:shape"]) setTags(building, { "roof:shape": "" });
      continue;
    }
    if (!createdParts[id] || createdParts[id].properties.parent_id !== building.id)
      throw Error("Only locally drawn parts can be reshaped or removed.");
    if (op.action === "remove_part") {
      delete createdParts[id];
      delete edits[id];
      delete geometryEdits[id];
      delete outlines[id];
      elements.delete(id);
    } else if (op.action === "replace_outline") {
      const geometry = checkedGeometry(building, op.geometry);
      createdParts[id] = { ...createdParts[id], geometry };
      outlines[id] = geometry;
    } else throw Error("Unsupported operation.");
  }
  if (created.length && !parts.length)
    setTags(building, Object.fromEntries(PART_ROOF_KEYS.map((key) => [key, ""])));
  if (Object.keys(outlines).length) {
    // Share junctions in both directions, including between two newly drawn parts.
    const existing = Object.fromEntries(
      [...elements].map(([id, e]) => [id, elementFeature(e).geometry]),
    );
    const all = { ...existing, ...outlines };
    const tolerance = NODE_REUSE_METERS;
    const welded = {
      ...weldVerticesIntoGeometries({
        candidates: all,
        points: Object.values(outlines).flatMap(geometryVertices),
        tolerance,
      }),
      ...weldVerticesIntoGeometries({
        candidates: outlines,
        points: Object.values(all).flatMap(geometryVertices),
        tolerance,
      }),
    };
    for (const [id, geometry] of Object.entries(welded)) {
      if (createdParts[id]) createdParts[id] = { ...createdParts[id], geometry };
      else
        geometryEdits[id] = {
          ...geometryEdits[id],
          kind: geometryEdits[id]?.kind ?? "glue",
          geometry,
        };
    }
  }
  const state = { edits, geometryEdits, createdParts };
  const issue = geometryTransactionIssue(features, before, state);
  if (issue) throw Error(issue);
  return { state, created };
}
