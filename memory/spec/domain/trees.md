# Trees mode — domain spec

Status: Draft (2026-12-22)

What the map shows and does when it is switched from buildings to trees: the trees OpenStreetMap
already has, the ones the national laser scan finds that it does not, and how a proposal is
accepted, given a kind and uploaded.

Related documents:

- [ADR 0020 - Trees are found in the browser, tile by tile](../../adr/0020-trees-are-found-in-the-browser.md):
  Why detection runs on the client against the tiles the editor already reads, and why mapped trees
  ride in the building tile. Read before moving either.
- [Building Explorer spec](building-explorer.md): The map, its live-OSM zoom and the laser point
  cloud this mode reuses. Read for everything the two modes share.
- [ADR 0002 - Cached, rate-limited OSM proxy](../../adr/0002-cached-rate-limited-osm-proxy.md): The
  tile grid and caches the mapped trees arrive through.

## The switch

A **Buildings / Trees** switch is the first row of the top-right toolbar. That toolbar is hidden
below the `md` width, so a phone has no Trees mode. Buildings is the default
and is the editor as it was. Choosing Trees cancels any drawing tool, clears the selection, hides the building tools and the building colour legend, and shows the tree
layer and its panel. Buildings stay drawn but a click no longer selects one. The Map, Photos and
LiDAR underlays work in both modes, so proposals can be compared with the aerial photos and with
the points they were found in; switching mode keeps the underlay.

In Buildings mode the trees OSM already has stay on the map as the same green marks, as a
backdrop that cannot be clicked. Proposals, accepted trees and the search belong to Trees mode.

Opening a building by link or from the Changes sidebar switches back to Buildings, since that is
a building task. Opening a changed tree from the Changes sidebar switches to Trees the same way.

Trees are read and drawn from the same zoom as live buildings (z15.5).

## Marks

Every tree is a small triangle, about 7 px at z15.5 growing to 14 px at z19. Each has an edge in a darker shade of its fill, so every kind reads the
same size on the pale basemap.

| Mark                   | Meaning                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- |
| Triangle pointing down | Any tree that is not known to be a conifer or a palm                                                        |
| Triangle pointing up   | A conifer                                                                                                   |
| Diamond                | A palm                                                                                                      |
| Green                  | In OSM (`natural=tree`)                                                                                     |
| Green, purple edge     | In OSM, with a change waiting to be uploaded                                                                |
| White, dark edge       | Proposed from the laser scan; fainter at medium and low confidence                                          |
| Purple                 | A proposal the user accepted: new, pending upload                                                           |
| Circle under a mark    | The crown, to scale: faint for a proposal, purple once accepted, green for a tree in OSM with a crown width |
| Grey                   | Found inside a mapped wood; shown only when asked for, never proposed                                       |

The leaf kind comes only from OSM tags: `leaf_type=needleleaved` is a conifer, `leaf_type=palm` a
palm, any other `leaf_type` neither. Without `leaf_type`, the first word of `genus` or `species`
decides for a short list of conifer and palm genera (`src/lib/osm/parse.ts`). A proposed tree
always points down: the scan carries no species and the mode does not guess one.

## Mapped trees and woods

The OSM tile route extracts, from the same `/map.json` response as the buildings, every
`natural=tree` node (`role: "tree"`) and every `natural=wood` or `landuse=forest` area
(`role: "wood"`), and stores them in the tile beside the buildings. Each tree carries its
version and whole tag set, which changing it needs (tile schema v5). The browser
loader keeps them out of the building collection and hands them over separately.

A wood mapped as a multipolygon relation is kept only when the member ways inside the tile's
response close its rings. A forest reaching far past the tile is therefore unknown to this mode, and
trees inside it are proposed like any other.

## Finding unmapped trees

Trees are searched one z16 tile at a time, for the tiles in view (at most 12, nearest the centre
first), once that tile's OSM data has arrived. A tile is searched once per session.
The read, the decoding and the search happen in one web worker, so the map does not stall: up to
two tiles are being read at a time and they are searched one after another. Where a worker cannot
be started or fails, the search runs on the main thread instead. A tile that could not be read is
asked for again when the map next settles; a tile the detector fails on counts as searched and
proposes nothing.
The points are the Laserdata Skog tile the 3D view reads (`/api/skog/tile`); where that survey has
no points nothing is proposed and the panel says so. Other surveys are not searched.

The search (`src/lib/trees/detect.ts`) is deterministic:

1. Ground is the survey's ground class, averaged per 1 m cell and filled outward under buildings and
   crowns.
2. Canopy candidates are unclassified returns 2–60 m above that ground, outside every mapped
   building or part footprint grown by 1.5 m.
3. Where single returns dominate a 5 m neighbourhood there is a hard surface OSM has no outline for;
   those returns are dropped. A roof reflects once, a crown several times, in leaf or bare.
4. The highest candidate per 0.5 m cell is the canopy height model. Each local maximum, within a
   window of 1.5–3.5 m that grows with height, is a treetop, and its crown is grown downhill from
   it, no further than 0.45 × height + 1 m (2–9 m) and not below 30% of the top.
