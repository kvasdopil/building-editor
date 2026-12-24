# Domain Specs - Index

Status: Draft (2026-03-26)

This section holds business-domain rules, workflows, and invariants that cut across implementation details. Use it when a topic is more about product behavior than repository structure.

Related documents:

- [Specifications index](../index.md): Parent catalog for all normative docs. Read this to navigate between project, domain, and testing specs.
- [Repository structure](../../structure.md): High-level repo layout and section boundaries. Read this when deciding whether a new concept belongs in domain specs or elsewhere.

- [building-explorer.md](building-explorer.md) — Map + 3D building viewer: interaction spec, height rules, and the Overture-over-Overpass data decision. Read before changing selection or extrusion logic.
- [osm-submission.md](osm-submission.md) — How pending changes become an OSM changeset (node identity, versions, multipolygon conversion) and every pre-upload check with its source rule. Read before changing changeset assembly or validation.
- [trees.md](trees.md) — Trees mode: the Buildings / Trees switch, the marks, how unmapped trees are found in the laser scan, confidence, accepting a proposal, the brush and its kinds, changing a tree's kind, height and crown width (accepted or already in OSM), and uploading accepted and changed trees. Read before changing tree detection, the tree layer, tree tags or the tree upload.
- [saved-changesets.md](saved-changesets.md) — Pending changes, buildings and trees, saved on the server under a name without submitting them: saving, opening, closing, what an upload does to one, and the API. Read before changing the Changes sidebar's saved section or what is stored.
