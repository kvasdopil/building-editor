# ADR 0025 - Trees already in OSM can be changed

Status: Draft (2026-12-22)

Records how a tree that OpenStreetMap already has is changed from Trees mode.

Related documents:

- [ADR 0024 - Trees are uploaded on their own](0024-trees-are-uploaded-on-their-own.md): The
  changeset these changes travel in, and how an upload is remembered past a stale tile.
- [ADR 0002 - All upstream OSM traffic goes through a cached, rate-limited proxy](0002-cached-rate-limited-osm-proxy.md):
  The tile cache whose schema this bumps.
- [Trees spec](../spec/domain/trees.md): The behaviour.

## Context

Trees mode could select and change only the trees accepted from the laser scan. A tree already in
OSM was drawn and nothing more, and the spec said such trees are not edited here. The user asked
for them to be selectable too, to update them when wanted.

## Decision

- A tree in OSM whose node is loaded can be selected and gets the same properties as an accepted
  tree: `leaf_type`, `height` and `diameter_crown`. Nothing else about it can be changed here: not
  its position, not its other tags, and it cannot be deleted.
- A change is kept per field (kind, height, crown width), by element id, in the browser
  (`building-explorer:tree-edits`), not as a copy of the node. It is laid over whatever tags the
  node has when it is drawn or uploaded, so a tree somebody else has changed meanwhile keeps their
  other tags. A change that leaves every tag as OSM has it is dropped.
- The upload sends the node whole: every tag as read, with the changed ones replaced or removed,
  at its read position and version. It goes in the trees' own changeset, alongside new trees.
- The tile schema goes to v5: each mapped tree now carries its version and all its tags.
- A change is uploaded only while its node is loaded, since the version is needed. The others are
  counted in the review and left pending.
- After an upload, the tags sent and the version OSM answered with are remembered
  (`building-explorer:saved-tree-edits`) until the loaded data has that version.
- The brush still leaves trees in OSM alone. Changing one is always a deliberate click.

## Why

- Field-level changes rather than a stored copy: the pending change survives the tree being edited
  by someone else, and what is sent is always built from the tags most recently read.
- Sending the version lets the API refuse a change to a node that has moved on, instead of
  overwriting it. The refusal reaches the user as the upload's error and nothing is written.
- Without remembering the upload, a stale cached tile would show the old tags and offer the old
  version, and the next change to the same tree would be refused as a conflict.
- Only three tags are editable because they are the ones this app can say something about. A
  general tag editor for nodes is a different tool.
- The brush is kept off mapped trees because a stroke over a park would retype trees someone
  surveyed on the ground.

## Consequences

- A `leaf_type` the panel does not offer (`mixed`, `leafless`) reads as "not set". It is kept
  unless the user picks a kind.
- A `height` in feet is shown in metres and, once changed, written in metres.
- The 60 m and 40 m limits apply to what is typed; a larger value already in OSM is left as it is
  until edited.
- The changeset's prefilled source names the laser scan, which fits new trees. For a changeset of
  changes only, the user should say where the new values come from.
- Every cached OSM tile is read again once, because of the schema bump.
- The upload of a changed tree has not been tried against a live API.
