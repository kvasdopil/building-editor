# ADR 0028 - The gateway bends a drawn wall to a corner it narrowly misses

Status: Draft (2026-12-24)

Records why the reconstruction gateway may change an outline the caller gave it, and how far.

Related documents:

- [ADR 0015 - Local reconstruction](0015-local-reconstruction.md): The gateway and the shared
  planner this step runs in.
- [OSM submission spec](../spec/domain/osm-submission.md#node-insertion-into-shared-walls): The
  behaviour.

## Context

An agent reads outlines off a height map, so its walls miss real corners by centimetres. Corners
within 3 cm of a wall were joined to it. Beyond that nothing joined them, and a thin gap or
overlap between two outlines was uploaded to OSM. The fit score does not show it, and neither does the
3D view.

## Decision

- After a batch is staged, a drawn part's wall runs through a corner of the same building that it
  misses by up to 15 cm, when the two outlines follow each other there.
- Only drawn walls bend. The building outline and mapped parts never move.
- A wall that already runs along another outline at that place does not bend. An outline that only
  crosses it does not hold it back.
- Parts raised by `min_height` or `building:min_level` are left out on both sides.

## Why

- 15 cm is above the misses seen in uploads (9 to 14 cm) and below any setback worth mapping.
- Bending the drawn wall costs nothing in OSM. Moving a mapped corner would change survey data to
  suit a guess.
- Joining on upload instead would hide the change from the map, the 3D view and the next edit.
- A raised part overhangs on purpose, so a wall near it is no mistake.

## Consequences

- An outline can come back with a corner the caller did not send, up to 15 cm off its line.
- A setback of 15 cm or less between two parts standing on the ground cannot be drawn through the
  gateway.
- A drawn corner beside a straight OSM wall is still not joined, nor are two corners close to
  each other. Both need a corner to move, not a wall to bend.
