import { errorIn } from "../json-request";
import { type ChangesetContent, isChangesetContent } from "./content";
import {
  ChangesetError,
  type ChangesetMeta,
  type ChangesetSummary,
  isChangesetMeta,
  isRecord,
  MAX_CHANGESET_BYTES,
  TOO_LARGE,
  UNREACHABLE,
} from "./meta";

/** The browser's calls to `/api/changesets`. Each throws with a message to show. */

export interface PendingChanges {
  content: ChangesetContent;
  summary: ChangesetSummary;
}

async function send(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(`/api/changesets${path}`, { cache: "no-store", ...init });
  const body: unknown = await response.json().catch(() => null);
  if (response.ok && isRecord(body)) return body;
  throw new ChangesetError(response.status, errorIn(body) ?? UNREACHABLE);
}

function changesetIn({ changeset }: Record<string, unknown>): ChangesetMeta {
  if (!isChangesetMeta(changeset)) throw new Error("The server's answer was not understood.");
  return changeset;
}

export async function listChangesets(): Promise<ChangesetMeta[]> {
  const { changesets } = await send("");
  if (!Array.isArray(changesets) || !changesets.every(isChangesetMeta))
    throw new Error("The server's answer was not understood.");
  return changesets;
}

/** Save as a new changeset, or over `target` at the revision given. */
export async function saveChangeset(
  name: string,
  pending: PendingChanges,
  target?: { id: string; revision: number },
): Promise<ChangesetMeta> {
  const body = JSON.stringify({ name, revision: target?.revision, ...pending });
  if (new Blob([body]).size > MAX_CHANGESET_BYTES) throw new Error(TOO_LARGE);
  return changesetIn(
    await send(target ? `/${target.id}` : "", {
      method: target ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body,
    }),
  );
}

export async function readChangeset(
  id: string,
): Promise<{ meta: ChangesetMeta; content: ChangesetContent }> {
  const answer = await send(`/${id}`);
  if (!isChangesetContent(answer.content))
    throw new Error("This changeset cannot be opened: its content is not readable here.");
  return { meta: changesetIn(answer), content: answer.content };
}

export async function deleteChangeset(id: string, revision: number): Promise<void> {
  await send(`/${id}?revision=${revision}`, { method: "DELETE" });
}
