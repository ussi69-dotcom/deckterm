# Say where you are: the instance name (delivery record)

Design: [2026-12-16-instance-name-design.md](2026-12-16-instance-name-design.md). Built on `feature/where-am-i` and
joined into the night set `chore/night-all-check` (917538d).

## Files

- `backend/startup-config.ts`: `readInstanceName`, `INSTANCE_NAME_MAX_CHARS`, and the warning in
  `validateStartupConfig`.
- `backend/server.ts`: `runtime.instanceName` in `getFoundationStatus`, only when a name passes.
- `web/page-title.js` (new): `normalizeInstanceName`, `pageTitle`, `instanceLabelTitle`.
- `web/toolbar-layout.js`: `planToolbarBrand` (it replaces `shouldToolbarBrandGiveWay`).
- `web/app.js`: `noteInstanceName` fills the toolbar label and every `[data-instance-name]` line; the title is set
  where `renderAgentsOverview` reads its counts; the toolbar measures with the mark and the name shown in full.
- `web/index.html` (the label, the two sheet lines, the script), `web/styles.css` (tokens only),
  `docs/configuration.md` (the setting's row), `.env.example`.

## Tests

`backend/startup-config.test.ts` (the checks and the warning), `backend/health-route.test.ts` (the status answer
carries the name, health never; under company sign-in a caller without a session cannot read it),
`web/page-title.test.js` (new, in `test:unit`), `web/toolbar-layout.test.js` (the order mark, compact, hidden and
the one-row rule), `web/design-tokens.test.js`. Each new case failed before its code, except the company sign-in
case, which was already green because the route was behind the session gate.

## How to try it

Set `DECKTERM_INSTANCE_NAME=dev` in the instance's settings file or unit and restart it. Look at the tab title and
the toolbar on a desktop, then open the tools sheet on a phone. Make an agent wait for an answer in a background tab:
the title gets `(1)` in front.

## Not proven yet

- The title changing in a real background tab: headless Chromium reports every page as visible, so this rests on
  `telemetry-refresh.js` refreshing on the server's signal while hidden, which its tests cover.
- Once, on the first load after one start of a private instance, the browser got a 404 for `page-title.js`; a reload
  and every later start got 200. It was not reproduced. Without that file the page only loses the name.
- A name with a control character is refused by the unit tests only; the live start-up warning was checked with a
  name that is too long.
- Under company sign-in, a signed-in session that has no person yet (before the first owner) can read the name, as it
  can read the rest of the status answer.
