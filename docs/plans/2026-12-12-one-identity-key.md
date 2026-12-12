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

## Fix round 2: the offline copy, the owner, the server's check

After the outside review of round 1 (design 2.4, 2.5 and 2.6):

| File | Change |
|---|---|
| `backend/services/person-settings.ts` | `readSettingsRows`, `settingsVersions` (a 16-character SHA-256 fingerprint of each list's stored JSON), `validateSettingsExpect`; `writeSettings` takes the expected versions and compares and writes in one synchronous transaction, answering `settings_changed` without writing anything when a list changed. |
| `backend/server.ts` | GET and PUT answer with `versions`; a PUT may carry `owner` (another owner's tag: 409 `settings_owner_changed`) and `expect` (only the two lists, a version or null; anything else 400; a stale one 409 `settings_changed`); nothing of a refused request is written. |
| `web/access-denied.js` | A plain sentence for each of the two new reasons. |
| `web/settings-store.js` | The offline copy never holds the lists (left out on write and on read); the two tag keys and the `tabStorage` option are gone; the owner tag lives in memory (`store.owner`), is sent with every PUT, and `expect` with every list write; up to three attempts on `settings_changed`; an owner change drops everything pending and queued, removes the lists, calls `onOwnerChanged` once and makes every flush reject with code `settings_owner_changed` without a request; a refused load drops queued list changes; queue entries are distinct per enqueue; a pending whole-value `set()` stays the first step under a later change. |
| `web/person-lists.js` | The import runs only for a store that knows its owner, answers `{ imported, notImported, waiting }`, and keeps saved commands it could not import under `deckterm-saved-commands.not-imported.v1`. |
| `web/app.js` | One notice with a Reload action when another person signed in; one notice with the count and the limits when saved commands could not be imported; the import waits for a known owner. |

Tests: HTTP (`backend/foundation-person-settings.test.ts` +1): another owner's tag is refused and writes nothing, a matching `expect` writes, a stale one (a version or null) writes none of the request's keys, a bad `expect` or `owner` is 400, answers carry `versions`. Database (`backend/services/person-settings.test.ts` +1): a stale expected version writes none of the keys, for a person and for a login. Store (`web/settings-store.test.js`, the two round-1 tag tests replaced by six): the copy never holds the lists; an old copy that holds them yields nothing, tags or not; every PUT carries the owner and a failed load learns it from the flush's read; a refused load drops queued list changes; the same function queued twice; a pending `set(key, null)` under a later change. Lists (`web/person-lists.test.js`): two round-0 offline tests replaced by one, tests 9 and 10 rewritten for the new behaviour, and new: 9b and 9c (owner change through a PUT refusal and through a later load), the two-tab race with held requests, three conflicts in a row, the import after a save that met another person, the import's kept-aside count.

Two assumptions written down as limits (design 2.6): login keys come from the identity edge, never from a user; no tombstones for a key deleted before a second login is first used.

## Fix round 3: one generation of list changes, the owner on every answer

After the outside re-check of round 2 (design 2.4 to 2.6):

| File | Change |
|---|---|
| `web/settings-store.js` | The invariant at the top: a list change exists only as queued steps, only while the owner is known, only inside one generation. Every successful answer (load, the flush's read, `refresh`, a PUT's answer) goes through the owner check; `refresh` on a stopped store asks nothing. A 401 or 403 on any request drops the list changes and raises the generation; a flush checks the generation after every wait and then sends, restores and caches no list. `pending` never holds a list; a plain `set()` of a list is one replacing step; `set`/`setRebased` return true when the change was taken and refuse a list change while the owner is unknown; on a stopped store they change only the cache. After a first load without a usable answer the store retries in the background (5, 15, 30, then 60 s, at most 10 tries) and takes only the two lists from a successful try; a refused try stops the retries. |
| `web/person-lists.js` | `listsWritable(store)`; `setItem`/`removeItem` do nothing while it is false. The import records its owner under `deckterm-browser-lists.import-owner.v1` before its first write and leaves everything alone for another owner; `keepAside` reports whether it stored the commands, and when it did not the old saved-commands key stays; a command the bounds refuse is kept aside whatever its name. |
| `web/app.js` | Saving or removing a saved command while the lists are not writable shows one notice instead of the prompt; the import notice says the commands stayed in the old list when they could not be kept aside. |
| `backend/services/person-settings.ts`, `backend/server.ts` | `settingsFromRows`; the settings answer reads the rows once and derives the settings and the versions from them. |

Tests (each replays one sequence of the re-check and failed first; the report lists them): in
`web/person-lists.test.js` R1, R1b, R3, B (read, PUT, refresh; 401 and 403), three C tests (no
list change without an owner, the retry schedule, a retry that succeeds or is refused), three D
tests (the new P1 sequence, a PUT that succeeds after the owner changed, a write on a stopped
store), three E tests (another owner's page during an import, a kept-aside write that fails, an
over-long command whose name is saved); tests 4 and 6 rewritten (a list change is no longer taken
before the page has reached the server). In `web/settings-store.test.js` two round-2 tests
rewritten for the same reason.

## After round 3: the setup page that stays open

Found by running the first-owner setup in an open page (the earlier browser run had set the owner
up before the page opened): the owner tag changes when the login becomes a person, the page is not
reloaded, and its next write was refused, stopping the store with the reload notice on the first
screen of a new server. `createSettingsStore` now has `reidentify()` and `onBootstrapFinished`
calls it (design 2.6b); two tests in `web/settings-store.test.js` (seen failing first: the method
did not exist, and the second replays the stop). The notice's words now also cover an account that
changed since the page opened. A real-browser run on a private instance: setting and command saved
before the setup are there after it, a write after it lands in the person's settings, no notice.
