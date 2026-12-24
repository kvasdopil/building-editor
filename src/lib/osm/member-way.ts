import type { LngLat } from "../buildings";

/**
 * One way member retained alongside an assembled multipolygon feature.
 *
 * Rendering needs only the assembled rings, but editing a relation boundary
 * must write the member way that owns that ring. Keeping its node identities,
 * versions, tags and coordinates makes that translation deterministic.
 */
export interface RelationMemberWay {
  id: number;
  version: number;
  role: string;
  nodes: number[];
  coordinates: LngLat[];
  node_versions: number[];
  node_tags?: Record<string, Record<string, string>>;
  tags: Record<string, string>;
}

export function relationMemberWays(value: unknown): RelationMemberWay[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (candidate): candidate is RelationMemberWay =>
      candidate !== null &&
      typeof candidate === "object" &&
      typeof (candidate as RelationMemberWay).id === "number" &&
      typeof (candidate as RelationMemberWay).version === "number" &&
      Array.isArray((candidate as RelationMemberWay).nodes) &&
      Array.isArray((candidate as RelationMemberWay).coordinates),
  );
}

/** Whether every ring's way was loaded with a version, so an outline edit can be written to it. */
export function hasWritableMembers(properties: Record<string, unknown>) {
  const { members } = properties;
  const versioned = new Set(
    relationMemberWays(properties.member_ways)
      .filter((way) => way.version > 0)
      .map((way) => way.id),
  );
  return (
    versioned.size > 0 &&
    Array.isArray(members) &&
    members.length > 0 &&
    members.every(
      (member: { type: string; ref: number; role: string }) =>
        member.type !== "way" ||
        !["", "outer", "inner"].includes(member.role) ||
        versioned.has(member.ref),
    )
  );
}
