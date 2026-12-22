# Add a colleague in Cloudflare Access mode (delivery record)

Design: [2026-12-22-access-add-colleague-design.md](2026-12-22-access-add-colleague-design.md). Built on
`feature/access-add-colleague`.

## Slices

1. **Server, adding a person.** `POST /api/users` in Cloudflare Access mode: an absent or empty issuer means the
   configured team name; a different one is still `issuer_mismatch`. The stored issuer is always the configured one.
2. **Server, the status answer.** `backend/services/account-notice.ts` (new, `needsAccountNotice`), called from
   `getFoundationStatus` in `backend/server.ts`: `auth.notInvited: true` only in the one state the design names.
3. **Page, the card.** `web/workspace-launcher.js`: `planLauncherSetup` plans a "not-invited" card from the status,
   `renderWorkspaceLauncher` draws the ID in a code element with Copy (the sign-in page's words when the copy is
   refused) and Reload; `copyText` is the copy helper. `web/app.js` passes the copy handler.
4. **Page, the refusals.** `web/access-denied.js`: `notInvitedFromStatus` and `setCallerNotInvited`; with the flag
   the folder refusals say the person needs an account. `web/app.js` sets it from the status answer.
5. **Page, the form.** `web/users-admin.js`: "Add a person" with "ID from Cloudflare Access", a hint line, and
   `buildAccessInvitePayload` (no issuer; an empty ID is refused before sending). Sentences for the form's four
   refusals without one.
6. **Docs.** Section 1.8 of `docs/install-dedicated-server.md`, `CHANGELOG.md`, this pair.

## Tests

- `backend/services/account-notice.test.ts` (new, in `test:unit`): the one true case, and false for the legacy
  bypass, tunnel mode, before bootstrap, a company sign-in, legacy or tunnel actor, a known person, a disabled known
  person and an identity conflict.
- `backend/foundation-users.test.ts`: a member added with no issuer and with an empty one is stored under the
  configured team name; with no team name configured the answer is `issuer_not_configured`; the mismatch test stays.
- `backend/foundation-isolation-revocation.test.ts`: over HTTP with signed tokens, an unknown person gets
  `auth.notInvited` and `auth.user` null; the owner, a known member and a disabled member get no such field.
- `web/workspace-launcher.test.js`: the card's model with the flag, none without it, for a known person or before
  bootstrap; the rendered ID, Copy (worked and refused) and Reload; hostile values stay text.
- `web/access-denied.test.js`: the account sentence for a terminal and a folder with the flag, the folder sentences
  without it.
- `web/users-admin.test.js`: the form, the payload without an issuer, the early refusal, the sentences.
- `scripts/build-assets.test.ts`, `bun x tsc --noEmit`, `bun run typecheck:scripts`.

## Looked at in a browser

- On a private instance: the form and a real add with no issuer in the request (the row is stored under the
  configured team name); with forced answers for a person without an account: the card at desktop and phone
  width, Copy, Reload, and the sentence when they try to open a terminal.

## Not proven yet

- The browser suite was not run for this change, and the card was not seen behind a real Cloudflare Access.
