# ADR 0019 - A ring may drop a corner another footprint keeps

Status: Draft (2026-12-19)

Records why the submission review may remove the tip of a spike, and why a closed member way may
let go of a node that another footprint of the same building still uses.

Related documents:

- [OSM submission spec](../spec/domain/osm-submission.md): The retained-node rule and the
  self-intersection **Fix**. Read it before changing either.
- [Slicing a multipolygon through its courtyards](0018-slicing-a-multipolygon-through-its-courtyards.md):
  The split that made this building's courtyards editable.

## Context

A multipolygon is uploaded by writing its edited rings through its member ways. Removing an
existing node from a ring was refused unless Add part or Slice kept that node on a part drawn in the
same edit, because otherwise the editor could not tell a deliberate removal from a lost node.

On Gamla riksdagshuset (relation/139295) a courtyard corner is shared with a domed tower part.
After the tower's corner was dragged and a new corner was dragged onto the courtyard's wall, the
courtyard ran out to the tower's corner and back through the new one. The review reported the
crossing but offered no **Fix**, and removing the corner by hand was refused, so the building could
not be uploaded at all.

## Decision

- The review's **Fix** also covers a spike `A → B → C → D` whose return C-D passes through B: it
  removes the tip C, the mirror of the existing backtrack case.
- A closed member may let an old node leave its ring after any edit, not only Add part or Slice,
  when the node stays on another way: a part drawn in the same building, or, by node id, a loaded
  way of another footprint in the building that is not one of the relation's own members and, if
  that footprint is edited, still has a corner there. At least three original anchors must still survive in
  order, and Add part still applies this only to outer rings.
- `scripts/lib/courtyard-slice.test.mjs` removes such a spike from relation/139295's courtyard
  and keeps blocked a corner that only a shared member way holds; `scripts/lib/add-part.test.mjs`
  keeps a removal blocked once no footprint holds the node.

## Why

- The node is not lost: it stays on a way that keeps it in OSM, so dropping it from one ring only
  changes which ways share it, the same thing Slice already did with drawn parts.
- The evidence is a node id on a way the upload does not rewrite through this relation. A
  position match would accept a duplicate node at the same spot, and a part relation that shares
  the courtyard way would vouch for the very way being edited; either would leave the node on no
  way.
- Limiting the evidence to the same building keeps an unrelated loaded neighbour from making an
  accidental removal look deliberate.

## Trade-offs

- A node that only an unrelated building's way still uses can still not be removed from a
  courtyard; the mapper must do that in JOSM.
- A removal is accepted without asking whether the mapper meant to detach the two footprints; the
  review's element list shows the modified member way.
