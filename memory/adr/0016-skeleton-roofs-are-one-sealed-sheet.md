# ADR 0016 - Skeleton roofs are assembled into one sealed sheet

Status: Draft (2026-12-17)

Records why every straight-skeleton roof is welded and re-triangulated as one sheet, at a tolerance
relative to the footprint, instead of triangulating each skeleton face on its own.

Related documents:

- [Building Explorer domain spec](../spec/domain/building-explorer.md): The normative roof geometry
  rules, including what a sealed sheet guarantees. Read it for the behavior this decision implements.
- [Concave gabled and gambrel roofs build on the straight skeleton](0010-concave-gabled-roofs-on-the-skeleton.md):
  How the gabled and gambrel pieces this sheet assembles are made. Read it before changing which
  walls a gable suppresses.

## Decision

- Hipped, mansard, and concave gabled and gambrel roofs hand their faces (skeleton faces, or the
  clipped and crease-cut pieces of them) to one assembly step in `src/lib/roofs.ts`. It welds
  corners within 3×10⁻⁴ of the footprint's bounding-box diagonal, lowest first, so eaves corners stay
  on the footprint. It then gives each face every corner lying on its edges, triangulates only the
  corners that shape a face and fans the rest back in, flips a sliver's long edge when that
  thickens it, and collapses a needle's short edge, never moving a corner that lies on the
  footprint. A face with area that cannot be triangulated fails the whole sheet, so the roof falls
  back as it did before rather than rendering with a hole.
- Faces still keep vertices of their own, so hips, valleys, ridges and profile breaks stay hard
  creases on screen. Only positions are shared, and they are bitwise equal wherever faces meet.
- The mansard break is cut once per shared edge, from its two corners in a fixed order.
- A facet's time plane is fitted through its widest triple of corners.
- `scripts/lib/roof-sheet.test.mjs` checks the result on the Stockholm buildings that printed flat:
  edge use, winding, footprint coverage, pinches, T-junctions and overlaps, after welding at the
  weld Mapgen uses, both in metres and in Mapgen's 1:6000 millimetres.

## Why

- Mapgen copies `roofs.ts` (its ADR 0006) and closes each roof into a printable solid. A solid that
  fails its edge check prints flat. In a headless run over Strandvägen, 18 of 1,365 shaped roofs
  printed flat, and nine still did with clipping disabled.
- The skeleton engine reports corners in single precision. On near-regular outlines it also places
  several events within millimetres of each other. Faces ear-clipped one at a time therefore carried
  zero-area triangles: three corners on one line, or two a hair apart. Those triangles were the only
  thing joining a corner to the edge of the face beside it. Anything that drops degenerate
  triangles, as Mapgen does, is then left with T-junctions, cracks and pinches.
- The tolerance is relative because the same code runs in metres here and in model millimetres in
  Mapgen. 3×10⁻⁴ stays above Mapgen's 0.0001 mm weld (0.6 mm on the ground at 1:6000) for any
  footprint wider than about 2 m. At 1×10⁻⁴ the two coincided on a 6 m tower, and corners just
  outside one tolerance and just inside the other came back as cracks.
- The fanned-back corners, flips and collapses repair the triangulation without inventing geometry.
  The surface moves at most by the weld, and only where the skeleton crowded its corners.

## Trade-offs

- Roofs that rendered fine before now differ by up to the weld: 2.5 cm at the crowded corners of a
  54 m Strandvägen part, nothing measurable elsewhere. Rectangles and every bounding-rectangle sweep
  are untouched.
- Assembly is quadratic in corners per footprint. That is fine for building outlines, but would not
  be for a skeleton of thousands of vertices.
- A face may be left out where it is thinner than the weld everywhere. Its neighbours then meet
  directly, which is the intent, but such a face never renders.
- The skeleton's edge attribution (which outer wall swept a face) still matches single-precision
  corners against six-decimal keys. In metres it sometimes fails and the outline falls back to the
  bounding-rectangle sweep, while in Mapgen's millimetres it succeeds. Making that match
  scale-independent would change which roofs here take the skeleton path, so it is left to its own
  change.
