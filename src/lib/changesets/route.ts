import { NextResponse } from "next/server";
import { fetchUser, OAUTH_BASE, readSession } from "../osm/oauth";
import { type ChangesetInput, type ChangesetStore, changesetStore } from "./changeset-store";
import { documentStore } from "./document-store";
import {
  ChangesetError,
  isChangesetSummary,
  isRecord,
  MAX_CHANGESET_BYTES,
  MAX_NAME_LENGTH,
  TOO_LARGE,
  UNREACHABLE,
} from "./meta";

const NO_STORE = { headers: { "cache-control": "no-store" } };

/**
 * Answer a request about saved changesets with the caller's own store. Who is
 * calling is asked of OSM each time: the cookie holds a token, not an identity,
 * and a revoked token must not keep reading somebody's work.
 */
export async function withChangesets(
  run: (store: ChangesetStore) => Promise<unknown>,
): Promise<Response> {
  try {
    const documents = documentStore();
    if (!documents)
      throw new ChangesetError(501, "This deployment has nowhere to save changesets.");
    const session = await readSession();
    const user = session && (await fetchUser(session.accessToken));
    if (!user) throw new ChangesetError(401, "Log in with OpenStreetMap to save changesets.");
    // User ids of the development and the real OSM overlap, so the host is part of the owner.
    const owner = `${new URL(OAUTH_BASE).host}/${user.id}`;
    return NextResponse.json(await run(changesetStore(documents, owner)), NO_STORE);
  } catch (error) {
    if (error instanceof ChangesetError)
      return NextResponse.json({ error: error.message }, { status: error.status, ...NO_STORE });
    console.error("saved changesets request failed", error);
    return NextResponse.json({ error: UNREACHABLE }, { status: 502, ...NO_STORE });
  }
}

/** The changeset in a request body, and the revision it is saved over if it names one. */
export async function readChangesetInput(
  request: Request,
): Promise<ChangesetInput & { revision?: number }> {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_CHANGESET_BYTES)
    throw new ChangesetError(413, TOO_LARGE);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!isRecord(body)) throw new ChangesetError(400, "Expected a JSON body");
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length === 0 || name.length > MAX_NAME_LENGTH)
    throw new ChangesetError(400, `A name of 1 to ${MAX_NAME_LENGTH} characters is needed.`);
  const { summary, content, revision } = body;
  if (!isChangesetSummary(summary) || !isRecord(content))
    throw new ChangesetError(400, "Expected a summary and the content of the changeset");
  const { buildings, trees, bounds } = summary;
  return {
    name,
    summary: { buildings, trees, bounds },
    content,
    revision: typeof revision === "number" ? revision : undefined,
  };
}
