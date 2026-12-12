# One identity key for a person's data: delivery record

Design: `docs/plans/2026-12-12-one-identity-key-design.md`. Audit row M6, finding F8 of
`docs/audits/2026-12-11-project-upgrade.md`. Branch `feature/identity-m6-per-user-data`, made from
`dev` at 0860a9f.

## What was built

| File | Change |
|---|---|
| `backend/services/foundation-state.ts` | Migration 15: new tables `person_settings` and `person_settings_carryover`; rows of a person who no longer exists are removed at every start. Nothing else in the schema changes. |
| `backend/services/person-settings.ts` (new) | `resolveSettingsOwner` (person or login), `carryOverLoginSettings`, `readSettings` / `writeSettings` (carry-over first, then the person table; the old table only for a login with no person), `settingsOwnerTag`, `validatePersonListSetting` and the list bounds. |
| `backend/server.ts` | `GET/PUT /api/settings` use the settings owner instead of the raw login id, answer 403 `identity_conflict` on an identity conflict, return `owner` (the tag), and refuse a saved-commands or recent-folders value outside the bounds. |
| `web/person-lists.js` (new) | A storage object over the settings store for the two lists, the normalizers that keep them within the bounds, and the one-time import of the browser's old lists. |
| `web/settings-store.js` | Stores the owner tag with the offline copy and in the tab; offline, the two lists are used only when both tags match. New option `tabStorage`. |
| `web/palette-providers.js` | `createSavedCommandsStore().save()` refuses a name, a command or a list beyond the bounds; `SAVED_COMMANDS_LIMITS` exported. |
| `web/app.js` | Saved commands and recent folders read and write through `web/person-lists.js` instead of `window.localStorage`; the import runs after the settings load; a refused save shows a toast. |
| `web/index.html` | Script tag for `person-lists.js`; version strings of the two changed modules. |
| `package.json` | The three new test files are in `test:unit`. |
| `docs/security-model.md` | New section 4.1, what is kept per person and what is still per browser. |
| `CLAUDE.md`, `CHANGELOG.md` | The settings store lines; one Changed and one Security line. |

## Tests

| Test file | What it proves |
|---|---|
| `backend/services/person-settings.test.ts` (15) | Key per kind of login; carry-over: old row only, new row only, both, two logins of one person, a login with no person, a row from before the link, rows under another person's id, a deleted key that stays deleted, a write before any read; a Playwright run keeps its namespace; an identity conflict throws; a removed person's rows go at the next start; owner tags; list bounds. |
| `backend/foundation-person-settings.test.ts` (2, own `bun test` run) | The HTTP routes in tunnel mode: the setup-token owner's old row is carried and stays in the old table; an added member gets only the row written after the link; one person's write never reaches another; a second login of one person reads the same set and gets the same tag; a login nobody added keeps its old rows; a deleted key stays deleted; the lists round-trip per person and four bad values get 400. |
| `web/person-lists.test.js` (5) | Two people on one browser: the first gets the browser's old lists, the browser keeps none of them, the second starts empty, each sees only their own after reloads; offline, a tab of unknown person gets no lists and what it writes is never offered offline later, while the same person's tab keeps its lists; the import merges (the person's entry wins), and a failed save keeps the old keys; the normalizers keep the bounds. |
| `web/settings-store.test.js` (+1) | The offline copy's lists are left out in a tab of unknown person (the other cached settings are still used). |
| `web/palette-providers.test.js` (+1) | `save()` refuses beyond the bounds and still replaces an existing name at the limit. |

How they failed before the change: the two new test files that import new modules failed on the
missing module; the HTTP test failed on the missing `owner` tag and on a 200 where the bounds
want 400; the two added page tests failed on the old behaviour (the list read from an untagged
copy; `save()` answering true). Because "missing module" is weak evidence, each rule was also
broken on purpose after the change and the tests watched: dropping the "written after the link"
rule, the "another person's id" rule, the carry-over record, the Playwright exception or the person key each turns named tests
red (the delivery report lists them), and so do keeping the browser's old keys after the import
or using the offline lists without a tag match.

## Not proven here

- The page in a real browser (no Playwright run in this slice); the module tests drive the
  same modules the page loads.
- Behaviour with Cloudflare Access tokens and company sign-in over HTTP: the database-level
  test covers the identity conflict (Cloudflare Access with a team name), the pending company
  sign-in login and the person-equals-login rule; the HTTP test uses tunnel mode only.
- Two DeckTerm processes carrying over the same rows at the same moment: the record row and the
  person rows use `ON CONFLICT DO NOTHING`, so the second writer adds nothing, but this was not
  run.

## Fix round 1: several tabs and devices

The first version wrote each list back whole from the tab's copy, so two tabs or devices of one
person, a page whose first load failed, a write made before the load finished, and a stale tab
after another person signed in on the browser could lose or leak entries. Now (design 2.5):

| File | Change |
|---|---|
| `web/settings-store.js` | `setRebased(key, value, rebase)` and a per-key queue of changes; a flush carrying such a key (or a person-private key) reads the server first and sends the changes applied to the server's value, sends nothing when that read fails, keeps changes made during a flush for the next one, applies queued changes to a value loaded later, and drops the lists when the read answers for another person. A refused load (401, 403) leaves the lists out and drops both tags. |
| `web/person-lists.js` | `setItem`, `removeItem` and the import send only their change (by name or by folder) through `setRebased`; `set` when the store has no `setRebased`. |
| `backend/services/person-settings.ts`, `backend/server.ts` | `SETTINGS_MAX_VALUE_BYTES` (16 KB) moved into the service and imported by the server, so the bounds test can read it; a comment on the first line of `PUT /api/settings`. |

Tests added (each failed before the change): ten in `web/person-lists.test.js` (two tabs add,
remove against a stale add, same name in both, save after a failed load, recent folders at the cap
and a folder that only fell off one tab's end, write before load, failed read before the flush,
write during a flush, another person signed in, import after a failed load), one that compares
the three sets of bounds, and two in `web/settings-store.test.js` (a 401/403 load drops lists and
tags; a 5xx or no answer keeps them for the matching tab).

Found while reading that round and fixed with it: an empty list given over a non-empty one was
treated as "clear all" for saved commands too, so removing the only command a stale tab knew
emptied the server's list, commands saved elsewhere included. "Clear all" now applies to recent
folders only (test 11 in `web/person-lists.test.js`, seen failing first).
