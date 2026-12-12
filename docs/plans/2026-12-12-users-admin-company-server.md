# Settings, Users for a company server (slice U1)

## In plain words

The owner of a DeckTerm server with several people can now do the everyday jobs in Settings, Users instead of calling the API by hand: link each person to their Unix account, give a member a folder to work in and take it away, and do both while adding the person. Each person's row says in words what they can do, and a refusal is shown as a sentence in the row where the button was pressed. Built on 12 December 2026; it changes one read-only answer of the server and nothing about who may do what.

Words used here:

- **Per-user isolation**: the mode in which each person's shells run under their own Unix account (`DECKTERM_OS_ISOLATION=1`, `docs/security-model.md` section 4).
- **Link**: the record that ties a DeckTerm person to one Unix account. Only the owner manages links, through the routes under `/api/os-mappings`.
- **Folder**: a registered root. "Given" means the person holds both the right to use it (`root.use`) and the right to open terminals in it (`terminal.create`).

## Why

Before this slice the screen had a list of people and a raw list of capability rows. Giving a member a folder meant adding two rows by capability name and root ID, the root IDs had to be read from an API answer, and a Unix account could be linked only with `POST /api/os-mappings` by hand. A member without a folder read a sentence with an internal ID and "An admin can grant it in Setup". On a narrow Settings window the table ran off the right edge.

## What the owner sees

1. **Unix account**, under each person (owner only, isolation on): "Not linked" with a field and **Link**, or "Linked to <account>" with **Suspend**, **Reactivate** and **Remove link**. Suspend and Remove link ask first and say that the person's sessions end. If the account changed on the server or no longer meets the rules, the row says which rule.
2. **Folders**, under each member: one line per folder in words ("Can open terminals in projects", "Can use the files in data, but cannot open terminals there"), **Take away** on each, and a folder choice with **Give folder**. Owners and administrators read "Can open terminals in every folder". The old capability list stays under "Individual permissions (advanced)".
3. **Adding a person**: both add forms can give the first folder and, for the owner with isolation on, link the Unix account. If a later step fails the person stays added and a note says which step did not happen and how to do it from their row.
4. **Refusals**: the sentence appears in the row, below the buttons that were pressed. Every eligibility rule of a Unix account has its own sentence (no such account, system account, not in the allowed group, and so on).
5. **A colleague without a folder or a link** reads who gives it and where ("The DeckTerm owner or an administrator can give you a folder in Settings, Users"), when opening a terminal and in Files, Git and Search. No internal ID, no capability name.
6. **Fit**: below 720 px of panel width each person is a card; wider, a table in which a person and their section read as one block.

## Decisions

| Decision | Why |
| --- | --- |
| The Unix account part is shown only to an enabled owner, and only with isolation on | Only the owner may call the link routes; the page learns the mode from a new field of `GET /api/foundation/status`, `isolation.enabled`, which only an enabled owner receives. Everyone else's answer keeps exactly its keys. |
| "Give folder" is two grants in one action | The server keeps the two capabilities apart; the row shows a half-given folder in words and "Give folder" completes it. |
| Refusals in the row, successes as toasts | A person scrolled to the fifth row does not see a note at the top of the panel. |
| During an administrator's review the row's own Disable is hidden | The review already offers Disable; two buttons with one name confused. |
| The plain "no folder" sentence replaces the general capability wording for folders | A member cannot act on a capability name or a root ID; the owner acts on the folder's name in Settings, Users. Other capability refusals keep their words. |

## Files

- `web/users-admin.js`: the views (`buildFolderAccess`, `buildAccountView`), the row sections, the add-a-person steps (`describeInviteOutcome`), the link routes, refusals per row.
- `web/access-denied.js`: the sentences (no folder, link refusals, eligibility rules).
- `web/feature-guide.js`, `web/styles.css`: panel intro lines; the card layout and the sections, with existing tokens.
- `backend/server.ts`: `isolation.enabled` in the owner's status answer.

## Tests

`web/users-admin.test.js` (27 cases), `web/access-denied.test.js` (29), `backend/foundation-users.test.ts` (36; one new case for the status answer). Each new case fails without its change. One existing expectation changed on purpose: "missing_capability names the grant and resource" became "missing_capability on a folder says it plainly, without the grant name or the folder id", and the unreviewed-admin row no longer expects its own Disable.

The panel was opened in headless Chromium with mocked answers (isolation on, five people) at 1440 px, at the Settings window's default width and at 390 px: no page error, no column cut off. That look found what the unit tests had not been asked: the first version declared a top-level name twice across two page scripts, so the page script did not run at all; `web/bootstrap-scripts.test.js` ("classic scripts in index.html declare no clashing top-level names") catches it and is part of the gate.

One Codex review read the server change: the claim holds.

## Known limits

- Giving a folder is two requests; if the second fails the row shows the half state and "Give folder" completes it.
- "Take away" also removes the right to use a home folder that linking registered.
- The folder choice offers every registered folder, also another person's home folder under isolation. Unix permissions keep the person out, but the choice should not be offered: next step.
- The older "Invite user" form still asks for the Cloudflare issuer and subject.
- Not walked through against a real server with isolation on: the routes it calls are covered by their own tests and by the Alice-and-Bob suite, the screen by mocked answers.
