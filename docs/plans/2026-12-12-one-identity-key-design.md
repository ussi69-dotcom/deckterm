# One identity key for a person's data: design

Date: 2026-12-12. Audit row M6, finding F8 of `docs/audits/2026-12-11-project-upgrade.md`.
Delivery record: `docs/plans/2026-12-12-one-identity-key.md`.

Words used here:

- **login**: what the server sees on a request before it looks anything up: the *actor* of
  `backend/services/foundation-actors.ts`. Its `id` is the **login key** (the raw id).
- **person**: a row in the `users` table. A login *resolves* to a person when
  `resolveUserForActor()` finds an identity row (`auth_identities`) or the older
  "`users.id` equals the login key" row for it. One person can have more than one login.
- **settings**: the small key/value store behind `GET/PUT /api/settings`
  (window layout, dock, preferences, "seen" marks), client `web/settings-store.js`.

## 1. What is true today (before this change)

File and line numbers in this section are those of commit 0860a9f, before the change.

### How the settings key is derived

Both settings routes use the login key as it comes (`backend/server.ts` 16581-16633:
`getUserSettings(state.db, actor.id)` / `setUserSettings(state.db, actor.id, ...)`;
table `user_settings`, `backend/services/foundation-state.ts` 373-379, primary key
`(user_id, key)`). The login key per kind of login:

| Login kind | Login key | Where |
|---|---|---|
| Cloudflare Access (signed token) | the token's `sub` | `foundation-actors.ts` 242-250 |
| Cloudflare tunnel (edge header) | the e-mail in `Cf-Access-Authenticated-User-Email` | `foundation-actors.ts` 253-259 |
| Tunnel without that header | the fixed word `tunnel` | `foundation-actors.ts` 261-267 |
| Legacy development mode | the fixed word `anonymous` | `foundation-actors.ts` 278-285 |
| Legacy development mode inside the Playwright harness | `__deckterm_e2e_run__` + run id | `foundation-actors.ts` 157-163 |
| Company sign-in (OIDC) | the session's person id, or `oidc-pending:` + a hash of the session id before a person exists | `backend/services/oidc-routes.ts` 240-251 |

### Where a person's id comes from

`resolveCanonicalOwnerId()` (`backend/server.ts` 3238-3248) calls `resolveUserForActor()`
(`foundation-state.ts` 3155-3320) and uses the person's `users.id`, or the login key when no
person resolves. It throws `IdentityConflictError` when two identity rows claim one login;
callers answer 403.

The first owner made by the setup token gets `users.id` = their login key
(`server.ts` 10598-10607 passes `actorUserId: ownerId`, the login key), so for that owner the
two keys are the same string. Every person added later (`createInvitedUser`,
`foundation-state.ts` 2413) and the company sign-in owner (`finishOidcBootstrap`) get a random
`user_<hex>` id, which differs from every login key except the company sign-in one.

### The other per-person stores and their key

| Store | Key | Where |
|---|---|---|
| Terminals (`terminal_sessions.actor_user_id`) | the person (canonical owner id) | `server.ts` 3229-3248 comment and callers |
| Capability grants (`scoped_grants.user_id`) | the person | `foundation-state.ts` 296 |
| Push devices (`push_subscriptions.user_id`) | the person; a login without a person is refused | `server.ts` 7390-7425 |
| Unix account mapping (`user_os_mappings`) | the person | `foundation-state.ts` 308 |
| Sign-in sessions (`auth_sessions.user_id`) | the person | `foundation-state.ts` 590 |
| Audit rows (`audit_events.actor_user_id`) | mixed: many deny rows write the login key (`server.ts` 1625, 3458, 3833 ...), grant and push rows the person | |
| **Settings** (`user_settings.user_id`) | **the login key** | `server.ts` 16584, 16627-16632 |

### Saved commands and recent folders

Both live only in the browser's local storage, shared by everyone who uses that browser profile:

- Saved commands (palette `$` mode): local storage key `deckterm-saved-commands`
  (`web/palette-providers.js` 44-86), store made on `window.localStorage` in `web/app.js`
  12362-12365, run by `runSavedCommand()` (`web/app.js` 12413) which types the command into
  the active terminal.
- Recent folders (palette "Workspaces" rows): key `deckterm.recentWorkspaces.v1`
  (`web/navigation-surface.js` 6, 278-306), read and written through `window.localStorage` in
  `web/app.js` 11531-11573, shown by the provider at `web/app.js` 12244-12270. At most 10 entries.
