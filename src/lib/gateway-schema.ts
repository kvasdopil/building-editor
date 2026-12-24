import { MAX_BUILDINGS, MAX_FIT_PARTS } from "./gateway-limits";
import { statistics } from "./gateway-survey";
import { ROOF_SHAPES } from "./part-tags";
import { MAX_NAME_LENGTH } from "./changesets/meta";
const point = {
  type: "array",
  minItems: 2,
  maxItems: 2,
  items: { type: "number" },
  description: "Local [u,v] in metres in get_building's metric frame.",
};

export const building = { type: "string", description: "Loaded parent ID, e.g. way/24210110." };
export const revision = { type: "string", description: "Revision from get_building or get_area." };
export const changesetName = { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH };
export const changesetId = { type: "string", description: "Changeset id from list_changesets." };
export const changesetRevision = {
  type: "integer",
  minimum: 1,
  description: "The changeset's revision from list_changesets.",
};
export const discard = {
  type: "boolean",
  description: "True loses pending changes that are not saved. Only when the user asked for it.",
};
export const path = { type: "array", minItems: 2, maxItems: 200, items: point };
export const closed = {
  type: "boolean",
  description: "True creates an interior tower loop; false partitions along a polyline.",
};
export const change = {
  type: "object",
  additionalProperties: false,
  required: ["kind"],
  properties: {
    kind: { enum: ["move_node", "move_wall", "insert_corner", "delete_node"] },
    node: { type: "string", description: "Target node ID for move_node or delete_node." },
    edge: { type: "string", description: "Target edge ID for move_wall or insert_corner." },
    to: point,
    offset: point,
    fraction: {
      type: "number",
      exclusiveMinimum: 0,
      exclusiveMaximum: 1,
      description: "Position from the returned edge's start to end.",
    },
  },
};

export const target = {
  type: "string",
  description: "Building or part ID, or a reference from an earlier operation, e.g. $tower.",
};
export const reference = {
  type: "string",
  pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,63}$",
  description: "Name for a newly created part. Reference it as $name later in the same batch.",
};
export const references = {
  type: "array",
  items: { anyOf: [reference, { type: "null" }] },
  description: "Names in part creation order. Use null to skip a slot.",
};
export const partPair = {
  type: "array",
  minItems: 2,
  maxItems: 2,
  uniqueItems: true,
  items: target,
  description: "Two parts of this building. The edge ID belongs to the first.",
};
export const partEdge = {
  type: "string",
  description: "Shared edge ID from the first part's metric edges.",
};
export const offset = point;
export const heightIds = {
  type: "array",
  minItems: 1,
  uniqueItems: true,
  items: target,
  description: "Part IDs for merging, or optional target IDs for rounding.",
};
export const heightStep = {
  type: "number",
  exclusiveMinimum: 0,
  default: 0.5,
  description: "Height rounding increment in metres.",
};

export const operations = {
  type: "array",
  minItems: 1,
  maxItems: 200,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: [
          "create_part",
          "set_tags",
          "replace_outline",
          "remove_part",
          "reshape_part",
          "merge_parts",
          "revert_building",
          "update_outline",
          "split_building",
          "add_part",
          "move_part_boundary",
          "round_heights",
        ],
      },
      id: target,
      ref: reference,
      refs: references,
      parts: partPair,
      edge: partEdge,
      offset,
      ids: heightIds,
      keep: target,
      step: heightStep,
      geometry: {
        type: "object",
        description:
          "WGS84 GeoJSON Polygon with one ring for create_part, reshape_part or replace_outline.",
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
          "Height and roof OSM tags as strings, including downhill roof:direction in degrees. Empty string clears a tag.",
      },
      change,
      path,
      closed,
    },
  },
};

export const batch = {
  type: "object",
  required: ["building", "revision", "operations"],
  additionalProperties: false,
  properties: { building, revision, operations },
};

