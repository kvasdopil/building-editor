# Building Explorer — domain spec

## WHAT

A single-page map app: OpenStreetMap vector basemap (OpenFreeMap Liberty rendered by MapLibre;
pan, zoom and bearing, pitch locked at 0). Below map zoom z15.5 only that normal basemap is shown;
at z15.5 and above, live OSM buildings and parts appear in contrast colors and become selectable.
The basemap is flat and vector-only: provider raster relief and fill-extrusion building layers are
removed before the editor overlays are installed.
Zoom and bearing controls sit in the visible map's bottom-right corner, shifting left by the
building panel's current width when it is open so they remain accessible. The thin vertical
separator between the map and panel is draggable from 20–80% of the viewport width and supports the
arrow, Home, and End keys. Its percentage position is stored in local storage and restored after
reloads; the map toolbar and building-colors legend follow the same boundary.
Selecting a building or building part opens a right-side panel with an interactive 3D extrusion
(initial bearing copied from the map on every new selection, then zoom + rotate independent of
the map, Mapterhorn z13 terrain), with adjacent buildings
drawn in gray as context, and below it an inspector listing every raw tag of the
selected feature. A thin horizontal separator between the 3D views and inspector is draggable from
25–80% of the panel height, remains easy to grab through an invisible hit area, and supports the
arrow, Home, and End keys. Its percentage position is stored in local storage and restored after
reloads. A "Photos" toggle swaps the basemap for satellite imagery and reduces
buildings/parts to boundaries only. While Photos is on, a four-way-arrow button toggles imagery
alignment mode. In that mode the editing map's drag-pan interaction is locked and primary-pointer
dragging changes only the imagery's geographic offset. The chosen offset remains aligned through
map pan, zoom and bearing changes and survives toggling Photos for the current session. MapLibre
raster layers have no per-layer translation, so imagery renders in a separate non-interactive map
beneath the editing map; its camera follows the editing camera plus the stored Mercator offset.
A mutually exclusive "LiDAR" toggle replaces the basemap with the laser point cloud while retaining
the building and part boundaries: the scan for the whole view for Height and Ground, and for Diff and Surface the same merged
cloud the 3D view uses for the selected building. The map
layer is strictly top-down: it projects longitude and latitude into Web Mercator XY, discards survey
height for positioning, and remains under the editor overlays. Closing the selection keeps LiDAR
on, on the view-wide scan ([ADR 0022](../../adr/0022-lidar-underlay-reads-the-view.md)).

On mobile, the map has no building-colors legend, editing toolbar, pending-change count, or
Map/Photos/LiDAR selector. Selecting a building splits the viewport horizontally: the map occupies
the upper half and the local 3D extrusion preview occupies the lower half. The inspector,
photorealistic Google 3D preview, and panel splitters are not shown in this mobile layout.

## Height rules (authoritative)

- `height` (m) wins.
- Else level count × the building's level height.
- Base: `min_height`, else minimum level × the same level height.
- **Level height is per building, not per part**: `height ÷ building:levels` when the building
  has both, else 3 m for residential subtypes (apartments etc.) and 4 m otherwise. Parts use
  their building's value, so they stack instead of drifting — a part computing its own level
  height from its own type misplaces it whenever the building has a measured height.
- `building:min_level` is the number of skipped levels below the part (per the OSM wiki, it is
  "analogous to `min_height`"), so base = `building:min_level` × level height and
  `building:levels` must exceed it.

### Worked example: levels are counts, not floor names

A 5-level base occupies 5 level-heights, 0-20 m at 4 m per level. For a tower resting on it:

| tagging                                      | renders           | meaning                                                 |
| -------------------------------------------- | ----------------- | ------------------------------------------------------- |
| `building:min_level=6` + `building:levels=8` | 24-32 m, 2 levels | 6 level-heights of empty space below — leaves a 4 m gap |
| `building:min_level=5` + `building:levels=8` | 20-32 m, 3 levels | flush on the base, floors 6-8                           |

Writing the floor's number (6) instead of the count of levels skipped beneath it (5) both
lifts the part by one level and makes it one level thinner. This is a common tagging slip;
way/1545666244 and way/1545666247 on way/111680989 have it. The renderer reads counts, which
is correct, so such data legitimately shows a gap.

