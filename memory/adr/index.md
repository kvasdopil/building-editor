# ADR - Index

Status: Draft (2026-03-26)

This section stores durable architectural and policy decisions. Create a numbered ADR when a tradeoff should not have to be rediscovered later.

Related documents:

- [Artifact types](../mbb/artifacts.md): Explains what belongs in an ADR versus a spec or plan. Read this before creating a new decision record.
- [Authoring workflows](../mbb/workflows.md): Step-by-step guidance for recording a new architectural decision. Read this when adding the next ADR.
- [Examples](../mbb/examples.md): Short ADR example and template. Read this if you want a concrete starting point.

## Records

- [0001 - Live OSM data for editing, Overture for overview](0001-live-osm-data-for-editing.md): Why editable geometry comes from the live OSM API while Overture stays a zoomed-out overview, with the staleness and node-identity evidence. Read this before changing a data source.
- [0002 - All upstream OSM traffic goes through a cached, rate-limited proxy](0002-cached-rate-limited-osm-proxy.md): The mandatory caching and throttling policy that keeps the project from being banned. Read this before adding any upstream request.
- [0003 - LOD1 is advice, never an import](0003-lod1-as-advice-not-import.md): Superseded by 0021. Why Stockholm's laser-measured heights are offered as per-building suggestions a mapper accepts individually. Read this before adding another reference dataset.
- [0004 - The laser point cloud is raw evidence, shown not summarized](0004-laser-point-cloud-as-raw-evidence.md): Why the 2023 laser survey is imported as points and drawn as dots in 3D rather than reduced to heights. Read this before deriving numbers from the cloud.
- [0005 - National laser data is read on demand, never imported](0005-national-laser-data-read-on-demand.md): Why Lantmäteriet's country-wide point cloud is range-read from COPC behind a server cache instead of imported. Read this before adding another upstream data source.
- [0006 - Mapterhorn defines the 3D ground datum](0006-mapterhorn-defines-3d-ground.md): Why z13 terrain supplies every building and scene elevation in the 3D view while LiDAR stays a vertically aligned overlay. Read this before changing 3D ground or point-cloud alignment.
- [0007 - The laser measures roof tags, and shows how far off it is](0007-laser-roof-advice.md): Why the point cloud now advises `height`, `roof:height` and `roof:shape` per element, and which of those the fit error is allowed to choose. Read this before changing how a tag is derived from the cloud.
- [0008 - ICGC LiDAR is imported through the dense-survey path](0008-icgc-lidar-is-imported.md): Why Catalonia's ordinary LAZ sheets are imported into the existing `/api/lidar` format instead of range-read on demand. Read this before changing ICGC coverage or source identification.
- [0009 - IGN LiDAR HD is read on demand](0009-ign-lidar-hd-read-on-demand.md): Why France's public
  kilometre COPC sheets are resolved through WFS and range-read into cached z16 tiles. Read this
  before changing French LiDAR coverage, projection, or upstream access.
- [0010 - Concave gabled and gambrel roofs build on the straight skeleton](0010-concave-gabled-roofs-on-the-skeleton.md):
  Why an inward-turning gabled or gambrel outline is built on the interior straight skeleton with its
  capped walls suppressed, while every convex outline keeps the bounding-rectangle sweep. Read this
  before changing how a roof shape becomes geometry.
- [0011 - Lint rules against the shortcuts an agent takes](0011-lint-rules-against-shortcuts.md):
  Makes `any`, narrowing casts, unexplained lint directives, import cycles and TODO comments lint
  errors, and lists the existing files exempt until they are fixed. Read this before silencing a
  lint rule or editing `.oxlintrc.json`.
- [0012 - TypeScript 7, with the strict module options](0012-typescript-7.md): Uses the native
  TypeScript 7 compiler, erasable-only syntax and exact version pins, with Node 26 stripping types
  for scripts and tests. Read this before changing `tsconfig.json`, `scripts/lib/ts-hooks.mjs`,
  tooling versions, `engines`, `.nvmrc` or the Vercel project's Node version.
- [0013 - A review subagent checks the memory bank](0013-a-review-subagent-checks-the-memory-bank.md):
  Runs the `pr-review` subagent before a pull request is opened or updated. Read this before opening
  a pull request.
- [0014 - Assembled laser tiles are cached in a private Vercel Blob store](0014-point-tiles-cached-in-vercel-blob.md):
  Memory, then a shared Blob store (disk in development), then the producer for `/api/skog` and
  `/api/ign`; 30-day freshness, failures cached nowhere, CDN kept longer than browsers. Read this
  before changing point-tile caching, its headers, or adding another on-demand survey.