5. A crown needs 5 returns and 3 m of height, and is dropped when it is one of: more than 6 m from
   any ground return; over 40% single returns; within 2.5 m of a footprint and small or thin (a
   facade edge); taller than 35 m, or over 15 m and narrower than 15% of its height (a mast or
   crane); flat for its height (a wire or lamp head); a thin line; a few returns high up (a pole).
6. A crown within max(3 m, half its width) of a mapped tree is that tree, nearest pairs first. A
   crown inside a mapped wood is woodland. Everything else is a proposal.

The tree's position is the centre of its crown's returns weighted by height squared, not a measured
trunk. Crowns split by a tile edge are merged when two detections are within 2.5 m.

### Confidence

One point each for: 15 returns; 40 returns; returns spread over 2 m of height; at most two other
detected trees within max(4 m, crown width); more than 4 m from a footprint; 5 m tall. Five or six
points is **high**, three or four **medium**, fewer **low**. It is a hand-made score, not a measured
probability. The panel filters proposals by level; high and medium are shown by default.

### Checked against

- `scripts/lib/tree-detect.test.mjs`: a lone crown is proposed where it stands at its own height; a
  flat roof is not a tree whether or not OSM has its outline; a crown at a mapped tree reads as
  `osm` and one in a mapped wood as `woodland`; a rerun yields the same keys; leaf kinds and woods
  are read from an OSM response.
- `scripts/lib/tree-detector.test.mjs`: a worker's reply settles the search it answers; after a
  worker error or a garbled message its searches and later ones run on the main thread and no
  worker is started again; a stopped detector answers null; an unreadable tile is null, an empty
  one is uncovered, and one the detector throws on is searched with no trees.
- By hand on four Hammarby Sjöstad tiles against the offline Python pipeline the rules came from
  (`tree-detection/scripts/`): 81–86% of trees agree within 2 m. The offline run had the full
  2.6 points/m² and rules for tram wires, lamps and piers that need OSM data this mode does not load.

## Accepting a proposal

Clicking a proposal accepts it: it turns purple and is stored in the browser
(`localStorage`, `building-explorer:accepted-trees`) with its position, height, crown width and
confidence, and the kind of tree where the user gave one. The height and crown width start as
the laser's and become the user's once changed in the tree's properties; a stored `0` means that
tag is left out of the upload. Clicking an accepted tree selects it and opens its
properties (below). **Clear** in the panel returns
all of them. Accepted trees are drawn from that store, so they stay on the map across reloads.

The **brush** in the panel accepts many at once. While it is on, a circle follows the pointer
and dragging accepts every shown proposal it passes over; proposals hidden by the confidence
filter are not touched. Holding Alt while dragging returns accepted trees instead.

The brush has four modes, chosen from the arrow beside its button, which shows the current one's
name and mark; choosing a mode also turns the brush on.

| Mode    | Proposals under the brush  | Accepted trees under the brush |
| ------- | -------------------------- | ------------------------------ |
| Approve | Accepted, kind left unsaid | Untouched                      |
| Leaf    | Accepted as broadleaved    | Made broadleaved               |
| Cone    | Accepted as needleleaved   | Made needleleaved              |
| Palm    | Accepted as a palm         | Made a palm                    |

An accepted tree is drawn with its kind's mark: up for a conifer, a diamond for a palm, down for
broadleaved and for a tree whose kind was left unsaid. A click, with the brush off, always accepts
without a kind. Trees already in OSM are never retyped by the brush. A **Size**
slider sets the radius, 10–120 screen pixels, so the ground it covers follows the zoom. Dragging
does not pan the map while the brush is on; the wheel still zooms. A stroke reports how many trees
it accepted, retyped and returned.

## A tree's properties

Clicking an accepted tree selects it: a ring marks it on the map and its properties open at the
foot of the panel. Clicking empty map, or the panel's close button, deselects it (clicking a proposal accepts that
proposal and leaves the selection as it is); a tree
that is returned, cleared or uploaded is deselected with it. Accepted trees and trees in OSM can be
selected; proposals have nothing to change yet. A tree in OSM can be selected while its node is in
the loaded data; one only remembered from an upload cannot, until the data has it. With the brush
on, clicks belong to the brush.

- `leaf_type`: not set, broadleaved, needleleaved or palm; the mark on the map follows.
- A length is applied as it is typed once it reads as a positive number within its limit: 60 m for
  `height`, 40 m for `diameter_crown`. The limits are there to catch a slip such as 215 for 21.5,
  and a length stored before they existed is brought down to them when the trees are read.
  Anything else typed stays in the field, marked red, without changing the tree, and the grip
  stops at the limit. Under 0.05 m rounds to nothing and the tag is left out.
- `height` and `diameter_crown`: each has the building panel's sideways drag grip, half a metre a
  step and snapped to half metres, and a field to type in. Emptying the field leaves that tag out
  of the upload.
- The tags the tree will be uploaded with are listed under the rows.
- **Return to proposals** takes the tree back.

The crown of every shown proposal and every accepted tree is drawn to scale as a circle under its mark, so a change to
`diameter_crown` shows on the map as it is dragged. Changes are stored with the accepted tree.

