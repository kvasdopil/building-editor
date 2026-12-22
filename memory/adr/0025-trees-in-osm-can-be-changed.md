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
  other tags. A field put back to what the tree says leaves the change, and a change with no field
  left is dropped.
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
- Sending the version lets the API refuse a change to a node that has moved on since it was last
  read, instead of overwriting it. The refusal reaches the user as the upload's error, nothing is
  written, and the changed trees are read again past the caches.
- Without remembering the upload, a stale cached tile would show the old tags and offer the old
  version, and the next change to the same tree would be refused as a conflict.
- Only three tags are editable because they are the ones this app can say something about. A
  general tag editor for nodes is a different tool.
- The brush is kept off mapped trees because a stroke over a park would retype trees someone
  surveyed on the ground.

## Consequences

- The version check covers only the time since the node was last read, not since the change was
  made. A change is the value the user chose, so if somebody else changes the same tag in between
  and the tile is read again, the upload replaces their value. This is what the per-field design
  gives up; the properties and the review show each change with the value it replaces so the
  user can see it.
- **Clear** on the changed row drops every pending change. It is the only way to drop one whose
  tree is no longer loaded or no longer exists.
- A node is sent only when its version and its `natural=tree` tag arrived, since a modify with a
  partial tag set would strip the node.

- A `leaf_type` the panel does not offer (`mixed`, `leafless`) reads as "not set". It is kept
  unless the user picks a kind, and it cannot be removed here.
- A `height` in feet is shown in metres and, once changed, written in metres.
- The 60 m and 40 m limits apply to what is typed; a larger value already in OSM is left as it is
  until edited.
- The source is prefilled with the laser scan only when the changeset has new trees. For changes
  alone it starts empty, for the user to say where the values come from.
- Every cached OSM tile is read again once, because of the schema bump.
- The upload of a changed tree has not been tried against a live API.
