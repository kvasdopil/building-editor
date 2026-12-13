"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import type { FeatureCollection } from "geojson";
import type { BuildingElement } from "./buildings";
import type { MaterializedEditState } from "./edit-history";
import { applyEditsToBuilding } from "./edits";
import { boundsOverlap, elementBounds, elementFeature, padBounds, type Bounds } from "./geometry";
import { fetchLidarCloud, type LidarCloud } from "./lidar";
import { classOf } from "./lidar-format";
import {
  gatewayLookup,
  gatewayRevision,
  gatewayTarget,
  planGatewayBatch,
  type GatewayBatch,
} from "./gateway-edits";
import { evaluateGatewayModel } from "./gateway-evaluation";
import { describeMetricOutline } from "./gateway-geometry";
import * as schema from "./gateway-schema";

type EditInput = GatewayBatch | { batches: GatewayBatch[] };
type ToolInput<Action> = Omit<
  Extract<GatewayBatch["operations"][number], { action: Action }>,
  "action"
> & { building: string; revision: string };
type OutlineInput = ToolInput<"update_outline">;
type SliceInput = ToolInput<"split_building">;
type AddPartInput = ToolInput<"add_part">;
type BoundaryInput = ToolInput<"move_part_boundary">;
type RoundHeightsInput = ToolInput<"round_heights">;
type EvaluationInput = Omit<GatewayBatch, "operations"> & {
  operations?: GatewayBatch["operations"];
  includeImage?: boolean;
};

interface Draft {
  features: FeatureCollection;
  state: MaterializedEditState;
  nextId: number;
  geometryRevertReason: (id: string) => string | null;
  selected?: string;
  parent?: string;
}

interface Editor {
  read: () => Draft;
  apply: (batches: GatewayBatch[]) => ReturnType<typeof planGatewayBatch>["results"];
}
interface ModelContext {
  registerTool(tool: object, options: { signal: AbortSignal }): Promise<void>;
}
function describe(element: BuildingElement, state: MaterializedEditState) {
  const { tags, version, locally_modified } = element.properties;
  const geometry = elementFeature(element).geometry;
  return {
    id: element.id,
    version,
    tags,
    pending: Boolean(locally_modified),
    pendingTags: state.edits[element.id]?.changed ?? {},
    pendingGeometry: Boolean(state.geometryEdits[element.id] || state.createdParts[element.id]),
    geometry:
      geometry.coordinates.length === 1
        ? { type: "Polygon", coordinates: geometry.coordinates[0] }
        : geometry,
  };
}

/** The cloud's points inside one building's box, in compact parallel arrays. */
type LidarBox = Pick<
  LidarCloud,
  "source" | "groundZ" | "lon" | "lat" | "z" | "classes" | "surveys"
>;

function lidarBox(cloud: LidarCloud, [west, south, east, north]: number[]): LidarBox {
  const inside: number[] = [];
  for (let index = 0; index < cloud.count; index++) {
    const x = cloud.lon[index],
      y = cloud.lat[index];
    if (x >= west && x <= east && y >= south && y <= north) inside.push(index);
  }
  const pick = <T extends Float64Array | Float32Array | Uint8Array>(from: T, to: T) => {
    inside.forEach((index, i) => (to[i] = from[index]));
    return to;
  };
  const count = inside.length;
  return {
    source: cloud.source,
    groundZ: cloud.groundZ,
    lon: pick(cloud.lon, new Float64Array(count)),
    lat: pick(cloud.lat, new Float64Array(count)),
    z: pick(cloud.z, new Float32Array(count)),
    classes: pick(cloud.classes, new Uint8Array(count)),
    surveys: pick(cloud.surveys, new Uint8Array(count)),
  };
}

