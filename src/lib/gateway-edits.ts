import type { FeatureCollection, Polygon } from "geojson";
import type { BuildingElement, BuildingProperties, BuildingSelection } from "./buildings";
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
import { mergeTags } from "./osm/changeset";
import { NODE_REUSE_METERS } from "./osm/nodes";
import { parseMeters } from "./osm/parse";
import { roundToOsmGrid } from "./osm/precision";
import { drawnRef } from "./osm/ref";
import { LEVELS_VALUE } from "./osm/validate";
import { firstPartTags, inheritedPartTags, PART_ROOF_KEYS, ROOF_SHAPES } from "./part-tags";
import { belongsToBuilding } from "./parts";

type Tags = Record<string, string>;
export interface GatewayOperation {
  action: "create_part" | "replace_outline" | "remove_part" | "set_tags";
  id?: string;
  geometry?: Polygon;
  tags?: Tags;
}

const shapes: readonly string[] = ["flat", ...ROOF_SHAPES];
const isNumber = (value: string) => /^-?\d+(\.\d+)?$/.test(value) && Number.isFinite(+value);
const isPositive = (value: string) => isNumber(value) && +value > 0;
/** The tags a tool may write, each with the check a non-empty value must pass. */
const validTag: Record<string, (value: string) => boolean> = {
  height: isPositive,
  "building:levels": (value) => LEVELS_VALUE.test(value) && +value > 0,
  min_height: isNumber,
  "building:min_level": (value) => LEVELS_VALUE.test(value),
  "roof:shape": (value) => shapes.includes(value),
  "roof:orientation": (value) => value === "along" || value === "across",
  "roof:direction": (value) => isNumber(value) && +value >= 0 && +value < 360,
  "roof:height": (value) => isNumber(value) && +value >= 0,
};
/** An element's tags, keeping only string values. */
function tagsOf(properties: BuildingProperties | undefined): Tags {
  const tags: Tags = {};
  const raw = properties?.tags;
  if (raw && typeof raw === "object")
    for (const [key, value] of Object.entries(raw))
      if (typeof value === "string") tags[key] = value;
  return tags;
}

function checkedTags(input?: Tags): Tags {
  if (!input || typeof input !== "object" || !Object.keys(input).length)
    throw Error("Provide tags.");
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(validTag, key) || typeof value !== "string")
      throw Error("Unsupported tag or non-string value: " + key);
    if (value && !validTag[key](value)) throw Error("Invalid " + key + " value.");
  }
  return input;
}

/** The cross-tag errors upload validation raises, checked on an element's final tags. */
function tagConflict(id: string, tags: Tags): string | null {
  const height = parseMeters(tags.height);
  const minHeight = parseMeters(tags.min_height);
  const roofHeight = parseMeters(tags["roof:height"]);
  const levels = Number.parseFloat(tags["building:levels"] ?? "");
  const minLevel = Number.parseFloat(tags["building:min_level"] ?? "");
  if (height !== undefined && minHeight !== undefined && minHeight >= height)
    return `${id}: min_height must be below height.`;
  if (height !== undefined && roofHeight !== undefined && roofHeight > height)
    return `${id}: roof:height cannot exceed height.`;
  if (minLevel >= levels) return `${id}: building:min_level must be below building:levels.`;
  return null;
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
      return roundToOsmGrid([point[0], point[1]]);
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
  /** Why a footprint can't be discarded on its own; the UI's Revert uses the same rule. */
  revertReason: (id: string) => string | null = () => null,
) {
  if (!Array.isArray(operations) || !operations.length) throw Error("No operations.");
  const { building, parts } = applyEditsToSelection(selection, before.edits);
  const elements = new Map([building, ...parts].map((e) => [e.id, e]));
  const edits = { ...before.edits },
    createdParts = { ...before.createdParts },
    geometryEdits = { ...before.geometryEdits };
  const created: string[] = [];
  const tagged = new Set<string>();
  const outlines: Record<string, EditableGeometry> = {};
  const setTags = (element: BuildingElement, tags: Tags) => {
    const { id, properties } = element;
    tagged.add(id);
    const drawn = createdParts[id];
    if (drawn) {
      const updated = mergeTags(tagsOf(drawn.properties), tags);
      createdParts[id] = createPartFeature(id, building.id, drawn.geometry, updated);
      return;
    }
    const previous = edits[id];
    const original = { ...previous?.original },
      changed = { ...previous?.changed };
    for (const [key, value] of Object.entries(tags)) {
      if (!(key in original)) original[key] = tagsOf(properties)[key];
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
      const tags = mergeTags({}, { ...defaults, ...(op.tags ? checkedTags(op.tags) : {}) });
      createdParts[id] = createPartFeature(id, building.id, geometry, tags);
      outlines[id] = geometry;
      created.push(id);
      tagged.add(id);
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
    const blocked = revertReason(id);
    if (blocked) throw Error(blocked);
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
    const welded = {
      ...weldVerticesIntoGeometries({
        candidates: all,
        points: Object.values(outlines).flatMap(geometryVertices),
        tolerance: NODE_REUSE_METERS,
      }),
      ...weldVerticesIntoGeometries({
        candidates: outlines,
        points: Object.values(all).flatMap(geometryVertices),
        tolerance: NODE_REUSE_METERS,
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
  const raw = new Map([selection.building, ...selection.parts].map((e) => [e.id, e]));
  for (const id of tagged) {
    const tags = createdParts[id]
      ? tagsOf(createdParts[id].properties)
      : mergeTags(tagsOf(raw.get(id)?.properties), edits[id]?.changed);
    const conflict = tagConflict(id, tags);
    if (conflict) throw Error(conflict);
  }
  const state = { edits, geometryEdits, createdParts };
  const issue = geometryTransactionIssue(features, before, state);
  if (issue) throw Error(issue);
  return { state, created };
}
