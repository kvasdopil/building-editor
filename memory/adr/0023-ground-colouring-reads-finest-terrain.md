# ADR 0023 - The Ground colouring reads the finest terrain, unaligned

Status: Draft (2026-12-20)

Records how the LiDAR underlay's Ground colouring measures points against Mapterhorn, and where
that departs from the 3D view.

Related documents:

- [ADR 0006 - Mapterhorn defines the 3D ground datum](0006-mapterhorn-defines-3d-ground.md): The
  fixed z13 grid and per-survey alignment the 3D view keeps. Read it before comparing the two.
- [ADR 0022 - The LiDAR underlay reads the scan for the view](0022-lidar-underlay-reads-the-view.md):
  Which cloud the colouring is drawn over.
- [Building Explorer spec](../spec/domain/building-explorer.md): The colouring's behaviour.

## Context

Height colours the scan by height above sea level, so on sloping land the ramp is spent on the
slope and a tree at the top of a hill reads like a tower at the bottom. The 3D view already reads
Mapterhorn, but at z13, about 5 m a sample in Stockholm: coarser than the kerbs, walls and banks a
top-down scan shows.

## Decision

- Ground colours each point by its survey height minus the Mapterhorn elevation under it, with the
  Height colouring's ramp and band.
- The terrain is read at the finest zoom Mapterhorn publishes for the place, from z17 down to z13,
  and coarser when the cloud would need more than 16 tiles of a zoom. The 3D view stays on z13.
- The finest zoom is found by asking: a tile that does not exist (404) sends the search one zoom
  coarser. A read that fails for any other reason ends the attempt with no terrain, and the next
  look asks again. Nothing about a place's resolution is remembered beyond the cached answers.
- The proxy route serves z13 to z17 and caches the 404 for a day.
- Survey heights are used as published, without the median ground-residual correction the 3D view
  applies to each survey.

## Why

- The colouring exists to show small height differences near the ground, which z13 smooths away.
  In Stockholm z16 is about 0.6 m a sample.
- Sixteen tiles bounds the read for a nine-tile laser view; each is a 512 px image decoded in the
  browser.
- Mapterhorn's fine coverage has no published outline to consult, and it does not follow any tile
  grid a remembered zoom could be keyed on, so the 404 is the only honest signal. Treating every
  failure as absence would let one dropped request pin a session to coarse terrain.
- The alignment needs ground returns paired with terrain per survey and was built around one
  building's cloud. Over Laserdata Skog in Stockholm ground returns already sit within centimetres
  of Mapterhorn (10th percentile -0.02 m over a Hammarby block), so the picture gains nothing there.

## Consequences

- Ground, and the 3D view or Diff, can give the same point slightly different heights: different
  terrain resolution, and an unaligned survey. Ground is a picture to read, never a source of tags.
- A survey whose datum sits off Mapterhorn's shows that offset on every point in Ground.
- A wide view is read at z15 or coarser, so the same place can be measured against finer terrain
  after zooming in.
- Each new place costs up to 16 answered-404 requests at z17 before the zoom that exists is read.