### Trees already in OSM

Selecting a tree in OSM shows what its tags say: `leaf_type` when it is one of the three kinds,
`height` and `diameter_crown` in metres. Changing one makes a pending change
([ADR 0025](../../adr/0025-trees-in-osm-can-be-changed.md)):

- The tree is drawn green with a purple edge, the panel counts it under **In OSM, changed**, and
  its properties list what will change (`height: 12 → 14`, `leaf_type: palm → removed`).
- **Discard changes** drops it, and **Clear** on the **In OSM, changed** row drops all of them.
  A change whose tree is no longer loaded or no longer exists cannot be selected; **Clear** and
  the Changes sidebar's bin and row crosses are the ways to drop it.
- A change whose tree, when read again, already says all of it is forgotten.
- A field put back to what the tree says leaves the change, compared in metres for the two
  lengths (`12` over `12 m` is no change), and a change with no field left is dropped. Going back
  to "not set" on a tree whose `leaf_type` is not one of the three kinds leaves that tag alone.
- A change is kept as the value the user chose, not as a difference: if somebody else changes
  the same tag before the upload, the upload replaces their value. The properties and the review
  show each change with what it replaces (`height: 12 → 14`) so that can be seen.
- Pending changes are stored in the browser (`building-explorer:tree-edits`), per field, and laid
  over whatever the node's tags are when it is next read.
- Nothing else about the tree can be changed: not its position or other tags, and it cannot be
  deleted. The brush leaves trees in OSM alone.
- A tree in OSM with a crown width, tagged or pending, has its crown drawn in green.

## Submitting

Tree changes are counted and listed where building changes are. The **N changes** button, top
left, counts each accepted tree and each changed tag of a tree in OSM, in both modes, and opens
the Changes sidebar:

- **New trees** is one group: how many accepted trees of each kind. Its bin returns them all to
  the proposals, after a confirmation.
- Each tree in OSM with a pending change is a group like a building's, named by its node, with a
  row per changed tag (`height`: 12 → 14). The row's cross drops that tag from the change and the
  group's bin drops the change. The name goes to the tree: the map switches to Trees, moves
  there and opens its properties. A tree whose node is not loaded has rows without the old value
  and its name goes nowhere.
- **Revert all** also returns every accepted tree and drops every tree change. None of this is
  part of undo, and the confirmations say so.
- **Review & submit N trees**, in the sidebar's footer, is there when a tree is accepted or a
  tree in OSM has a pending change. With building changes pending too there are two buttons,
  one for each changeset.

The tree button opens a review of both kinds of tree change: how many of each
kind, the OSM account, and the changeset's comment and source (prefilled, both editable, held to the
lengths in the [submission spec](osm-submission.md#review-before-upload); a wrong length is explained
under its field and blocks the upload). Uploading
sends one changeset through the same `/api/osm/changeset` route and sign-in as buildings
([submission spec](osm-submission.md)), on the real OSM after a second, confirming press.

- Each tree is a new node tagged `natural=tree`, plus `leaf_type=broadleaved`, `needleleaved` or
  `palm` where a kind was given, `height` and `diameter_crown` in metres to one decimal. The two
  lengths are the laser's unless changed in the tree's properties; one set to nothing is left out.
- A changed tree is sent as its node, whole: every tag it has, with the changed ones replaced or
  removed, at the version it was read. The review lists each change. The API refuses one whose
  node has changed since it was last read, and then nothing is written; the changed trees are
  read again past the caches, and the review asks to be closed and submitted again. A node whose
  version or `natural=tree` tag did not arrive is not sent at all.
- A change is uploaded only while its node is loaded; the others are counted in the review and
  stay pending. After the upload the tags sent and the new version are remembered in the browser
  (`building-explorer:saved-tree-edits`), with the node's position, until the loaded data has that
  version.
- The source is prefilled with the laser scan only when the changeset has new trees; for changes
  alone it starts empty.
- Only accepted trees standing in OSM data loaded right now are offered. The others are left out
  and counted in the review, because nothing says whether they were mapped since; go to them and
  submit from there.
- An accepted tree with a mapped tree within 2.5 m, in that loaded data, stops being accepted:
  somebody mapped it first. The review says how many.
- A changeset holds at most 10,000 trees; the rest stay accepted for the next one.
- Afterwards the uploaded trees stop being accepted and are drawn green. They are remembered in
  the browser (`building-explorer:uploaded-trees`) with their node ids, counted as mapped, and
  keep proposals from reappearing on top of them until the OSM data read back contains them, at
  which point they are forgotten. Each tile one stands in is refetched past every cache.
- An upload OSM refused changes nothing: the trees stay accepted and the reason is shown.
- An upload that was sent and got no usable answer may or may not have landed. The review then
  refuses to send again and asks the user to check their changesets first, because a second
  upload would add every tree twice.

Accepted trees and pending changes are also part of a changeset saved on the server
([saved-changesets.md](saved-changesets.md)).

Tree changes are not part of the edit history or the building changeset: they are listed in the
Changes sidebar, but trees and buildings are uploaded separately.
