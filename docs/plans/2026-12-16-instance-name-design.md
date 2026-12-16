# Say where you are: the instance name (design note)

Status: on `dev` since 16 December 2026 (built in the night before; one independent review, its cures are in). Delivery record:
[2026-12-16-instance-name.md](2026-12-16-instance-name.md).

## What the person gets

Every DeckTerm looked the same and every tab was called "DeckTerm". With a development server, production and a
company server open side by side, a command could go to the wrong one. An optional setting,
`DECKTERM_INSTANCE_NAME` (for example `dev`, `OVH` or `Company`), now names the server:

- the browser tab title reads `dev · DeckTerm`, and `(2) dev · DeckTerm` while two sessions wait for the person;
- on a desktop a quiet label stands beside the brand mark in the toolbar;
- the tools sheet and the Sessions sheet show the name under their titles. This is the place a phone shows it: on a
  phone the toolbar label gives way to the tabs, and an installed web app shows no tab title.

Without the setting the page looks exactly as before, and the status answer has no new field.

## Decisions and why

- **The name rides on `GET /api/foundation/status`, never on `/api/health`.** The page already loads the status
  answer at start, and it sits behind the same sign-in as the rest of the page. `/api/health` is answered without
  sign-in; a name such as `Company` says whose server it is, so it stays out of that answer (comment in
  `getFoundationStatus`, test in `backend/health-route.test.ts`). No new route and no new request.
- **The name is checked, not trusted.** `readInstanceName` in `backend/startup-config.ts` trims it and accepts at most
  32 characters with no control or invisible formatting character (Unicode Cc and Cf, the line and paragraph
  separators): such a character could make one name pass for another. Any other value gives no name and one start-up
  warning, never a refusal, and the warning does not repeat the value. The page checks the name again with the same
  rules (`web/page-title.js`) and draws it with `textContent` only.
- **The waiting count comes from the existing count.** The title uses the needs-you count the Agents chip already reads
  in `renderAgentsOverview`, so there is one source and no new poll. A hidden tab gets the count through the
  server's change signal, so the title changes while the tab is in the background.
- **The name outlives the brand mark.** The mark is decoration and the name is information. When the tab strip is short
  of room, `planToolbarBrand` (`web/toolbar-layout.js`) hides the mark first, then draws the name compact (44 px with
  an ellipsis; the full name stays in its tooltip and the tab title), and hides the name only when that keeps the tabs
  in one row. A first version let the name give way together with the mark; the night's QA found that the name was
  then gone exactly when several sessions were open.

## Left out on purpose

- No field in Setup: the name is set in the settings file or the unit, like the other server settings.
- No colour or state ink for the label: it is quiet chrome, in the neutral tokens (`web/design-tokens.test.js`).
- The Compose sheet shows no name, and push notifications do not carry it.