- The launcher's "Recent directories" (`web/workspace-launcher.js`, `planRecentDirectories()`) is
  built from the page's current directory, the server's session list, which is already per
  person, and the recent folders of the person's settings. The browser's own record of sessions (local storage `deckterm-session-registry`) is no
  source for it; a page start removes from that record what the server does not list for the
  person who is signed in.

The settings client keeps a copy of all settings in local storage
(`deckterm.settings.cache.v1`, `web/settings-store.js` 10, 38-59) and falls back to it whenever
`GET /api/settings` fails for any reason, a 401 included (`web/settings-store.js` 61-87).

Other per-browser stores that hold a person's data and are not changed here: palette recently
used entries `deckterm-palette-mru` (`web/palette-providers.js` 331), the phone compose history
`deckterm.compose.history.v1` (`web/compose-sheet.js` 28), tab order and toolbar layout.

### Can one person get two settings sets, or read another person's?

- **Two sets: yes.** A person with two logins (for example a tunnel e-mail and a company
  sign-in, or two linked e-mails) gets one settings set per login. A person added by an admin
  has terminals and grants under `user_<hex>` but settings under the e-mail or token subject.
- **Another person's: yes, in two ways.** (1) Settings follow the login, not the person: if a
  login is ever attached to a different person (a person row removed and the login added again
  for someone else, or a future "link this login" feature), the new person reads the old
  person's settings, while terminals and grants correctly start empty. (2) In the browser,
  everyone who uses one browser profile sees the same saved commands and recent folders, and
  when the settings request fails the next person sees the previous person's cached settings.
- No route today links a login to an existing person: links are made when a person is added
  (`createInvitedUser`), at the first owner set-up, and lazily for the first owner's own login.

## 2. The design

### 2.1 One key: the person

Settings are kept per person wherever a person resolves, and per login only where none does.

- New table `person_settings (person_id, key, value_json, updated_at)`, primary key
  `(person_id, key)`. Only person ids are ever written to it.
- The old table `user_settings` keeps its shape and its rows. From now on it is read and written
  only for logins without a person, under the login key, exactly as today.
- Because the two kinds of key live in two tables, a login key can never be read as a person
  id or the other way round, even if two strings happen to be equal.

Which key a request gets (`resolveSettingsOwner()` in `backend/services/person-settings.ts`):

1. A login in a Playwright run's namespace (`__deckterm_e2e_run__...`) keeps its own login key.
   Its identity is the legacy one, so it would otherwise resolve to the host's own person and
   the harness's settings reset would wipe that person's settings.
2. Otherwise `resolveUserForActor()` decides, the same lookup terminals and grants use. A person
   found: key = person id. Nobody found: key = login key in the old table (legacy development
   mode without a person row, a company sign-in still pending, a login nobody has added).
3. `IdentityConflictError`: the request is refused with 403 `identity_conflict`, like every other
   route that resolves the person. Today the settings routes answered such a request under the
   login key; now they fail closed.

A disabled person keeps access to their own settings, as today (the settings routes have never
checked roles or grants; changing that is not part of this slice).

### 2.2 Carrying existing rows over

Production holds the owner's real settings under their login key. They are copied, never moved,
lazily on the person's first settings request after the upgrade, by
`carryOverLoginSettings()` in one database transaction:

- A record table `person_settings_carryover (person_id, login_key, carried_at, rows_carried)`
  says that this login's rows were already looked at for this person. Each (person, login) pair
  is carried at most once, so a key the person deletes later does not come back.
