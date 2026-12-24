# ADR 0027 - Changesets are saved in the Blob store, per OSM account

Status: Draft (2026-12-23)

Records where pending changes are kept when they are saved without being submitted, and who can
read them.

Related documents:

- [Saved changesets spec](../spec/domain/saved-changesets.md): The behaviour.
- [ADR 0014 - Assembled laser tiles are cached in a private Vercel Blob store](0014-point-tiles-cached-in-vercel-blob.md):
  The store this shares, and its limits.
- [ADR 0026 - Tree changes are listed with building changes](0026-tree-changes-are-listed-with-building-changes.md):
  The sidebar the saved changesets are in.

## Context

Pending changes lived only in one browser, and there was room for one set of them. The user asked
for changesets stored on the server, to save changes without submitting them, trees included. The
app had no database and no accounts of its own: only OSM sign-in and a private Blob store.

## Decision

- Saved changesets are JSON documents in the project's existing private Blob store, under
  `changesets/v1/<OSM host>/<user id>/`. Off Vercel they are files in `data/changesets/`. A Vercel
  deployment without the store answers 501.
- The owner is the signed-in OSM account, asked of OSM on every request.
- An `index.json` per account lists the changesets. Each save writes its content under a new key,
  then replaces the index on the condition that it is still the version that was read (`ifMatch`),
  then deletes the old content. Reads go past Blob's cache, and ask for the document uncompressed:
  the tag of a compressed answer is a weak one, which a conditional write never matches.
- Unlike the tile cache in the same store, nothing expires, and a failed read or write is an error
  rather than a miss.
- One changeset holds buildings and trees, though they are uploaded separately. An upload rewrites
  or deletes the open changeset.
- Saving is a press, not automatic. The browser's own copy stays the working one.
- The server checks a changeset's name, summary and size. Its content is checked by the browser
  that opens it.
- The undo history is not saved. Undo starts from what was opened.
- The page has one OSM sign-in, shared by the sidebar and both reviews.

## Why

- A list of a few documents per person needs no queries, so a database would be one more service
  to run for nothing it is good at. The store is there already, connected to production.
- Blob's listing has no names or counts, and its overwrites take up to a minute to reach cached
  readers. The index gives the first; new keys and uncached conditional writes avoid the second.
- Without a check on the revision, two tabs would silently overwrite each other's work.
- User ids of the development and the real OSM overlap, so the host is part of the path.
- Saving on every edit would send the whole set each time and make a slip permanent in the saved
  copy as well.
- The history keeps the whole state before and after each step, so it is many times the size of
  the changes. What it is needed for besides undo, knowing which footprints were changed
  together, is saved on its own.
- Each sign-in listens for the popup's answer. A second one finds the code already used and
  reports a failure over the first one's success.

## Consequences

- Without OSM sign-in configured, nothing can be saved, in development too.
- The store is billed and limited as a whole: if the point tiles fill the plan's quota, saving
  stops as well. The local changes are not affected.
- Changesets cannot be shared between accounts.
- A failure between writing content and the index can leave a document nothing points at. It costs
  only its size.
- Preview deployments have no store, so the section reports that it has nowhere to save.