- [0015 - Reconstruction tools use the editor's local draft](0015-local-reconstruction.md):
  Keeps browser tools on the editor's undo path and uses rendered roofs for dry runs.
  Read before changing agent instructions, revision checks, batch references or model scoring.
- [0016 - Skeleton roofs are assembled into one sealed sheet](0016-skeleton-roofs-are-one-sealed-sheet.md):
  Why hipped, mansard and concave gabled and gambrel faces are welded and re-triangulated together at
  a footprint-relative tolerance, so the roof closes into a solid for Mapgen's 3D print. Read this
  before changing how skeleton faces become triangles.
- [0017 - Touching courtyards step apart before the skeleton](0017-touching-courtyards-step-apart-for-the-skeleton.md):
  Why a courtyard corner touching the outline or another courtyard steps a few centimetres at most into its
  courtyard first: the skeleton engine froze for seconds on such footprints. Read this before changing
  what rings the skeleton is given.
- [0018 - Slicing a multipolygon through its courtyards rewrites its members](0018-slicing-a-multipolygon-through-its-courtyards.md):
  Why such a Slice is uploaded by rewriting the member list, deleting unused courtyard ways and a
  relation left with one ring, instead of staying blocked. Read before changing relation uploads or
  adding deletions.
- [0019 - A ring may drop a corner another footprint keeps](0019-a-ring-may-drop-a-corner-another-footprint-keeps.md):
  Why the review can remove a spike's tip and a member way may drop a node another footprint of the
  building still uses. Read before changing the retained-node rule or the ring repairs.
- [0020 - Trees are found in the browser, tile by tile](0020-trees-are-found-in-the-browser.md):
  Why tree detection runs client-side on the Skog tiles and mapped trees ride in the building tile.
  Read before moving detection to the server or adding a tree route.
- [0021 - LOD1 is removed](0021-lod1-is-removed.md): Why Stockholm's LOD1 model, its import, route,
  outline, snapping and advice were deleted, and what the laser advice no longer has beside it. Read
  before bringing back a municipal building model.
- [0022 - The LiDAR underlay reads the scan for the view](0022-lidar-underlay-reads-the-view.md):
  Why laser tiles are read for the whole view, with or without a selection, for Height and Ground,
  while Diff and Surface keep the building's cloud; and the 9-tile limit. Read before changing the
  limit or what the underlay loads.
- [0023 - The Ground colouring reads the finest terrain, unaligned](0023-ground-colouring-reads-finest-terrain.md):
  Why the map's height-above-ground colouring reads Mapterhorn finer than the 3D view's z13 and
  skips the per-survey alignment. Read before changing terrain zooms or comparing Ground with 3D.
- [0024 - Trees are uploaded on their own](0024-trees-are-uploaded-on-their-own.md):
  Why accepted trees go to OSM in a changeset of their own, what each is tagged with, and how an
  uploaded tree is kept from being proposed again. Amended by 0025 and 0026. Read before changing tree tags
  or the upload.
- [0025 - Trees already in OSM can be changed](0025-trees-in-osm-can-be-changed.md):
  Why a mapped tree's kind, height and crown width can be changed, why the change is kept per field
  and sent with the node's version, and why the brush leaves mapped trees alone. Read before
  widening what can be edited on a tree or touching the tile schema.
- [0026 - Tree changes are listed with building changes](0026-tree-changes-are-listed-with-building-changes.md):
  Why tree changes are counted and listed in the Changes sidebar, why accepted trees are one
  group, and why the two changesets stay apart. Read before changing the sidebar or where a
  review is opened from.
- [0027 - Changesets are saved in the Blob store, per OSM account](0027-changesets-are-saved-in-the-blob-store.md):
  Why pending changes saved without submitting are documents in the private Blob store, owned by the
  OSM account and replaced only at the revision read. Read before changing how or where they are
  stored, or adding a database.
- [0028 - The gateway bends a drawn wall to a corner it narrowly misses](0028-the-gateway-bends-a-drawn-wall-to-a-near-corner.md):
  Why the gateway may add a corner up to 15 cm off a wall the caller drew, why outlines and mapped
  parts never move for it, and which near misses stay. Read before changing how drawn corners join.
- [0029 - Corners an upload drops are deleted](0029-corners-an-upload-drops-are-deleted.md):
  Why an upload deletes untagged nodes its outlines stopped using, why the delete is `if-unused`, and
  why tagged nodes stay. Read before changing what an upload deletes.
