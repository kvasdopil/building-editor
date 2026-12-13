import { featureCollection } from "@turf/helpers";
import union from "@turf/union";
import type { FeatureCollection } from "geojson";
import type { BuildingElement } from "./buildings";
import type { MaterializedEditState } from "./edit-history";
import { elementFeature, toFootprints } from "./geometry";
import { geometryVertices, ringIsSimple, weldVerticesIntoGeometries } from "./geometry-edits";
import { OsmBuildingLookup } from "./osm/building-lookup";
import { NODE_REUSE_METERS } from "./osm/nodes";
import { coordinateKey, roundToOsmGrid } from "./osm/precision";

/** The union drops collinear vertices. Restore perimeter junctions, including tagged nodes. */
export function combineDraftParts(parts: BuildingElement[]) {
  const sources = parts.map(elementFeature);
  const merged = union(featureCollection(sources));
  if (!merged || merged.geometry.type !== "Polygon")
    throw Error("Merge requires parts with a connected footprint.");
  const [polygon] = toFootprints(merged.geometry);
  const rings = [polygon.outer, ...polygon.holes].map((ring) => ring.map(roundToOsmGrid));
  if (!rings.every((ring) => ringIsSimple(ring))) throw Error("The merged perimeter is invalid.");
  const geometry = { type: "Polygon" as const, coordinates: rings };
  return (
    weldVerticesIntoGeometries({
      candidates: { merged: geometry },
      points: sources.flatMap((source) => geometryVertices(source.geometry)),
      tolerance: NODE_REUSE_METERS,
    }).merged ?? geometry
  );
}

/** Restore only the named parents. Shared wall edits must remain consistent on both sides. */
export function resetBuildings(
  features: FeatureCollection,
  state: MaterializedEditState,
  parents: Set<string>,
) {
  const original = new OsmBuildingLookup(features);
  const ids = new Set(parents);
  for (const parent of parents) {
    for (const part of original.select(parent)?.parts ?? []) {
      if (original.select(part.id)?.building.id === parent) ids.add(part.id);
    }
  }
  for (const [id, part] of Object.entries(state.createdParts)) {
    const parent = part.properties.parent_id;
    if (typeof parent === "string" && parents.has(parent)) ids.add(id);
  }

  const edits = { ...state.edits },
    createdParts = { ...state.createdParts },
    geometryEdits = { ...state.geometryEdits };
  // Insertions can change both owners without recording a move, including a new
  // corner dragged away from a shared edge in the same gesture.
  const changedNodes = new Set<string>();
  for (const id of ids) {
    const override = geometryEdits[id];
    if (override) {
      const source = original.select(id)?.selected;
      if (!source) throw Error("Load " + id + " before resetting its geometry.");
      const prior = new Set(geometryVertices(elementFeature(source).geometry).map(coordinateKey));
      for (const key of new Set(geometryVertices(override.geometry).map(coordinateKey))) {
        if (!prior.delete(key)) changedNodes.add(key);
      }
      for (const key of prior) changedNodes.add(key);
    }
    delete edits[id];
    delete createdParts[id];
    delete geometryEdits[id];
  }
  for (const [other, geometry] of Object.entries(geometryEdits)) {
    if (
      geometry.movedNodes?.some((move) => changedNodes.has(coordinateKey(move.from))) ||
      geometryVertices(geometry.geometry).some((node) => changedNodes.has(coordinateKey(node)))
    )
      throw Error(
        "Cannot reset a shared node independently of " +
          other +
          ". Reset the affected buildings together or undo the shared edit.",
      );
  }
  return { edits, geometryEdits, createdParts };
}
