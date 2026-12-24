import { osmToBuildings } from "../../src/lib/osm/parse.ts";
import { createGateway } from "../../src/lib/use-ai-gateway.ts";
import { planGatewayBatch } from "../../src/lib/gateway-edits.ts";

// Import after registering ts-hooks.mjs. The editor state changes only through apply.
export function testGateway(
  loadCloud,
  features,
  loadBounds,
  signal = new AbortController().signal,
  loadTerrain,
  changesets,
) {
  let draft = { features, state: { edits: {}, geometryEdits: {}, createdParts: {} }, nextId: 1 };
  return createGateway(
    {
      read: () => draft,
      apply: (batches) => {
        const result = planGatewayBatch(features, draft.state, draft.nextId, batches);
        draft = { features, state: result.state, nextId: result.nextId };
        return result.results;
      },
      changesets,
    },
    signal,
    loadCloud,
    loadBounds,
    loadTerrain,
  );
}

/** A single parent (defaults to way/12) from an open WGS84 ring. */
export function testBuilding(vertices, tags = {}, wayId = 12) {
  const nodes = vertices.map(([lon, lat], index) => ({
    type: "node",
    id: (wayId - 12) * 100 + index + 1,
    version: 1,
    lon,
    lat,
  }));
  const way = {
    type: "way",
    id: wayId,
    version: 1,
    tags: { building: "yes", ...tags },
    nodes: [...nodes.map(({ id }) => id), nodes[0].id],
  };
  return osmToBuildings({ elements: [...nodes, way] });
}