- Which old rows qualify: all of them when the login key **is** the person id (the first owner
  made by the setup token, and every company sign-in login, whose login key is the person id);
  none when the login key is the id of another person (a company sign-in session whose person
  has since changed: those rows are that other person's); otherwise only the rows written at or
  after the moment this login was linked to this person (`auth_identities.created_at` of the
  identity row that resolved). A row written before the link was written by somebody else's use
  of that login, or by the same login before anybody added it; it is never handed to the person.
  It stays in the old table.
- Old row and new row for the same key: the new row wins; the old row is not copied
  (`INSERT ... ON CONFLICT DO NOTHING`) and stays untouched in the old table.
- Two logins of one person: each login is carried at its first use. For a key both logins had,
  the login used first after the upgrade wins; keys only the second login had are added when it
  is first used.
- A login with no person: no carry-over at all; it keeps reading and writing its old rows.
- The carry-over runs before the read on `GET` and before the write on `PUT`, inside the same
  request, so no request ever sees the person table half filled or writes a value the carry-over
  could then shadow.

Why no request can read another person's settings during the carry-over: the only rows a person
ever receives from the old table are rows under a login that resolves to that person *now*, in
this request, and that were written while it already did (or under the person's own id). Rows of
a login that resolves to nobody are never copied anywhere.

### 2.3 Schema, deploy and rollback

- Migration 15 adds the two new tables and nothing else; no existing table, column or index
  changes and the new tables carry no foreign key into old ones (the deploy driver refuses
  that, see `backend/foundation-schema-rollback.test.ts`).
- At every start the migration deletes `person_settings` and carry-over rows whose person no
  longer exists, so a person id that is ever reused starts empty (audit item M12).
- Rollback to the previous release: it reads `user_settings` by login key and finds every row it
  had; nothing was deleted or rewritten. Changes made while the new release ran are in
  `person_settings` and are not visible to the old release; rolling forward again shows them.
  Writes made by the old release during a rollback are not carried again (the pair is already
  recorded); this is the one case where a change can be left behind, and only a change made
  during a rollback.
- A rollback after the one-time import of the browser's lists (2.4): the previous release reads
  saved commands and recent folders from the browser's local storage, where the import removed
  them, so that browser shows empty lists until the newer release runs again. Nothing is lost:
  the lists are in the person's settings on the server.


### 2.4 Saved commands and recent folders belong to the person

- Two settings keys: `palette.savedCommands` (a list of `{name, command}`) and
  `workspace.recentFolders` (a list of `{cwd, label, lastUsedAt}`). They go through the existing
  settings route, so they follow the key above.
- Bounds, checked by the server on `PUT /api/settings` (`validatePersonListSetting()`): saved
  commands at most 100, a name 1-120 characters, a command 1-2000 characters; recent folders at
  most 10, a folder an absolute path of at most 4096 characters, a label at most 1024 characters,
  a finite time; no other fields; the general 16 KB per-value limit still applies. The page drops
  a folder that is not an absolute path rather than send it. The page keeps
  to the same bounds before it writes (`web/palette-providers.js`, `web/person-lists.js`), so a
  valid page never sends a value the server refuses.
- The server never trusts or acts on the content: it stores and returns it as data and nothing
  else reads these keys. Where "shown and typed only by the person who saved them" is enforced:
  the server returns a person's settings only to requests that resolve to that person
  (`GET /api/settings`, the only reader); the page types a saved command only when its person
  picks it in the palette (`runSavedCommand()` in `web/app.js`); a recent folder is only a
  suggestion, and opening it goes through the same allowed-root and grant checks as any folder.
- One-time import (`importBrowserLists()` in `web/person-lists.js`, run by `web/app.js` after
  the settings load): if the browser still holds the old local storage lists, they are merged
  into the signed-in person's lists (the person's own entries win on a name or folder clash),
  the merge is saved, and only after the save succeeded the two old local storage keys are
  removed. So the browser's lists go to exactly one person: whoever opens DeckTerm first in that
  browser after the upgrade (today that person already sees them). The import runs only when the
  settings store knows whose settings it holds (a successful load); after a failed load it waits
  for the next page load. Before its first write it records the owner it works for in one browser
  key, `deckterm-browser-lists.import-owner.v1` (the store's owner tag, an opaque hash); a page whose
  store works for another owner does not import and leaves every old key alone, and the record goes
  when the import has removed the old keys. A failed save, or a save that met another person, keeps
  the old keys and the import runs again next time. Saved commands it cannot take are not dropped
  silently: a legacy command the bounds refuse on its own (a name over 120 or a command over 2000
  characters) is always kept aside, whatever its name, and so is a valid one missing by name from
  the saved list (cut by the count or size limit). They go into one browser key,
  `deckterm-saved-commands.not-imported.v1`, that the page never reads again, and the page says how
  many with the limits. When that key cannot be written, the old saved-commands key is not removed
  (the next load tries again) and the notice says the commands stayed in the browser's old list.
- The browser's offline copy of the settings (`deckterm.settings.cache.v1`) never holds the two
  lists: they are left out when the copy is written and when it is read (an older copy that still
  holds them yields nothing). Offline the lists are of no use anyway (a saved command needs a
  terminal, a recent folder the server). Beside the settings the copy holds the owner tag of the
  person it was made for (field `deckterm.copyOwner`, never handed out as a setting); what that
  tag decides is in 2.6a.
- The owner tag: the server sends an opaque `owner` tag (a hash of the settings key) with every
  settings answer. Every successful answer goes through one owner check (the load, the flush's
  read, `refresh`, the answer of a PUT): the first that names an owner sets it, a different one
  stops the store. Every PUT carries the tag, and none goes out before it is known (2.6a). The
  server refuses a PUT whose tag is not the resolved owner's (409 `settings_owner_changed`, nothing
  written).
- The store's invariant (written at the top of `web/settings-store.js`): a change to one of the two
  lists exists in the store only as queued steps, only while the store knows its owner, and only
  inside one generation. A refusal (401 or 403 on any settings request: the load, the flush's
  read, a PUT, `refresh`) or an owner change ends the generation: the list steps and cached lists
  go, and nothing from the older generation is sent, put back after a failed request, or written
  into the cache by a flush that was in flight. A list is never sent as a whole value; even a plain
  `set()` of a list key is one queued step that replaces the value.
- While the owner is unknown (the first load got no usable answer) a list change is not taken
  (`set`/`setRebased` return false; `listsWritable()` in `web/person-lists.js` is false). The page
  then says, when someone saves or removes a saved command, that saved commands are not available
  until the page has reached the server; remembering a recent folder is skipped. The store tries
  the load again in the background after 5 s, 15 s, 30 s and then every 60 s, at most 10 tries; a
  try that succeeds checks the owner and takes the two lists (only them) into the cache, from then
  on list changes are taken; a refused try stops the retries. What such an answer means for the
  other settings is in 2.6a.

### 2.5 Several tabs and devices of one person

Every tab or device holds the lists it loaded, so a tab never writes its whole copy back:

- Each change to a list is sent as that change only. `web/person-lists.js` compares the list it is
  given with the list the settings store holds and queues, with the store's `setRebased`, a
  function that applies just that change to any list: saved commands by name (an added or changed
  entry replaces the entry of that name; a removed name is removed), recent folders by folder (the
  same; a folder that only fell off the end of a full list of 10 is not a removal; an empty list
  over a non-empty one is "clear all"). Saved commands have no "clear all": removing the last
  command a tab knows removes that one name, because the server may hold commands saved from
  another tab. The one-time import is such a change too: the browser's old
  entries merged into the server's list, the person's own entry winning.
- Before a flush sends a list (or any person-private key), the store reads the server and sends the
  queued changes applied, in order, to the server's list as it is then, with `expect`: the list
  versions of that read (a short fingerprint of the stored JSON, sent in every GET and PUT answer as
  `versions`). The server compares them with what it holds and writes in one synchronous
  transaction; a list changed in between (another tab saved first) is refused with 409
  `settings_changed` and nothing of the request is written. The store then reads again, applies its
  changes again and sends again, at most three attempts in one flush; after that the flush fails and
  everything stays queued. If the read fails, nothing is sent and everything stays queued. Each
  queued change is its own entry, so the same change function queued twice counts twice, and a
  whole value `set()` still pending when a change is queued on top stays the first step (a delete
  followed by an add keeps the delete). A change made while a flush is in flight is applied on top
  of what that flush saved and sent by the next one. A list change made before the first load has
  answered is not taken (the owner is not known yet).
- What wins: on a name or folder both tabs changed, the change saved last wins; every other entry
  either tab added, changed or removed is kept. A plain `set()` of a list key replaces the value,
  as one queued step after the steps before it (the page does not use it for lists).
- A stale tab after another person signed in on this browser: when the flush's read, a PUT answer
  (409 `settings_owner_changed`) or a later load names another owner than the store's, the store
  drops everything the tab has pending and queued (all keys), removes the two lists from its cache,
  and stops: that flush and every later one reject with the code `settings_owner_changed` without a
  request. The page shows one notice with a Reload action. Nothing of the old person reaches the
  new person's account, whatever the key.
- A refusal (401 or 403) on any settings request drops the queued list changes: nobody is signed
  in. A setting other than the two lists keeps its pending value and is sent again later.
- Limit: after three version conflicts in a row a flush gives up; the change stays queued and goes
  with the next write or flush (three other writers would have to land between three reads and
  writes).
- Limit: when a change applied to a server list that grew meanwhile passes the bounds (100 commands
  or 16 KB, 10 folders), the list is cut to the bounds: for saved commands the alphabetically last
  entries go, for recent folders the oldest.
- The bounds are written three times (server, `web/person-lists.js`, `web/palette-providers.js`);
  a unit test fails when they differ.

### 2.6 Two assumptions, written down as limits

- A login key is issued by the identity edge (the Cloudflare Access token's subject, the edge's
  e-mail header, the company sign-in session's person id) and is never chosen by a user. That is
  why "all rows when the login key is the person's id" cannot hand over rows another login wrote.
- No tombstones: a key a person deleted before they first use a second login comes back from that
  second login's old rows when it is carried over (the neighbouring case, "the login used first
  wins a key both had", is in 2.2).

### 2.6a A first settings load without an answer

When the first `GET /api/settings` gets no answer or a 5xx, the page shows the browser's copy of
the settings and does not know yet who is signed in. Two rules hold until an answer names the
owner (the background retry, a `refresh`, another load, or the read described in the first rule):

- No setting is written. A flush first reads the settings, which names the owner, and only then
  sends its PUT, with the tag. A read that fails, is refused or names no owner sends nothing and
  leaves the changes queued for the next try, as any failed flush does. Once an answer has named
  the owner, the changes that may be sent go out by themselves.
- What was changed before the answer that names the owner is sent only when the browser's copy
  carries the same owner tag as that answer:
  - the same tag: the page goes on with what it shows, and only the keys changed meanwhile are
    sent. No other key is written, so newer values from another device stay on the server;
  - anything else (a copy made for another person, a copy without a tag, no copy at all): the page
    cannot tell who made the changes, because the person at the browser may have changed before
    the answer came. They are dropped, not sent, the store's settings become the server's, and
    the page takes the new values over (`onCopyReplaced`, `showReplacedSettings()` in
    `web/app.js`): the settings with an effect, the working directory, the "seen" marks and the
    editor tabs. An editor tab with unsaved changes stays open. When changes were dropped, one
    notice says that the settings were read from the server just now and that changes made before
    that were not saved ("seen" marks alone raise none, the page sets them by itself).

  A copy without a tag was written by an earlier release, or during an outage in a browser that
  had none. A change made while the first load is still on its way follows the same rule.

What the page does by itself at its start is no change of the person's: the version stamp of the
layout and the empty tab list are written only once the owner is known, and restoring the editor
tabs writes nothing, so tabs that could not be opened again during the outage are not saved as
closed.

Limit: during an outage of the first load the page shows the browser's copy, whoever is signed in,
until an answer names the owner. The copy keeps all the keys it had (the default folder and the
editor tabs among them), because the person it belongs to must still find their own settings
there. Signing out removes the copy.

### 2.6b The first-owner setup in a page that stays open

Before the first owner exists the server names the login as the settings owner; once the setup
token has been accepted the same login resolves to a person, and the owner tag changes. The page
that finished the setup is not reloaded, so without help its next write would be refused as
another person's and the store would stop on the very first screen. So `onBootstrapFinished`
(`web/app.js`) calls the store's `reidentify()`: everything pending and queued is dropped, the
owner and a stop are forgotten, and the settings are loaded again for the owner the server names
now. What the page saved before the setup sits under the login key and is carried over to the new
person by 2.2 (the login key is the person's id). Only the page calls it, and only there. A page
open while an administrator adds its login as a person is not told: its next write is refused and
it shows the reload notice.

### 2.7 What a person or an administrator notices

- Settings, saved commands and recent folders follow the person across logins and browsers.
- Two people sharing one browser profile no longer see each other's saved commands or recent
  folders.
- A person added before this release whose settings were stored before they were added starts
  with default settings (rows written by their login before the link are not carried).

## 3. Tests

- `backend/services/person-settings.test.ts` (database level): key resolution for each case,
  carry-over (old row only, new row only, both, two logins of one person, a login with no
  person, a row written before the link, deletion not resurrected, rows of a removed person),
  bounds.
- `backend/foundation-person-settings.test.ts` (HTTP, its own `bun test` run): the routes keyed
  by the person in tunnel mode, the owner tag, the bounds.
- `web/settings-store.test.js` (the page's store): among others the first load without an answer
  (2.6a), for the same person, for another one, for a copy without a tag and without a copy.
- `web/person-lists.test.js` (page modules): two people on one browser, the import, the offline
  copy (never the lists), several tabs, the two-tab race, another person signed in.
