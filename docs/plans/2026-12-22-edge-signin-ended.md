# The sign-in in front of DeckTerm has ended on an open page (delivery record)

Design: [2026-12-22-edge-signin-ended-design.md](2026-12-22-edge-signin-ended-design.md). Built on
`fix/access-session-ended`. Page files only; no backend file changed.

## What was built

1. **`web/api-client.js`.** Every same-origin `/api/` request carries `X-Requested-With: XMLHttpRequest`. A 401
   is announced as one of three window events: `deckterm:access-signin-ended` (Cloudflare Access wrote it; decided
   from the headers, so it is out before the caller sees the answer), `deckterm:signin-required` (as before) or
   `deckterm:unauthorized` (any other). `answeredByAccess(response)` is the test, also published as
   `window.ApiClient.answeredByAccess`.
2. **`web/access-denied.js`.** Five small rules without a page: `signInEndedNotice` (the two notices),
   `isEdgeSignInSource`, `endsSignIn` (which 401 means an ended sign-in), `signInNoticeCovers401` (when a refusal
   toast or the launcher's card must not repeat the notice) and `raisesSignInNotice` (once per page; again after it
   was closed only for something the person did).
3. **`web/reconnect-classify.js`.** `classifyReconnectFailure` takes `signInEnded`: a catalog 401 is then
   `"signin"` instead of `"blocked"`.
4. **`web/app.js`.** `edgeSignIn` is set, for good, from the status answer (`noteEdgeSignIn`). The two new events
   raise the notice (`showSignInEnded`, which now takes its words and its action from `signInEndedNotice`). A 401
   in `showRefusalNotice` and a 401 on a status refresh go to the one notice where it covers them. The terminal's
   reconnect check passes `signInEnded` for its catalog request.
5. **Guide and changelog.** Install guide, section 1.5, "When a Cloudflare sign-in ends"; `CHANGELOG.md`, "Fixed".

## Tests

- `web/api-client.test.js`: the header on every `/api/` request and on nothing else; the three announcements;
  which answers count as written by Access; the server's JSON answer wins over the header.
- `web/access-denied.test.js`: the two notices; the edge sources; the table of `endsSignIn`; a page that has just
  loaded keeps the old 401 sentence; the notice goes up once and comes back only for something the person did.
- `web/reconnect-classify.test.js`: the classification, and with the real `ReconnectingWebSocket` of `app.js`: a
  catalog 401 written by Access stops the terminal with the ended sign-in in every mode; any catalog 401 does where
  the person signed in at the edge; elsewhere a plain 401 keeps the locked-server overlay; a connected terminal is
  asked nothing.
- `tests/edge-signin-ended.spec.ts` (browser, the development instance): the answers of Access are forced in the
  browser. The header is on the page's requests; one notice with "Reload page" and no second toast; the open
  terminal still takes input; closing, a refused poll, a refused request; the reload; the same notice for a plain
  401 where the status answer names an edge sign-in; no notice and the old sentence elsewhere.

## Not verified

- A real Cloudflare Access in front of a signed-in page: the notice after a sign-out in another tab, that an open
  terminal goes on working, and that "Reload page" leads through the sign-in back to the terminals. This needs a
  browser that is signed in there.
- A sign-in that ends by time (see "Limits" in the design).
