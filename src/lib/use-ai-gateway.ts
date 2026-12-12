"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import type { BuildingElement, BuildingSelection } from "./buildings";
import { applyEditsToSelection, type EditMap } from "./edits";
import { elementBounds, elementFeature, padBounds } from "./geometry";
import { fetchLidarCloud, type LidarCloud } from "./lidar";
import { classOf } from "./lidar-format";
import type { GatewayOperation } from "./gateway-edits";

interface Editor {
  selection: BuildingSelection | null;
  edits: EditMap;
  apply: (operations: GatewayOperation[]) => string[];
}
interface ModelContext {
  registerTool(tool: object, options: { signal: AbortSignal }): Promise<void>;
}
function describe(element: BuildingElement) {
  const { tags, version, locally_modified } = element.properties;
  const geometry = elementFeature(element).geometry;
  return {
    id: element.id,
    version,
    tags,
    pending: Boolean(locally_modified),
    geometry:
      geometry.coordinates.length === 1
        ? { type: "Polygon", coordinates: geometry.coordinates[0] }
        : geometry,
  };
}

const building = { type: "string", description: "Parent ID from get_building, e.g. way/24210110" };
const operations = {
  type: "array",
  minItems: 1,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["create_part", "set_tags", "replace_outline", "remove_part"],
      },
      id: {
        type: "string",
        description: "Required except on create_part. Use a returned building or part ID.",
      },
      geometry: {
        type: "object",
        description:
          "Required for create_part and replace_outline. One simple closed GeoJSON ring within the parent.",
        required: ["type", "coordinates"],
        properties: {
          type: { type: "string", enum: ["Polygon"] },
          coordinates: {
            type: "array",
            items: {
              type: "array",
              items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
            },
          },
        },
      },
      tags: {
        type: "object",
        additionalProperties: { type: "string" },
        description:
          "OSM string values for height, min_height, building:levels, building:min_level, roof:shape, roof:height, roof:orientation or roof:direction (downhill degrees). Empty string clears a tag.",
      },
    },
  },
};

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
    const selected = (id?: string) => {
      controller.signal.throwIfAborted();
      const { selection } = latest.current;
      if (!selection) throw Error("Select a live OSM building first.");
      if (id !== undefined && id !== selection.building.id)
        throw Error("Selection changed. Read get_building again.");
      return selection;
    };
    const current = (id?: string) => applyEditsToSelection(selected(id), latest.current.edits);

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

    const getBuilding = () => {
      const { selected, building, parts } = current();
      return { selected: selected.id, building: describe(building), parts: parts.map(describe) };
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
      const box = await lidarPoints(current(id).building, offset);
      signal?.throwIfAborted();
      selected(id);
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
    type EditInput = { building: string; operations: GatewayOperation[] };
    const applyEdits = ({ building: id, operations: batch }: EditInput) => {
      if (!id) throw Error("Parent ID required.");
      selected(id);
      const created = flushSync(() => latest.current.apply(batch));
      return { building: id, created, local: true };
    };

    const tools = [
      {
        name: "get_building",
        description:
          "Read the selected building and parts, including pending local edits. Coordinates are WGS84 longitude, latitude.",
        annotations: { readOnlyHint: true, untrustedContentHint: true },
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: () => JSON.stringify(getBuilding()),
      },
      {
        name: "get_lidar",
        description:
          "Page through survey returns within the selected building bounds plus 3 metres. Use nextOffset until null. Heights are absolute, not building heights.",
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: "object",
          required: ["building"],
          additionalProperties: false,
          properties: {
            building,
            offset: { type: "integer", minimum: 0 },
            limit: { type: "integer", minimum: 1, maximum: 1000 },
          },
        },
        execute: async (input: LidarInput, { signal }: { signal?: AbortSignal } = {}) =>
          JSON.stringify(await getLidar(input, signal)),
      },
      {
        name: "apply_edits",
        description:
          "Apply one undoable batch of local edits to the selected building. Create parts, edit height/roof tags, or replace outlines and remove locally drawn parts that share no pending geometry with other footprints. Include all base parts when first subdividing. Never uploads.",
        inputSchema: {
          type: "object",
          required: ["building", "operations"],
          additionalProperties: false,
          properties: { building, operations },
        },
        execute: (input: EditInput) => JSON.stringify(applyEdits(input)),
      },
    ];

    // Page callers get the same handlers as WebMCP, minus the wire encoding.
    // Clone results so they never alias editor state.
    const bridge = Object.freeze({
      listTools: () =>
        structuredClone(
          tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        ),
      get_building: () => structuredClone(getBuilding()),
      get_lidar: async (input: LidarInput) =>
        structuredClone(await getLidar(input, controller.signal)),
      apply_edits: (input: EditInput) => structuredClone(applyEdits(input)),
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
