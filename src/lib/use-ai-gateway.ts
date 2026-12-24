"use client";

import { MAX_BUILDINGS } from "./gateway-limits";
import { useEffect, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { type Draft, type AreaInput, type EvaluationInput, createReader } from "./gateway-reader";
import type { BuildingElement } from "./buildings";
import { elementBounds, padBounds } from "./geometry";
import { fetchLidarBounds, fetchLidarCloud, type LidarCloud } from "./lidar";
import type { GatewayBatch, planGatewayBatch } from "./gateway-edits";
import { fitProposal, type FitRequest } from "./gateway-analysis";
import {
  detectFeatures,
  reviewBlock,
  type BlockInput,
  type BlockReviewInput,
} from "./gateway-block";
import {
  fitTower,
  roundCorner,
  towerFitSchema,
  roundCornerSchema,
  type TowerInput,
  type CornerInput,
} from "./gateway-tower";
import {
  courtyardTower,
  courtyardTowerSchema,
  type CourtyardTowerInput,
} from "./gateway-courtyard-tower";
import { renderComparison, renderComparisonSchema, type ComparisonViewInput } from "./gateway-view";
import { classOf } from "./lidar-format";
import { evaluateGatewayModel } from "./gateway-evaluation";
import * as schema from "./gateway-schema";
import { sceneDatum } from "./scene-ground";
import { fetchBuildingTerrain } from "./terrain";
import { objectSchema } from "./gateway-schema";
import { fitStructure } from "./gateway-structure";
import { splitWings, wingsSchema, type WingsInput } from "./gateway-wings";
import type { ChangesetTools } from "./changesets/use-changesets";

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
interface Editor {
  read: () => Draft;
  apply: (batches: GatewayBatch[]) => ReturnType<typeof planGatewayBatch>["results"];
  changesets: ChangesetTools;
}
interface ModelContext {
  registerTool(tool: object, options: { signal: AbortSignal }): Promise<void>;
}
/** The cloud's points inside one building's box, in compact parallel arrays. */
type LidarBox = ReturnType<typeof sceneDatum> &
  Pick<LidarCloud, "source" | "groundZ" | "lon" | "lat" | "z" | "classes" | "surveys">;

function lidarBox(
  cloud: LidarCloud,
  datum: ReturnType<typeof sceneDatum>,
  [west, south, east, north]: number[],
): LidarBox {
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
    ...datum,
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
    const { bridge, tools } = createGateway(
      {
        read: () => latest.current.read(),
        apply: (batches) => latest.current.apply(batches),
        get changesets() {
          return latest.current.changesets;
        },
      },
      controller.signal,
    );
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

/** The bridge and WebMCP registrations share one set of handlers and one editor lifetime. */
export function createGateway(
  editor: Editor,
  lifetime: AbortSignal,
  loadCloud = fetchLidarCloud,
  loadBounds = fetchLidarBounds,
  loadTerrain = fetchBuildingTerrain,
) {
  const read = () => {
    lifetime.throwIfAborted();
    return editor.read();
  };
  const {
    current,
    getArea,
    getBuilding,
    proposalFor,
    analysis,
    compare,
    outline,
    survey,
    grid,
    profile,
    render,
    area,
    blockReader,
  } = createReader(read, lifetime, loadCloud, loadBounds, loadTerrain);
  // A paging pass reads one box of points; offset 0 starts a fresh pass.
  let lidar: { key: string; box: Promise<LidarBox | null> } | undefined;
  const lidarPoints = (target: BuildingElement, offset: number) => {
    const bounds = padBounds(elementBounds(target), 3);
    const key = target.id + ":" + JSON.stringify(target.polygons);
    if (offset > 0 && lidar?.key === key) return lidar.box;
    const entry = {
      key,
      box: Promise.all([loadCloud(target, lifetime), loadTerrain(target, lifetime)]).then(
        ([cloud, terrain]) => cloud && lidarBox(cloud, sceneDatum(cloud, target, terrain), bounds),
      ),
    };
    entry.box.catch(() => {
      if (lidar === entry) lidar = undefined;
    });
    lidar = entry;
    return entry.box;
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
    lifetime.throwIfAborted();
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
      sceneGroundZ: box.sceneGroundZ,
      groundMethod: box.groundMethod,
      surveyBiases: box.surveyBiases,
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
      const results = flushSync(() => editor.apply(input.batches));
      return { results, local: true };
    }
    const [result] = flushSync(() => editor.apply([input]));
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
  const evaluateModel = async (input: EvaluationInput, signal?: AbortSignal) => {
    const { reference, model, revision, cloud, signal: abort } = await analysis(input, signal);
    const score = await evaluateGatewayModel(reference, model, cloud, {
      includeImage: input.includeImage,
    });
    abort.throwIfAborted();
    return { building: input.building, revision, ...score };
  };
  const structure = async (
    input: Pick<GatewayBatch, "building" | "revision"> & { part?: string; edge?: string },
    signal?: AbortSignal,
  ) => fitStructure(await analysis(input, signal), input.part, input.edge);
  const fit = async (input: FitRequest, signal?: AbortSignal) =>
    fitProposal(await analysis(input, signal), input);
  const detect = (input: BlockInput, signal?: AbortSignal) =>
    detectFeatures(blockReader(signal), structuredClone(input));
  const review = (input: BlockReviewInput, signal?: AbortSignal) =>
    reviewBlock(blockReader(signal), structuredClone(input));
  const tower = async (input: TowerInput, signal?: AbortSignal) => {
    const request = structuredClone(input);
    return fitTower(await analysis(request, signal), request);
  };
  const corner = async (input: CornerInput, signal?: AbortSignal) =>
    roundCorner(proposalFor(input, signal), input);
  const yardTower = async (input: CourtyardTowerInput, signal?: AbortSignal) =>
    courtyardTower(proposalFor(input, signal), input);
  const wings = async (input: WingsInput, signal?: AbortSignal) =>
    splitWings(await analysis(input, signal), input);
  const views = async (input: ComparisonViewInput, signal?: AbortSignal) => {
    const request = structuredClone(input);
    return renderComparison(await analysis(request, signal), request);
  };
  function repair(
    { building, revision }: Pick<GatewayBatch, "building" | "revision">,
    operation: GatewayBatch["operations"][number],
  ) {
    if (!revision) throw Error("Provide the current revision.");
    return structuredClone(applyEdits({ building, revision, operations: [operation] }));
  }
  const repairs = {
    remove_part: (input: ToolInput<"remove_part">) =>
      repair(input, { action: "remove_part", id: input.id }),
    reshape_part: (input: ToolInput<"reshape_part">) =>
      repair(input, { action: "reshape_part", id: input.id, geometry: input.geometry }),
    replace_outline: (input: ToolInput<"replace_outline">) =>
      repair(input, { action: "replace_outline", id: input.id, geometry: input.geometry }),
    merge_parts: (input: ToolInput<"merge_parts">) =>
      repair(input, { action: "merge_parts", ids: input.ids, keep: input.keep }),
    revert_building: (input: ToolInput<"revert_building">) =>
      repair(input, { action: "revert_building" }),
  };
  function repairTool<T>(
    name: keyof typeof repairs,
    description: string,
    properties: object,
    run: (input: T) => unknown,
  ) {
    return {
      name,
      description,
      inputSchema: objectSchema(
        { building: schema.building, revision: schema.revision, ...properties },
        ["building", "revision", ...Object.keys(properties)],
      ),
      execute: (input: T) => JSON.stringify(run(input)),
    };
  }
  const reshapeSchema = {
    id: schema.target,
    geometry: schema.operations.items.properties.geometry,
  };
  function asyncTool<T>(
    name: string,
    description: string,
    inputSchema: object,
    run: (input: T, signal?: AbortSignal) => Promise<unknown>,
    annotations: object = { readOnlyHint: true },
  ) {
    return {
      name,
      description,
      inputSchema,
      annotations,
      execute: async (input: T, { signal }: { signal?: AbortSignal } = {}) =>
        JSON.stringify(await run(input, signal)),
    };
  }
  const savedChangesets = () => {
    lifetime.throwIfAborted();
    return editor.changesets;
  };
  const changesetId = (id: unknown): string => {
    if (typeof id !== "string" || id === "")
      throw Error("Provide a changeset id from list_changesets.");
    return id;
  };
  // Only a literal true gives up unsaved work. What the editor keeps is handed out as a copy.
  const changesets = {
    list_changesets: async () => structuredClone(await savedChangesets().list()),
    save_changeset: async ({ name }: { name?: string } = {}) => {
      if (name !== undefined && (typeof name !== "string" || name.trim() === ""))
        throw Error("Provide a name, or omit it to save over the open changeset.");
      return structuredClone(await savedChangesets().save(name?.trim()));
    },
    open_changeset: async ({ id, discard }: { id: string; discard?: boolean }) =>
      structuredClone(await savedChangesets().open(changesetId(id), discard === true)),
    close_changeset: async ({ discard }: { discard?: boolean } = {}) => {
      await savedChangesets().close(discard === true);
      return { closed: true };
    },
    delete_changeset: async ({ id, revision }: { id: string; revision: number }) => {
      if (!Number.isInteger(revision))
        throw Error("Provide the changeset's revision from list_changesets.");
      await savedChangesets().remove(changesetId(id), revision);
      return { deleted: id };
    },
  };
  const getInstructions = async () => {
    const response = await fetch("/RECONSTRUCTION.md", { signal: lifetime });
    if (!response.ok)
      throw Error(`Could not load reconstruction instructions (${response.status}).`);
    return response.text();
  };
  const tools = [
    repairTool(
      "remove_part",
      "Delete a local part, including a split fragment. Use merge_parts to preserve coverage.",
      { id: schema.target },
      repairs.remove_part,
    ),
    repairTool(
      "reshape_part",
      "Replace a draft part's footprint while retaining its ID and tags.",
      reshapeSchema,
      repairs.reshape_part,
    ),
    repairTool(
      "replace_outline",
      "Replace a local part's outline with a WGS84 polygon.",
      reshapeSchema,
      repairs.replace_outline,
    ),
    repairTool(
      "merge_parts",
      "Unite connected parts. Include keep in ids. Only local parts can be consumed. Two parts sharing one wall lose its straight-line nodes, so rejoining a cut leaves no outline change.",
      { ids: { ...schema.heightIds, minItems: 2 }, keep: schema.target },
      repairs.merge_parts,
    ),
    repairTool(
      "revert_building",
      "Reset one loaded building and its parts to OSM in a new local undo step.",
      {},
      repairs.revert_building,
    ),
    asyncTool(
      "get_survey",
      "Read a north-up block grid of absolute elevations, counts, ground and missing cells.",
      schema.surveyGrid,
      grid,
    ),
    asyncTool(
      "sample_heights",
      "Sample a bbox or line across buildings, including ground outside footprints.",
      schema.heights,
      survey,
    ),
    asyncTool(
      "sample_profile",
      "Measure a line profile with distance, coordinates, elevation and count per bin.",
      schema.profile,
      profile,
    ),
    asyncTool(
      "render_heightmap",
      "Render a north-up elevation PNG with metric grid, legend and local boundaries.",
      schema.heightmap,
      render,
    ),
    asyncTool(
      "detect_features",
      "Survey a loaded block for pointed and flat towers, courtyard features and repeated façade details. Review candidates before modelling.",
      schema.detectFeatures,
      detect,
    ),
    asyncTool(
      "review_block",
      "Review current or staged buildings together, including unexplained features, footprint checks and per-part autosuggest comparisons.",
      schema.reviewBlock,
      review,
    ),
    asyncTool(
      "fit_tower",
      "Compare square, circular, oval and diamond tower footprints around a measured center. Returns proposals without changing the draft.",
      towerFitSchema,
      tower,
    ),
    asyncTool(
      "round_corner",
      "Plan a tangent façade arc around an outline node, optionally sharing the curve with an oval tower. Preview the returned operations before applying.",
      roundCornerSchema,
      corner,
    ),
    asyncTool(
      "courtyard_tower",
      "Plan a round stair tower in the inner corner of an undivided L-shaped building, curving the yard wall around it. Preview the returned operations before applying.",
      courtyardTowerSchema,
      yardTower,
    ),
    asyncTool(
      "split_wings",
      "Compare one roof over an L- or U-shaped footprint with diagonal cuts and a roof for each wing. Returns ranked proposals without changing the draft.",
      wingsSchema,
      wings,
    ),
    asyncTool(
      "render_comparison",
      "Compare the model and LiDAR from above or from the four cardinal directions, including proposed edits.",
      renderComparisonSchema,
      views,
    ),
    asyncTool(
      "analyze_outline",
      "Inspect both sides of walls for clipped corners, recesses and projections. Review evidence before editing.",
      schema.outlineAnalysis,
      outline,
    ),
    asyncTool(
      "fit_structure",
      "Compare gable, gambrel and measured balcony setbacks. Choose a part for divided buildings.",
      schema.structure,
      structure,
    ),
    asyncTool(
      "compare_models",
      "Score current, autosuggest on proposed geometry, and proposed models with per-part errors.",
      schema.comparison,
      compare,
    ),
    asyncTool(
      "fit_tags",
      "Fit one target or several parts against LiDAR, optionally after staging operations. Use $refs for proposed parts. `recommended` is the side panel's ridge reading, scored and ready to apply; start heights from it.",
      schema.fit,
      fit,
    ),
    asyncTool(
      "evaluate_area",
      "Dry-run revisioned building batches over a loaded block. Returns scores and a combined signed residual map.",
      schema.areaEvaluation,
      area,
    ),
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
          bbox: schema.bbox,
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1, maximum: MAX_BUILDINGS },
        },
        ["bbox"],
      ),
      execute: (input: AreaInput) => JSON.stringify(getArea(input)),
    },
    {
      name: "get_lidar",
      description:
        "Page through survey returns within a loaded building's bounds plus 3 metres. Use nextOffset until null. For preview height use z_m - (surveyBiases[survey] ?? 0) - sceneGroundZ.",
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
          objectSchema({ batches: { ...schema.batches, minItems: 1 } }, ["batches"]),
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
    asyncTool(
      "list_changesets",
      "List the signed-in account's saved changesets, which one is open, and whether the pending building and tree changes are saved.",
      objectSchema({}),
      changesets.list_changesets,
      { readOnlyHint: true, untrustedContentHint: true },
    ),
    asyncTool(
      "save_changeset",
      "Save all pending building and tree changes on the server without submitting them to OSM. Give a name for a new changeset; omit it to save over the open one.",
      objectSchema({ name: schema.changesetName }),
      changesets.save_changeset,
      {},
    ),
    asyncTool(
      "open_changeset",
      "Replace all pending changes with a saved changeset's and move the map to it. Refused while pending changes are unsaved unless discard is true. Not undoable.",
      objectSchema({ id: schema.changesetId, discard: schema.discard }, ["id"]),
      changesets.open_changeset,
      { destructiveHint: true },
    ),
    asyncTool(
      "close_changeset",
      "Clear all pending changes and leave the saved changeset as it is. Refused while pending changes are unsaved unless discard is true. Not undoable.",
      objectSchema({ discard: schema.discard }),
      changesets.close_changeset,
      { destructiveHint: true },
    ),
    asyncTool(
      "delete_changeset",
      "Permanently delete a saved changeset at the given revision. Pending changes stay in the editor.",
      objectSchema({ id: schema.changesetId, revision: schema.changesetRevision }, [
        "id",
        "revision",
      ]),
      changesets.delete_changeset,
      { destructiveHint: true },
    ),
  ];

  // Clone results so callers on either surface cannot mutate editor state.
  const bridge = Object.freeze({
    listTools: () =>
      structuredClone(
        tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      ),
    get_instructions: getInstructions,
    ...repairs,
    get_survey: grid,
    sample_heights: survey,
    sample_profile: profile,
    render_heightmap: render,
    detect_features: detect,
    review_block: review,
    fit_tower: tower,
    round_corner: corner,
    courtyard_tower: yardTower,
    split_wings: wings,
    render_comparison: views,
    analyze_outline: outline,
    compare_models: compare,
    fit_structure: structure,
    fit_tags: fit,
    evaluate_area: area,
    get_building: (input?: { building?: string }) => structuredClone(getBuilding(input)),
    get_area: (input: AreaInput) => structuredClone(getArea(input)),
    get_lidar: async (input: LidarInput) => structuredClone(await getLidar(input, lifetime)),
    apply_edits: (input: EditInput) => structuredClone(applyEdits(input)),
    update_outline: (input: OutlineInput) => structuredClone(updateOutline(input)),
    split_building: (input: SliceInput) => structuredClone(splitBuilding(input)),
    add_part: (input: AddPartInput) => structuredClone(addPart(input)),
    move_part_boundary: (input: BoundaryInput) => structuredClone(movePartBoundary(input)),
    round_heights: (input: RoundHeightsInput) => structuredClone(roundHeights(input)),
    evaluate_model: async (input: EvaluationInput) => structuredClone(await evaluateModel(input)),
    ...changesets,
  });
  return { bridge, tools };
}