export function objectSchema(properties: object, required: string[] = []) {
  return { type: "object", properties, required, additionalProperties: false };
}
function vector(length: number) {
  return { type: "array", minItems: length, maxItems: length, items: { type: "number" } };
}
export const bbox = { ...vector(4), description: "WGS84 [west,south,east,north]." };
const line = {
  type: "array",
  minItems: 2,
  maxItems: 2,
  items: vector(2),
  description: "Start and end [lon,lat] in WGS84.",
};
const range = { ...vector(2), description: "Inclusive [min,max] in metres." };
const spacing = {
  cell: { type: "number", minimum: 0.1, maximum: 20, default: 0.5 },
  buffer: {
    type: "number",
    minimum: 0,
    maximum: 100,
    description: "Metres around the bbox or half-width along a line.",
  },
};
const overlay = {
  enum: ["none", "outlines", "parts"],
  default: "parts",
  description: "Parts also includes parent outlines.",
};
const mesh = objectSchema(
  {
    name: { type: "string", description: "Provenance of the supplied reference." },
    vertices: {
      type: "array",
      maxItems: 500000,
      items: vector(3),
      description: "Aligned WGS84 [lon,lat,z_m] vertices.",
    },
    indices: {
      type: "array",
      maxItems: 1500000,
      items: { type: "integer", minimum: 0 },
      description: "Flat, zero-based triangle indices.",
    },
    offsetM: {
      type: "number",
      description: "Vertical correction added to each vertex, in metres.",
    },
    groundZ: { type: "number", description: "Ground level after correction." },
  },
  ["name", "vertices", "indices"],
);
const survey = {
  ...spacing,
  source: { enum: ["lidar", "mesh"], default: "lidar" },
  mesh,
  stat: {
    enum: statistics,
    default: "p95",
    description: "LiDAR cell statistic. Mesh always samples the highest surface at cell centre.",
  },
};
export const surveyGrid = objectSchema({ ...survey, bbox }, ["bbox"]);
const profileBuffer = { ...spacing.buffer, exclusiveMinimum: 0 };
export const profile = objectSchema({ ...survey, line, buffer: profileBuffer }, ["line"]);
export const heights = {
  ...objectSchema({ ...survey, bbox, line }),
  oneOf: [{ required: ["bbox"] }, { required: ["line"], properties: { buffer: profileBuffer } }],
};
export const heightmap = objectSchema({ ...survey, bbox, overlay }, ["bbox"]);
export const batches = { type: "array", items: batch, maxItems: MAX_BUILDINGS };
export const areaEvaluation = objectSchema(
  {
    bbox,
    ...spacing,
    overlay,
    operations: batches,
    batches,
    includeImage: { type: "boolean" },
    includeGrid: { type: "boolean", default: false },
  },
  ["bbox"],
);
export const fit = objectSchema(
  {
    building,
    revision,
    part: target,
    parts: {
      type: "array",
      minItems: 1,
      maxItems: MAX_FIT_PARTS,
      items: target,
      uniqueItems: true,
    },
    operations,
    shapes: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { enum: ["flat", ...ROOF_SHAPES] },
    },
    height: range,
    roofHeight: range,
    step: { type: "number", minimum: 0.01, maximum: 100, default: 0.5 },
    top: { type: "integer", minimum: 1, maximum: 20, default: 3 },
  },
  ["building"],
);

export const comparison = objectSchema({ building, revision, operations }, ["building"]);
export const outlineAnalysis = objectSchema(
  { building, revision, buffer: { type: "number", minimum: 1, maximum: 10, default: 5 } },
  ["building"],
);
export const structure = objectSchema(
  { building, revision, part: target, edge: { type: "string" } },
  ["building"],
);

const block = {
  bbox,
  buildings: {
    type: "array",
    items: building,
    uniqueItems: true,
    minItems: 1,
    maxItems: MAX_BUILDINGS,
  },
  images: { type: "boolean", default: false },
};
export const detectFeatures = objectSchema(block, ["bbox"]);
export const reviewBlock = objectSchema({ ...block, batches }, ["bbox"]);
