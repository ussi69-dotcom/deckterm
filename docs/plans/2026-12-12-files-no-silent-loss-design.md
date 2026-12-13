# Files: no silent loss of content (audit item R6) — design note

Status: built on `feature/files-three-data-losses` (round 1 after the independent review).

## The problem

Three places lost a file's content without asking: an upload onto a taken name replaced the file,
a save onto a file that changed on disk could only be resolved by losing one version, and replace
across files had no undo. The first build checked the file and then wrote by path; the review
showed that a write by somebody else between the check and the write was still lost.

## The rule

Every writer that puts new content where a file is (upload "replace", editor "keep mine", replace
across files, Undo) calls one helper, `swapThroughTrash` in `backend/services/file-trash.ts`:

1. Move whatever is at the path into the Trash (one rename). Whatever content was there at that
   instant is now safe, whoever wrote it.
2. Check the thing that was moved, not the path: a regular file (upload), the time and size the
   person was shown and, when the page sends `expectedSha256`, the SHA-256 of those exact bytes
   ("keep mine"; the page takes the sum from the server's read answer, or computes it over the
   UTF-8 bytes it was shown when that answer has none), the SHA-256 the preview read (replace; it is in the signed
   preview token), the SHA-256 the replace wrote (Undo).
3. Check failed: put the moved entry back without replacing anything. If something new has the
   name by now, the moved entry stays in the Trash. The answer is the refusal it always was
   (`skipped_conflict`, `changed_since`, 409 `mtime_conflict`, `upload_exists`).
4. Check passed: create the new content with an exclusive create (`createExclusive` in the file
   executor), which never replaces an entry. A file that appeared meanwhile is kept; the answer
   says the earlier version is in the Trash and names the item.
5. Any other create failure: try to put the moved entry back without replacing; the answer names
   the Trash item and says whether the earlier version is back in place.

A successful swap purges nothing (review round 2). What it moved stays in the Trash until its
normal expiry: 7 days for items of a replace and its Undo, the Trash's own time for the others.

The path is absent for an instant between the move and the create. That is the price of never
overwriting.

## Replace and Undo

A replace no longer copies the file: the moved original is the kept version. The undo record keeps
its Trash item id, its SHA-256 (`beforeSha256`) and the SHA-256 of what the replace wrote
(`afterSha256`). Undo checks the earlier version's sum, then runs the same helper with the roles
swapped; on success nothing is purged: the earlier version's item and the moved replaced content
(`undoTrashItemId` in the record) stay in the Trash until they expire, the record is marked
restored and a later Undo answers "already put back". A second Undo
of the same replace while one runs is refused (409 `undo_in_progress`), never queued; the record,
the person, the account setup, the root id and the root path are checked again inside the run.

## Bounds

Earlier versions expire after 7 days. Only the newest 20 open replaces per person and root keep
theirs: at each replace the cleanup purges the items of older or expired records and deletes a
record once all its items are gone or it expired (a failed purge is tried again next time).
Records closed because every file was put back purge nothing: they are kept while their items
live, so a later Undo still answers "already put back", and deleted once their items are gone or
they expired. Items of files put back are not counted in the 20; they live up to 7 days. The bound is a count, not bytes; disk limits belong to the
limits slice (audit item S11).

## What remains

A program that keeps a file open across a replace writes into the moved file, which is in the
Trash; nothing it writes is deleted before that item expires, but it is not at the path. When such
a program overwrites the earlier version inside the Trash after a replace, Undo refuses that file
(`copy_changed`) and both versions are in the Trash for the person to choose from. This is how
every tool that replaces a file by renaming behaves; the Trash makes it recoverable.

## Without per-user isolation

`createExclusive` works on the path the route resolved inside the granted root, like every other
legacy write (no descriptor walk): a private temporary file opened exclusively, its mode set
through the open descriptor, published with `link()`, the temporary name removed on every path.
A folder above it swapped for a link is not a boundary in that mode (security model §8.2).
