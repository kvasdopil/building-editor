# ADR 0026 - Tree changes are listed with building changes

Status: Draft (2026-12-22)

Records why pending tree changes moved into the Changes sidebar and the change counter. Amends
[ADR 0024](0024-trees-are-uploaded-on-their-own.md), which kept them out of the sidebar.

Related documents:

- [ADR 0024 - Trees are uploaded on their own](0024-trees-are-uploaded-on-their-own.md): The
  separate changeset, which stays.
- [ADR 0025 - Trees already in OSM can be changed](0025-trees-in-osm-can-be-changed.md): The
  per-field changes the sidebar lists.
- [Trees spec](../spec/domain/trees.md#submitting): The behaviour.

## Context

Trees mode had its own Submit button and counts in its panel on the right, while buildings had a
counter and a Changes sidebar on the left. The user asked for one way of working: the same
counter, the same list, and Submit in the same place.

## Decision

- The **N changes** counter adds each accepted tree and each changed tag of a tree in OSM to the
  building changes, in both modes.
- The Changes sidebar lists tree changes with the building ones. A changed tree in OSM is a group
  like any entity. Accepted trees are one group with a count per kind, not a row each.
- The tree review is opened from the sidebar's footer. The Submit button in the trees panel is
  gone.
- Trees and buildings still go in a changeset each, through their own reviews, so the footer
  has a button for each when both are pending.
- **Revert all** covers tree changes too.

## Why

- One place to see what is waiting for OSM, whatever mode it was made in.
- Accepted trees come from the brush by the hundred. A row each would bury everything else, and
  one tree's row would say nothing its neighbour's does not.
- The reasons in ADR 0024 for a separate changeset and review still hold: a tree upload has none
  of what the building review checks, and one failing should not hold the other back.

## Consequences

- Tree changes sit in a list that is otherwise undoable but are not in the edit history
  themselves. The confirmations for discarding them say so.
- A tree row has no edit pencil: its values are typed in the tree's properties, where they are
  held to their limits.
- The tree mode publishes the pending list with its state on every change, a pass over the
  accepted trees it already makes for drawing.
- The toolbar that holds the counter is not shown at phone width, so tree changes cannot be
  submitted there. Trees mode is not offered at that width either.
