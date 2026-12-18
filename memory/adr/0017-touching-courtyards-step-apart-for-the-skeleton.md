# ADR 0017 - Touching courtyards step apart before the skeleton

Status: Draft (2026-12-18)

Records why a courtyard corner that touches another ring steps a short way into its
courtyard before the straight skeleton is built, instead of passing the rings to the engine as
mapped.

Related documents:

- [Building Explorer domain spec](../spec/domain/building-explorer.md): The normative roof geometry
  rules for hipped, mansard and concave gabled roofs. Read it for the behavior this decision keeps.
- [Skeleton roofs are assembled into one sealed sheet](0016-skeleton-roofs-are-one-sealed-sheet.md):
  The weld tolerance the gap is measured in. Read it before changing either value.

## Decision

- Before every straight-skeleton build in `src/lib/roofs.ts`, each courtyard (hole) corner within
  the gap of another ring, the outer ring or another courtyard, moves by the gap along its corner's
  bisector, into its own courtyard. The outer ring never moves.
- The gap is two sheet weld tolerances (ADR 0016): 6×10⁻⁴ of the footprint's bounding-box diagonal,
  14 mm across a 20 m building and 46 mm across Kammarrätten. At two tolerances the sheet does not
  weld the moved corner back onto the one it left. It is measured once per footprint, so the concave
  gabled path's second, wall-pushed build steps the courtyards exactly as its first did.
- One helper, `skeletonRings`, prepares the rings for every skeleton build, so no build can skip
  the step.
- `scripts/lib/roof-skeleton.test.mjs` builds hipped and mansard roofs on a courtyard sharing a
  corner with the outline, on two courtyards sharing a corner, and on Kammarrätten
  (relation/21288969): each must come from the skeleton,
  not the pyramid fallback, close into a sealed sheet, and build in under 2 s.

## Why

- A courtyard touching the outer ring at one node is valid OSM. It is common where a corner tower
  is mapped as its own part and the courtyard reaches the tower's corner.
- The CGAL engine cannot take touching rings. With one such courtyard it fails quickly and the roof
  falls back to a pyramid. On Kammarrätten, with three courtyards and two touching, it searched for
  six seconds and reached the 2 GB Wasm memory limit before failing. The editor rebuilds the roof on
  every edit to the building, so each edit froze the page.
- Repairing the data is not open to the editor: the relation's member ways must keep their rings,
  so a slice cannot take a courtyard out of it.

## Trade-offs

- The roof edge pulls back from the courtyard wall by the gap at each touching corner. That is far
  below anything visible on screen, but it is a real difference from the mapped footprint: hipped
  and mansard sheets are sealed against the stepped rings. Mapgen, which copies `roofs.ts` and walls
  the sheet into a printable solid, would see a crack there if it walls from the mapped footprint.
  These roofs were pyramids before, so it is no regression, but Mapgen should be checked when it
  next copies this file.
- An outer corner lying on a courtyard's edge, with no courtyard corner there, is not separated.
  Moving it would move the footprint's own wall; no such building has been seen yet.
- Concave gabled and gambrel roofs on these footprints now get past the skeleton quickly but can
  still fall back to the bounding-rectangle sweep, for the reasons ADR 0016 records.
