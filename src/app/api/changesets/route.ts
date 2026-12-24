import { readChangesetInput, withChangesets } from "@/lib/changesets/route";

/** The signed-in account's saved changesets, without their content. */
export function GET() {
  return withChangesets(async (store) => ({ changesets: await store.list() }));
}

/** Save pending changes as a new changeset. Nothing is sent to OSM. */
export function POST(request: Request) {
  return withChangesets(async (store) => ({
    changeset: await store.create(await readChangesetInput(request)),
  }));
}
