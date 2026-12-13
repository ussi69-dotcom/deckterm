# Audit trail: read, export, missing rows; retention and tamper evidence (design)

Date: 2026-12-12. Item S5 of the project audit of 11 December 2026
(`docs/audits/2026-12-11-project-upgrade.md`): "The audit trail cannot be read or exported, is kept
for ever, has no tamper evidence, and misses rows." The maturity checklist in the same audit says:
"An audit trail someone can read and export: not met, rows are written, nothing reads them."

**Audit trail** here means the rows DeckTerm writes into the `audit_events` table of its SQLite
database (`writeAuditEvent` in `backend/services/foundation-state.ts`): one row per
security-relevant decision (who was allowed or refused what) and, since this slice, per change a
person makes to files, git or sessions through DeckTerm. `docs/security-model.md` section 7 says
what a row holds, the list of action names, who reads it and what it does not prove.

This note has two parts: what this slice builds (part 1), and two choices it designs but does not
build, each with options, costs and one recommendation (parts 2 and 3).

## 1. This slice (built)

### 1.1 Reading

`GET /api/audit`, owner and administrators only, through `requireRole`, the same gate as the
people routes (`/api/users`, `/api/admin/sessions`). A member gets the same refusal
(`403`, `missing_role`); a disabled administrator gets `user_disabled`.

- Rows newest first, ordered by `(created_at, id)`. A page holds 50 rows unless the request
  asks for fewer or more, at most 200. The answer carries `nextCursor`, the last row's time and
  id; the next page starts after it, so a row written while someone pages never moves a page
  they have not read yet.
- Filters: `from` (inclusive) and `to` (exclusive) as ISO times, `person` (the
  `actor_user_id`), `action` (exact, or every action that starts with it when it ends in
  `.`, so `git.` is every git change), `decision` (`allow` or `deny`), `resourceType`
  and `resourceId`. A malformed value is refused with `400`, `invalid_filter` and the name
  of the field; every value is a bound SQL parameter.
- Each row: `id`, `at`, `actorId`, `actorName` (the person's display name from the users
  table, when one exists), `action`, `resourceType`, `resourceId`, `decision`, `reason`,
  `data` (the parsed details).
- **Reading writes no row.** Every page would otherwise add a row to the trail it shows, and an
  administrator paging back through a month would bury the month under their own reads. The gate
  still writes a row when it **refuses** (`audit.read`, deny), so a member probing the trail is
  visible. `requireRole` takes an option for this (`auditAllow: false`); every other caller
  keeps writing its allow row.

### 1.2 Export

`GET /api/audit/export?format=csv|jsonl` with the same filters and gate.

- **CSV**, for a spreadsheet: a header row, then one row per audit row, every field quoted. A
  value that starts with `=`, `+`, `-` or `@`, also after leading white space or control
  characters (some importers drop those first), or that starts with a tab, carriage return or
  line feed, gets a leading apostrophe, so a spreadsheet shows it as text and never runs it as a
  formula.
- **JSON Lines**, for tools (a SIEM, `jq`): one JSON object per line, the same fields as the
  reader.
- **Streamed** in steps of 500 rows, so a large export never sits in memory whole.
- **One at a time**: one export per person and two for the whole server at once; a further
  request gets `429`, `export_busy` and a sentence, and writes no `audit.export` row. The slot
  is freed when the stream ends, is cancelled or fails (`createAuditExportSlots`).
- **Bounded**: at most 50,000 rows per export (a request may ask for fewer with `limit`). Before
  anything is sent, the server fixes which rows the export covers (those that exist at that
  moment) and counts them, so the headers can say how many rows the file holds
  (`X-DeckTerm-Audit-Rows`), the limit (`X-DeckTerm-Audit-Limit`) and whether the limit left
  older rows out (`X-DeckTerm-Audit-Limit-Reached: 1`). The screen turns these into a sentence.
- **Each export writes one `audit.export` row**: who, the format, the range and filter it used,
  how many rows and whether the limit was reached. It is written after the export's rows were
  fixed, so it is never inside the file it describes.

