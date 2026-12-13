# ADR 0015 - Reconstruction tools use the editor's local draft

Status: Active (2026-12-13)

## Decision

Expose the same reconstruction operations through WebMCP and `window.mcp`.
The [agent guide](../../public/RECONSTRUCTION.md) is served as a public Markdown
file so both interfaces can return the same instructions before a building is selected.
Keep submission under human control in the editor.

Use the loaded building IDs, effective local state and editor geometry planners.
Require revisions for multi-building transactions and for the metric geometry
and rounding tools. Single-building batches limited to the original create, tag,
replace and remove operations still accept an omitted revision for compatibility.
Resolve named references within each building batch and publish the result as one
undoable change. Keep the parent metric frame fixed during that batch.

Evaluate draft candidates against the rendered roof surfaces using the survey
ground datum. Keep this evaluation separate from committing the edit.

## Why

A mapper and agent can work on the same building between calls. Reading only
upstream geometry would lose pending work, and relying on selection could edit
the wrong building. Draft IDs are allocated during drawing, so references allow
a slice and its tag changes to succeed or fail together. Sharing the mesh sampler
with roof advice makes the fit reflect the geometry the mapper can inspect.

## Trade-offs

Tools can only edit loaded buildings. A stale revision requires another read.
Scoring on the original footprint allows a consistent comparison, but cannot
verify an extension beyond it. See [local reconstruction tools](../spec/domain/building-explorer.md#local-reconstruction-tools)
for the editing rules and [the bridge reference](../../README.md#webmcp) for examples.
