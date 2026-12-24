# Saved changesets - domain spec

Status: Draft (2026-12-23)

Pending changes kept on the server under a name, so they can be put away and picked up later, in
this browser or another, without submitting anything to OpenStreetMap. A saved changeset is this
app's own; an OSM changeset exists only once something is uploaded.

Related documents:

- [ADR 0027 - Changesets are saved in the Blob store, per OSM account](../../adr/0027-changesets-are-saved-in-the-blob-store.md):
  Why they are kept there, why sign-in is needed and how two saves at once are kept apart. Read
  before changing the storage or who can see a changeset.
- [Building Explorer spec](building-explorer.md): The pending building changes and their undo
  journal. Read for what a changeset is made from.
- [Trees spec](trees.md#submitting): The pending tree changes. Read for the other half.
- [Submission spec](osm-submission.md): The upload to OSM, and the sign-in this reuses.
- [Production deployment](../operations/production-deployment.md): The store a deployment needs.

## What one holds

Everything pending at the moment of saving, buildings and trees together: tag overrides, footprint
overrides, drawn parts, accepted trees with their kind, height and crown width, and changes to
trees in OSM. It also holds which footprints were changed together, so one of them still cannot be
reverted alone after opening. The undo history is not saved.

The list shows each changeset's name, how many building and tree changes it has, and when it was
saved. It also stores where the changes are. A changed tag or tree whose element is not loaded has
no known place, so the place the changeset had before then counts too.

## In the Changes sidebar

The **N changes** button opens the sidebar with nothing pending too, since saved changesets are
listed there. The **Saved changesets** section is above the pending changes.

The list of pending changes stays usable with thousands of them: only the entities near the visible
part are built, and the rest is empty space of about their height. So the browser's own find in page
reaches only what is on screen. Both ends are always built, so the keyboard can enter the list from
either, and each entity tells a screen reader its place among all of them.

- Signed out, it offers the same OSM sign-in as the reviews. Nothing can be saved without it.
- **Save** with a name keeps the pending changes as a new changeset. They stay on the map, and the
  changeset becomes the open one, shown with **Saved** or **Unsaved changes**.
- **Save** on the open changeset replaces what it holds. **Save as new** leaves it as it was.
  An empty changeset cannot be saved.
- **Open** puts a changeset's changes in place of everything pending, moves the map to them, and
  switches to the mode they belong to when they are all of one kind. **Close** clears the pending
  changes and leaves the changeset saved. Both ask first when the pending changes are not saved,
  because neither is part of undo: undo starts again from what was opened.
- **Delete** asks first and removes it from the server. Its changes stay in the editor when open.
- When nothing is pending any more, by **Revert all**, by discarding the last change or by undo, the
  link to the open changeset ends: what is made next is not saved over it, and uploading that does
  not delete it. The changeset stays saved as it was.

Which changeset is open is remembered in the browser (`building-explorer:active-changeset`) beside
the pending changes, which stay in the browser as before: nothing is saved to the server until
**Save** is pressed.

## After an upload

Buildings and trees are uploaded separately, so an upload can take part of the open changeset.
What was uploaded must not be offered a second time:

- Changes still pending are saved over the open changeset by themselves, including any not saved
  before. A change discarded since the last save leaves the saved copy with that.
- With nothing left pending, the changeset is deleted.

The map says which happened. If the server could not be reached, it says the changeset still holds
what was uploaded.

This waits for a save, open or delete that is still running, where a press or a tool call would be
refused, and then updates the changeset as that request left it.

## Rules

- A changeset belongs to the OSM account that saved it, on the OSM host it is signed in to, and
  nobody else can list, open, change or delete it.
- Every save and delete names the revision it replaces. One saved from somewhere else since is
  refused; the user can open the later one or save theirs as new.
- Content is opened whole or not at all. Content this version cannot read is refused, because
  opening a part of it would lose the rest at the next save.
- A changeset is at most 4 MB and an account has at most 200. They do not expire.
- Opening does not check whether OSM has changed since the changeset was saved. The reviews read
  current versions, and the API refuses an outdated one, as for changes left pending in the
  browser; a tag somebody else changed meanwhile is overwritten with the pending value.

## Agent tools

`window.mcp` and WebMCP offer the same actions as the sidebar, on the same open changeset:
`list_changesets`, `save_changeset`, `open_changeset`, `close_changeset` and `delete_changeset`
([bridge reference](../../../README.md#webmcp)).

- They use the page's OSM sign-in and cannot sign in themselves.
- Where the sidebar asks, a tool refuses: opening or closing over unsaved changes fails unless
  `discard: true` is passed. Whether the changes are saved is checked against the server's list,
  since the open changeset may have been deleted elsewhere. Deleting needs the listed revision.
- While a drawing tool or drag is active or the draft is loading, only deleting works. While a
  review is open, nothing can be opened or closed.
- None submits to OSM; that stays with the user ([ADR 0015](../../adr/0015-local-reconstruction.md)).

## API

All answers are `no-store`; errors are `{ error }` with a message to show.

| Request                                    | Does                                                   |
| ------------------------------------------ | ------------------------------------------------------ |
| `GET /api/changesets`                      | Lists the account's changesets, last saved first.      |
| `POST /api/changesets`                     | Saves `{ name, summary, content }` as a new changeset. |
| `GET /api/changesets/<id>`                 | One changeset with its content.                        |
| `PUT /api/changesets/<id>`                 | The same body plus `revision`, the one it replaces.    |
| `DELETE /api/changesets/<id>?revision=<n>` | Deletes that revision.                                 |

401 without a valid OSM sign-in, 404 for one that is not there or not the caller's, 409 for a later
revision, 413 for one too large, 501 on a deployment without a store.
