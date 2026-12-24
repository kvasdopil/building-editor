# ADR 0015 - Reconstruction tools use the editor's local draft

Status: Active (2026-12-13)

## Decision

Expose the same reconstruction operations through WebMCP and `window.mcp`.
The [agent guide](../../public/RECONSTRUCTION.md) is served as a public Markdown
file so both interfaces can return the same instructions before a building is selected.
Keep submission under human control in the editor. Saving the draft as a
[changeset](0027-changesets-are-saved-in-the-blob-store.md) is not submission, so the tools may do
that, but they refuse to drop unsaved work unless told to.

Use the loaded building IDs, effective local state and editor geometry planners.
Require revisions for multi-building transactions and for the metric geometry
and rounding tools. Single-building batches limited to the original create, tag,
replace and remove operations still accept an omitted revision for compatibility.
Resolve named references within each building batch and publish the result as one
undoable change. Keep the parent metric frame fixed during that batch.

Evaluate draft candidates against the rendered roof surfaces using the preview's
parent ground and per-survey alignment ([ADR 0006](0006-mapterhorn-defines-3d-ground.md)).
Use the same cloud extent as the preview for each parent, even in an area score.
A change to the survey bounds or parent ground can change which returns are paired. Suppress the percentage
improvement against the previous outline even when sample counts agree. For a shared survey, compare the indices of paired returns because a gap can move without changing the count. Keep this evaluation separate from committing the edit.

Use one typed draft reader for the low-level tools and block passes on both
interfaces. A block can span several asynchronous reads, so check the loaded IDs
and revisions again before returning. Stage the batches together to match
features and evaluate coverage. Compare each proposal with autosuggest in
isolation so named references and scores stay local to its building. Check
the exact visible sample indices before declaring a per-part win. A higher
tower can hide a poorly fitted roof and improve its score through occlusion.

Keep detection separate from fitting. An isolated peak can be a chimney, a
flat-topped tower can lack a peak and identical ends of a façade can have
different roofs. Report measured evidence separately from suggested counterparts.
Have the reviewer recount street and yard features even when the scores look good.
Return replayable proposals through the normal planner so the editor checks
geometry and shared nodes before a user chooses to apply anything. Build a
rounded façade and its oval tower from the same arc to avoid slivers.

Use fixed orthographic views and a common ground datum and scale for model and
survey. A plan alone hides height and support errors. A local software raster
and PNG encoder allow the same comparisons in the browser and offline tests
without moving the editor camera or depending on a WebGL context. Use the
existing `fflate` version as a runtime dependency to compress the PNG rows.

Treat a repair as a new transaction against the current draft. Keep historical undo entries
atomic. Use one survey frame for block images, line profiles and grids, and each building's
ground datum for model comparisons. Accept optional reference triangles as caller data.
Keep roof search bounded and return candidate operations for review. `fit_tags` also returns the
side panel's roof advice ([ADR 0007](0007-laser-roof-advice.md)) scored as `recommended`; agents
start heights from it, because a joint height and rise search sinks the ridge to cut the typical
miss.

## Why

A mapper and agent can work on the same building between calls. Reading only
upstream geometry would lose pending work, and relying on selection could edit
the wrong building. Draft IDs are allocated during drawing, so references allow
a slice and its tag changes to succeed or fail together. Sharing the mesh sampler
with roof advice makes the fit reflect the geometry the mapper can inspect.

A partition can need correction after several unrelated edits. Rewinding history would lose
that work. A merge can retain the outer boundary and its node identities while removing the
bad cut. A reset cannot independently move a node back if another building still uses its new
position. Survey images and numbers need the same projection to locate features unambiguously,
while a single ground level across a slope would bias building heights. The two heatmaps share
a signed colour scale so a model error has the same meaning at either zoom.

A whole-roof median can hide a narrow balcony, a missing corner or a low wing.
Compare visible surfaces individually and check both sides of walls. Fit proposed
parts in the same transaction planner so a measured setback can be reviewed
before any edit. Use the same block size for scoring and applying. During changeset
planning a coincident point alone cannot establish that two neighbouring buildings
share a wall. Require overlapping segments and a unique member before joining
nodes across groups.

## Trade-offs

Tools can only edit loaded buildings. A stale revision requires another read.
Scoring on the original footprint allows a consistent comparison, but cannot
verify an extension beyond it. See [local reconstruction tools](../spec/domain/building-explorer.md#local-reconstruction-tools)
for the editing rules and [the bridge reference](../../README.md#webmcp) for examples.
