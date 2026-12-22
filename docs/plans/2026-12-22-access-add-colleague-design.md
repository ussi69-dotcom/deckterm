# Add a colleague in Cloudflare Access mode (design note)

Status: built on `feature/access-add-colleague`. Delivery record:
[2026-12-22-access-add-colleague.md](2026-12-22-access-add-colleague.md).

## The problem

The page did not tell a person without an account, and the owner had to type the team name.

A person who passed Cloudflare Access but had no DeckTerm account saw the normal empty workspace. Opening a terminal
or a folder was refused with the sentences for a member who has not been given a folder yet, which assume an
account. Nothing showed them the ID the owner needs to add them, although the status answer already held it. In
Settings, Users the owner's "Invite user" form asked for a provider, an issuer (the Access team name, typed by hand;
the page does not know it) and a subject. Four of the form's refusals had no sentence of their own.

Company sign-in already does this well: an unknown person gets a "not invited" page with their object ID and a Copy
button, and the owner's form is "Add a person" with no issuer field. This change brings Cloudflare Access mode to the
same shape.

## What the person gets

- A person who passed Cloudflare Access but has no account sees a card in the empty workspace: "You do not have a
  DeckTerm account yet", their e-mail, their ID with a Copy button, and Reload. Opening a terminal or a folder says
  that they need an account first, not that they lack a folder.
- The owner's form in Settings, Users is "Add a person": the ID from Cloudflare Access, e-mail, display name, role,
  and the existing folder and Unix account choices. No provider and no issuer field.
- The form's refusals `subject_required`, `subject_invalid`, `subject_is_email` (the form's own check, for a pasted
  e-mail address), `issuer_not_configured`, `issuer_mismatch` and `provider_not_supported` have plain sentences,
  next to the company form's own (`ERROR_SENTENCES` in `web/users-admin.js`).
- The install guide has section 1.8, "Add a colleague".

## Decisions and why

- **The card shows only values from the caller's own verified token.** It shows their e-mail and their ID, both of
  which the status answer already gave the caller (`auth.actor`). Nothing new is stored, and nothing about other
  people or the server is added to the answer. The values reach the page as text, never as markup.
- **The status field is computed on the server and is present only in the one state where an account is required
  and missing.** `auth.notInvited: true` is set by `needsAccountNotice` (`backend/services/account-notice.ts`)
  only for a verified Cloudflare Access actor, with the legacy bypass off, outside the one-person tunnel mode, after
  bootstrap, when finding the person gave no row and no identity conflict. In every other case the field is absent
  and every other mode's answer is unchanged. Reading the status adds no audit row.
- **The request no longer has to carry the issuer.** The stored issuer is always the configured team name
  (`CF_ACCESS_TEAM_NAME`), as company sign-in stores its configured issuer. A request without an issuer, or with an
  empty one, is added under the configured name. A request that names another issuer is still refused
  (`issuer_mismatch`), and the order of the other refusals is unchanged.

## Left out on purpose

- The person is still found by their identity (provider, team name and ID), never by e-mail.
- The refusal and audit reasons of the capability gates stay as they are (`missing_capability`). Only the sentence
  the page shows changes, and only when the status answer says the caller has no account.
- Company sign-in, its "not invited" page and its form are not changed.
