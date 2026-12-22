# A total bound on a person's settings (delivery record)

Built on `fix/settings-store-bounds`.

## What is bounded

`PUT /api/settings` stores a person's page settings as rows of key and JSON text, under the person the login
resolves to (`person_settings`) or, where none does, under the login (`user_settings`). Until now only one request
was bounded: 200 keys, a key of at most 128 characters, a value of at most 16 KiB of JSON text, and the two lists
(saved commands, recent folders) with their own shape. Many requests with new keys could store without limit.

Now each owner, of either kind, holds at most `SETTINGS_MAX_KEYS_PER_OWNER` (200) keys and
`SETTINGS_MAX_TOTAL_BYTES_PER_OWNER` (256 KiB) of JSON text, counted like the bound on one value: the summed
JavaScript string length of each stored value's JSON text (characters, not UTF-8 bytes). Both constants are in
`backend/services/person-settings.ts`.

## The rule

`writeSettings` checks the bound inside its write transaction, after the list version check and before any row is
written. It reads the owner's stored rows, works out what the owner would hold after the request (keys added, replaced
and removed), and refuses with `settings_full` when that is over either bound **and** holds more keys or more text
than the owner holds now. Nothing of a refused request is written. So:

- a request that leaves no more keys and no more text than before is always written: a delete, a shorter value, a
  replace of the same size, or a delete and an add that together do not grow;
- an owner already over the bound (rows stored before the bound existed, or carried over from a login) can still
  delete and shrink, and cannot grow;
- a person's carried-over login rows (`carryOverLoginSettings`) are copied as before; the bound applies to what the
  write would leave.

The route answers the refusal with 400 and `{ error: "settings store full", reason: "settings_full" }`, like its
other bound refusals.

## Why these numbers

A real store holds tens of keys (window layout, dock, preferences, the two lists) and a few kilobytes; the two lists
at their own bounds stay well under the byte bound. The bound is far above that and far below what repeated requests
could store before.

## The page

`web/settings-store.js` sends changes in one batched PUT. A 400 used to be treated like any failed write: the batch's
values were kept and sent again with the next change, so one refused value made every later save fail as well, and
the person was not told. On `settings_full` the store now drops that flush's changes (its ordinary values are not
kept, its list steps leave the queue and the cached lists go back to the server's values), calls `onSettingsFull`
once and rejects the flush with code `settings_full`. `web/app.js` shows one toast (key `settings-full`): "Your
settings are full", with "This change was not saved. Remove saved commands or recent folders you no longer need."
Other 400 answers are handled as before.

## The status answer

In the same change, `GET /api/foundation/status` gives `bootstrap.expectedEmail` as null to a caller with
`auth.notInvited` (a verified Cloudflare Access sign-in without a DeckTerm account): `statusExpectedEmail` in
`backend/services/account-notice.ts`. Every other caller's answer is unchanged.

## Tests

- `backend/services/person-settings.test.ts`: the key bound, the byte bound (exactly at it is allowed), a replace
  that does not grow at the bound, deletes and shrinking writes over the bound, growing writes refused over the bound
  with the rows read back unchanged, for a person and for a login, and a refusal that leaves a list's version as it
  was.
- `backend/foundation-person-settings.test.ts`: over HTTP, a login and a person filled to the key bound get 400
  `settings_full` for one more key and GET shows none of it; after a delete the key fits.
- `backend/services/account-notice.test.ts`: `statusExpectedEmail` for both values of the flag.
- `backend/foundation-isolation-revocation.test.ts`: the person without an account sees every root without name or
  path, and `bootstrap.expectedEmail` null.
- `web/settings-store.test.js`: a full store's refusal is dropped, not sent again, the page is told once; another
  400 keeps its old handling.