- A building with parts renders only its parts in 3D unless they leave the footprint mostly
  uncovered; see [Building parts](#building-parts).

## Building parts

A part belongs to a building when at least **50% of the part's area** falls inside the
building outline (`src/lib/parts.ts`). Touching is not evidence of ownership: adjacent
buildings in OSM routinely share walls and therefore vertices, so any test based on
"a vertex lies inside" attributes a neighbour's parts to the wrong building.

Parts replace the outline in 3D only when they cover at least **85%** of the footprint.
Partial part coverage is common in OSM, and dropping the outline then makes most of the
building disappear.

At live-OSM zoom, parts are independent selection targets. When a part and its parent both cover
the click point, the part wins as the more specific entity. The map highlights only that part and
the inspector shows and edits the part's own OSM id and tags. The selection still carries its
parent building and sibling parts: the parent supplies the shared level height, the complete
building stays visible as 3D context, and the camera frames the selected part. The sidebar has no separate
building/part header or panel-level close/revert toolbar: the first inspector row shows the selected
feature id. For a part, the `building:part` row includes a parent control which switches selection
to its loaded building outline without another network request.

Every visible building and part extrusion is also a selection target in the local 3D view, including
gray context buildings. A primary click or tap selects the hit entity through the same loaded-feature
selection path as the map, so its parent, siblings, neighbors, highlight, inspector, and URL all update
together. Pointer movement beyond the click tolerance belongs to OrbitControls and never changes the
selection; clicking terrain or empty space leaves the current selection intact.

Selection assembly is cached per immutable displayed-feature snapshot. The snapshot is parsed once,
parent and sibling associations are lazy, and building parts are associated only after bounding-box
and distance filtering has reduced 3D context to the nearest eligible buildings. Switching between
a parent and its already assembled parts therefore reuses the parent, siblings, and neighbors rather
than repeating the building-by-part polygon-overlap pass.

## External map views

The bottom of the scrollable properties list holds one group of external map links: **Bing**,
**Google Maps**, and **OpenStreetMap**. Bing opens its 3D view with the local Three.js orbit's target,
heading, tilt, eye height, and approximate zoom. Google Maps uses its documented cross-platform map
URL with the selected building center, a range-derived whole-number zoom, and satellite basemap; the
Maps URL does not accept the local orbit's heading or tilt. OpenStreetMap opens the exact selected
way, relation, or node; a session-local entity instead falls back to a z19 map centered on it.
Creating the links makes no third-party request; coordinates and the user's IP leave the app only
when a link is opened.

The embedded Google photorealistic section authenticates exclusively through Cesium ion asset
`2275207` when a Cesium browser token is configured. Direct Google Map Tiles keys are not supported
because affected EEA Google Cloud projects cannot request the 3D tiles. The section remembers its
expanded state in local storage. Once the mapper opens it, it stays expanded while switching
buildings and after reloads until the mapper explicitly hides it. Deselecting (clicking empty map,
zooming out, entering trees mode) hides the inspector rather than removing it: the Google renderer,
its downloaded tiles, and its provider session wait, drawing nothing, for the next selection. The
local viewer is torn down, but the orbit both views share is kept, so the next building opens at the
same angle and range (clamped to its size). Rotating the map in between replaces only the heading.

Pending-change links for existing OSM ways and relations resolve the entity through the cached
element route, fit its geometry without landing below the z15.5 live-data threshold, and select it
once its live tile data arrives. There is no general-purpose ID search control on the map.

## Cutting footprint holes

At live-OSM zoom, the top **Cut hole** tool starts a geometry draft. When a building or one of its
parts is selected, its parent building is the target and the first vertex may be placed anywhere,
including outside the footprint. Without a selection, the first click must fall inside a live
building or snap to its boundary and fixes that target. Every click then adds the next vertex, shown
as a small square, and the evolving loop is drawn over the map. Clicking the first square or pressing
Enter closes the loop once it has at least three vertices. The loop must be simple, non-trivial, and
overlap some solid area of the target building.

### Drawing snaps

Cut hole, Slice (open paths and interior loops), and Add part share directional snapping.
The longest nonzero outer side of the target building defines its dominant direction;
new segments attract to that direction or its perpendicular within the same twelve-screen-pixel
threshold as edges. Exact boundary nodes retain priority. Next, an intersection of either building
axis through the
previous node with a finite eligible boundary edge attracts within twelve screen pixels of the
intersection itself. Such a snap preserves the boundary identity and shows both its cross and the
parallel directional guides, allowing a Slice to finish or an Add part to attach there. Ordinary edge
snaps and unconstrained directional snaps follow in that order.
Directional snaps show two short parallel violet lines around the endpoint, aligned with the segment.
The preview and click use the same resolver. A transient segment connects the last placed node to
the snapped endpoint or raw cursor on every pointer move, including while Shift is held. The cursor
is never stored as a placed node; leaving the canvas or cancelling clears the segment. Holding Shift
bypasses all drawing and node-drag snaps,
including automatic proximity closure; Enter can still explicitly close a loop. Changing Shift updates
the current preview without moving the pointer. Add part still requires boundary attachments, and an
open Slice finishes only on a boundary, never on a directional helper snap.

The [shared snapping module](../../../src/lib/drawing-snap.ts) owns boundary projection, target
priority, directional intersections, and transient segment construction. The
[snapping regression tests](../../../scripts/lib/drawing-snap.test.mjs) cover pixel thresholds,
rotated axes, finite intersections, node priority, Shift bypass, and cursor preview separation.
Run them with `node --test scripts/lib/drawing-snap.test.mjs`.

Every mask vertex uses the same boundary snapping as the other geometry tools. Any visible building
or part node takes priority within nine screen pixels; otherwise an edge attracts within twelve
pixels. The preview distinguishes node and edge snaps, and a click stores the exact existing node
coordinate or projected edge coordinate. Before the target is fixed, an unselected building may
also be acquired by snapping the first vertex to its boundary. Once selected, the subtraction target
does not change when a mask vertex snaps to a different visible building or part.

Escape, pressing **Cut hole** again, opening the changes sidebar, or leaving live-OSM zoom cancels
the whole draft and commits nothing. The completed loop is a boolean subtraction mask: when wholly
inside the building it adds an interior ring, while a boundary-crossing mask clips the overlapped
portion from the outer footprint and may leave a notch or multiple polygons. The same mask is
boolean-subtracted from every associated part whose solid area it intersects, including locally
drawn parts. A mask wholly inside a part creates an inner ring; one crossing a part boundary leaves
the corresponding notch. The operation is rejected atomically if the mask misses the building, a
boolean subtraction fails, or it would consume the whole building or an entire part. Successful
completion refreshes the live map, selection outline, 3D building and context, marks the building
and affected parts purple, and adds their `geometry` entries to the changes sidebar. Geometry
overrides persist in IndexedDB until reverted or uploaded. The 3D extrusion removes both caps inside
the loop and renders the resulting inner vertical faces with a distinct, two-sided wall material so
the opening reads from every camera direction. Normal part-coverage rendering remains active because
the actual part geometries now carry the opening instead of relying on an outline-only rendering
exception.

## Slicing buildings into parts

At live-OSM zoom, the top **Slice** tool uses a crosshair cursor and creates a partition path using
the same square-node interaction as **Cut hole**. A slice boundary is any outer or interior ring of
the building outline **or of any of its existing parts** — a hole or part edge is a real boundary of
the area a slice divides, so an open slice may start or end on one. While the crosshair is within 12
screen pixels of such a boundary, a purple X previews the closest edge coordinate that will be used.
If it is within 9 pixels of a boundary node, a hollow square takes priority and clicking reuses that
node's exact coordinate. A first boundary click starts an open slice: further clicks add polyline
bends and clicking another point on the same building's outline, hole, or part edge completes it.
A first click inside the footprint, away from every boundary, starts a closed-loop slice; clicking
its first node or pressing Enter closes it after at least three nodes. Every open-slice segment must
remain in the solid area covered by the building outline or one of its existing parts and the path
must be simple. This union tolerates small disagreements between a parent courtyard and a part
courtyard, including a cut that reaches, follows, and leaves the part's inner boundary. A closed
tower loop must remain inside the solid building outline itself.
An exact zero-area `A-B-A` spike in an otherwise usable parent outline is ignored for the partition
calculation without changing that upstream outline, and so is an unambiguous local backtrack or
spike, the cases the submission review's **Fix** removes (see the OSM submission spec). Other
invalid source geometry remains blocked.

Straight cuts must work in either direction at concave corners and at a node shared by an outer
ring and a courtyard ring. They stop at their drawn endpoints; extending their supporting line
must not divide other wings or parts, nor leave a corner on any wall it crosses beyond them: the
pieces rejoined there keep only their original corners. Existing multipart parts remain unchanged unless the cut
actually increases their number of regions. Open-path bends may lie in a part extending beyond
the parent outline, under the same coverage rule as the completed cut. Failure notices distinguish
uncovered gaps, missing boundary endpoints, non-dividing paths, and geometry-operation failures.

The offline [Slice regressions](../../../scripts/lib/slice.test.mjs) use an attributed geometry
snapshot of relation/29065, including way/1560006184, to verify both drawing directions, shared
courtyard/exterior corners, preserved area, non-overlapping pieces, finite endpoints, multipart
sources, overhanging parts, and rejected uncovered gaps. The [courtyard slice
regressions](../../../scripts/lib/courtyard-slice.test.mjs) cut Gamla riksdagshuset's mansard
relation (relation/21288969) free of its three courtyards in two cuts, the second following a
courtyard wall, and check the upload that rewrites and then dissolves the relation.

If a building is already selected when the first Slice node is placed, its building group is tested
first for both boundary snaps and interior-loop containment. Only a click that is not on or inside
that selected building falls back to the global rendered-feature search. This makes a shared wall
deterministic: relation/1794585 and way/111680989 share several consecutive segments, but selecting
the relation before Slice keeps it as the target instead of silently locking the draft to the way.

The two modes differ in what they change:

- An **open polyline** partitions what it crosses, and must divide something — the outline, an
  existing part, or the area no part covers yet — otherwise it is rejected. A cut that ends on a part
  edge leaves the outline itself whole. When the operation generates base/remainder parts, an
  existing part group is subtracted from that base only if the group reaches an outer or inner
  boundary of the building through touching or overlapping part footprints. A part or connected
  group wholly isolated inside the solid footprint is treated as a tower group: it remains unchanged
  and the generated base continues underneath it, rather than acquiring one or more cutout rings.
  The starting geometry is always the complete building footprint with its existing holes, so this
  overlap rule never fills or removes a courtyard or other hole already present in the
  `building=*` outline.
- A **closed loop** creates a center tower part from the enclosed loop without changing the
  `building=*` outline or any existing parts. If the building has no parts yet, it also creates one
  base part copying the complete building footprint; that base and tower overlap in 2D deliberately,
  avoiding a ring-shaped complement while covering the whole outline. If parts already exist, they
  remain the base and only the tower is added. The tower begins with `building:part=yes` and explicit
  copies of the outline's `height` and `min_height` when available. A generated base part copies only
  `height`; other omitted physical values use the outline as their effective editor defaults. The
  first time an outline without parts is partitioned, every generated part additionally receives
  explicit copies of `roof:shape`, `roof:direction`, `roof:orientation`, and `roof:height` when
  present, and those four tags are removed from the parent outline. Once parts exist, later slices retain the normal sparse
  tag rule instead of repeatedly copying parent roof values.
  The mapper must add only the differing `height` plus `min_height` or
  `building:levels` plus `building:min_level` when the center is stacked above the base, so their 3D
  volumes do not overlap. Escape, pressing **Slice** again, opening pending changes, or leaving
  live-OSM zoom cancels the draft.

Boundary snapping stays out of full selection assembly. Before the first node it reads candidate
rings from a lightweight index over the displayed collection; after the target is known it caches
that building's outline, holes, and part rings in screen coordinates, invalidating them only when the
map camera moves. Pointer events are coalesced to one snap calculation and draft-source update per
animation frame. Completing a slice may run polygon boolean operations, but cursor movement must
never associate every loaded part, assemble 3D neighbors, or run Turf intersections.

Every corner a cut creates joins each ring of the building group it lands on, not only the pieces the
cut produced. Ending a slice on the wall between two parts puts the corner in the part on the far side
as well, and an endpoint on the outline puts it in the outline. A corner that was already there is
left alone, and the sub-millimetre drift boolean geometry leaves on untouched corners does not count
as new. Without this the new boundary only crosses its neighbours instead of sharing them, and the
wall comes apart the first time it is dragged. Each element that gains a corner picks up its own
pending geometry change, listed as **corner shared**.

The operation follows [Simple 3D Buildings](https://wiki.openstreetmap.org/wiki/Simple_3D_Buildings):

- the single `building=*` outline remains unchanged and continues to hold whole-building metadata;
- the partition regions cover the complete outline as `building:part=*` areas;
- a newly covered region has `building:part=yes` plus an explicit copy of the outline's `height`
  when available; matching level, material, colour, and roof values are omitted and use the outline
  as effective defaults for rendering and validation;
- a center tower created by a closed loop additionally copies the outline's `min_height` when
  available;
- an explicit part height/level, minimum height/level, or roof value overrides the corresponding
  outline default;
- names, addresses, operator and other whole-building tags are not copied to generated parts;
- every existing part crossed by the path is partitioned by the same geometry, the largest
  fragment retains the original OSM entity id, and new fragments keep explicit `height` plus only
  values of that part which differ from the outline;
- uncovered footprint regions become new session-local part entities. These and every modified
  original part appear in Pending changes and render purple on the map.

Boundary connectivity is deliberately only a 2D topology rule for now. It does not inspect
`min_height`, `building:min_level`, or effective vertical ranges. An isolated ground-level part may
therefore overlap the generated base even when a cutout would model it better, while an elevated
group connected to the building boundary may still be subtracted. Those ambiguous cases receive no
new inference or warning yet; vertical classification is deferred until it has its own explicit
rule and acceptance cases.

The OSM key is singular `building:min_level`; there is no `min_levels` key in this model.
`building:levels` is the total level count including skipped levels below an elevated part and
must be greater than `building:min_level`. Because generated parts are contained within the
outline, Slice does not create a `type=building` relation; that relation is reserved for complex
grouping or parts outside the outline. Slice geometry is current-session pending state until the
changeset-upload feature exists.

## Adding an exterior building part

At live-OSM zoom, **Add part** is enabled while a `building=*` outline or one of its parts is
selected. Activating it from a part immediately retargets selection to that part's parent outline,
then fixes the outline as the target and makes the geometry tools mutually exclusive. Before drawing
on a multipolygon, missing boundary members are loaded through the cached element endpoint; partial
map tiles are not sufficient for an outline-changing edit. The first node
must snap to an outer-ring edge or existing node, and the last node must snap to a different point
on the same outline. Edge snaps use the same 12-pixel tolerance as Slice
and exact nodes take priority within nine pixels. A click honors the visible snap preview when it is
still under the pointer; it must not discard that preview and independently classify the click as
inside. Intermediate clicks are not rejected by a separate
point-in-polygon approximation. The completed boolean operation below is the single authority for
whether the path stayed outside, which avoids false rejections on edited outlines and at
coordinate-grid rounding boundaries.
Escape, changing selection, leaving live zoom, opening pending changes, or activating another
geometry tool cancels the draft.

The resulting loop must be simple, contribute at least 0.1 m² outside the outline, have no material
interior overlap, and share a real wall segment rather than touching the building at only one point.
The drawn exterior path is not closed with a straight chord. Both directions along the existing
outer ring between the final and initial snaps are evaluated, including every intervening building
corner; the valid non-overlapping candidate with the smaller part area is used. This permits an
addition to wrap around one or several corners while rejecting the opposite boundary path, which
would enclose or cross the original building. The two snaps must resolve to the same outer ring.
Small three-point additions beside an entrance must be accepted without relying on a polygon union
to rediscover their shared wall. Existing unrelated geometry defects are preserved, while newly
introduced crossings or repeated nodes are rejected. The [Add part regressions](../../../scripts/lib/add-part.test.mjs)
cover relation/29065 and way/1560006185, tiny triangles in both directions, entrance-node identity,
complete relation loading, late partial reads, and invalid additions.

Completion performs one atomic local operation:

- expand the existing `building=*` outline by replacing only the attachment arc with the exterior
  path, preserving all other OSM nodes and recording an `add-part` geometry modification. Avoid
  simplifying unrelated collinear nodes or existing backtracks as a side effect;
- create a pending `building:part=yes` using the drawn exterior footprint, with an explicit copy of
  the outline's `height` when available; omitted physical values continue to use the outline as
  effective editor defaults;
- insert each snapped attachment node into every existing or pending part boundary whose segment
  shares that outline edge, preserving any earlier geometry edit on that part;
- when the selected building had no parts, also create one base `building:part=yes` from the complete
  pre-expansion outline with the same sparse-tag rule and attachment nodes.

When Add part creates the first parts for an outline, both the base and exterior part explicitly copy
the outline's `roof:shape`, `roof:direction`, `roof:orientation`, and `roof:height`, and the outline loses those tags in
the same pending operation. This is the same roof-ownership transfer used by Slice.

If parts already existed, their areas remain unchanged—only a matching boundary segment gains the
shared node—and no extra base is invented. Newly created parts use the building outline as their
parent, participate in selection and 3D rendering immediately, and share snapped wall nodes with the
modified outline in the upload plan. A disconnected point-touch, an overlapping addition, or a loop
that crosses back through the building is rejected without changing any pending state.

## Laser roof advice

The selected building's point cloud is rasterized into the half-metre surface grid and read for
`height`, `roof:height` and `roof:shape` — for the outline and for **each `building:part`
separately** ([ADR 0007](../../adr/0007-laser-roof-advice.md)). The raster is
built from the whole building whichever element is selected, so a part is measured in the same frame
as its neighbours.

The inspector, command-line measurements and building tools share the preview's vertical frame
([ADR 0006](../../adr/0006-mapterhorn-defines-3d-ground.md)). Subtract the correction for each
return's survey before gridding. Every part uses the lowest terrain under the parent footprint.
When terrain is unavailable, use the uncorrected cloud and its flat-scene ground. Raw survey
pages retain published elevations and expose the scene ground and survey corrections separately.
The CLI and browser share these measurements for matching coverage. The CLI reads imported
and Skog tiles, while the browser can also use IGN.

`height` is the 99th percentile of corrected per-cell maxima above that ground.
A raw return more than 1.5 m above the surface fitted around it is discarded first —
a chimney, an antenna, an overhanging branch. `roof:height` is the rise whose roof sits closest to
the points, tried at every half metre from 0.5 m up to the smaller of six tenths of the building and
8 m; the eaves percentile read from the roof's own cells, where the roof starts at half the
building's height, only seeds the surface the search rescales. `roof:shape` is read from what the roof does where it meets each stretch
of wall, weighted by wall length, and is always offered unconfident: it is a judgement, and the panel
draws it muted with "confirm against the roof".

Each element's advice carries the **fit error**: the roof those tags describe, built as the 3D view
would extrude it and measured against the **survey returns** as the mean distance over the
closest-fitting 90%. Not against the fitted cells — a cell is a plane over a 2.5 m window, so a model
had to be blurred through the same window before the two were comparable, and that pair of roundings
took more off a ridge than off the broad surfaces around it, which biased every rise the fit chose.
The mean is per point and so comparable between a shed and a block; it is shown both as a distance
and as a share of the building's height, since the same distance is a close fit on one and a wrong
roof on the other.
The `roof:shape` row shows it beside the same measurement for the element's current tags, so the two
are comparable, and pressing the recommendation applies the whole combination at once — a height
without the roof height it was measured with builds a different roof. The advised figure is measured
from the rounded values that get written, so it equals what the tags report once applied.

The error chooses `roof:height` and nothing else, over the whole range of rises rather than a window
around the reading, and with no condition on the roof already fitting. It never chooses `height`,
which names the ridge a percentile of raw maxima reads directly, nor the shape. ADR 0007 records the
measurements behind each of those.

The laser is the only source of advice. Stockholm's LOD1 model, which once took precedence where it
had a confident value and also estimated `building:levels`, was removed
([ADR 0021](../../adr/0021-lod1-is-removed.md)); no level count is suggested now.

The working copy of the pending changes is local and persists in IndexedDB, so a reload keeps it; it
reaches the server only when saved as a changeset ([saved-changesets.md](saved-changesets.md)). It is tag
overrides keyed per OSM element, footprint overrides and drawn parts under their own store. Both
halves must persist together — a tag override that outlives the part it describes is a pending
change pointing at nothing, and reused part ids would let it attach itself to the next drawn part.
Restoring drawn parts therefore also continues the part-id counter past the highest restored id, and
any tag override for a drawn part that did not come back is dropped on load.

The combined pending state also has one persistent undo/redo journal. Every completed gesture or
confirmed action is one atomic history entry, including all tag, geometry, shared-node, sibling, and
created-part effects committed in that render. Undo and redo restore the complete entry together and
survive reload with their cursor and redo tail intact; a new edit after undo discards that tail.
Generated part ids stored in a redo entry are reused exactly. Upload success clears the history and
cannot itself be undone. Opening or closing a saved changeset starts the history again from what it
put in place. An active draw or drag owns its gesture until completion or cancellation,
so editor undo is disabled while one is in progress. Cmd/Ctrl+Z undoes, Cmd/Ctrl+Shift+Z and Ctrl+Y
redo, except while a text-editing control owns the shortcut. Property removal, entity discard, and
Revert all are normal undoable history entries. Revert all also returns accepted trees and drops
tree changes, and that part is not undoable ([trees.md](trees.md#submitting)).

Per-entity and geometry-row discard are disabled when applied history shows that the footprint was
changed together with other footprints. The sidebar explains the dependency and directs the mapper
to chronological Undo or Revert all; independent tag removals remain available. This preserves the
atomicity of Slice and shared-node drags. Geometry commits are checked before recording history under
the [submission topology rules](osm-submission.md#node-insertion-into-shared-walls); rejection keeps
the draft available for correction or cancellation and does not publish partial effects.

The inspector selection keeps upstream tags as its immutable revert baseline and layers pending tag
edits only for display. Rebuilding selection after undo, redo, reload, navigation, or a geometry
change therefore uses pending geometry plus raw OSM tags, never the fully tag-edited map collection.
Otherwise a restored value would incorrectly become its own “original” value. Continuous pointer
controls keep their history group open through the final browser render frame, because pointer-up
may be batched with the drag's last value update; this guarantees the last increment stays in the
same undo step.

Tag edits are stored per OSM element in IndexedDB, applied over the source tags and
re-normalized so the 3D view and height rules see them immediately, revertable per tag and per
building. The selected building, its parts, and every neighboring context building render from
these effective properties. The live map source does too, so applying or reverting an edit
immediately updates the building's height-data color. A global **X changes** button (which also counts the pending tree changes, see
[trees.md](trees.md#submitting)) reports tag
and geometry overrides from the map's top-left corner and opens a left sidebar grouped by entity.
Each group has one ordinary hash-link entity header (`#way/…`) followed by rows laid out like the
inspector's tag table: the key on the left, then the original value, an arrow, and the pending value
highlighted the way an edited value is highlighted there. The group matching the current map
selection is visibly highlighted. Following the header closes the sidebar, centers the map on its
entity through the normal ID lookup flow, and selects it. Each header also carries a
discard action for that entity alone, behind the same confirmation dialog: it drops every tag
override on the entity plus its footprint override, and for a part drawn in this session — which
exists only as a pending change — it deletes the part itself, tag overrides included.

The list stays usable with thousands of changes: only the entities near the visible part, and those at
both ends, are built, and the rest is empty space of about their height. So the browser's own find in
page reaches only the entities that are built. The ends are always there so that the keyboard can enter
the list from either, and each entity carries its place among all of them for a screen reader.

Every row can also be changed or dropped on its own, without leaving the panel:

- **Edit** opens the same value dialog the inspector uses — one shared component, so the two cannot
  drift apart. Here it accepts any text, because any tag can be pending, while the inspector's
  dimension rows keep their numeric rules. An override keeps its first-seen original, so reverting
  still restores what OSM has rather than the value it was last edited to.
- **Remove** means whatever dropping that property means for where it came from: a tag override goes
  back to the OSM value, a drawn part's own tag is unset, and a footprint override is discarded.
- Two rows are deliberately not removable on their own, and say why: the `geometry` row of a drawn
  part, which _is_ the part (use the entity action, which confirms), and `building:part` on a drawn
  part, without which the way would not be a part at all.
- Geometry rows cannot be edited — their value is a description of a footprint change, not a tag
  anybody could type. The sidebar's **Revert all** action opens the
  same dialog for every entity at once; confirming clears every pending tag edit and every geometry
  override from IndexedDB, and every pending tree change ([trees.md](trees.md#submitting)). Either scope immediately restores the raw OSM properties and geometry in
  the map and 3D view, and reselects the affected entity when it still exists. Nothing is uploaded
  yet.

For both buildings and parts, `height`, `building:levels`, `min_height`, `building:min_level`,
`roof:levels`, and `roof:height` always have inspector rows, including a **not set** row when absent.
Building outlines and parts additionally always expose `roof:shape` as a select: **none** removes the tag,
**pyramid** writes the standard `pyramidal` value, **hipped** writes `hipped`, **gabled** writes
`gabled`, **gambrel** writes `gambrel`, **mansard** writes `mansard`, **round** writes `round`, **skillion** writes `skillion`,
**dome** writes `dome`, and **onion** writes `onion`. A
non-standard existing value remains available as its current value so opening the select never rewrites it. Hovering
their value reveals an edit icon. It opens a numeric modal using the user-facing labels `height`,
`levels`, `min_height`, `min_levels`, `roof_levels`, and `roof_height`; Escape dismisses it and Enter saves a valid
changed value. Heights must be positive metres, levels positive counts, and total height/levels must
exceed their corresponding minimum. `building:min_level`, `min_height` and `roof:levels` may be zero
— a part can start at ground level and a flat roof has no roof levels — while the others must be
above it. Saving uses the standard singular OSM key `building:min_level` and immediately refreshes
the effective map and 3D geometry. `roof:levels` is metadata only: the 3D height comes from `height`
or `building:levels`, so editing it changes no geometry.

When the effective `roof:shape` is `gabled`, `gambrel`, or `round`, the inspector additionally exposes
`roof:orientation` as a select. **default (along)** removes the explicit tag and uses the OSM default,
**along** writes `along`, and **across** writes `across`. A non-standard existing value remains
available unchanged. `along` places the ridge on the long axis of the footprint's oriented minimum
rectangle; `across` places it on the perpendicular short axis. `roof:direction` remains a distinct
OSM tag describing downslope compass direction and is not interpreted as ridge orientation.

When the effective `roof:shape` is `skillion`, the inspector additionally exposes `roof:direction`
as a compass drag handle immediately to the left of a clickable value. The pointer displacement from
the compass defines a continuous lookup bearing (up is north, right is east). After a 6 px dead zone,
the editor casts that bearing as a ray from the selected footprint's area-weighted centroid, finds the
nearest positive intersection with an outer edge, chooses the edge normal facing into the same
half-plane as the ray, and writes the normal as numeric degrees rounded to the nearest whole number.
If a ray hits a shared vertex, the edge whose normal aligns most closely with the lookup bearing wins.
Clicking the displayed value opens the numeric editor, which accepts an exact manual bearing from 0°
through 360°, normalizes 360° to 0°, and removes the explicit tag when the input is cleared. An unset
value is displayed as **automatic**. Existing named compass tags resolve through the same edge-normal
rule for rendering and are canonicalized to degrees by the next drag or manual edit. The stored value
is the downhill direction from the high edge toward the low eave, matching OSM's rainwater-flow
convention.

Setting or removing `roof:shape` on a building part also removes `roof:shape` from its parent outline
as a pending edit. A part with an explicitly edited roof type owns that roof definition; the outline
must not retain a competing roof type.

The `height`, `min_height`, and `roof:height` rows also have a horizontal-arrow handle immediately before their
property names. Dragging the handle left or right changes the effective value live in 0.5 m steps; the left and right arrow
keys provide the same control when the handle is focused. It accepts unit-bearing source values by
converting them to metres. A source value outside the 0.5 m grid is first rounded to the nearest step
before the drag delta is applied. Total height never steps to zero, below zero, or to/below
`min_height`; `min_height` may reach zero but never the total height; roof height never steps to zero
or below.

When a building or part has a supported shape and a positive `roof:height`, its total `height` still
marks the apex. The facade is a separate extrusion ending at `height - roof:height`. A pyramidal roof
connects that top outline directly to one center point; a dome uses eight progressively lifted and
shrunk rings whose sine/cosine profile approaches the center apex like a sphere. An onion samples
twelve height rings along a related profile whose slope changes from 90 degrees at the facade to 45
degrees at the apex, instead of the dome's 90-to-0-degree change. Its radius correction spans the
upper half of the roof so the pointed silhouette stays visibly distinct from a dome at normal viewing
distance.

A hipped roof uses the footprint's interior straight skeleton. Every outer and hole boundary edge
moves inward at the same rate; edge-collapse and split events form the hips, ridges and valleys, so
concave L-, H- and T-shaped footprints remain one continuous equal-pitch roof rather than a collection
of rectangular roofs. The skeleton's propagation time becomes elevation from the eaves to the tagged
`roof:height`. Each skeleton face keeps vertices of its own to retain hard facet creases, but the
faces are assembled into one sealed sheet first (see below). The
CGAL/Wasm engine initializes once when the 3D viewer mounts. Until it is ready, or whenever a weakly
simple skeleton cannot be constructed, the same footprint uses the existing pyramidal roof as a safe
fallback instead of disappearing.
A courtyard that touches another ring — sharing a corner with the outer ring where it reaches a
separately mapped corner tower, or with another courtyard — is valid OSM, but the engine cannot take
touching rings. Each courtyard corner within two sheet weld tolerances of another ring therefore
steps that far into its own courtyard before the skeleton is built (14 mm across a 20 m building),
so such a footprint gets its skeleton roof in milliseconds rather than a pyramid after a long search.
Hipped and mansard roofs are then sealed against the stepped courtyard rings, so at a touching corner
the roof edge stands up to that step inside the courtyard wall
([ADR 0017](../../adr/0017-touching-courtyards-step-apart-for-the-skeleton.md)).

A mansard roof uses the same complete-footprint straight skeleton and fallback as a hipped roof, but
each face has a hard profile break 30% of the propagation distance from its eave. The lower panel
reaches 60% of `roof:height` at that break, producing a steep lower pitch; the remaining 70% of the
run supplies the shallow upper 40% rise to the skeleton ridge. Triangles are split at the break so
the crease remains visible rather than being interpolated away.

Gabled, gambrel and round roofs on a convex outline derive a deterministic main axis from the
footprint's minimum-area oriented bounding rectangle. With no valid `roof:orientation`, or with
`along`, the rectangle's longest edge
is the ridge direction; `across` rotates the ridge onto its shorter edge. Other values are preserved
as source tags but render with the OSM `along` default. A gabled roof is two planar
slopes from that ridge to the two transverse rectangle edges. A gambrel roof divides each gabled half
into two equal-length sloped panels, creating four planar bands. The two panels rotate 15° in opposite
directions around the equivalent gable pitch while retaining the same eaves, ridge and `roof:height`;
a 45° gable therefore becomes a 60° lower panel and a 30° upper panel. Extremely shallow or steep
roofs use the largest smaller offset that keeps both panels rising toward the ridge. A round roof uses
the same ridge and edge positions but samples twelve transverse strips along a semicircular arch. Each
strip is intersected with the actual polygon before triangulation, so concave footprints,
multipolygons and holes cut the roof rather than receiving a bounding-box cap. Boundary segments are
split at the same profile samples and get vertical fill from the flat eaves extrusion to the slope or
arch, producing closed gable, gambrel and arched end walls.

A gabled or gambrel outline that turns inward — an L, T, H or U plan, or one carrying a courtyard
hole — builds on the same interior straight skeleton as a hipped roof instead, because one
bounding-rectangle ridge spans the empty notch and runs across the wings rather than along them. The
walls a gable replaces are read from the skeleton itself: a face that collapses to a point at half
its own edge's length is where a hip end would sit, and measuring that apex against the edge rather
than against the whole roof is what separates a narrow wing from a shallow bay window. Those walls
are pushed outward before the skeleton is built, their two corners sliding along the neighbouring
walls' own lines, so their hip faces land outside the outline; clipping the lifted skeleton back to
the outline then cuts the ridge vertically at each of them, which is what a gable is. Every other
wall keeps its line, so moving a capped wall away never changes propagation time inside the
outline, and the pitch is the one the tagged `roof:height` implies, identical to the hipped roof's:
a gabled roof never dips below the hipped roof on the same outline, and covers all of it. A capped
wall whose neighbour does not lead away from the outline (its direction more than 60° from the
cap's outward normal) is a kink in a long side rather than a wing end, and keeps its hip; neighbours that
close in on each other before the offset end the wing in one point; a pushed outline that would
cross itself falls back to the bounding-rectangle sweep. Every wing therefore carries the ridge to its own end wall at one equal pitch. A gambrel
keeps its 15° panel rotation, but measures the break from the eaves against the outline's inradius
rather than a rectangle's half width, so the break wraps every wing at a single height; each
skeleton face is split along that break to keep it a hard crease, and the gable end walls inherit
the split. The skeleton comes from the frame footprints and is clipped to the rendered ones, so a
part sharing its outline's roof still lands on that outline's ridge.

Every skeleton roof — hipped, mansard, and the concave gabled and gambrel ones — is one sealed
sheet: each interior edge belongs to exactly two triangles running it in opposite directions, each
footprint edge to one, no corner sits on the middle of another triangle's edge, no corner pinches
two fans of faces together, and no triangles overlap. The engine reports corners in single
precision and crowds several events into one spot on near-regular outlines, so faces built one at a
time would leave zero-area triangles and T-junctions that a consumer closing the roof into a solid
(Mapgen's 3D print) reads as cracks. Corners closer than 3×10⁻⁴ of the footprint's bounding-box
diagonal (7 mm across a 20 m building) are welded, lowest first so eaves corners stay where the
footprint puts them; every face is given each corner lying on its edges; corners on a straight run
are left out of the triangulation and fanned back in; a sliver's long edge is flipped when that
thickens it; and a needle's short edge is collapsed, never moving a corner that lies on the
footprint. A face with area that still cannot be triangulated makes the whole roof fall back (to the
pyramid for hipped and mansard, to the bounding-rectangle sweep for gabled and gambrel) rather than
render with a hole. The mansard break is cut once per shared edge,
so both triangles on it meet at the same point. A facet plane is read through its widest triple of
skeleton corners, so single-precision corners do not tilt it. `scripts/lib/roof-sheet.test.mjs`
checks this on the Stockholm buildings that printed flat.

`roof:orientation=across` names a rectangle's shorter edge, which a branched ridge has not got, so
an outline tagged `across` keeps the bounding-rectangle sweep. So does an outline with no capped
wall, one whose skeleton cannot be built, and every convex outline including all rectangles, which
render exactly as they did before. The CGAL/Wasm engine is browser-only, so the roof advice CLI and
the first render frame before the engine finishes loading also use the bounding-rectangle sweep.

A skillion roof is one clipped plane. Its high boundary reaches total `height` and its downhill
boundary meets the facade at `height - roof:height`. A valid numeric `roof:direction` from 0° through
360° fixes the downhill bearing exactly. A 16-point compass value from N through NNW resolves to the
normal of the first outer edge hit from the frame footprint's centroid in that compass direction.
Without a valid direction the footprint's minimum-area oriented rectangle supplies a deterministic default
perpendicular to its longest side; either of the two perpendicular directions is valid, and the
renderer keeps the one produced by the stable rectangle frame. Selecting a building or part whose
effective roof shape is skillion draws a fixed-size purple V with a white casing at that selected
footprint's area-weighted centroid. The sharp corner uses map-aligned rotation and points downhill,
including while the map bearing changes or a pending direction edit updates the 3D roof.

A part carrying its own non-empty `roof:shape`, `roof:height`, `roof:orientation`, or `roof:direction` resolves an
independent roof plan and minimum rectangle from that part, inheriting any omitted roof values from
the outline. So does a part that states a top of its own — an explicit `height` or `building:levels`
whose resulting top differs from the outline's by more than 1 cm — because a part that states its
height is not a sparse copy of the outline tags: the Eiffel Tower's 3 m ticket kiosks carry no roof
tags at all, and inheriting the tower's frame would give each of them the 0–330 m pyramid. Such a
part still reads shape and profile from the outline, but measured against its own extent.
A part with neither its own roof tags nor its own top resolves the parent's roof plan, absolute eaves, apex,
direction/orientation, and parent-derived axis; it is extruded and cut under that shared surface. The parent roof
shell renders once when part coverage suppresses the parent outline solid **and at least one part
actually resolves to that shared plan**, rather than giving every part a separate ridge; a part
merely missing `roof:shape` is not enough, or the shell would cover a whole building with a roof
nothing under it shares. Roof inheritance, planning, axis selection, clipping,
profiles and emitted surface/wall geometry live in `src/lib/roofs.ts`, separate from scene assembly so
additional roof types can be added without changing facade orchestration. The
[roof frame regression tests](../../../scripts/lib/roof-frame.test.mjs) cover which parts inherit the
outline's frame and which keep their own top; run them with `node --test scripts/lib/roof-frame.test.mjs`.

## Laser point cloud

Mapterhorn is the 3D preview's ground source of truth (see
[ADR 0006](../../adr/0006-mapterhorn-defines-3d-ground.md)). Its z13 Terrarium tiles form the
terrain mesh. Scene zero is the lowest raster sample inside the selected building boundary,
including sampled boundary vertices for footprints smaller than a raster cell. Every neighboring
building sits at its own footprint's lowest Mapterhorn elevation relative to that reference; all
parts of one building share that base. OSM heights remain distances above the building base.

The 3D view draws airborne laser points as coloured dots around the selected building (see
ADR 0004), from four surveys that share one tile format and are tried in order per z16 tile:

- **Stockholm 2023**, 25 points/m², imported to `data/lidar` and served by `/api/lidar`. Dense, and
  coloured from the orthophoto, so the cloud reads as a photographic surface. Buildings are a
  classified LAS class here.
- **ICGC LiDAR Territorial 2021–2023**, at least 8 points/m², imported for a bounded Catalonia area
  to `data/lidar` and served by the same `/api/lidar` route (see
  [ADR 0008](../../adr/0008-icgc-lidar-is-imported.md)). It is classified and RGB-coloured. Its
  source id travels in the LDR1 header so pre-existing Stockholm tiles remain valid and the client
  can name the survey without a second route.
- **IGN LiDAR HD**, at least 10 pulses/m², resolved through IGN's public WFS kilometre-tile index
  and range-read from classified COPC files by `/api/ign` on demand (see
  [ADR 0009](../../adr/0009-ign-lidar-hd-read-on-demand.md)). The app currently requests only the
  metropolitan EPSG:2154 coverage. No credential or offline import is required. The viewer reads
  whole COPC levels toward four points/m², caps each browser tile at 500,000 points, and colours
  returns by class.
- **Laserdata Skog**, 1.4 points/m², read on demand from Lantmäteriet by `/api/skog` (see
  [ADR 0005](../../adr/0005-national-laser-data-read-on-demand.md)). Covers the country. No colour
  and no building class, so dots are coloured by class — ground, water, bridge — with unclassified
  points split by return count, one return reading as hard surface and several as vegetation. That
  split is a hint, not a classification, and it is what makes a roof legible among trees.

The map can show the decoded cloud in a LiDAR evidence mode. It uses a 2D GPU point layer so dense
municipal tiles do not become hundreds of thousands of GeoJSON features. Each point carries its
Web Mercator X/Y, its height and its difference from the modelled roof into the map shader; the
height only ever reaches the colour, never the position, so there is no camera perspective, terrain
alignment or vertical displacement. The
ordinary map pitch remains locked to zero, and footprint boundaries stay above the dots.

The basemap, the imagery and the point cloud are three positions of one **Map / Photos / LiDAR**
switch rather than independent toggles, because each replaces the one below it. `LiDAR` needs no
selection: **Height** and **Ground** show the scan for whatever is on screen, read again when a
movement settles, whether or not a building is selected, so panning away from a selected building
keeps the points coming. That view-wide read is limited to 9 z16 tiles, because a dense city tile
holds over a million points; past that the toolbar asks to zoom in, and it says so where no survey
covers the view. A selected building's own cloud, the one its 3D view read, stands in wherever the
view has no scan of its own: zoomed out past the limit, or before the first read lands. **Diff**
and **Surface** are measured against one building, so they are offered only with a selection and
draw that building's cloud alone. Whatever the chosen underlay needs sits on a second toolbar row rather than beside the
switch, so the switch keeps its place as its options come and go: `Photos` puts the four-way
alignment button there, and `LiDAR` a **Height / Ground** selector that gains **Diff** and
**Surface** once a building is selected. A colouring that needs controls of its own gets a row
under that one rather than crowding the selector: the height band, which both height colourings
share, is the only one so far, shown once there are points to band.

The whole view is in the URL hash alongside the selection, as `&`-separated segments — for example
`#way/42764754&surface`. The segment that parses as an OSM reference is the selection; `photos`,
`lidar`, `ground`, `surface` and `diff` name the underlay together with its colouring, since those read as
one choice (`lidar` is the point cloud by height; the older `height`, `normals` and `grid` still
open what they became, and an old `lines=1` is ignored). Only non-defaults are written, so an
ordinary link stays `#way/42764754`. `surface` and `diff` are honoured only when the hash also
names an element; without one they open the point cloud by height.

The view is applied after mount rather than as initial state, because the server never sees the hash
and rendering it directly would not match what was sent — but it is _read_ during render, into a ref,
which two hazards make necessary. The effect that writes the hash runs in the same commit as the one
that applies the view, so reading in the effect would let the write see state still at its defaults
and replace the arriving view with them; and React's development double-mount would then re-read a
hash that had already been overwritten, losing the view for good. Writing is additionally held back
until the restored view has actually reached the state, so the first commit cannot publish the
defaults. `parseOsmRef` anchors an element id to the end of its string, so the selection hook is
given the reference segment rather than the whole hash; handed the whole hash it silently returns
null for any URL carrying a view, which cost both the deep link and, through the deselect path, the
reference in the URL.

`Height`, the default, colours each point by a rainbow ramp — violet at
the lowest point, through blue, green and yellow, to red at the highest. The ramp is fitted to the
heights of the points inside the current viewport, refitted when a movement settles rather than per
frame, so zooming into a courtyard spreads the full sweep over its few metres instead of over the
tallest roof in the scan.

`Ground` runs the same ramp over each point's height above the terrain under it instead of above
sea level, which takes the slope of the land out of the picture: on a hillside a ten-metre tree
reads as ten metres wherever it stands. The terrain is Mapterhorn at the finest zoom published
there, found by asking from z17 down until a tile exists (z16 in Stockholm, about 0.6 m a sample);
a view too wide for sixteen tiles of a zoom is read coarser, so a full nine-tile view is usually
read at z15. Only a tile that does not exist sends the search coarser: a read that fails leaves the
points on their survey heights and is asked again the next time the colouring is looked at, so a
passing fault is never taken for the region's resolution ([ADR 0023](../../adr/0023-ground-colouring-reads-finest-terrain.md)).
It is read when the colouring is first looked at, once per cloud, and until it arrives the points
keep their survey heights. Survey heights are used as they
are, so a survey whose datum sits off Mapterhorn's shows that offset on every point; over Laserdata
Skog in Stockholm the ground returns sit within centimetres of zero. The band works the same way,
in metres above the ground, and is cleared when the colouring changes because a band in one
measure means nothing in the other.

A two-handle slider on a third toolbar row narrows the ramp to a band of those heights and hides
every point outside it, which is what makes a roof readable at all where trees stand over it or the
ground falls away beneath it. Its ends are the fitted range itself, so it always offers exactly the
heights that are there to look at, and the ramp is painted between the handles rather than described
beside them. A pan or zoom refits the ends and clamps a chosen band into them; a band that ends up
covering the new ends stops being a band, so the view leads again instead of freezing at numbers
that were chosen somewhere else. Selecting a building leaves it alone, since the band is over the
view rather than over one roof.

Both the band and the ramp are uniforms on the existing point program: a handle moves the two
numbers the shader already divides by, and the excluded points are discarded in the fragment stage
rather than removed from the buffer. Nothing is re-read, re-fitted or re-uploaded while a handle is
dragged, which is the only reason a band over half a million points can follow the pointer.

The controls are two stacked native range inputs (`RangeSlider`) rather than a hand-rolled track:
keyboard stepping and the reader announcements come with them. Only their thumbs take the pointer,
since two live tracks over the same pixels would give whichever is on top every press meant for the
other, and the visible track is drawn behind. They count whole steps from the low end rather than
carrying metres, because a native range snaps to a grid anchored at its minimum, and a fractional
number of steps would leave the top handle short of the maximum — the one place it must reach, since
that is what "show everything" means here.

`Surface` sets the points aside and splits the building's outline into half-metre cells along its
own axes, each filled with the surface it holds: hue for the direction it faces, saturation for its
slope, brightness for its height.

`Diff` runs the ramp over how far each point sits above what the app models for it. It is the same
subtraction the 3D view colours discrepancies with, lifted out of `extrude.ts` so the flat map can
show it too, and it therefore inherits the same per-survey terrain alignment: the point's height
brought onto the scene datum, minus the modelled surface there.

That surface spans the whole view rather than one footprint. A point is measured against whichever
building covers it — the selected one or any neighbour the 3D view already draws as context, each on
its own terrain base and using its parts where it has them — and against Mapterhorn terrain wherever
no footprint does. Positive therefore means the survey found something above what is modelled: an
unrecorded storey, a roof taller than its tags, a building nobody has mapped, or a tree, which is
modelled nowhere and so reads as a large disagreement. Negative means the model stands above the
scan. Footprints can overlap where an outline and a neighbouring part share a wall, so the higher
roof wins, matching what the 3D view would draw.

Testing every point against every footprint would be sixty polygons against half a million points,
redone whenever the terrain or the selected part settles, so footprints are first bucketed into 25 m
cells by bounding box and each point only tests the one or two buildings its own cell holds. That
keeps a 400,000 point cloud against 61 buildings inside 100 ms.

The scale is symmetric about zero and fixed at ten metres, not fitted to what is on screen. Fitting
it sounds adaptive and is useless here: a single tree stands twenty metres above the terrain nobody
modelled it on, so it sets the scale and squashes a building five metres wrong down to almost
nothing. Fixed also means a colour is worth the same everywhere — one storey looks like one storey
whichever building is selected and however far the map is zoomed — instead of shifting meaning under
a pan.

This mode does not use the violet-to-red ramp, because the reading that matters is a sign more than a
magnitude. Colour is spent in proportion to how much there is to say: around zero everything is
nearly grey, so the centimetre-scale disagreement covering most of a scene stops competing for
attention, and strength builds linearly with the gap. The two signs take opposite halves of the
wheel, so which way a point disagrees is legible before any magnitude is read: warm where the survey
stands above the model — grey-green at 0.2 m, green at a storey, yellow at five metres, red at ten
or more — and cold where it falls below it, grey-blue at a metre through blue to violet at ten. The
cold side holds a floor of 0.26 saturation that the warm side does not, so the boundary where points
pass under a roof is a step of about 0.19 in RGB rather than a fade through the same grey. That boundary is the point of the mode: it marks exactly where the survey
drops inside the modelled solid. A horizontally misplaced building therefore shows as a red patch
where its roof returns fall on unmodelled terrain, beside a blue one where the modelled solid stands
over nothing but ground.

Because the comparison spans the whole view, editing one building's height recolours only that
building's own footprint: everything else on screen is measured against terrain or against a
neighbour, and neither moves when a height changes. It reads as less alive than it did when the
selected element was the only thing coloured, but nothing else has anything to say about the edit.

The value is carried as a `(difference, known)` pair because a shader cannot be handed a missing
value and NaN through a vertex attribute is not portable enough to rely on. Only points beyond the
terrain tiles are left unknown, and those render grey.

### Editing has to stay interactive

Dragging a height or a corner re-runs the 3D scene once per frame, so everything that frame touches
is on the critical path. Four things keep it there.

The scene keeps the local origin the first build chose for as long as the same building is selected,
instead of recomputing it from the footprint centre. The origin is only a reference for the scene's
own coordinates, and letting it follow the centre shifted every laser point whenever a corner moved,
forcing the whole position buffer to be rewritten for an edit that never moved a point. With it
held, a laser point's position depends only on the origin and the terrain alignment — neither of
which changes during a drag — so a rebuild keeps its positions and takes only new colours.
After the parent bounds settle, refresh the cloud and terrain for the effective footprint
together. Reuse the camera. A shape change inside the same bounds reuses the survey and
recomputes the parent minimum. The inspector displays that minimum for the current footprint.

Height differences are computed only while the map is actually drawing them. They cost more than the
rest of a rebuild put together, and every other view ignores them.

Mapterhorn elevation under each laser point is sampled once per cloud and terrain and kept, keyed on
both so it is released with them. It cannot change, and it is four raster lookups and a bilinear
blend for every point no building covers — most of them, in an ordinary view.

The footprint index the difference pass searches is a flat array addressed by row and column rather
than a map of `"column/row"` strings. It is consulted once per laser point, so the string and its
hash were being built half a million times per pass; the coordinate handed to the polygon tests is
one reused pair for the same reason.

Together these take a drag frame over a 400,000 point cloud with sixty neighbouring buildings from
about 140 ms to 8 ms, or 33 ms with the difference view open.

Height reaches the map only as colour in every mode; position stays flat XY throughout.

All applicable routes are read where available. Occupied one-meter dense-survey coverage cells and their
immediate neighbors suppress national returns, so imported data wins over its actual coverage while
Skog fills a Stockholm scan that ends partway through a tile. Points are kept within 100 m of the footprint. A stored classification byte
carries the LAS class in its low bits and a single-return flag in `0x80`.

Decoded tiles stay in the browser between selections, bounded to four million points and 256 tiles — the second cap
because a tile with no points weighs nothing against the first — with the least recently used
dropped first, and a building is merged out of them rather than out of a fresh read.
Because a z16 tile is far wider than one building's 100 m of padding, selecting a neighbour usually
reads nothing and shows its points in the first frame of its scene, and only the tiles its padding
newly reaches are fetched. A read abandoned by a selection that moved on is not remembered, so it
cannot leave an area looking empty for the rest of the session.

Within the selected element's footprint, returns above its rendered roof are recoloured by their
vertical distance from that roof: green below 1 m, orange from 1-5 m, yellow from 5-10 m, and red
above 10 m, with soft gradients between bands. A selected building follows the visible roof of any
part beneath the point; a selected part uses that part's own roof. Returns at or below the roof,
inside footprint holes, or outside the selected footprint retain their source colour.

LiDAR stays an overlay and never defines ground. For each survey, class-2 returns are compared with
Mapterhorn at their coordinates; the median residual vertically translates that survey onto the
terrain datum. The same correction applies to its roofs, preserving measured heights. A survey
without ground returns shares another available correction; if none has one, published levels are
shown without correction. Vendor-flagged noise (LAS classes 7 and 18) is dropped.

The strip under the inspector's feature row carries the cloud's status: `laser: reading…`
while tiles are being read, `laser: 345,031 pts · Laserdata Skog` once they are, and
`laser: no points` where no survey covers the building. It is keyed to the building it
describes, so a selection whose lookup is still in flight shows nothing rather than the previous
building's count. Without it a building still being read looks exactly like one with no data,
which matters most for the national source, where a first read assembles tiles on demand.

The cloud is drawn as evidence first: a `height` that disagrees with the survey shows up as a roof
floating above or sunk into the dots, and the mapper draws the conclusion. It is also measured, per
element and per tag, into the roof advice described above ([ADR 0007](../../adr/0007-laser-roof-advice.md)). Points arrive after the buildings, are added to the standing scene without
moving the camera, and are absent wherever no source has points — where the tile routes
answer an empty tile rather than an error, so a missing credential, a missing product permission
and an upstream outage all look the same to the view: no dots.

## Selection

The selected element is carried in the URL hash: `/#way/42764754`. Opening that address centres the
map on the element and selects it through the normal id lookup, and selecting one writes its id
back. Writes use `replaceState`, so clicking around a neighborhood does not fill the back button
and no `hashchange` is raised by the app's own writes; editing the hash by hand selects that
element. Deselecting removes the hash. Only real OSM ids appear there — a part drawn by
Slice carries a negative placeholder id (`way/-1`) that nothing upstream can resolve, so it leaves
the hash untouched. The same grammar the ID
search accepted is understood: `way/123`, `w123`, `r123` and pasted openstreetmap.org URLs.

Selection and the inspector are **live OSM only**, at map zoom z >= 15.5. Both building outlines and
`building:part` elements can be selected, including through ID search. Dropping below that threshold
clears selection and leaves only the normal basemap: there is no building overlay, building legend,
selection highlight, or zoom hint. Every vertex on the selected element's outer and inner footprint rings is shown
as a small black dot. A node carrying OSM tags of its own is drawn instead as a white dot with a
black outline, and an entrance (`entrance=*`, or the deprecated `building=entrance`) as a larger
black disc holding a white forward arrow, because a door is a place on the wall rather than a corner.
A coordinate shared by several ways takes the entrance mark if any of them tags it as one; the
repeated closing coordinate in GeoJSON produces only one dot. Inside its
nine-pixel interaction target, a node becomes a larger purple dot with a white halo and the pointer
cursor, and that highlight follows the node while it is dragged. Dragging previews the new footprint
continuously and stores one pending geometry change on release, updating the map and 3D view.
At drag start, every loaded building or part with a vertex at that exact coordinate joins the drag;
all copies preview and commit the same new coordinate, with a pending geometry change on every
affected existing entity. This preserves shared corners and walls instead of pulling only the selected
footprint away from its neighbors. The drag is recorded as a move of the OSM node, not as a new
corner, so on upload the node itself moves and everything attached to it follows — including the ways
this editor never loaded, which the on-screen expansion cannot reach (see
[osm-submission](osm-submission.md)). While dragging, every visible building and part boundary is a
snap target: existing nodes take priority within nine pixels and edges attract within twelve pixels.
The dragged node's own position and incident edges are excluded. Snapping onto another node merges
the edited rings onto that existing node, collapsing an adjacent duplicate; snapping onto an edge
inserts the node into every coincident loaded ring, including a part's parent outline. Releasing
without moving changes nothing.

Every pair of footprint edges incident to the dragged coordinate also supplies a perpendicular snap
constraint, including distinct pairs from shared nodes used by several loaded rings. In screen-space,
the valid positions form the circle whose diameter joins the two fixed neighboring vertices; the
closest point on that circle is offered when it lies within ten pixels of the pointer. Existing node
snaps retain priority. A right-angle candidate competes with an edge candidate by distance. While the perpendicular snap is active,
a white-cased purple square gizmo is centered directly over the dragged node, aligned to its two
incident edges, and rendered above the node handle. It disappears immediately when another snap
wins, the pointer leaves tolerance, the drag commits, or the drag is cancelled. The released
coordinate is rounded through the normal OSM grid and uses the same move-versus-insertion metadata as
any other drag.

### Moving a wall

Hovering a selected segment highlights the **run of wall** it belongs to in violet and shows the move
cursor; pressing and dragging moves that whole run. Corners move one node, a wall run moves all of
it. This needs no mode of its own and works wherever a corner drag does — with no tool active and
inside Add node mode alike.

The highlight is the entire affordance: there is no handle drawn on top of it, and it appears
exactly where a press would take the wall and nowhere else. So on a hundred-node outline nothing is
drawn until an edge is hovered, and inside Add node mode — where only the middle of a segment grabs
the wall — the highlight appears only while the pointer is over that middle.

For a wall shared by two building parts, the drag follows the common stretch up to a
3° turn. Its endpoints slide along the combined perimeter during preview and on release.
See [local reconstruction tools](#local-reconstruction-tools) for the coverage checks.

For other walls, a run is that segment extended in both directions for as long as the ring turns by no more than **15°** at the
node between. A wall is rarely one segment — party walls, bay windows and surveyed facades leave
nodes along an otherwise straight stretch — and a mapper moving "the wall" means all of them,
stopping at the first corner that is actually a corner. The turn is measured in local metres, so it
does not depend on the map's zoom, rotation or pitch. A ring that never turns sharply anywhere, such
as a drawn apse, yields every node once and translates as a whole rather than looping; the highlight
always shows exactly what will move.

The run slides **only along its own normal**, taken from the segment that was pressed — a run
with a kink in it has no single direction, and the piece the mapper aimed at is the one they mean.
The pointer's travel is measured on the ground from where the press landed and projected onto that
normal, so the component along the wall is discarded: dragging parallel to a wall would only shuffle
its nodes along a line they already sit on. Measuring on the ground rather than on screen keeps the
distance honest under rotation and pitch. For ordinary walls, every node takes the same offset, rounded
through the normal OSM grid, and every loaded footprint sharing any of them moves too, which keeps a
party wall attached to its neighbour.

There is no snapping — a wall drag is a deliberate translation, and letting a single node of it grab
a boundary would shear the run. Each moved node is recorded as a move from its original OSM
coordinate, so submission modifies those nodes rather than replacing them; a run released where it
started commits nothing, and the notice names the distance it travelled.

Corner handles are asked first and keep their nine-pixel reach, so the two never compete on a short
wall. What grabs the wall then depends on the mode. With no tool active the whole hovered edge does,
since nothing else wants that press — a press without a drag still selects normally. Inside Add node
mode only the seven pixels around the segment's midpoint do, and the rest of the segment goes on
inserting a node, as does a double-click anywhere on it.

**Escape abandons a drag in flight**, corner or wall alike: nothing has been committed, so the
preview is discarded and the map returns to the geometry it had, including a node that exists only
because the gesture inserted it. In Add node mode the first Escape belongs to the drag and only a
second one leaves the mode. The click generated when the button is finally released is suppressed,
so an abandoned drag cannot change the selection either.

Double-clicking an empty position on a selected outer or inner ring inserts a node at the nearest
point on that segment and into every coincident loaded ring; double-clicking near an existing node
does not add a duplicate. Node reshapes and hole cuts remain compatible with parts in 3D: once parts
cover the edited outline, they replace it normally, and a hole cut has already subtracted the opening
from every underlying part.

### Add node mode

At live-OSM zoom, **Add node** is enabled when a building outline or `building:part` is selected and
targets that selected element. Pressing the primary pointer within eight screen pixels of an empty
outer or inner ring edge — outside the seven pixels around its midpoint, which move the wall instead
— inserts a node at the nearest projected edge coordinate, welds the same
coordinate into every coincident loaded building or part wall, and starts a drag in the same pointer
gesture. The inserted node and every welded copy preview continuously; releasing without pointer
movement still commits the insertion at its initial edge coordinate.

An existing selected node retains its nine-pixel priority over an edge. Pressing it starts the normal
shared-node drag and creates nothing, so a click at an existing node can never stack a duplicate.
Clicking another visible building outline or part away from the selected target's nodes and edges
selects it and retargets Add node without leaving the mode. Clicking the map background is inert and
cannot accidentally clear the current selection. Existing and newly inserted nodes use the normal
visible-boundary and right-angle snap behavior while dragging. Escape belongs to a drag in
flight first, abandoning it and discarding the node it had just inserted; with no drag running it
exits the mode. Leaving the mode while a drag is somehow still live has the effect cleanup discard
the uncommitted preview and restore map panning.

A node inserted and moved within one gesture remains an insertion in the pending geometry metadata,
not a move from its temporary edge coordinate. Existing-node drags continue to record their original
OSM coordinate so submission modifies that node rather than replacing it. Add node mode stays active
after a completed insertion or a map-click selection of another editable element, but exits when the
selection changes through another interaction, live-OSM zoom is left, another geometry tool is
chosen, photo alignment starts, or the changes sidebar opens.

## 3D context

Buildings whose footprint falls within `NEIGHBOR_PADDING_M` (80 m) of the selected
building's bounding box are extruded in flat gray, nearest first and capped at
`MAX_NEIGHBORS` (60) so the scene stays light. They follow the same height rules
and part handling as the selection. The camera frames the _selected_ building
alone (`buildScene` returns a separate `focus` box), otherwise context would push
the subject into the distance. Ground is sized from the half-diagonal of every
solid drawn, so no building overhangs it.

Live tag edits replace only the local scene geometry. The Three.js renderer,
WebGL context, camera, orbit controls, terrain and decoded LiDAR stay mounted
while the selected entity is unchanged, and multiple edits before one paint
collapse to the newest geometry. `roof:height` changes the facade/roof join but
not the apex, so it also reuses the existing LiDAR point buffer. A genuine
viewer teardown explicitly releases its WebGL context so it cannot evict the
MapLibre or persistent Google 3D context.

Switching between the outline and parts of the same parent also keeps that runtime mounted. The
building and neighbor meshes, terrain, decoded cloud, and LiDAR position buffer are parent-scoped;
only camera focus and the selection-dependent discrepancy colours change. In-flight terrain and
LiDAR reads continue across that switch instead of being aborted and restarted.

Neighbors are read from the same tile features as the selection, so context stops
at the edge of the loaded tiles — acceptable, since the click always happens
inside the loaded area.

## Map color coding

Buildings and parts are colored by the _provenance of their height_, which is what
makes the estimate trustworthy or not:

- purple — pending local overrides exist for this element; this takes priority over provenance;
- green — `height` present (measured);
- blue — no `height`, but `num_floors` present (estimated via the per-floor rule);
- red — neither, so the height is a bare single-floor guess.

Each color has a brighter variant used over satellite imagery, and the legend
follows the active palette. The selection highlight is a white casing under a
near-black line so it stays distinct from all building colors on both basemaps.

## Data sources

The map has two zoom-dependent states (see [ADR 0001](../../adr/0001-live-osm-data-for-editing.md)):

- **Normal basemap** — geographic context below z15.5, without a separate building overlay or edit targets.
- **Live OSM API** — everything editable, at map zoom z >= 15.5, using fixed-grid z16 tiles and always through the cached proxy required by [ADR 0002](../../adr/0002-cached-rate-limited-osm-proxy.md).

Local development reference datasets sit beside them, imported to the same z16 grid and served from
disk: the 2023 Stockholm
laser point cloud ([ADR 0004](../../adr/0004-laser-point-cloud-as-raw-evidence.md)), and bounded
imports from ICGC LiDAR Territorial ([ADR 0008](../../adr/0008-icgc-lidar-is-imported.md)). None is
ever an edit target. IGN LiDAR HD is streamed on demand through the public kilometre-tile index and
COPC files ([ADR 0009](../../adr/0009-ign-lidar-hd-read-on-demand.md)).

A multipolygon relation is bigger than a tile more often than it looks: Palais de Chaillot
(relation/6826569) is two detached wings 200 m apart, so the tile grid cuts between them. Each tile
read only carries the member ways inside that tile's bbox, and the relation comes back from every
tile it touches, once per tile, each time with a different subset of its outline. The loader
therefore merges relation reads by unioning their member ways and reassembling the rings, rather
than letting the last tile to arrive replace the feature: keying by OSM id alone left the map
showing one wing, picked by fetch order. A tile read whose members close no outer ring contributes
no feature at all, so nothing is ever drawn from a fragment.

Mapterhorn terrain is read through the app's `/api/terrain` route and decoded in the browser: the
3D preview reads its fixed z13 grid, and the LiDAR underlay's Ground colouring reads the finest
zoom the region has, up to z17. It defines ground elevation only and is never an edit target or a
source of OSM height tags.

Height and color logic follows OSM tags as delivered in FT-03 of [EP-001](../../plans/epics/EP-001-osm-editing/index.md).

## Local reconstruction tools

The read-only `get_instructions` tool returns the [reconstruction guide](../../../public/RECONSTRUCTION.md)
as Markdown through WebMCP and `window.mcp` before a building is selected. It requires no draft
or survey data. The guide owns the recommended workflow and examples for agents.

`fit_tags` also returns the side panel's laser recommendation for the target as `recommended`,
scored like a ranked candidate and carrying its own operations. When the search returns, it does
not depend on the search ranges. Agents
start from it for heights: it reads the ridge, while ranked candidates minimise the typical miss
and sit lower. It is absent when the panel has no recommendation. A skillion, recommended or
searched, is scored falling toward the mapped `roof:direction`, which its tags leave untouched
(a compass name included), else toward the downslope bearing the laser measured (the advice's
`direction`), which its tags then set; other shapes clear `roof:direction`. The same rule
applies to `compare_models`' autosuggest.

The [block tools](../../../README.md#block-surveys-and-fitting) work on a loaded
box with up to 50 parents and recheck membership and revisions before returning.
`detect_features` combines buffered LiDAR observations of pointed and flat-topped
roofs with outline projections and rounded stair bays. It reports evidence,
confidence, draft matches, repeated details and possible missing counterparts.
Reviewers independently check the street perimeter and each courtyard.
`review_block` matches against the current or jointly staged geometry, evaluates
coverage and residuals together and compares each building and its parts against
autosuggest separately. Its flags identify unmatched features, possible
counterparts, missing evidence, high errors and better autosuggest metrics.
Observations with no clear owner remain in the block's `unassignedFeatures`.
Each part score identifies its jointly staged ID alongside any named reference.
Only identical nonempty sets of visible returns can establish a per-part win.
A change of visibility is flagged separately and both counts are reported.

`fit_tower` ranks square, circular, oval and diamond footprints and proposes
roof and height tags. Only locally drawn parts can be reshaped by the fit.
`round_corner` uses one tangent elliptical arc for an exterior corner and a
new or existing drawn tower. It can also round the façade alone.
`courtyard_tower` places a round tower of measured centre and diameter over an inward
corner of a building without parts: the yard wall follows the circle, and the rest of
the circle divides the tower from the base. The tower stands on the ground even where
the outline has a `min_height`. It declines a convex corner, a circle that misses the
corner and one that reaches the next corner. `split_wings` compares one flat, gabled or
hipped roof over an L- or U-shaped footprint with a roof for each wing. It cuts from an
inward corner to the outward corner it faces, tries the four shortest such diagonals and
all of those together, reports any others as skipped, and ignores one that would leave
the footprint or only cut off the end of a wing. Area that no part covers stays
uncovered. Wings share one roof unless separate roofs lower the median or
90th-percentile error by more than 5 cm. Among candidates with equal unmatched returns,
each cut must save 10 cm of combined median and 90th-percentile error to rank above
fewer cuts. A divided building needs a part to be chosen. Its other parts keep their
footprints, heights and roofs. Both tools raise a mapped outline height that a new tower
or wing exceeds. A corner or courtyard tower with a pitched roof needs a `roofHeight`
above zero. These tools return candidate operations for review. When giving one part an
explicit roof, `fit_tower`, `round_corner` and `split_wings` transfer the parent shape
to parts that relied on it and clear it from the outline. If a clipped part shares a
pitched roof with the parent, they decline a transfer that would give that part its own
ridge. A geometry-only reshape leaves roof tags intact.
`render_comparison` compares the current or proposed model with LiDAR in a
north-up plan and four cardinal obliques. All seven tools are read-only.

The [browser bridge](../../../README.md#webmcp) accepts explicit parent IDs from the loaded map
and returns current local geometry, effective tags and revisions. Area reads page over that same
loaded collection. Multi-building edits check every revision against the draft at the beginning
of the call, then publish the complete batch as one undoable change. The parent and part
geometry use one metric frame, fixed at the start of the building batch. A part created by
Create part, Slice or Add part can bind its draft ID to a name. Later operations on the same
building resolve a `$name` reference to that ID. A forward or duplicate reference rejects the
whole batch. On a drawn part, a tool tag write supersedes any pending inspector edit for
that key. Other inspector edits remain in effect. The final tags of each element the batch tags
go through upload validation's tag checks on the keys the draft changes (every key of a drawn part,
the pending overrides of an existing one); the first error rejects the batch with its message (see
[OSM submission](osm-submission.md)).

Outline moves record shared OSM node identity through the same transaction planner as map
gestures. To delete a node, hover a selected footprint's corner and press Delete or Alt/Option-click
it. Deletion removes the way's reference, and the upload deletes the OSM node when nothing
uses it any more ([unused nodes](osm-submission.md#unused-nodes)). The editor keeps tagged nodes,
nodes shared by loaded ways or rings, pending OSM moves and merges, and relation-member anchors.
It also preserves simple rings with at least three vertices and the containment of their holes.

To merge two parts, select one, hover the wall it shares with exactly one other part, and press
Delete or Alt/Option-click the wall (`lib/merge-parts.ts`). At least one of the two must be a part
drawn in this session (`way/-N`). The drawn part is removed and the other part takes its
footprint. If both are drawn, the selected part stays. The surviving part keeps its own tags.
The removed part's tags and pending tag edits are discarded. The whole contiguous run of nodes
the two parts share is deleted, not only the hovered segment. The run's interior nodes always
leave the merged outline; its two ends leave it only where they become straight-line points.
Each node in the run is also removed from every other footprint that uses it, unless one of these
applies:

- an OSM node there has tags, belongs to another loaded way, or has a pending move or merge
- in some footprint the node is a real corner, not a point on a straight line between its
  neighbours (within 5 cm)

A node kept by these rules stays in every other footprint that uses it, and a kept end also stays
in the merged outline, so shared corners keep the parts joined. As with node deletion, the upload deletes an OSM node
whose last reference is removed. When an existing footprint ends up exactly as OSM has it,
regardless of ring start or winding, its override is dropped. Slicing and then merging back
therefore leaves no pending change on the existing ways. The merge is one undo step, labelled
"Merge parts". Two parts that both exist in OSM cannot be merged, because merging would mean
deleting an upstream way. The gateway's `merge_parts` operation uses the same merge when it names
two parts that share one outer wall, with `keep` as the survivor, so a slice merged back by an
agent agent leaves no pending outline change either. Any other merge (three or more parts, or two that
do not share exactly one wall node for node) is unioned instead: the former walls' nodes stay as
vertices of the result.

The "Merge parts" toolbar button makes the same merge without finding the wall. It is enabled while
the selected part has a neighbour to merge with: a part of the same building that shares an outer
wall with it from the other side, where at least one of the two is drawn in this session. A part
standing on the selected one is not a neighbour, even where their walls coincide. Where two parts
share the same wall from the far side, as a base and a tower on it do, neither is offered. With one neighbour
the button merges at once. With several it waits for a click on one of them; Escape, the button,
another tool, or a change of selection cancels. Disabled, its tooltip says what to select.

A shared part wall slides along its normal. The ends slide where they meet straight stretches
of the pair's combined perimeter. Both sides receive the same coordinates and share the same
OSM node identities. The editor checks the pair for changed coverage or new overlaps and checks
attached third footprints for shape changes. Shifts that require breaking a fixed corner or
detaching another footprint are rejected. The checks account for the coordinate rounding
required at slanted perimeter attachments.

Metric slices and exterior extensions use the editor's Slice and Add part operations respectively.
An Add part path starts and ends on the parent exterior. At the first partition or extension, the
existing operation transfers the outline roof tags to the new parts.

A new repair can remove or reshape a draft part from a compound edit. The original undo entry
stays intact. A merge consumes only draft parts, preserves the chosen survivor's identity and tags,
and restores shared perimeter nodes. A building reset clears only records owned by the requested
parent and refuses to separate a shared node move. These operations use the same revision checks
and undo history as other reconstruction transactions.

Consecutive reshapes in one batch land together. They share corners with each other's new outlines
and with the footprints the batch leaves alone, never with the outlines being replaced, so a corner
every neighbour gives up does not return on the new wall. A part outline
is refused when it crosses itself, or when less than half its area lies over the building; the
second message states the measured and required share. Making a roof flat through the gateway
clears `roof:orientation` and `roof:direction` unless the same edit sets them.

A block survey reads absolute elevations in one north-up frame or along a directed profile.
The grid and PNG share the same samples. Unmeasured cells stay distinct from zero and a missing
ground measurement stays unknown. Survey callers can supply aligned reference triangles directly.
Fitting and model scoring use LiDAR. Fit results report target coverage and visibility with
candidate edits. A fit may stage geometry and resolve several named parts in one call.
Outline analysis reports evidence and sample coverage on both sides of walls. Structure
fitting tests a plain gable and gambrel and proposes a flat balcony only when multiple
façade sections show a level deck followed by a step and rising roof. Comparison scores
the draft, the proposal and laser recommendations on the proposed geometry against the same
original survey footprint, including residuals for visible parts. The parent outline of each
candidate determines its preview ground and cloud extent. A change to either suppresses
the percentage reduction against the current draft. Comparisons also require the same paired return indices. Both area evaluation
and local application accept up to 50 revisioned building batches. Area scoring stages the same building batches as editing, loads each parent’s own preview cloud and terrain and combines signed residuals into one georeferenced heatmap. Neither operation
writes to the draft. See [the bridge contract](../../../README.md#block-surveys-and-fitting)
for parameters, limits and result fields.

Height rounding uses explicit existing `height`, `min_height` and `roof:height` values convertible to
metres. A caller selects individual targets by ID or rounds the parent and all parts together.
In the inspector, selecting a part scopes the action to that part, while selecting the parent
scopes it to the whole building. The operator supplies a positive increment in metres (0.5 m by
default). The editor preserves inherited values unless their source is in scope. Invalid rounded
dimension relationships reject the whole transaction.

Dry-run scoring uses the roof and cap meshes the 3D viewport builds. It compares with filtered
LiDAR returns on the renderer's ground datum and reports footprint fit separately from
vertical fit. Missing survey evidence is excluded from error percentiles. Support warnings
describe observed contact under elevated parts, which may be intentional architectural features.
