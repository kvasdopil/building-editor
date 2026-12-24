import type { Bounds } from "../geometry";

/**
 * What the server and the browser both know about a saved changeset: pending
 * changes kept on the server under a name, before anything is sent to OSM. It
 * is not an OSM changeset, which only exists once something is uploaded.
 */

/** What a changeset holds, for the list to say without reading its content. */
export interface ChangesetSummary {
  /** Pending building changes, counted as the change counter does. */
  buildings: number;
  /** Pending tree changes, on the same terms. */
  trees: number;
  /** Where the changes are, or null when that is not known. */
  bounds: Bounds | null;
}

export interface ChangesetMeta extends ChangesetSummary {
  id: string;
  name: string;
  /** Goes up with every save, so a save over somebody else's is refused. */
  revision: number;
  /** Absolute ms. */
  createdAt: number;
  updatedAt: number;
}

export const MAX_NAME_LENGTH = 120;

/**
 * The largest request that is accepted. Vercel refuses a body over 4.5 MB
 * before it reaches the route, with an answer nobody can read.
 */
export const MAX_CHANGESET_BYTES = 4_000_000;

export const TOO_LARGE = "These changes are too large to save as one changeset.";
export const UNREACHABLE = "The saved changesets could not be reached.";

/** Why a request about a changeset was refused, with the HTTP status that says so. */
export class ChangesetError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

function isBounds(value: unknown): value is Bounds {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((edge) => typeof edge === "number" && Number.isFinite(edge))
  );
}

export function isChangesetSummary(value: unknown): value is ChangesetSummary {
  return (
    isRecord(value) &&
    isCount(value.buildings) &&
    isCount(value.trees) &&
    (value.bounds === null || isBounds(value.bounds))
  );
}

export function isChangesetMeta(value: unknown): value is ChangesetMeta {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    isCount(value.revision) &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number" &&
    isChangesetSummary(value)
  );
}
