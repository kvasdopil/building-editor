# ADR 0021 - LOD1 is removed

Status: Draft (2026-12-19)

Records the removal of Stockholm's LOD1 building model from the editor and what went with it.

Related documents:

- [ADR 0003 - LOD1 is advice, never an import](0003-lod1-as-advice-not-import.md): The decision this
  supersedes. Read it for what LOD1 was used for.
- [ADR 0007 - Laser roof advice](0007-laser-roof-advice.md): The advice that remains. Its rule that
  LOD1 keeps precedence no longer applies.
- [Building Explorer spec](../spec/domain/building-explorer.md): The current behaviour.

## Context

LOD1 was a development-only reference. Production builds hid its toggle and advice and answered 404
on its tile route, because the city's metadata never stated redistribution or OSM-compatible reuse
terms. It covered Stockholm only, described generalized blocks rather than buildings, and could say
nothing about parts or roof shapes. The laser advice of ADR 0007 covers every survey area and every
element, and is what deployed users have always had.

## Decision

LOD1 is deleted rather than kept behind its flag:

- `src/lib/lod1.ts`, the `/api/lod1/tile` route, `scripts/import-lod1.mjs` and the `LOD1_ENABLED`
  flag are gone.
- The map has no LOD1 outline, toggle or snap targets, and the URL hash no longer has `lod1=0`. An
  old link carrying it still opens; the segment is ignored.
- The inspector offers laser advice only. `yarn advice` prints the laser reading beside the OSM tags
  with no LOD1 column.
- The imported tiles under `data/lod1` were deleted, and the folder's `.gitignore` and
  `.vercelignore` entries with them. A checkout that still has the folder should delete it, since
  it would now show as untracked and be uploaded by a CLI deployment.

## Why

- It was unused in practice: no deployed user ever saw it, and development and production behaved
  differently because of it, so a tag row could show different advice in the two.
- Its licence question was never answered, so it could not have been turned on.
- It was the only reason for a second snapping source, a second advice path with precedence rules,
  and a feature flag.

## Consequences

- Nothing suggests `building:levels` any more. LOD1 estimated it from the facade height; the laser
  advice does not.
- On steep ground (Kastellholmen, the old town) LOD1 read `height` better than the laser did. That
  second opinion is gone, in development as well.
- `yarn advice` loses the comparison column that calibration runs were read against.