### 1.3 The screen

Settings, **Audit trail**, after Users, for the same people (the tab is hidden from anyone else;
the server checks every request). A table with plain column names (When, Who, What, On what,
Result, Why), times in the browser's local time with the exact UTC time on hover, the filters,
"Load more", and the two export buttons. Plain names for the common actions and reasons, the code
kept on hover; an empty state; a refusal as a sentence (`web/access-denied.js`). Every value is
inserted as text, never as markup. Narrow widths show each row as a card. Code:
`web/audit-trail.js`; its line in `web/feature-guide.js` (`PANEL_INTROS["audit-trail"]`).

### 1.4 The missing rows

Every action that changes something was checked. The audit named access allowed by a scoped grant
and the git actions commit, checkout, stash and discard; the brief asked to check the rest.

| Action | Row before this slice | Row now | Why not, where there is none |
| --- | --- | --- | --- |
| Folder or terminal access allowed by a scoped grant (`root.use`, `terminal.create`) | No: only refusals and the owner's or administrators' role allows were written | `scoped_grant` allow row, the same shape as the `role_bundle` allow | |
| Git stage | No (only the folder gate's row) | `git.stage` (number of paths) | |
| Git unstage | No | `git.unstage` (number of paths) | |
| Git commit (and amend) | No | `git.commit` (amend yes or no; never the message) | |
| Git checkout (switch branch) | No | `git.checkout` (never the branch name) | |
| Git branch create or delete | No | `git.branch` (create or delete, with checkout, force) | |
| Git stash push, pop, apply, drop | No | `git.stash` (which of the four) | |
| Git discard | No | `git.discard` (number of tracked and untracked files) | |
| Git push, pull, fetch | No (only the refusal under isolation) | `git.push`, `git.pull`, `git.fetch` | |
| Merge conflict resolve | Yes, `merge.resolve` | unchanged | |
| Editor save and new file | Yes, `file.write` | unchanged | Its details hold the file's path, as before; changing an existing row's shape was left out of this slice |
| Delete (to Trash), restore, delete from Trash | Yes, `file.trash`, `file.trash.restore`, `file.trash.purge` | unchanged | |
| Upload | No | `file.upload` (bytes) | |
| New folder | No | `file.mkdir` | |
| Rename or move | No | `file.rename` (across folders or not) | |
| Replace across files | Yes, `files.replace` | unchanged | |
| Image paste into a terminal | Refusals only (`clipboard.write`) | unchanged | The image goes into a private clipboard folder (the service's, or the person's own home under isolation), not a folder people share; worth a row in a later slice if an auditor asks |
| Terminal create, attach, type, manage, end, schedule an end | Yes, the gate's `terminal.*` rows, allow and deny | unchanged | |
| People, grants, Unix account links | Yes, `users.*`, `grants.*`, `os_mapping.*` | unchanged | |
| Settings an administrator changes (Setup apply and fix) | Yes, `onboarding.apply`, `onboarding.remediate` | unchanged | |
| A person's own display settings (`PUT /api/settings`) | No | No | Their own preferences, not anyone's files or sessions |
| Task edit, pause, reset | No | No | They change a task's status label; the task's terminal is recorded when it starts |
| Download | The folder gate's row | unchanged | Reading, not a change |

**A change row is written before the change** (fix round 1, after the independent review): if
the row cannot be written, the change is not made and the route answers `503`,
`audit_unavailable`, "The change was not made because it could not be recorded. Try again."
Its reason is `change` (the page shows "Change made"). If the change then fails, a second row
for the same action and data follows with the reason `change_failed` ("Change failed"). The route
awaits it, trying up to five times 200 ms apart (the first try at once); if every try fails, the
server logs `[audit] could not record that <action> failed after 5 tries` and the route answers
the change's own error (fix round 2). A
`change` row with no `change_failed` row after it therefore means the change was made, or the
server stopped in the middle of it, which the trail cannot tell apart. (The first version wrote
one row after a success; when that write failed the change stayed and the trail had no row.)

The row before the change holds only what is known before it. Nothing had to be dropped:
`git.discard` counts its tracked and untracked files from the status read that precedes the
restore and clean, upload counts the bytes it received, stage and unstage count the paths asked
for, and the rest are fixed words from the checked request (`op` of stash and branch is taken
from the route's own list, not the request). The details are fixed words, counts and ids of
registered folders only (`toRootId`, the destination folder of a move between folders, is an id
of the same kind as the row's `resource_id`); never a path, a file's content, a commit message,
a branch or remote name. `panelChangeDataProblem` in `backend/services/audit-trail.ts` checks
every key and value against its list at run time before the row is written; data outside it
is treated like a row that cannot be written (the change is not made).

### 1.5 What this slice does not change

- No schema change. The release driver (`scripts/release-state.ts`) refuses a release that
  changes an existing table, an index on it included, so the reader works on the table as it is.
  The sort is by `(created_at, id)` without an index: about 11,000 rows on the busiest server
  today (counted 11 December), fine for years at that rate. An index, if it is ever needed, comes
  with the new table of part 3 (an index on a new table is allowed).
- No request metadata (client address, browser, request id) in a row.
- Export cost: exports are limited to one per person and two at once, but each still reads the
  table on the request's own thread and sorts it without an index. No worker thread and no index
  in this slice; both are left for later (the index can only come with a new table, part 3).
- A missing failure row: when the database cannot be written for about a second right after a
  change failed, the `change_failed` row is missing and the lone `change` row over-states what
  happened; the journal has `[audit] could not record that <action> failed after 5 tries`. The
  trail errs on the side of showing a change that was not made, never on the side of hiding one
  that was. A durable retry (a queue kept outside the database) was not built.
- Rows deleted while an export streams (only the retention clean-up of part 2 would delete
  audit rows) would make the file shorter than its `X-DeckTerm-Audit-Rows` header says.
- Cursor and stored times: every audit row is written by `writeAuditEvent`, the one
  `INSERT INTO audit_events` in the code since the table was made (May 2026), which stores
  `toISOString()` (always with milliseconds and `Z`). The cursor accepts exactly that form; a
  test pins both the single writer and the form, so a second writer with another form fails it.
- Nothing is deleted; nothing is chained. Parts 2 and 3.

## 2. Retention: how long rows are kept (designed, not built)

Today nothing deletes audit rows (`backend/services/retention.ts` prunes terminal events and old
sessions, and on purpose not the audit trail). At about 43 rows a day for one person that is no
problem for years; with 20 people it is still small (a row is a few hundred bytes). Retention is
therefore a policy question more than a disk question: a company may be required to keep a
year, or to delete after a time.

**Who decides.** The owner, as a setting on the server (`DECKTERM_AUDIT_RETENTION_DAYS`), not
in the page: the people who can read the trail should not be able to shorten it from the same
screen.

**How a prune is recorded.** The prune writes one `retention.prune` row (the action exists
today for the other tables) with the cut-off time and how many audit rows it deleted, after the
rows are gone, so the next export shows where the trail now starts.

| Option | What it is | Cost |
| --- | --- | --- |
| A. Keep for ever (today) | Nothing is deleted | No work; the file grows without end; a company that must delete after a time cannot |
| B. Prune after N days | The daily retention run deletes audit rows older than N days and writes a `retention.prune` row | Small; a row that was never exported is lost for good |
| C. Prune only what was exported | As B, but a row is deleted only when an export that covered it finished, and the prune refuses (and records the refusal) otherwise | Medium: the export must record which rows it covered (a new table of finished exports); an export nobody downloads to a safe place still counts as "exported" |
| D. Archive, then prune | As B, but the run first writes the rows it will delete to a dated JSON Lines file beside the backups, then deletes | Medium; the archive is a second copy to protect and to back up; the off-host backup already copies that folder |

**Recommendation: D with A as the default.** Keep for ever until the owner sets a number of
days; when set, the run archives the rows to a dated file that the existing backup copies off
the host, then deletes them and records the prune. It needs no human to remember an export, it
keeps a complete copy, and it fits the backup that already runs. C's "exported" proves only that
someone pressed a button.

## 3. Tamper evidence (designed, not built)

The rows sit in the same SQLite file as the users and grants. Anyone who can write that file
(root, the service account, and without per-user isolation every shell DeckTerm starts) can
change or delete a row and nothing shows it. Tamper evidence does not prevent that; it makes it
**detectable**.

**The idea.** Each row gets a hash that covers the row and the hash of the row before it (a
**hash chain**). Changing or deleting a row breaks every hash after it. To stop an attacker from
simply recomputing the whole chain, the newest hash is also kept somewhere the attacker cannot
rewrite (an **anchor**).

**Where the chain lives.** In a **new table** beside `audit_events` (for example
`audit_chain(seq INTEGER PRIMARY KEY, audit_id TEXT UNIQUE, prev_hash TEXT, hash TEXT,
created_at TEXT)`), written in the same transaction as the row. The release driver refuses a
change to `audit_events` itself, and a new table is the additive change it allows; an older
release that ignores the table keeps working, and its rows simply have no chain entry, which a
check reports as a gap with its time.

| Option | Anchor | Cost | What it detects |
| --- | --- | --- | --- |
| A. Chain only | None | Small | A changed row, unless the attacker recomputes the chain (easy for anyone who can write the file) |
| B. Chain plus a local append-only file | The newest hash every minute to `audit-anchor.log` in the state folder, opened append-only (the backup scripts already copy a file of that name) | Small | Changes made after an anchor line, by someone who cannot also rewrite the file; the service account can, so this alone is weak |
| C. Chain plus the system journal | The newest hash every minute as one log line (journald, and from there the company's log collector) | Small to medium | Changes by anyone who cannot rewrite the journal or the collector; root on the host still can rewrite a local journal, not one shipped off the host |
| D. Chain plus an outside service | The newest hash to an HTTPS endpoint or syslog server the company runs | Medium: configuration, a failure mode when the endpoint is down | Changes by anyone on the host, root included, as far back as the last anchor sent |

A check (`scripts/audit-verify.ts`) would walk the chain, compare it with the anchors it is
given, and print the first break with its time. The reader of part 1 would show "chain verified
up to <time>" when it runs.

**Recommendation: C now, D when the company has a collector.** The chain in a new table, the
newest hash once a minute as a journal line (which a company log collector picks up without any
DeckTerm setting), and a verify script. With isolation on, refuse to start when no anchor is
configured unless the owner sets an explicit "local only" acknowledgment, as the older identity
design (`docs/plans/2026-07-02-b1-identity-isolation-storage-design.md`) proposed and the
security model now lists as not built. It costs little, it detects tampering by anyone who cannot
rewrite logs that left the host, and it is the smallest step that answers an auditor's "how would
you know".

## 4. Tests

- `backend/foundation-audit-trail.test.ts`: the gate for owner, administrator, member and a
  disabled administrator; each filter; the cursor (no gap, no repeat, a row written meanwhile);
  the page bounds and every malformed field; CSV (formula values neutralised, the count headers)
  and JSON Lines; the export bound and its own row; each new change row and the scoped-grant row.
- `backend/services/audit-trail.test.ts`: the parser, the cursor, CSV quoting, ordering with
  equal times, and an export of 1,203 rows read in steps, which leaves out a row written later.
- `web/audit-trail.test.js`: who sees the tab, the query, each column, the sentences, a render
  that inserts only text, and the controller's load, load more, export and refusal.
- Fix round 1: with a database trigger that refuses change rows, a commit, a stash and a new
  folder are not made and answer 503 `audit_unavailable`; a failed commit and a failed checkout
  leave `change` then `change_failed`; every change row's keys and values are checked against
  a list written in the test; a cross-folder move names the destination folder's id; export
  slots (busy, freed on cancel, on end and on failure); the listing's `no-store` header; the
  extra CSV cases; the single audit writer and its time form.
