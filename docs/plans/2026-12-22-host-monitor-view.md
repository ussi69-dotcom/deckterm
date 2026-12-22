# Host monitor, slice 2: the Monitor window with charts over time (delivery record)

Design: [2026-12-22-host-monitor-view-design.md](2026-12-22-host-monitor-view-design.md). Built on
`feature/host-monitor`, on top of slice 1 ([2026-12-22-host-monitor.md](2026-12-22-host-monitor.md)).

## What was built

1. **uPlot 1.6.32 (MIT) in the asset build.** `scripts/build-assets.ts` copies its script and stylesheet into
   `web/assets/` under versioned names, with the licence text, an entry in `third-party-inventory.json` and in
   `THIRD_PARTY_NOTICES.md`, and the source in `docs/asset-sources.md`. It needs no `eval` and runs under the
   page's content security policy.
2. **`web/host-chart.js`.** The only code that talks to the library: `planChart` turns series, limits and a range
   into the library's options (straight segments, a band between minimum and maximum, gaps kept as gaps, dashed
   limit lines, one dash pattern per card), and `createChart` draws, follows the size of its element, shares one
   cursor between charts and cleans up after itself.
3. **`web/host-monitor-data.js`.** The pure part: which history keys and which tier a range needs, groups of at
   most 16 keys per request, merging the answers, the value under the cursor, axis tops that grow at once and
   shrink only with a new range, the wording of the state line, the tiles, "n/a" for anything not reported.
4. **`web/host-monitor-view.js`.** The view: state line with the quiet switch, the controls (cards, summary or
   one card; seven ranges; the resolution in words; the time under the cursor), one tile per card, four GPU panels
   and three for the server, an enlarged panel, and the states of the design (paused, pausing, no fresh data,
   example data, no cards, a card that disappeared). It asks for the summary every sample interval and for the
   history as often as its tier gets a new point, never again while the last answer of that kind is still on its
   way, and nothing while the page is hidden.
5. **`web/app.js`, `web/surface-windows.js`, `web/navigation-surface.js`, `web/feature-guide.js`,
   `web/index.html`.** The surface: a movable window of 960 x 680 on desktop, a full-height sheet on phones; the
   action "Monitor" in More, in the layout editor and in the command palette; the guide lines. The view exists only
   while its surface is open.
6. **`web/host-monitor.js`.** The toolbar strip now says whether the host monitor answers this person. Only then
   is the Monitor offered, are the GPU figures buttons that open it at their panel, and are the CPU and RAM chips
   ways in. A missed poll changes nothing; a refusal or a monitor that is off takes the offer back.
7. **`web/styles.css`.** Nine chart tokens (eight cards and the summary line) and the Monitor's own blocks, laid
   out by the width of the window itself (container queries).

## Decided while building

- **A server with the monitor on and no cards gets the Monitor too.** It shows one line, "No cards on this host",
  and the server's own three charts. The toolbar has no GPU group there, as before. With the monitor off, which is
  the default, nothing changes anywhere.
- **The state line is the first line of the view**, not part of the window's title bar: the phone sheet has no
  title bar, and one place is enough.
- **The phone sheet uses Setup's frame** and so appears and closes without sliding.
- **The view follows the server's sample interval from its first answer.** Its first pause is planned before the
  server has said the interval; the timer is set again when the answer comes.
- **The quiet switch is sent even when the window closes right after it was pressed**, with a deadline, so that a
  request that hangs gives the switch back.
- **A summary and the parts of one history answer may run side by side**; nothing is asked for again while its last
  answer is still on its way.

## Tests

- `web/host-chart.test.js`: the options handed to the library (bands, gaps, limits, dash patterns, axis ranges),
  resizing, the shared cursor, cleaning up. The library itself is not tested.
- `web/host-monitor-data.test.js`: tiers, key groups, merging, cursor values, axis tops, wording, tiles for one to
  eight cards.
- `web/host-monitor-view.test.js`: the requests and their pace on an injected clock, ranges, picking a card, the
  enlarged panel and Escape, the quiet switch with its question, every state of the design, a hidden page.
- `web/host-monitor.test.js`, `web/surface-windows.test.js`, `web/navigation-surface.test.js`,
  `web/feature-guide.test.js`: the offer, the chips as buttons, the window's settings, which sheets close each
  other, the action only while it is offered.
- `scripts/build-assets.test.ts`: the vendored files, their names and the inventory.
- `tests/host-monitor-view.spec.ts` (browser, the development instance, fixed answers): a figure opens the window
  at its panel; the action in More; four tiles and seven panels with their canvases; a range change asks for that
  range; the quiet switch asks first; closing by button and by Escape ends the requests; the CPU and RAM chips; a
  server without the monitor; the phone sheet.

## Not verified

- Real cards: every picture and test uses example or fixed data.
- A history of 30 days at full length in a browser (720 steps for every line) and its drawing cost.
- A touch tablet, a docked window, and a pass with a screen reader.

## Next

Who holds each card (process, container, engine and model), shown on the tiles and as its own view.
