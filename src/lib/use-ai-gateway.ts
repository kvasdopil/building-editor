"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import type { BuildingElement, BuildingSelection } from "./buildings";
import { applyEditsToSelection, type EditMap } from "./edits";
import { elementBounds, elementFeature, padBounds } from "./geometry";
import { fetchLidarCloud } from "./lidar";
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

export function useAiGateway(editor: Editor) {
  const latest = useRef(editor);
  useLayoutEffect(() => {
    latest.current = editor;
  });
  useEffect(() => {
    const context = (document as Document & { modelContext?: ModelContext }).modelContext;
    const controller = new AbortController();
    const current = (id?: string) => {
      controller.signal.throwIfAborted();
      const { selection, edits } = latest.current;
      if (!selection) throw Error("Select a live OSM building first.");
      if (id !== undefined && id !== selection.building.id)
        throw Error("Selection changed. Read get_building again.");
      return applyEditsToSelection(selection, edits);
    };
    const getBuilding = {
      name: "get_building",
      description:
        "Read the selected building and parts, including pending local edits. Coordinates are WGS84 longitude, latitude.",
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => {
        const { selected, building, parts } = current();
        return JSON.stringify({
          selected: selected.id,
          building: describe(building),
          parts: parts.map(describe),
        });
      },
    };
    const getLidar = {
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
      execute: async (
        {
          building: id,
          offset = 0,
          limit = 500,
        }: { building: string; offset?: number; limit?: number },
        { signal }: { signal?: AbortSignal } = {},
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
        const target = current(id).building;
        const cloud = await fetchLidarCloud(target, signal);
        signal?.throwIfAborted();
        current(id);
        if (!cloud) throw Error("LiDAR unavailable.");
        const [west, south, east, north] = padBounds(elementBounds(target), 3);
        const points: number[][] = [];
        let index = offset;
        for (; index < cloud.count && points.length < limit; index++) {
          const x = cloud.lon[index],
            y = cloud.lat[index];
          if (x < west || x > east || y < south || y > north) continue;
          points.push([
            +x.toFixed(8),
            +y.toFixed(8),
            +cloud.z[index].toFixed(2),
            classOf(cloud.classes[index]),
            cloud.surveys[index],
          ]);
        }
        return JSON.stringify({
          building: id,
          source: cloud.source,
          groundZ: cloud.groundZ,
          columns: ["lon", "lat", "z_m", "class", "survey"],
          points,
          nextOffset: index < cloud.count ? index : null,
        });
      },
    };
    const applyEdits = {
      name: "apply_edits",
      description:
        "Apply one undoable batch of local edits to the selected building. Create parts, edit height/roof tags, or replace outlines and remove locally drawn parts only. Include all base parts when first subdividing. Never uploads.",
      inputSchema: {
        type: "object",
        required: ["building", "operations"],
        additionalProperties: false,
        properties: { building, operations },
      },
      execute: ({
        building: id,
        operations: batch,
      }: {
        building: string;
        operations: GatewayOperation[];
      }) => {
        if (!id) throw Error("Parent ID required.");
        current(id);
        const created = flushSync(() => latest.current.apply(batch));
        return JSON.stringify({ building: id, created, local: true });
      },
    };

    // Share native handlers, including their selection checks and transaction boundary.
    // Decode the wire response to give page callers detached, plain JS data.
    const tools = [getBuilding, getLidar, applyEdits];
    const bridge = Object.freeze({
      listTools: () =>
        structuredClone(
          tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        ),
      get_building: () => JSON.parse(getBuilding.execute()) as unknown,
      get_lidar: async (input: Parameters<typeof getLidar.execute>[0]) =>
        JSON.parse(await getLidar.execute(input, { signal: controller.signal })) as unknown,
      apply_edits: (input: Parameters<typeof applyEdits.execute>[0]) =>
        JSON.parse(applyEdits.execute(input)) as unknown,
    });
    const page = window as Window & { mcp?: typeof bridge };
    const previous = page.mcp;
    page.mcp = bridge;
    if (context?.registerTool) {
      for (const tool of tools) {
        void context.registerTool(tool, { signal: controller.signal }).catch((error: unknown) => {
          if (!controller.signal.aborted) console.warn("WebMCP registration failed", error);
        });
      }
    }
    return () => {
      controller.abort();
      if (page.mcp === bridge) {
        if (previous === undefined) delete page.mcp;
        else page.mcp = previous;
      }
    };
  }, []);
}
