import { ChangesetError } from "@/lib/changesets/meta";
import { readChangesetInput, withChangesets } from "@/lib/changesets/route";

interface Context {
  params: Promise<{ id: string }>;
}

/** One saved changeset with its content, to open it. */
export function GET(_request: Request, { params }: Context) {
  return withChangesets(async (store) => {
    const { meta, content } = await store.read((await params).id);
    return { changeset: meta, content };
  });
}

/** Save over the revision the caller has; 409 when there is a later one. */
export function PUT(request: Request, { params }: Context) {
  return withChangesets(async (store) => {
    const { revision, ...input } = await readChangesetInput(request);
    if (revision === undefined) throw new ChangesetError(400, "Expected the revision saved over");
    return { changeset: await store.update((await params).id, revision, input) };
  });
}

/** Delete the revision the caller has (`?revision=3`); 409 when there is a later one. */
export function DELETE(request: Request, { params }: Context) {
  return withChangesets(async (store) => {
    const revision = Number(new URL(request.url).searchParams.get("revision") ?? Number.NaN);
    if (!Number.isInteger(revision)) throw new ChangesetError(400, "Expected a revision");
    await store.remove((await params).id, revision);
    return { deleted: true };
  });
}