export function useAiGateway(editor: Editor) {
  const latest = useRef(editor);
  useLayoutEffect(() => {
    latest.current = editor;
  });
  useEffect(() => {
    const context = (document as Document & { modelContext?: ModelContext }).modelContext;
    const controller = new AbortController();
    const read = () => {
      controller.signal.throwIfAborted();
      return latest.current.read();
    };
    const current = (draft: Draft, id: string) =>
      applyEditsToBuilding(
        gatewayTarget(gatewayLookup(draft.features, draft.state), id),
        draft.state.edits,
      );

    // A paging pass reads one box of points; offset 0 starts a fresh pass.
    let lidar: { key: string; box: Promise<LidarBox | null> } | undefined;
    const lidarPoints = (target: BuildingElement, offset: number) => {
      const bounds = padBounds(elementBounds(target), 3);
      const key = target.id + ":" + bounds.join();
      if (offset > 0 && lidar?.key === key) return lidar.box;
      const entry = {
        key,
        box: fetchLidarCloud(target, controller.signal).then(
          (cloud) => cloud && lidarBox(cloud, bounds),
        ),
      };
      entry.box.catch(() => {
        if (lidar === entry) lidar = undefined;
      });
      lidar = entry;
      return entry.box;
    };

    const getBuilding = ({ building: id }: { building?: string } = {}) => {
      const draft = read();
      const parent = id ?? draft.parent;
      if (!parent) throw Error("Provide a building ID or select a live building first.");
      const model = current(draft, parent);
      const { building, parts } = model;
      const metric = describeMetricOutline(building);
      return {
        selected: id ? building.id : (draft.selected ?? building.id),
        building: describe(building, draft.state),
        parts: parts.map((part) => ({
          ...describe(part, draft.state),
          metric: describeMetricOutline(part, metric.frame),
        })),
        revision: gatewayRevision(model),
        metric,
      };
    };
    type AreaInput = { bbox: Bounds; offset?: number; limit?: number };
    const getArea = ({ bbox, offset = 0, limit = 20 }: AreaInput) => {
      if (
        !Array.isArray(bbox) ||
        bbox.length !== 4 ||
        !bbox.every(Number.isFinite) ||
        bbox[0] < -180 ||
        bbox[2] > 180 ||
        bbox[1] < -90 ||
        bbox[3] > 90 ||
        bbox[0] >= bbox[2] ||
        bbox[1] >= bbox[3] ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 50
      )
        throw Error(
          "Provide a WGS84 bbox [west, south, east, north] and optional offset and limit (1–50).",
        );
      const draft = read();
      const lookup = gatewayLookup(draft.features, draft.state);
      const matches = lookup.buildings
        .filter((element) => boundsOverlap(bbox, elementBounds(element)))
        .sort((a, b) => a.id.localeCompare(b.id));
      return {
        bbox,
        scope: "loaded_map_tiles",
        total: matches.length,
        nextOffset: offset + limit < matches.length ? offset + limit : null,
        buildings: matches.slice(offset, offset + limit).map((element) => {
          const model = applyEditsToBuilding(lookup.groupForBuilding(element), draft.state.edits);
          return {
            building: describe(model.building, draft.state),
            parts: model.parts.map((part) => describe(part, draft.state)),
            revision: gatewayRevision(model),
          };
        }),
      };
    };
    type LidarInput = { building: string; offset?: number; limit?: number };
    const getLidar = async (
      { building: id, offset = 0, limit = 500 }: LidarInput,
      signal?: AbortSignal,
    ) => {
      if (
        !id ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 1000
      )
        throw Error("Provide a building ID, nonnegative offset and limit from 1 to 1000.");
      const box = await lidarPoints(current(read(), id).building, offset);
      signal?.throwIfAborted();
      controller.signal.throwIfAborted();
      if (!box) throw Error("LiDAR unavailable.");
      const end = Math.min(offset + limit, box.lon.length);
      const points = [];
      for (let index = offset; index < end; index++) {
        points.push([
          +box.lon[index].toFixed(8),
          +box.lat[index].toFixed(8),
          +box.z[index].toFixed(2),
          classOf(box.classes[index]),
          box.surveys[index],
        ]);
      }
      return {
        building: id,
        source: box.source,
        groundZ: box.groundZ,
        columns: ["lon", "lat", "z_m", "class", "survey"],
        points,
        nextOffset: end < box.lon.length ? end : null,
      };
    };
    const applyEdits = (input: EditInput) => {
      read();
      if ("batches" in input) {
        if (
          !Array.isArray(input.batches) ||
          input.batches.some((batch) => typeof batch.revision !== "string")
        )
          throw Error("Provide a revision for every building batch.");
        const results = flushSync(() => latest.current.apply(input.batches));
        return { results, local: true };
      }
      const [result] = flushSync(() => latest.current.apply([input]));
      return { ...result, local: true };
    };
    const updateOutline = ({ building, revision, ...operation }: OutlineInput) =>
      applyEdits({ building, revision, operations: [{ ...operation, action: "update_outline" }] });
    const splitBuilding = ({ building, revision, ...operation }: SliceInput) =>
      applyEdits({ building, revision, operations: [{ ...operation, action: "split_building" }] });
    const addPart = ({ building, revision, ...operation }: AddPartInput) =>
      applyEdits({ building, revision, operations: [{ ...operation, action: "add_part" }] });
    const movePartBoundary = ({ building, revision, ...operation }: BoundaryInput) =>
      applyEdits({
        building,
        revision,
        operations: [{ ...operation, action: "move_part_boundary" }],
      });
    const roundHeights = ({ building, revision, ...operation }: RoundHeightsInput) =>
      applyEdits({ building, revision, operations: [{ ...operation, action: "round_heights" }] });
    const evaluateModel = async (input: EvaluationInput, signal = controller.signal) => {
      const { building, revision, operations, includeImage } = input;
      const draft = read();
      const reference = current(draft, building);
      if (revision !== undefined && revision !== gatewayRevision(reference))
        throw Error("Building changed. Read get_building again.");
      const staged = operations
        ? planGatewayBatch(
            draft.features,
            draft.state,
            draft.nextId,
            [{ building, revision, operations }],
            draft.geometryRevertReason,
          ).state
        : draft.state;
      const model = current({ ...draft, state: staged }, building);
      const requestSignal = AbortSignal.any([signal, controller.signal]);
      const cloud = await fetchLidarCloud(reference.building, requestSignal);
      requestSignal.throwIfAborted();
      if (!cloud) throw Error("LiDAR unavailable.");
      const score = await evaluateGatewayModel(reference, model, cloud, includeImage);
      requestSignal.throwIfAborted();
      return { building, revision: gatewayRevision(reference), ...score };
    };

    const objectSchema = (properties: object, required: string[] = []) => ({
      type: "object",
      properties,
      required,
      additionalProperties: false,
    });
    const getInstructions = async () => {
      const response = await fetch("/RECONSTRUCTION.md", { signal: controller.signal });
      if (!response.ok)
        throw Error(`Could not load reconstruction instructions (${response.status}).`);
      return response.text();
    };
    const tools = [
      {
        name: "get_instructions",
        description:
          "Start here before reconstructing buildings. Read the recommended workflow, roof and height conventions, and examples for local drafts. No selection required.",
        annotations: { readOnlyHint: true },
        inputSchema: objectSchema({}),
        execute: () => getInstructions(),
      },
      {
        name: "get_building",
        description:
          "Read a loaded parent and its parts, current revision, and building-aligned metric outline. For reconstruction, start with get_instructions. Omit building to use the map selection.",
        annotations: { readOnlyHint: true, untrustedContentHint: true },
        inputSchema: objectSchema({ building: schema.building }),
        execute: (input?: { building?: string }) => JSON.stringify(getBuilding(input)),
      },
      {
        name: "get_area",
        description:
          "List loaded buildings whose bounds intersect a WGS84 bbox, including parts, pending edits, and revisions. Hold the map viewport steady while paging.",
        annotations: { readOnlyHint: true, untrustedContentHint: true },
        inputSchema: objectSchema(
          {
            bbox: { type: "array", minItems: 4, maxItems: 4, items: { type: "number" } },
            offset: { type: "integer", minimum: 0 },
            limit: { type: "integer", minimum: 1, maximum: 50 },
          },
          ["bbox"],
        ),
        execute: (input: AreaInput) => JSON.stringify(getArea(input)),
      },
      {
        name: "get_lidar",
        description:
          "Page through survey returns within a loaded building's bounds plus 3 metres. Use nextOffset until null. Heights are absolute.",
        annotations: { readOnlyHint: true },
        inputSchema: objectSchema(
          {
            building: schema.building,
            offset: { type: "integer", minimum: 0 },
            limit: { type: "integer", minimum: 1, maximum: 1000 },
          },
          ["building"],
        ),
        execute: async (input: LidarInput, { signal }: { signal?: AbortSignal } = {}) =>
          JSON.stringify(await getLidar(input, signal)),
      },
      {
        name: "apply_edits",
        description:
          "Apply one undoable local transaction to one or more loaded buildings. Use building/operations for a single building or batches with revisions. Never uploads.",
        inputSchema: {
          type: "object",
          oneOf: [
            objectSchema(
              {
                building: schema.building,
                revision: schema.revision,
                operations: schema.operations,
              },
              ["building", "operations"],
            ),
            objectSchema(
              { batches: { type: "array", minItems: 1, maxItems: 25, items: schema.batch } },
              ["batches"],
            ),
          ],
        },
        execute: (input: EditInput) => JSON.stringify(applyEdits(input)),
      },
      {
        name: "update_outline",
        description:
          "Move a node or wall, insert a corner, or delete an unshared, untagged node. Omit id to edit the parent. Coordinates use the building metric frame. Requires the current revision.",
        inputSchema: objectSchema(
          {
            building: schema.building,
            revision: schema.revision,
            id: schema.target,
            change: schema.change,
          },
          ["building", "revision", "change"],
        ),
        execute: (input: OutlineInput) => JSON.stringify(updateOutline(input)),
      },
      {
        name: "split_building",
        description:
          "Use the editor's Slice tool on a loaded building with a metric open cut or interior closed loop. Requires the current revision.",
        inputSchema: objectSchema(
          {
            building: schema.building,
            revision: schema.revision,
            path: schema.path,
            closed: schema.closed,
            refs: schema.references,
          },
          ["building", "revision", "path"],
        ),
        execute: (input: SliceInput) => JSON.stringify(splitBuilding(input)),
      },
      {
        name: "add_part",
        description:
          "Use Add part to expand a loaded outline along a metric path starting and ending on its exterior. Requires the current revision.",
        inputSchema: objectSchema(
          {
            building: schema.building,
            revision: schema.revision,
            path: schema.path,
            refs: schema.references,
          },
          ["building", "revision", "path"],
        ),
        execute: (input: AddPartInput) => JSON.stringify(addPart(input)),
      },
      {
        name: "move_part_boundary",
        description:
          "Slide a wall shared by two parts while preserving their coverage. Use the first part's metric edge ID and an offset in the building metric frame.",
        inputSchema: objectSchema(
          {
            building: schema.building,
            revision: schema.revision,
            parts: schema.partPair,
            edge: schema.partEdge,
            offset: schema.offset,
          },
          ["building", "revision", "parts", "edge", "offset"],
        ),
        execute: (input: BoundaryInput) => JSON.stringify(movePartBoundary(input)),
      },
      {
        name: "round_heights",
        description:
          "Round explicit height, min_height and roof:height on specified targets or the whole building. The default step is 0.5 m.",
        inputSchema: objectSchema(
          {
            building: schema.building,
            revision: schema.revision,
            ids: schema.heightIds,
            step: schema.heightStep,
          },
          ["building", "revision"],
        ),
        execute: (input: RoundHeightsInput) => JSON.stringify(roundHeights(input)),
      },
      {
        name: "evaluate_model",
        description:
          "Dry-run optional edits and compare the rendered roof against LiDAR. Returns metre residuals, footprint diagnostics, part count and a signed PNG heatmap.",
        annotations: { readOnlyHint: true },
        inputSchema: objectSchema(
          {
            building: schema.building,
            revision: schema.revision,
            operations: schema.operations,
            includeImage: { type: "boolean" },
          },
          ["building"],
        ),
        execute: async (input: EvaluationInput, { signal }: { signal?: AbortSignal } = {}) =>
          JSON.stringify(await evaluateModel(input, signal)),
      },
    ];

    // Clone results so callers on either surface cannot mutate editor state.
    const bridge = Object.freeze({
      listTools: () =>
        structuredClone(
          tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        ),
      get_instructions: getInstructions,
      get_building: (input?: { building?: string }) => structuredClone(getBuilding(input)),
      get_area: (input: AreaInput) => structuredClone(getArea(input)),
      get_lidar: async (input: LidarInput) =>
        structuredClone(await getLidar(input, controller.signal)),
      apply_edits: (input: EditInput) => structuredClone(applyEdits(input)),
      update_outline: (input: OutlineInput) => structuredClone(updateOutline(input)),
      split_building: (input: SliceInput) => structuredClone(splitBuilding(input)),
      add_part: (input: AddPartInput) => structuredClone(addPart(input)),
      move_part_boundary: (input: BoundaryInput) => structuredClone(movePartBoundary(input)),
      round_heights: (input: RoundHeightsInput) => structuredClone(roundHeights(input)),
      evaluate_model: async (input: EvaluationInput) => structuredClone(await evaluateModel(input)),
    });
    const page = window as Window & { mcp?: typeof bridge };
    page.mcp = bridge;
    if (context?.registerTool) {
      for (const tool of tools) {
        // Catch synchronous throws (e.g. a duplicate name) as well as rejections.
        Promise.resolve()
          .then(() => context.registerTool(tool, { signal: controller.signal }))
          .catch((error: unknown) => {
            if (!controller.signal.aborted) console.warn("WebMCP registration failed", error);
          });
      }
    }
    return () => {
      controller.abort();
      if (page.mcp === bridge) delete page.mcp;
    };
  }, []);
}
