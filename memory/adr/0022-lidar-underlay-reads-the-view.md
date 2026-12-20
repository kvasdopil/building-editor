# ADR 0022 - The LiDAR underlay reads the scan for the view

Status: Draft (2026-12-20)

Records that laser tiles are no longer read only around a selected building.

Related documents:

- [ADR 0004 - Laser point cloud as raw evidence](0004-laser-point-cloud-as-raw-evidence.md): The
  cloud drawn around the selected building. Still true with a selection.
- [ADR 0005 - National laser data read on demand](0005-national-laser-data-read-on-demand.md): The
  upstream reads this adds to.
- [Building Explorer spec](../spec/domain/building-explorer.md): The underlay's behaviour.

## Context

The LiDAR underlay showed one building's cloud and was disabled without a selection. Trees mode
has no selection, and comparing proposed trees with the points they were found in needs the scan
for whatever is on screen.

## Decision

- With LiDAR on, in either mode, the map reads the laser tiles covering
  the view through the same `fetchLidarBounds` the 3D view uses, again each time a movement
  settles, and aborts the read it replaces.
- A view touching more than 9 z16 tiles is not read; the toolbar asks to zoom in. The view is
  sized arithmetically (`tileCountForBounds`), never by listing its tiles.
- Only the colourings that need no building are offered there: Height, and since then Ground
  (Color was offered too, until that colouring was removed from the map). Diff and Surface stay
  tied to a selected building.
- A selection does not change that for Height and Ground (at first it did: a selected building
  showed only its own cloud, which made the same colouring look different with and without one).
  The building's cloud is drawn for Diff and Surface, and stands in for the view's where the view
  has none.

## Why

- Nine tiles is about a square kilometre: enough for a street scene, and bounded where a dense
  city tile holds over a million points and the decoded-tile cache holds four million.
- The tiles are the ones the 3D view and the tree search already read and cache, so the common
  case adds no upstream request.

## Consequences

- Panning with LiDAR on can read up to nine tiles per settle from each survey route, where a
  selection read the tiles of one building. Each is cached after its first read.
- A selected building looked at in Height or Ground holds two clouds: its own, read by the 3D
  view, and the view's. Only one is on the GPU at a time.
- A hash of `#lidar`, or the older `#height`, with no element now opens the point cloud.
