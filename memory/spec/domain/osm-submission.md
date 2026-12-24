# Submitting changes to OpenStreetMap

Status: Active (2026-08-19)

Normative rules for turning the local pending changes into an OSM changeset, and for the checks that must pass before it is uploaded. Read this before changing `src/lib/osm/changeset.ts`, `src/lib/osm/changeset-comment.ts`, `src/lib/osm/changeset-tags.ts`, `src/lib/osm/nodes.ts` or `src/lib/osm/validate.ts`.

Related documents:

- [Building Explorer domain spec](building-explorer.md): The editing behavior that produces these pending changes — tag edits, Cut hole, Slice, Add part, and the height rules the checks reuse. Read it first.
- [EP-001 Edit buildings and submit to OSM](../../plans/epics/EP-001-osm-editing/index.md): Delivery sequence. Read it to see which slice owns sign-in and the upload itself.
- [Live OSM data for editing](../../adr/0001-live-osm-data-for-editing.md): Why edit targets come from the OSM API and carry element type, id and version. Node identity below depends on it.

## Scope

The flow runs end to end: review, sign in, upload. What is _not_ automatic is the decision to write —
the Upload button is gated on a signed-in account, zero unignored errors, a comment, and, for a production host,
a confirmation.

Trees mode is a second caller of `/api/osm/changeset`: it posts a plan of nothing but nodes, new
`natural=tree` nodes and trees already in OSM modified at the version read, from its own small
review. That review skips this document's review and pre-upload checks, which are about ways and
their geometry, except the [comment and source rule](#review-before-upload). See [trees.md](trees.md#submitting) and
[ADR 0024](../../adr/0024-trees-are-uploaded-on-their-own.md) and
[ADR 0025](../../adr/0025-trees-in-osm-can-be-changed.md).

## What a changeset must carry

### Node identity

Every vertex of an edited or created footprint is resolved against the nodes already loaded, and reused when it matches one:

- **Exact position match always reuses.** OSM stores coordinates as fixed-point integers scaled by 1e7, so two vertices that round to the same 7 decimals are the same place and must be the same node.
- **A near miss (within 3 cm) reuses only within the edit's own building group** — the outline and its parts. Absorbing a vertex into an unrelated building's node ties the two together for every future edit, so that stays deliberate.
- **Two new vertices at one position collapse into one node.** Without this the two parts either side of a slice are not joined, only coincident.
- The node index is built from loaded building and part features only, so a vertex can never be glued onto a highway or fence node — those are never parsed.

The result: slicing a building in two adds two nodes, not eight, and an unchanged wall keeps every node id it had.

**A node inserted and dragged in one Add node gesture is still new.** Its temporary edge coordinate
is only the start of the interaction, not an OSM node origin, so the geometry override records no
`from`/`to` move for it. Submission resolves its released coordinate through the normal exact-match,
near-match, and new-node rules. Coincident walls that received the insertion therefore share the same
new node, while the upload never attempts to modify a nonexistent node at the pressed coordinate.

### Moving or merging a node

**A freely dragged corner moves its node; it never replaces it.** Position alone cannot tell a moved vertex
from a new one, so each drag records the upstream node id and its `from`/`to` pair on the geometry
override. Legacy pairs without ids remain readable. Upload turns that into a `modify` on the node itself.

This is the only way a drag can keep the promise the shared-vertex expansion makes. Replacing the
node creates one at the new corner and leaves the old one behind: orphaned in OSM, stripped of any
tags it carried, and still holding every way this editor cannot see — a fence, a path, an outline
outside the loaded tiles — at the corner the mapper believed they had moved. Moving the node carries
all of them, loaded or not. It is also what JOSM does, and why OSM node history is worth anything.

- **A `modify` replaces the element**, so it carries the node's version — or the API cannot reject a
  conflict — and the node's own tags — or the upload deletes them. Both are parsed out of the tile
  and indexed alongside the node (`osm/nodes.ts`). A node whose version is not in the loaded data is
  never moved: that is a blocking `node-version-unknown`, not a guess.
- **Dragging the same node twice is one move**, from where OSM has it, and dragging it back to where
  it started is no move at all. Shared-vertex matching and move composition use the OSM coordinate
  grid, including vertices returned through boolean geometry projection. All nodes in a wall gesture
  compose simultaneously; one node landing on another node's vacated position does not merge them.
- **A node dragged exactly onto another node merges into the target node.** Edited way and relation-
  member node lists use the target node id instead of moving the source node onto it, so no stacked
  nodes are written. An adjacent duplicate in one ring collapses to the surviving corner. Owners not
  present in the loaded building/part collection are not rewritten and may continue to reference the
  source node, and OSM then keeps it (see [Unused nodes](#unused-nodes)). A recorded merge retains its surviving node id when that corner is dragged again, so the
  source is not accidentally resurrected as a second node at the survivor's new position.
- **A node that has been dragged away is no longer at its old position.** Another vertex landing on
  the vacated spot resolves as a new node, not as the one that left.
- **Ways an upload would rewrite identically are left out.** Moving a node changes the node, not the
  ways listing it, so a drag that only moved corners sends the node and nothing else. Resending those
  ways would bump their versions for nothing and invite a conflict over elements we are not
  changing — the same rule tag-only edits already follow. Their review entries stay, because the
  buildings really are being reshaped, through their nodes.

Direct node dragging expands one exact-coordinate vertex into every loaded building and part that
uses it. Each affected existing entity receives a geometry override at the same new coordinate, and
each records the same move; a drawn part updates its own geometry and records nothing, having no
upstream node to move. The scope is deliberately the loaded building/part collection—the editor
cannot update an owner whose geometry it has not read—but moving the node rather than replacing it
is what makes that scope a display limit rather than a data one. A footprint belonging to an applied
compound geometry entry cannot be reverted independently; the Changes sidebar explains that the
complete edit must be undone. For legacy states already split by a parent-only revert, an explicit
drag reconciles other retained claims for that same node and materializes loaded missing owners.
Slice replacements preserve prior node-move records instead of dropping their upstream identity.

MapLibre's rendered point coordinate is only a hit-test result, not node identity: projection can
round it away from the exact source coordinate. A draggable handle therefore carries polygon, ring
and vertex indexes and resolves those back into the selected source geometry before finding shared
owners. Comparing the rendered coordinate directly makes an apparently active drag a no-op because
no exact vertex matches it.

### Node insertion into shared walls

A slice or exterior-part draft ends on a wall, so its snapped vertices can lie on a segment of the outline (or, for Slice, of a sibling part) without being nodes of it. Those vertices are inserted into the host way at the right position, ordered along the segment. Unjoined, the part boundary crosses the outline with nothing shared — what JOSM reports as crossing building ways, and what comes apart the first time somebody drags the wall.

**This happens in the local model first, when the cut is made.** A wall is rarely one element's
alone: cutting the left half of a building already split down the middle puts a corner in the middle
of the _right_ half's wall too, and that half is not touched by the cut. Every corner the operation
produces that was not already there is therefore inserted into every ring of the building group it
lands on — the outline and every part, drawn or upstream — before the edit is stored. Doing it
locally rather than only at upload is what makes the map, the 3D view and the next edit agree: a
shared corner is one coordinate, so dragging it later moves every element that owns it, and the
pre-upload checks measure the geometry that will actually be sent.

Add part applies the same rule specifically to both snapped attachment points. Each point is inserted
into every existing, edited, or newly created base-part ring whose segment shares the outline edge.
This includes a snap that already existed as a node of another element: sharing its coordinate does
not make it part of the sibling way until that sibling's node list also includes it.

The gateway also checks new draft part corners against adjacent outlines and parts. A
multipolygon takes part when every member way was loaded with a version; otherwise its outline
is left alone, because an edit to it could not be written. A junction is shared locally when an
incident edge follows the neighbouring wall. An isolated point touching that wall leaves the
neighbouring outline unchanged.

Before that, the gateway runs a drawn part's wall through any corner of the same building it
misses by up to 15 cm, when the two outlines follow each other there
([ADR 0028](../../adr/0028-the-gateway-bends-a-drawn-wall-to-a-near-corner.md)). Only the drawn
wall bends: the building outline and mapped parts stay as they are. A wall that already runs
along another outline at that place stays too, since bending it would open a gap on its other side.
An outline that only crosses the wall, as a part overlapping it by a few centimetres does, does not
hold it back. A part raised by `min_height` or `building:min_level` neither bends nor is met.

These near misses are left as drawn: a part's own corner beside a straight wall that cannot bend,
such as the OSM outline; two corners close to each other; and walls of different buildings.

The changeset pass stays as the backstop, and it is narrower in one way that matters: it can only
insert into ways it loaded from OSM, so a part drawn in this session is out of its reach. The local
pass has no such limit.

For a new node on a multipolygon wall, the changeset pass looks for one owning
member segment in the effective node lists at their final positions. It inserts nodes
in member order, retaining the way version, tags and closure. An adjacent relation outside
the edited group needs a shared stretch of wall. A single point of contact is insufficient.
An ambiguous or unversioned match raises `node-not-joined-to-host`.
When the member way has no standalone building feature, submission review groups the
insertion under the selectable relation and identifies the member way and its version.
The upload still modifies the member way. A missing parent remains a blocking error.

A relation host delegates boundary changes to its member ways. The parsed feature retains each
member's coordinates, node identities, direction, version and tags. During submission, every old
boundary node (at its moved position, when applicable) must still occur in the edited ring in the
same cyclic order. New vertices between two consecutive surviving anchors belong to that member.
This works for both closed member rings and rings assembled from multiple open members, including an
Add part detour outside the old segment. Removing or reordering an existing boundary node is still
blocked because ownership would no longer be deterministic.

Relation ring matching accepts reversed winding as well as reordered polygons and holes, while
preserving the original member-way direction on export. Every boundary member must be loaded with
its version. Geometry gestures (including Slice, Add part, Cut hole, node/wall edits, and geometry
fixes) run the topology assembly checks before publishing their effects. Unsupported member mapping
or conflicting node destinations reject the entire gesture, leaving pending edits, generated ids,
transferred roof tags, and history untouched. Unrelated pre-existing errors do not block an edit to
another building; upload retains the full safety checks.

Offline coverage in `scripts/lib/geometry-transaction.test.mjs` exercises the actual UI planners for
slice, repeated drags, legacy partial-revert recovery, history serialization, merge survival, reversed
rings, and rejected topology. Its relation is synthetic; it is not a captured browser state for
`relation/21254745`.

### Ids for drawn elements

An element drawn here has no OSM id until an upload assigns one, so it carries a **negative
placeholder** in the app's ordinary `type/id` form: `way/-1`, `way/-2`. That is the same convention
JOSM ("way -1") and iD ("w-1") use internally, and the changeset sends exactly that number —
`<way id="-1">` — so the id in the review dialog and the id in the `osmChange` are one and the same.
`parseOsmRef` still refuses it, because there is nothing upstream to fetch or link to, and a negative
id is therefore also the test for "was this drawn here".

The review dialog says so where it lists elements, because a negative id in a list of things about to
be written reads like a bug otherwise.

The type in the ref names the way the user drew. If holes make that way upload as a multipolygon, the
relation takes the same placeholder number and the member ways get their own; placeholder ids are
scoped per element type in an `osmChange`, so `relation -1` and `way -1` do not collide.

### Elements that are not there

`drawn-element-missing` and `element-not-loaded` are separate errors because the fixes differ. A tag
override on a negative id whose geometry is gone can only be reverted and drawn again; an override
on a real element whose tile is not loaded just needs the map panned back, so the current version can
be read. Both halves of the pending change set persist (see the [building explorer
spec](building-explorer.md)), so the first should now only happen where storage is unavailable.

### Versions

Every modify carries the `version` read from the API, so a stale edit is rejected as a conflict instead of silently overwriting newer data. An element with no known version is an error, not a guess.

### Element shape

A way holds exactly one ring, so anything with holes becomes a `type=multipolygon` relation:

- Cutting a hole in an existing way **converts** it: the way stays as the untagged `outer` member and the tags move to the new relation, which is what the multipolygon wiki prescribes ("outer ways must be left untagged") and what JOSM's _create multipolygon_ does.
- Cutting a contained hole or applying a boundary-crossing mask to a building with parts plans geometry changes for the outline and every intersected part. Elements that contain the loop become multipolygons; elements crossed by it retain the boolean-subtracted notched outline or resulting polygon set. Coincident hole and intersection vertices resolve through the normal node-reuse pass, so the affected elements share nodes rather than uploading stacked copies.
- A created part with holes becomes new ways plus a new relation.
- Existing relation geometry is written through its member ways, never by replacing the assembled relation geometry. Parsed relation features retain every loaded member way's coordinates, node ids, direction, version and tags. Existing boundary nodes may move, and new vertices may be inserted between consecutive surviving nodes of either a closed member or one of several open members that assemble a ring. The relation and its member list remain unchanged unless its tags also changed, or a Slice through its courtyards rewrites them (next bullet). Removing or reordering an existing boundary node is normally unsupported because the owning member path can no longer be inferred safely. A closed member has a narrow retained-node exception: an old boundary node may leave the retained ring only if it stays on another way after the edit, and at least three distinct original anchors survive in order. That way is either a part drawn in this session in the same building group, or a loaded way of another footprint in the group that is not one of the relation's own members (those are rewritten through the relation itself) and, when that footprint is edited too, still has a corner there. The evidence is the node's id, so a different node at the same position does not count. Add part applies this only to outer rings; Slice may transfer outer or inner boundary nodes to the new sibling fragment; any other edit, such as the review's **Fix** for a spike, may take a corner off a ring when, for example, a tower part keeps it. The original closed member still owns the retained ring, while transferred entrance nodes retain their identity and tags on the sibling, and a node left on another way is never deleted. Open-member chains and removals without that retained-node evidence remain blocked.
- A Slice through a relation's courtyards changes which rings exist, so no member path can be kept: a courtyard's inner way ends up as part of an outer ring or of a new part. When every member is an untagged closed way that no other loaded relation lists, and every node any member held survives on one of the relation's new rings or on a part created in the same building group, submission rewrites the member list instead ([ADR 0018](../../adr/0018-slicing-a-multipolygon-through-its-courtyards.md)). Each new ring keeps the member way of its role that shares the most nodes with it, rewritten to the new ring; a member whose ring is unchanged, from any start or direction, is not resent. Rings left over get new ways, and members no ring uses are deleted `if-unused`. A relation left with a single outer ring is no longer a multipolygon: that ring's way takes the relation's tags without `type`, and the relation is deleted. Every other relation change, a tagged or open member, or a lost node keeps the `relation-geometry-unsupported` error.
- Polygon and hole array positions carry no OSM identity. When geometry processing reorders a relation's polygons or inner rings, submission pairs each edited ring to exactly one source ring by role and the cyclic order of its surviving OSM node anchors. Zero or multiple matches remain an error rather than an arbitrary choice.

### Tags

- A pending value equal to what OSM already has is dropped from the changeset, so no version is bumped for nothing.
- An override with an empty value deletes the tag, which is how OSM expresses a tag deletion.
- Values are trimmed before comparison and upload.

### No winding rule

OSM has no ring-direction convention for buildings — "the direction of the ways does not matter" — and JOSM only checks direction for `natural=coastline` and `natural=land`. Ring order is therefore never rewritten on upload. Internally, geometry follows GeoJSON RFC 7946 (outer counter-clockwise, holes clockwise) because turf, MapLibre and the 3D extrusion read it; `signedRingArea`, `orientRing`, `closeRing` and `openRing` in `src/lib/geometry.ts` are the single implementation.

### No coordinate grid beyond OSM's own

The only grid is OSM's 1e-7 degree (~1.1 cm) fixed point, and rounding to it is lossless. Nothing snaps existing nodes to a coarser grid: that would _move_ them, and adjacent buildings share nodes, so a move meant for one building would drag its neighbours.

## Signing in

Sign-in is OAuth 2.0 with PKCE against the **development** API, because writes are proven there before
production (EP-001 FT-07). The submit dialog is where it lives: the signed-in account name with a
**Log out** button, or a **Log in with OpenStreetMap** button when signed out. The host is named next
to the account, so a dev-server identity is never mistaken for a production one.

The browser never holds an access token. It starts the flow, receives an authorization code, and hands
that code to this app's own route, which exchanges it and stores the token in an httpOnly cookie —
ADR 0002 forbids the browser from talking to an upstream API, and a token it cannot read is a token it
cannot leak. Consent itself is the one upstream navigation that cannot be proxied: it has to happen on
the OSM site, in the user's own session.

Rules that follow from that:

- **The session is confirmed upstream, not trusted from the cookie.** A token the user revoked on
  their OSM account page must read as signed out here, so `/api/osm/session` asks OSM who the token
  belongs to.
- **Signing out revokes the token** before dropping the cookie. A sign-out that leaves a live token
  upstream is not a sign-out.
- **`state` is checked on the way back**, and the PKCE verifier is consumed once. A response that did
  not start in this session is refused, not exchanged.
- **Sign-in happens in a popup**, so the map, the selection and the pending changes survive it. A
  blocked popup falls back to a full-page redirect, which is safe only because pending changes
  persist — see the [building explorer spec](building-explorer.md).
- **The only scopes requested are `read_prefs` and `write_api`.** There is no per-element scope:
  `write_api` ("Modify the map") covers nodes, ways and relations through a changeset. `write_api` is
  requested at sign-in, while nothing writes yet, so uploading later does not send everyone through a
  second consent screen. `write_redactions` ("Redact map data") is a moderator scope for editing
  element history and must never be requested.
- **The dev instance and production are separate installations** with separate accounts and separate
  application registries, so an application registered on one is an _unknown client_ on the other —
  `invalid_client` at the token endpoint, not a secret problem. `OSM_OAUTH_BASE` chooses which, and the
  account row names the host, in amber when it is the real map.
- **A confidential application is supported and preferred where available.** The exchange runs on the
  server, so `OSM_CLIENT_SECRET` can be held properly; PKCE is sent either way, because it proves the
  browser that finished the flow started it, which a secret does not.
- **The client id and OAuth host are server-only configuration** (`OSM_CLIENT_ID`, `OSM_OAUTH_BASE`),
  read in one module and served to the browser by `/api/osm/session`. `NEXT_PUBLIC_` would inline them
  at build time, so a client id could only change by rebuilding and one build could not serve both dev
  and production. A public PKCE client id is not a secret — it travels in the consent URL — so this is
  about configuration, not concealment.
- **Auth requests skip the tile limiter.** Its token bucket rations shared map data; a sign-in queued
  behind thirty pending tiles would be a bug. They still identify the client, as the policy requires.
- **The redirect URI is the origin in use, plus `/oauth/callback`.** OSM forces https on redirect URIs
  and exempts only `127.0.0.1` and `::1` — not the name `localhost` — so local development registers
  and browses the loopback IP. Next.js must allowlist `127.0.0.1` as a development origin so its own
  client assets are not rejected when using that required origin. The dialog says so when it is opened
  on `localhost`. Whether the session cookie is marked `secure` follows the incoming request's protocol,
  not the build environment, or a locally started production build over http would drop the cookie and
  fail sign-in silently.
- **No client id, no button.** Without `OSM_CLIENT_ID` the dialog says what to register
  and where, rather than offering a control that cannot work.

## Changeset comment

The editable default is multiline. It resolves every modified entry to its parent building, then
prepends the available street addresses before the change summary. Addresses come from the
building's own `addr:street`/`addr:housenumber` tags and from tagged boundary nodes, including member
ways of a multipolygon. House numbers on the same street are deduplicated, naturally sorted and
combined on one line; each change-summary clause follows on its own line. A mapper's existing text
is never overwritten when recalculating the review. Newlines are encoded as XML character references
so the OSM changeset receives them rather than XML attribute normalization turning them into spaces.

The default always fits the 255 characters OSM allows in a changeset tag value. The change summary is
kept; the addresses are shortened to what is left. House numbers go first: every street shows at most
the same number of them, as many as fit, and a street with some left out ends in `…`. When the street
names alone are too long, the first ones that fit are listed, then `… and N more streets`. Only when
not even a count of streets fits are the addresses left out. The summary itself drops its tag keys if
they would make it too long. Only the default is shortened, never text the mapper typed.

After a successful upload, the comment state is cleared. The next review therefore generates a fresh
default from its own plan instead of reusing the description of the previous changeset.

## Unused nodes

A way that stops listing a node does not remove it from OSM, so every corner taken off an outline
would stay behind as a loose point. The upload deletes such a node
([ADR 0029](../../adr/0029-corners-an-upload-drops-are-deleted.md)) when all of these hold:

- every loaded way that held it is rewritten without it, or deleted, in the same upload, and no way
  the upload writes lists it;
- it has no tags;
- its version is in the loaded data, and the upload does not move it.

The delete is sent `if-unused`, so OSM keeps a node that a fence, a path or anything else outside
the loaded data still uses. The review says on each outline how many corners go, and counts them as
deleted elements. A tagged node, such as an entrance, always stays, even when no way holds it any
more. Nodes left behind by earlier uploads are not looked for.

## Sending the changeset

Three upstream calls, all server-side because the token is in an httpOnly cookie: create the changeset,
upload the `osmChange` into it, close it. Deletes come after every create and modify: a deleted
relation in a plain `<delete>`, deleted member ways and then unused nodes in
`<delete if-unused="true">`, so OSM keeps any that something outside the loaded data still lists. A diff upload is atomic — everything lands or nothing does —
so there is no partial state to reconcile.

- **A review cannot be closed or acted on while it uploads.** The upload clears what is pending when
  it lands, so nothing else may take its place meanwhile ([saved changesets](saved-changesets.md)).
- **The document is rendered on the server from the reviewed plan**, not posted as text by the browser,
  so the review and the upload come from the same function. The only difference is the changeset id,
  which does not exist until the create call returns.
- **The changeset is closed whether the upload succeeded or not.** One left open holds for an hour and
  would collect the next edit made from anywhere.
- **Failures are reported in OSM's own words.** A version conflict answers with e.g. "Version mismatch:
  Provided 3, server had: 4 of Way 123" — nothing we could write is more useful than that. When the
  response names the stale node, way, or relation, **Show** closes the review and uses the normal
  element lookup to select and fly to the current server version.
- **`diffResult` is read for the placeholder → real id mapping** and shown, but local state is not
  rewritten from it: the affected tiles are refetched past every cache instead (`?fresh=1`), so the map
  shows what OSM now holds rather than our guess at it. Until a refetch lands, the tile's IndexedDB entry
  is a pending-refresh marker, so a reload or a run of failed retries still reads it fresh rather than
  from a copy that predates the upload (ADR 0002).
- **Pending changes are dropped once the changeset lands.** Keeping them would re-propose an edit that
  has already been made, and a drawn part would keep its placeholder id forever. For the same reason
  the upload is taken out of the open saved changeset ([saved-changesets.md](saved-changesets.md#after-an-upload)).
- **A signed-in account is the whole permission to write.** This is an authoring tool: an account that
  granted `write_api` may upload to whichever host `OSM_OAUTH_BASE` names, real map included. No
  deployment-level setting stands between the two. What remains is a confirmation before writing to a
  production host, naming the account, the host and the element count — an accidental upload cannot be
  taken back, only reverted in a second changeset that stays in the history, so the last step before
  one is deliberate.

## Pre-upload checks

Errors block the upload unless explicitly ignored in the review; warnings are for a reviewer to accept or fix. Quality findings about part containment, parent heights, intersecting or repeated way nodes, and tag values offer **Ignore** and **Undo ignore**. Ignored findings remain visible, and the action becomes **Upload anyway** with the ignored count repeated in production confirmation. Ignoring applies only to the current review and resets when edits or loaded data change, or the dialog is reopened. Missing upload identity, incomplete geometry, API limits, an empty changeset, and the required comment remain blocking. Where an upstream rule exists we follow it rather than inventing one — numeric formats from JOSM's `numeric.mapcss`, geometry rules from its `geometry.mapcss` and validation tests, coverage from Simple 3D Buildings.

Geometry findings carry the exact location of the defect. **Show** closes the review, selects the
affected element, zooms to that coordinate and leaves a red marker on the map. A
`self-intersecting-way` names the two one-based edge indexes that meet. **Fix** is offered only for
the unambiguous local backtrack `A → B → C → D` where C lies on A-B and removing B makes the entire
ring simple, or where B lies on C-D and removing C does (C is then the tip of a spike that returns
through B, as when a corner is dragged onto a wall whose shared end was dragged elsewhere); it
removes that corner from the affected ring and immediately rebuilds the review.
General bow-ties and repeated paths have more than one plausible repair and remain manual.
When two consecutive local corners resolve onto the same OSM node, `duplicated-way-nodes` also offers
**Fix** if removing the worse-matching corner leaves a simple ring. An exact node match wins over a
near reuse; equal matches remove the later corner. The repair changes the local geometry, then
immediately rebuilds node resolution and validation.

### What the checks are allowed to complain about

Only what the changeset writes. Real OSM buildings carry tagging and geometry from years of other
mappers, and an element we merely resend byte for byte — the outline of a sliced building, say — must
not turn into a lecture about somebody else's work, still less block an upload:

- **Tag checks run on the keys this changeset changes.** An element with no tag change gets no tag
  checks at all. The cross-tag consistency rules (`min_height` against `height`, `roof:height`,
  `building:min_level` against `building:levels`) read the element's full effective state, because
  that state is what the upload produces, but they only run when we are writing its tags.
- **Ring checks run on the element the change is about**, never on its neighbours or its untouched
  siblings.
- **`part-outside-outline` is an error for a part we write and a warning for one we inherit.**
- **Parent height is a group-level upload requirement.** Every building with parts in a group
  touched by the changeset must carry a finite, positive `height` or `building:levels`, even when
  only a part is edited. The parent's pending edits count; the renderer's fallback storey and a
  part's own height do not. Report one `part-parent-missing-height` error per parent, identifying
  that outline so it can be edited. Buildings without parts and unrelated loaded groups are
  unaffected. A written part whose parent cannot be resolved from the loaded data gets a
  `part-parent-not-found` error instead, even if the part itself has a height. When at least one
  associated part has an explicit positive `height` or `building:levels`, the missing-height error
  offers the existing **Fix** action: set the parent `height` to the maximum effective part top and
  immediately rebuild validation. It offers no guessed fix when every part also lacks height data.
- Uppercase in a key is not suspicious: `ref:SE:raa` and `name:en` are ordinary OSM. Whitespace is.

The [parent height regression tests](../../../scripts/lib/parent-height.test.mjs) cover missing,
invalid and pending parent heights, level-derived height, missing parents and validation scope.
Run them with `node --test scripts/lib/parent-height.test.mjs`.

### Errors

Move metadata belongs only to footprints that contained the node before the drag. For compatibility
with older wall-drag state, upload ignores a stale claim when the element neither owned the OSM node
nor contains its claimed destination.

| check                                                                               | rule                                                                                                                                                                           |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `changeset-empty`                                                                   | Nothing to upload, including the case where every pending change already matches OSM.                                                                                          |
| `changeset-comment-missing`                                                         | A changeset needs a comment saying what changed.                                                                                                                               |
| `changeset-comment-too-long`, `changeset-source-too-long`                           | OSM refuses a changeset tag value over 255 characters.                                                                                                                         |
| `changeset-too-large`                                                               | Over the API's 10 000 elements per changeset; it has to be split.                                                                                                              |
| `way-too-many-nodes`                                                                | Over the API's 2 000 nodes per way.                                                                                                                                            |
| `node-version-unknown`                                                              | A dragged corner's node has no version in the loaded data, so moving it could overwrite a newer edit.                                                                          |
| `node-move-conflict`                                                                | The pending changes drag one node to two different places.                                                                                                                     |
| `way-not-closed`                                                                    | An area way must be closed and have at least three corners (JOSM `UnclosedWays`).                                                                                              |
| `duplicated-way-nodes`                                                              | The same node listed twice in a row (JOSM `DuplicatedWayNodes`).                                                                                                               |
| `self-touching-way`                                                                 | The same node visited twice, so the outline touches itself.                                                                                                                    |
| `self-intersecting-way`                                                             | A ring that crosses or touches itself (JOSM `SelfIntersectingWay`); each crossing reports its exact location and edge indexes.                                                 |
| `degenerate-ring`                                                                   | A ring with fewer than three corners, before or after node resolution.                                                                                                         |
| `part-outside-outline`                                                              | A `building:part` this changeset writes reaching outside its outline (JOSM: `area[building] ⧉ area[building:part]`, "Overlapping buildings"). Pre-existing parts warn instead. |
| `multipolygon-without-outer`, `multipolygon-member-role`                            | A created multipolygon must have an `outer` member and only `outer`/`inner` roles.                                                                                             |
| `element-not-loaded`, `missing-version`, `missing-node-list`, `missing-member-list` | The identity an upload needs is absent. Resending a relation without its members would empty it.                                                                               |
| `relation-geometry-unsupported`                                                     | A multipolygon edit whose old boundary nodes cannot be mapped in order to their member-way paths, and that cannot be rewritten as a courtyard Slice either (see above).        |
| `negative-levels`, `levels-format`                                                  | `building:levels` must be a non-negative count, halves allowed: `/^(([0-9]\|[1-9][0-9]*)(\.5)?)$/` (JOSM).                                                                     |
| `length-format`                                                                     | `height`, `min_height`, `roof:height` must parse as a length.                                                                                                                  |
| `height-not-positive`                                                               | A height must be above zero.                                                                                                                                                   |
| `min-height-above-height`, `roof-height-above-height`                               | A part cannot start above its top, and a roof cannot be taller than the whole building.                                                                                        |
| `min-level-above-levels`                                                            | `building:min_level` cannot skip every level of `building:levels`.                                                                                                             |

### Warnings

| check                                        | rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outline-not-covered`                        | Ground-level parts leave more than 2% and 2 m² of the outline uncovered. Simple 3D Buildings: "the entire building outline should be filled with `building:part` areas". Parts are **unioned**, not summed — `partsCoverage` in `src/lib/parts.ts` sums, which is right for its rendering threshold and wrong as a check.                                                                                                                                                                                           |
| `overlapping-volumes`                        | Two parts overlap in plan **and** in their `[min_height, height]` range. 2D overlap is explicitly allowed; overlapping 3D volumes are what the wiki says to avoid. A ground-level shorter part beneath a strictly taller part can offer **Fix** to raise the taller part's `min_height` to the supporting roof, as described below.                                                                                                                                                                                 |
| `part-above-building`                        | A part reaching above the outline's height; the outline should carry the overall height. The warning offers **Fix**, which adds or replaces the outline's `height` with the maximum effective top height across all associated parts and immediately rebuilds the pending changeset and checks.                                                                                                                                                                                                                     |
| `node-not-joined-to-host`                    | New nodes lying on a relation ring whose owning member way cannot be resolved safely.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `disconnected-parts`                         | A part, or a small group of them, touching no other part of the building. Simple 3D Buildings allows parts to "be disjunct, depending on the building", so this is a heuristic: a wing across a courtyard is legitimate, a part sitting on its own is more often misplaced. Groups holding more than half the parts are treated as the main structure and not named. Adjacency is geometric — overlap, or a wall within 5 cm of another wall — so parts that abut without being glued still count as one structure. |
| `tiny-part`                                  | A part under 1 m², usually a slice artefact.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `too-large-building`                         | Footprint over 920 000 m² (JOSM's "Too large building").                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `implausible-height`                         | Over 300 m.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `decimal-separator`, `unusual-length-format` | JOSM: use `.` not `,`, and the abbreviation `m` with a space before it.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `deprecated-key`                             | `min_levels`, `building:min_levels`, `levels`, `building:height`.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `suspicious-key`, `value-whitespace`         | Uppercase or spaces in a key; padding in a value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

The tower minimum-height fix uses the **lowest modeled roof height within the shared footprint**,
not the lower feature's global peak or eaves. It follows the same roof profile, direction,
orientation and inherited parent frame as the 3D view, including profile breaks and valleys
between footprint corners. Flat or unmodeled roofs retain the effective top-height behavior.
Only an increase of more than 1 cm is offered; it edits the tower alone and rebuilds the checks.
A flat tower base meeting the low side of a curved roof necessarily intersects its higher portions,
so the range-based overlap warning can remain for review, but never offers the same fix again.

The [tower roof regression tests](../../../scripts/lib/tower-roof.test.mjs) verify flat and curved
support, roof orientation/direction, inherited frames, holes, disjoint overlaps and repeat-fix
prevention. Run them with `node --test scripts/lib/tower-roof.test.mjs`.

### Deliberately not checked

- Ring winding (see above).
- Conflicts against current OSM state. A version comparison only means something at upload time, when the API answers 409; the plan carries the versions that make that possible.

## Review before upload

The changeset comment is required: at least 5 characters and at most 255. The source may be empty and
has the same maximum. OSM counts characters (Unicode code points, not bytes) after our trim, with each
line break as one, and applies the limit to every changeset tag; `created_by`, the only other one, is
fixed and short. One rule in `src/lib/osm/changeset-tags.ts` is used by the field, the blocking check,
the tree review and `/api/osm/changeset`, so they cannot disagree. The message gives the length and how
much to cut, and the route answers 400 with it before any request to OSM. That rule is evaluated **apart from the rest of
the checks**, because its findings are the only ones that change while somebody types: the geometry pass walks
every part of every touched building through boolean operations, and folding the comment into it made
each keystroke pay for that — measured at 12 ms per keystroke on a nine-part building, before any
rendering. A default is offered from the plan itself, but it
can be cleared, and then nothing may be uploaded.

What the review is built from has to follow the **loaded data**, not only the pending edits. Raw tiles
arrive asynchronously and long after a reload restores the edits, so a plan derived only from edit
changes is assembled against an empty map — and reports every restored edit as an element that is not
loaded.

The submit dialog is the whole contract with the user before anything leaves the browser:

- a changeset comment, defaulted from the plan itself, and an optional editable `source` that starts
  as `Lantmateriet Laserdata, skog` in every build. An empty field leaves the tag out entirely;
- every error and warning, each linking to the elements it is about; small outside-outline percentages retain one decimal place so a nonzero defect is not shown as 0%;
- per-element rows: action, target, version, tag diffs, how many nodes were reused versus created, which elements a node is now shared with, and every structural consequence in words (the multipolygon conversion, the nodes inserted into a wall, a member list rewritten, a relation dissolved into the way that takes its tags, member ways deleted); the element summary line counts deletions too;
- the exact `osmChange` document, copyable and downloadable as `.osc` so the same edit can be opened and validated in JOSM.

### Tiny part overhang repair

A `part-outside-outline` finding offers **Fix tiny overhang** when the outside area is
under 0.5% of the part and no more than 2 m², and every outside corner is within 20 cm
of the parent boundary. Percentage alone is insufficient: a low percentage on a large
footprint can still represent a substantial protrusion. The fix projects outside corners
onto the nearest outer or courtyard boundary, rounds destinations to OSM precision,
and joins them into the host walls. Existing shared corners move in all loaded owners;
existing node movement history is preserved, and drawn parts remain local creations.
The repair never clips or deletes a part or removes its corners. It is withheld if it
would leave outside area above 0.0001 m² or produce a nonsimple ring; applying it also
checks affected shared owners. Repairs use the shared geometry transaction planner and
pass the same topology gate as manual drags before entering undo/redo history.
Geometry changes since the suggestion invalidate it.
The review and map refresh after applying it, and **Show** targets the first repairable
outside corner rather than the part center. Larger or unsupported defects remain available
for manual review or explicit Ignore.

The [containment repair tests](../../../scripts/lib/containment-repair.test.mjs) cover
boundary joining, shared node moves, drawn parts, courtyard holes, conservative limits,
and validator integration. They run with `yarn test`.
