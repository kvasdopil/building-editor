# ADR 0029 - Corners an upload drops are deleted

Status: Draft (2026-12-24)

Records why an upload now deletes the nodes its rewritten outlines no longer use, which the editor
used to leave in OSM.

Related documents:

- [OSM submission spec](../spec/domain/osm-submission.md#unused-nodes): Which nodes are deleted.
- [ADR 0018 - Slicing a multipolygon through its courtyards](0018-slicing-a-multipolygon-through-its-courtyards.md):
  The first deletions an upload could carry, and `if-unused`.

## Context

The editor sees buildings and parts only. It cannot tell whether a fence or a path also uses a
corner, so it never deleted one. A check of one account's 2026 uploads on 2026-12-24 found 106
untagged nodes that no way or relation used, all of them dropped from an outline by an upload.

## Decision

- An untagged node is deleted when every loaded way that held it is rewritten without it or deleted
  in the same upload.
- It is sent in `<delete if-unused="true">` with the version read, after the ways.
- Tagged nodes stay, and so do nodes whose version is not in the loaded data.

## Why

- `if-unused` leaves the question the editor cannot answer to OSM, which knows every user of the
  node. A node still in use is kept and the rest of the upload goes through.
- An untagged node in no way says nothing. A tagged one is an entrance or a camera, and still says
  something after its wall has moved.
- Asking OSM for each node's ways before the upload would cost a request per node, and the answer
  could be out of date by the time the upload lands.

## Consequences

- An upload carries more elements, which count towards the API's limit for one changeset.
- A node somebody else changed since the data was loaded now fails the upload as a version
  conflict, as a moved node or an edited way already does.
- A tagged node left off its wall is not reported.
- Loose nodes already in OSM stay there.
