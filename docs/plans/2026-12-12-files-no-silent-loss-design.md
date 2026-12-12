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
   person was shown ("keep mine"), the SHA-256 the preview read (replace; it is in the signed
   preview token), the SHA-256 the replace wrote (Undo).
3. Check failed: put the moved entry back without replacing anything. If something new has the
   name by now, the moved entry stays in the Trash. The answer is the refusal it always was
   (`skipped_conflict`, `changed_since`, 409 `mtime_conflict`, `upload_exists`).
4. Check passed: create the new content with an exclusive create (`createExclusive` in the file
   executor), which never replaces an entry. A file that appeared meanwhile is kept; the answer
   says the earlier version is in the Trash and names the item.
5. Any other create failure: try to put the moved entry back without replacing; the answer names
   the Trash item and says whether the earlier version is back in place. A Trash item is purged
   only when the path holds its content again or the person no longer needs it.

The path is absent for an instant between the move and the create. That is the price of never
overwriting.

## Replace and Undo

A replace no longer copies the file: the moved original is the kept version. The undo record keeps
its Trash item id, its SHA-256 (`beforeSha256`) and the SHA-256 of what the replace wrote
(`afterSha256`). Undo checks the earlier version's sum, then runs the same helper with the roles
swapped; on success the replaced content and the earlier version's item are purged. A second Undo
of the same replace while one runs is refused (409 `undo_in_progress`), never queued; the record,
the person, the account setup, the root id and the root path are checked again inside the run.

## Bounds

Earlier versions expire after 7 days. Only the newest 20 open replaces per person and root keep
theirs: at each replace the cleanup purges the items of older or expired records and deletes a
record once all its items are gone (a failed purge is tried again next time), and deletes records
closed because every file was put back. The bound is a count, not bytes; disk limits belong to the
limits slice (audit item S11).

## Without per-user isolation

`createExclusive` works on the path the route resolved inside the granted root, like every other
legacy write (no descriptor walk): a private temporary file opened exclusively, its mode set
through the open descriptor, published with `link()`, the temporary name removed on every path.
A folder above it swapped for a link is not a boundary in that mode (security model §8.2).
