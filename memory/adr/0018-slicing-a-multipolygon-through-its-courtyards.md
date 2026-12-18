# ADR 0018 - Slicing a multipolygon through its courtyards rewrites its members

Status: Draft (2026-12-18)

Records why a Slice that cuts a multipolygon relation through its courtyards is uploaded by
rewriting the relation's member list, and by deleting the relation once one ring is left, rather
than staying blocked.

Related documents:

- [OSM submission spec](../spec/domain/osm-submission.md): The normative element-shape rules,
  including when member paths are kept and when they are rewritten. Read it before changing either.
- [Touching courtyards step apart before the skeleton](0017-touching-courtyards-step-apart-for-the-skeleton.md):
  The roof fix for the same building, which made the freeze go away but left its wings unsplittable.

## Decision

- Submission still writes relation geometry through the existing member paths first. Only when
  that fails, and the edit is a Slice, does it try a rewrite.
- A rewrite needs every member to be an untagged closed way that no other loaded relation lists,
  and every node any member held to
  survive on one of the relation's new rings or on a part cut off in the same building group.
  Anything else keeps the `relation-geometry-unsupported` error.
- Each new ring keeps the member way of its own role that shares the most nodes with it, greedily,
  so the way that already held most of a ring keeps its history. A member whose ring is unchanged
  is not resent. Leftover rings get new ways; leftover members are deleted.
- A relation left with a single outer ring is no longer a multipolygon. That ring's way takes the
  relation's tags without `type`, and the relation is deleted.
- The plan gains `deletions`. The `osmChange` writes them after every create and modify: the
  relation in a plain `<delete>`, member ways in `<delete if-unused="true">`.
- `scripts/lib/courtyard-slice.test.mjs` slices relation/21288969 in two cuts and checks both
  uploads, the stray corners, and that a tagged member keeps the edit blocked.

## Why

- Splitting a building with courtyards into wings needs cuts that end on a courtyard. Such a cut
  turns an inner way into part of an outer ring or of a new part, so no member path survives it, and
  the editor refused every such cut. Gamla riksdagshuset's mansard part could not be split at all.
- Untagged closed members carry nothing but their nodes, and the node check guarantees no node is
  lost, so handing a way to another ring or deleting it loses no data.
- Keeping a one-ring relation would upload a multipolygon with no inner members, which validators
  flag and the multipolygon wiki says to replace with a plain way.
- `if-unused` makes a member way that some relation outside the loaded data still lists survive
  instead of failing the whole upload. The relation itself is deleted outright: if something still
  lists it, the upload must fail rather than leave its tags on two elements.

## Trade-offs

- The relation's id and history end with it; the kept way carries the geometry's history instead.
  The surviving way is the one sharing the most nodes, which is usually the old outer.
- A courtyard between wings can only be cut free with a path that follows its wall: a single cut
  from a courtyard to the outside adds no region and is refused as not dividing anything.
- Open member chains, tagged members and Add part edits are still blocked.
- The editor cannot see a relation outside the loaded data that lists the one being deleted, such
  as a `type=building` relation. The mapper then only learns of it at upload, when OSM refuses the
  whole changeset.
