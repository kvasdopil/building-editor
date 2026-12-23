# ADR 0024 - Trees are uploaded on their own

Status: Draft (2026-12-22)

Records how accepted trees reach OpenStreetMap. Amended by
[ADR 0025](0025-trees-in-osm-can-be-changed.md): the changeset now also carries modified nodes,
with versions, for trees already in OSM. Amended by
[ADR 0026](0026-tree-changes-are-listed-with-building-changes.md): tree changes are listed in the
Changes sidebar and their review is opened from there.

Related documents:

- [ADR 0020 - Trees are found in the browser](0020-trees-are-found-in-the-browser.md): Where
  proposals come from and why accepted trees sit outside the edit stores.
- [ADR 0002 - All upstream OSM traffic goes through a cached, rate-limited proxy](0002-cached-rate-limited-osm-proxy.md):
  Why the upload goes through this app's server.
- [Trees spec](../spec/domain/trees.md): The behaviour.
- [Submission spec](../spec/domain/osm-submission.md): The building upload this reuses.

## Context

Trees mode could accept proposals but not upload them; that was held back until asked for. The
building upload already has sign-in, a changeset route and a plan format, built around ways and
their validation.

## Decision

- Accepted trees are uploaded in a changeset of their own, from a small review dialog in Trees
  mode, not through the Changes sidebar or the building review. (Since
  [ADR 0026](0026-tree-changes-are-listed-with-building-changes.md) that review is opened from
  the Changes sidebar, which lists the tree changes; it is still its own review.)
- The changeset is the building upload's `ChangesetPlan` with nothing but created nodes, posted to
  the same `/api/osm/changeset` route. No server code changes.
- A tree is `natural=tree`, with `leaf_type` only when the user said what kind it is through a
  brush mode or its properties. `height` and `diameter_crown` are written from the laser scan,
  each changeable per tree before the upload and left out when emptied. (At first neither was
  written; they were added on request, with the properties to correct them.)
- The real OSM asks for a second press, as the building upload does.
- An uploaded tree is remembered in the browser until the OSM data read back contains it.
- Only accepted trees standing in OSM data loaded at that moment are offered for upload.
- An upload that was sent and got no usable answer is treated as unknown, not failed: the review
  refuses to send again and points at the account's changesets.

## Why

- A tree upload has none of what the building review exists to check: no ways, shared nodes,
  versions or geometry. Putting trees in that review would mix two unrelated lists, and one
  failing would hold the other back.
- Reusing the plan format keeps one upload path, one token handling and one place that renders
  osmChange.
- `leaf_type` is only as good as what the user looked at, so the app never guesses it.
- The laser height is a canopy-top reading at about 2 points/m² and tends low, and the crown width
  is the diameter of a circle with the crown's area. Both are measurements rather than guesses,
  the changeset names their source, the crown is drawn to scale so a wrong one can be seen, and
  either can be corrected or dropped per tree.
- OSM tiles are cached here and upstream. Without remembering uploads, a reload could propose the
  same crown again and a second upload would duplicate the node.
- Accepted trees are kept across sessions, so one can be days old and far from the view. The only
  check that nobody mapped it since is against loaded OSM data, so a tree outside it is held back
  rather than uploaded unchecked.
- A new node conflicts with nothing, unlike a modified way with a stale version. A retry after a
  lost answer would silently add every tree twice, so the app does not offer one.

## Consequences

- Trees and buildings pending at once take two uploads and two changesets.
- The loaded OSM data can itself be up to its cache lifetime old, so the 2.5 m check can miss a
  tree mapped in the last while.
- The upload is not validated beyond the 2.5 m check against mapped trees. Whether each proposal
  is a tree is the user's review, by click or brush.
- Uploading many trees found by one detector is close to what OSM calls an import. The user
  accepts each tree and the changeset carries the laser source, but nobody should upload large
  areas without looking, and the local community's view on this may differ.
- The remembered uploads live in one browser. Another browser with a stale tile could still
  propose a tree uploaded from this one.
