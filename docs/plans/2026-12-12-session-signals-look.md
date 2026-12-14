# Session signals look: implementation plan

This is the second half of one plan. The design (today's stylesheet and states, the token set, the state vocabulary,
type, motion, the "needs you" card, open points and risks, with every internal name explained) is in
[2026-12-12-session-signals-look-design.md](./2026-12-12-session-signals-look-design.md); read it first.

## Rules for every slice

- One slice, one reviewable change on its own `feature/look-*` branch, merged into `dev` only after the owner has seen
  its picture (slices marked "picture: no" merge after review alone).
- `bun x tsc --noEmit` and `bun run test:unit` green; every new `*.test.js` is added to `test:unit` in
  `package.json`. Changing an existing test needs the operator's explicit approval in review; slices are designed so
  that none has to.
- Never edit `web/vendor/`; never change a versioned file under `/assets/` in place; transient notices go through the
  toast service; a new action gets its line in `web/feature-guide.js`; IDE mode stays desktop only and phones keep
  sheets.
- Values come from the design's token table (section 2.1). A slice that changes a colour names the cluster it changes
  and leaves the others alone.
- Undo for every slice: revert its merge commit. No slice stores data, except slice 6 (one settings migration step,
  noted there).

## The pictures

Slice 1 adds an opt-in spec, `tests/look-screens.spec.ts`, modelled on the review-picture hook in
`tests/frontend-assets.spec.ts:40-47`: it is skipped unless `DECKTERM_QA_SCREENSHOTS` names a folder, and then
saves the scenes below. It runs against a **private instance** (spare port, its own short state folder, clean
environment) through `PW_BASE_URL`, never against the development or production service. Agent states are seeded with
copies of the seeds in `tests/agents-panel.spec.ts:41-62` (start marker, captured Claude screens from
`backend/fixtures/agent-screens/`, OSC 9 notifications), so no real agent runs. From slice 8 on an error seed is added:
`printf '\033]9;Build failed\a'`, which the server classifies as `error` (`backend/telemetry.ts:963-975`).

| Scene | Viewport | Content |
|---|---|---|
| D1-launcher | 1440x900 | no terminal open: the launcher |
| D2-agents | 1440x900 | four terminals seeded needs you, working, done, idle (and error from slice 8); Agents panel shown; one toast |
| D3-ide | 1440x900 | IDE mode: the Agents view, then the Source Control view with one modified file (two files: `D3-ide-agents`, `D3-ide-scm`) |
| D4-settings | 1440x900 | the Settings window |
| D5-palette | 1440x900 | the command palette open over D2 |
| D6-dialog | 1440x900 | the Setup panel open over D2 |
| P1-request | 390x844 | the needs-you terminal with quick replies and the summary chip |
| P2-sessions | 390x844 | the Sessions sheet with the seeded sessions |
| P3-tools | 390x844 | the tools sheet |
| P4-compose | 390x844 | the compose sheet |

File names: `look-sNN-<scene>-<viewport>-before.png` from `dev` before the slice and `...-after.png` from the slice
branch, for example `look-s02-D2-agents-1440x900-after.png`. For a motion slice the owner gets a short screen
recording of the named scene instead (`look-sNN-<scene>-<viewport>.webm`). A slice lists only the scenes it can
change.

## Slices in landing order

### Slice 1. Token layer with no visible change, size M, picture: no

- **Goal:** every new token exists with today's values, and today's properties are aliases of them, so later slices
  only change values.
- **Files:** `web/styles.css` (the `:root` block, `:4-29`); new `web/design-tokens.test.js`; new
  `tests/look-screens.spec.ts`; `package.json` (register the unit test).
- **What changes:** the `:root` block gains the colour tokens of design 2.1 set to **today's** values
  (`--surface-0` #0d1117, `--surface-1` #161b22, `--surface-2` #21262d, `--surface-3` #30363d, `--border`
  #30363d, `--border-strong` #484f58, `--text` #c9d1d9, `--secondary` #8b949e, `--muted` #6e7681, `--working`
  #58a6ff, `--done` #3fb950, `--error` #f85149, `--focus` #58a6ff, `--primary-fill` #238636,
  `--primary-fill-hover` #2ea043, `--primary-ink` #fff); today's colour properties become aliases
  (`--bg-primary: var(--surface-0)` and the other three surfaces, `--border-primary: var(--border)`,
  `--border-hover: var(--border-strong)`, `--text-primary: var(--text)`, `--text-secondary: var(--secondary)`,
  `--text-muted: var(--muted)`, `--accent-blue: var(--working)`, `--accent-green: var(--done)`,
  `--accent-red: var(--error)`, `--focus-ring: var(--focus)`, `--btn-green: var(--primary-fill)`,
  `--btn-green-hover: var(--primary-fill-hover)`); `--accent-orange` stays as it is.
  Tokens nothing reads yet are defined with their final values because they cannot show: `--needs`, `--offline`,
  `--border-subtle`, `--scrim`, `--font-ui` (today's body stack), the `--type-*`, `--weight-*`, `--space-*`,
  `--radius-*`, `--shadow-*`, `--z-*` (today's numbers), `--dur-*` and `--ease-*` tokens. `body` reads
  `var(--font-ui)`. None of the 14 names in design 2.2 is defined.
- **Must look identical:** everything, in every scene.
- **Verify:** new `web/design-tokens.test.js` (same parser approach as `web/styles-cascade.test.js`): every token of
  design 2.1 is defined once in `:root`; each old property resolves to the same colour as before (a table of
  today's values in the test); none of the 14 forbidden names is defined anywhere; no `--z-*` value differs from the
  number already used by the layer it names. `web/styles-cascade.test.js` unchanged and green. Screenshots: every
  scene before and after; a pixel comparison with the terminal canvas left out must report zero differing pixels.
- **Owner sees:** nothing (a one-line note that the groundwork landed).
- **Risk and revert:** a mistyped alias changes a colour; the pixel comparison catches it. Revert the commit.

### Slice 2. Neutral palette values, size S, picture: yes

- **Goal:** the page takes the demo's surfaces, borders, text, scrim and primary button.
- **Files:** `web/styles.css` (token values only, plus the six backdrop rules and the button rules `:109-121`);
  `web/design-tokens.test.js` (expected values); `web/index.html:10` and `web/manifest.webmanifest` (theme colour
  to the new `--surface-1` #12141b).
- **What changes:** `--surface-0..3`, `--border`, `--text`, `--secondary`, `--muted` take the demo values; the six
  backdrop values become `var(--scrim)`; the green New and primary buttons become the demo's light button
  (`--primary-fill` = `--text`, ink `--surface-0`). State colours do not change yet.
- **Must look identical:** layout, sizes, the terminal (its theme is untouched), every state colour, the IDE shell's
  hard-coded greys (they move in slice 3).
- **Verify:** token test updated to the new values and a contrast check in the same test (every text token against
  every surface token at 4.5 or more, computed with the design's formula). Screenshots: D1, D2, D4, D6, P2, P3.
- **Owner sees:** D2 and P2 before and after; told that IDE mode still looks old until slice 3.
- **Risk and revert:** a light primary button next to dark chrome is the most visible change; revert restores green.

### Slice 3. IDE shell colours to tokens, size M, picture: yes

- **Goal:** the IDE shell drops its separate VS Code grey palette and reads tokens.
- **Files:** `web/styles.css` (the IDE shell section from `:8978` to `:10594` and the git source-control section
  from `:10595`).
- **What changes:** the 126 literals of that section (`#999`, `#ddd`, `#fff`, `#1e1e1e`, `#858585`, blue tints)
  become tokens; the reads of `--bg-input`, `--bg-sidebar`, `--bg-selected`, `--accent-primary`,
  `--accent-blue-hover`, `--bg-hover-strong`, `--warning`, `--success` and `--font-mono` there are replaced by
  tokens (the warning reads become neutral per design open point 3; `--font-mono` stays as it is until slice 7).
- **Must look identical:** terminal mode; the IDE layout, sizes and sash positions.
- **Verify:** token test gains "no literal colour in the IDE shell section except inside `var()` fallbacks that
  slice 7 removes"; existing `web/ide-shell.test.js` and `tests/ide-shell-smoke.spec.ts` green. Screenshots: D3
  (both files).
- **Owner sees:** D3 before and after.
- **Risk and revert:** selection and hover contrast inside dense IDE lists; checked in the picture. Revert the commit.

### Slice 4. Toolbar, tabs, sheets, modals, palette and toasts to tokens, size M, picture: yes

- **Goal:** the remaining neutral and blue literals of the main chrome read tokens.
- **Files:** `web/styles.css`: toolbar (`:53-247`), tabs (`:248-880`), terminal container and tiles (`:881-1722`),
  toolbar rows with the tools sheet, Session Manager, Setup and task panels (`:1771-3485`), modals (`:4354`), command
  palette (`:4020`), toasts (`:5813`), compose sheet (`:6048`), surface windows (`:8101`).
- **What changes:** white overlays become `--surface-2` or `--surface-3`, dividers `--border-subtle`, blue tints
  that mean "selected" or "active" become `--surface-3` with a `--text` edge (the demo's selected row), links and
  focus `--focus`. Blue that means running or working stays on `--working`. Amber is not touched (slice 6).
- **Must look identical:** sizes and positions; every state colour; the 20 px desktop pane controls and 44 px touch
  controls.
- **Verify:** `web/styles-cascade.test.js` green (it covers the connecting chip, the Setup and Sessions windows and the
  helper textarea); end-to-end `tests/workspace-pane-ux.spec.ts`, `tests/mobile-regressions.spec.ts`,
  `tests/navigation-surface.spec.ts` green on the private instance. Screenshots: D1, D2, D5, D6, P2, P3, P4.
- **Owner sees:** D2, D5 and P3 before and after.
- **Risk and revert:** the widest slice by selectors; if review finds it too large, split it at the toolbar-rows
  section. Revert the commit.

### Slice 5. Git, file explorer, settings, admin, extra keys and keyboard-access colours, size M, picture: yes

- **Goal:** the last neutral literals move to tokens, including `web/interaction.css`.
- **Files:** `web/styles.css` (git panel `:6344` and `:6859`, file explorer `:3486`, extra keys `:3785`, settings
  and users admin `:10836-11330`, settings sheet `:11377`); `web/interaction.css` (22 literals).
- **What changes:** as slice 4. The Settings rules keep reading `--color-accent` (the Accent setting) until slice 6
  decides its options. The dead extra-keys toggle rule that reads three undefined properties (`:6837-6844`) is either
  given tokens or removed after checking that no element `#extra-keys-toggle-btn` exists in `web/index.html`.
- **Must look identical:** sizes; git status letters; diff line colours (green and red stay).
- **Verify:** token test gains "no colour literal left in `web/styles.css` outside `:root` except the allowed list"
  (search highlights, diff lines, git added and deleted, the reconnect overlay); `tests/git-panel.spec.ts`,
  `tests/file-explorer-surface.spec.ts`, `tests/settings-ui.spec.ts` green. Screenshots: D3-ide-scm, D4, P1.
- **Owner sees:** D4 and D3-ide-scm before and after.
- **Risk and revert:** low; revert the commit.

### Slice 6. Amber means only "needs you", size M, picture: yes

- **Goal:** amber disappears from every place in design 1.6 that does not mean an agent needs you.
- **Files:** `web/styles.css` (the uses listed in design 1.6); `web/terminal-colors.js:1-12`, `web/app.js:146-154`
  and `:184-195` (remove #d29922 and #ffa657); `web/settings-schema.js:18-33` and `web/settings-migration.js` (drop
  the "orange" accent, migrate a stored "orange" to "blue"; this is the one stored-data change in the plan);
  `web/app.js:8904-8914` (accent map).
- **What changes:** warnings become neutral text with a warning icon (design open point 3), the warning toast edge
  `--secondary`; the agent tab badge and the Sessions agent chip become neutral with the agent's name; paused progress
  `--secondary`; the Monitor tab label neutral with its "(Monitor)" text; git "modified" `--secondary` with its letter;
  `--accent-orange` is deleted. Needs-you places switch from the old amber literals to `--needs`.
- **Must look identical:** everything that already means needs you, apart from the hue step from #f0b429 to #f5a524.
- **Verify:** token test: "the only amber-family values in our stylesheets are `var(--needs)` and the search-highlight
  exception" (a list of amber hex and rgb triples checked); `web/terminal-colors.test.js` green (it checks stability,
  not the palette); `web/settings-schema.test.js` and `web/settings-migration.test.js` gain an "orange migrates to
  blue" case. Screenshots: D2, D4, P1, P2.
- **Owner sees:** D2 and P2 before and after, with the list of what lost its amber.
- **Risk and revert:** a working folder whose tab colour was amber gets another colour once. Revert the commit; a
  migrated accent stays blue (harmless).

### Slice 7. Type, size M, picture: yes

- **Goal:** two families, one scale, three weights.
- **Files:** `web/styles.css`; `web/design-tokens.test.js`.
- **What changes:** `--font-mono` is defined (the four `var(--font-mono, monospace)` reads now get JetBrains Mono);
  the three monospace stacks become `var(--font-mono)`; `body` gets `font: var(--type-body) var(--font-ui)`;
  sizes map per design section 4 (with `--type-micro` for dense chrome, pending open point 1); weights 700, 800 and
  bold become 600; timestamps, counts and `kbd` use the mono family with tabular figures.
- **Must look identical:** the terminal (its font and size are xterm settings); control sizes.
- **Verify:** token test: no `font-size` outside the token set except the 48 px overlay icon and `0`; no weight above
  600. `tests/navigation-surface.spec.ts` (tab label overflow and line height) green. Screenshots: all scenes.
- **Owner sees:** D2, D3-ide-agents and P2 before and after, plus the list of elements that shrank from the inherited
  16 px.
- **Risk and revert:** tab labels truncate earlier or later; revert the commit.

### Slice 8. One state model with Error and Offline, size M, picture: yes

- **Goal:** every surface computes the same six states, and an agent's error is no longer shown as Done.
- **Files:** `web/agent-overview.js` (a new error tier between Needs you and Done; labels "Error" and "Offline";
  summary counts and phone summary gain errors; tooltips unchanged); `web/terminal-colors.js` (one exported
  `sessionState(signals)` returning one of the six states or `null`, using the order of design 3.1);
  `web/agent-overview.test.js` and `web/terminal-colors.test.js` (new cases only); `web/feature-guide.js` (the
  "agents-chip" line names the error count).
- **What changes:** behaviour, with existing styles only: the new error tier shows with the existing red chip colours.
  Next visits Needs you, then Error, then Done, because an error is something to look at. Sorting moves from the raw
  tier number to an explicit rank table, so the new tier can take a new number and still sort between Needs you and
  Done.
- **Must look identical:** every session that is not in error.
- **Verify:** new unit cases: an unseen error with and without agentStatus gives the error tier; an unseen done still
  gives Done; sort order Needs you, Error, Done, Working, Idle; the phone summary text for one error; `sessionState`
  gives Offline while the connection is not connected whatever the agent says. Existing assertions (including
  `web/agent-overview.test.js:267` "● 1 · ✓ 2 · ◐ 1") stay as they are. Screenshots: D2 and P2 with the error seed.
- **Owner sees:** D2 and P2 with one session in error.
- **Risk and revert:** the tier numbers are used as `data-tier` in CSS and in `web/app.js:8485` and `:8545`, and
  `nextTarget` stops at the first tier above Done (`web/agent-overview.js:384`); the new tier gets the next free number
  (7) so existing numbers keep their meaning, and `nextTarget` reads the rank table. Revert the commit.

### Slice 9. State shapes in the lists, size M, picture: yes

- **Goal:** the Agents panel, the IDE Agents view, the Sessions sheet and dock and the phone summary chip show the
  demo's shapes.
- **Files:** `web/styles.css` (tier rules `:8357-8459`, Sessions rows `:2731-2865`); `web/agent-overview.js` (row
  markup: a shape element next to the glyph); `web/app.js:8176-8178`, `:8485`, `:8545` (Sessions rows).
- **What changes:** each status pill becomes the 12 px shape plus the coloured label (no tinted pill); the glyph
  (● ✓ ◐ ○) stays in the DOM as text and is visually hidden next to the shape, so screen readers and the existing
  tests (`tests/agents-phone.spec.ts:100`, `:122`, `:260`) keep working; the phone chip keeps its glyph text and gets
  state colours; Resume becomes a neutral action label.
- **Must look identical:** row heights within 2 px; the order of rows; the Next button (slice 11).
- **Verify:** `web/agent-overview.test.js` new cases on the shape element's state class; `tests/agents-panel.spec.ts`,
  `tests/agents-phone.spec.ts`, `tests/operators-panel.spec.ts` green. Screenshots: D2, D3-ide-agents, P2.
- **Owner sees:** D2 and P2 before and after, plus a crop of the six shapes at 200 percent.
- **Risk and revert:** the 88 px fixed pill width (`styles.css:8364`) goes; long project names get more room. Revert
  the commit.

### Slice 10. State shapes on tabs and the connection, size M, picture: yes

- **Goal:** a tab shows one state shape, and a lost connection is Offline, not red.
- **Files:** `web/styles.css` (tab signal and attention rules `:563-752`, connection `:3741-3783`, connecting chip
  colours `:11461-11483`); `web/app.js:12703-12750` (`applyWorkspaceSignals` sets one `data-state` from
  `sessionState`) and the tab markup at `:18242-18245`.
- **What changes:** the 8 px attention dot becomes the 12 px state shape; the agent badge keeps the agent name in
  neutral; "Running" for a plain shell is neutral without a shape; green for "responding" goes; a non-zero exit shows
  Error; reconnecting and disconnected show the Offline shape instead of pulsing or red; the toolbar connection dot is
  `--muted` when connected (design 3.4 item 8). Loops stay until slice 14.
- **Must look identical:** tab widths and the tab grid (`--desktop-tab-width`, `data-copy-fit` behaviour).
- **Verify:** `tests/navigation-surface.spec.ts`, `tests/workspace-signals.spec.ts`, `tests/reconnect-tab-status.spec.ts`,
  `tests/agent-status.spec.ts` green; a cascade-test case that the tab state shape is 12 px. Screenshots: D2 (tabs crop
  too), P1.
- **Owner sees:** the tab row of D2 before and after, at 1440 px and on the phone.
- **Risk and revert:** cramped tabs at narrow widths (design risk 4); revert the commit.

### Slice 11. The "needs you" look on Next and quick replies, size S, picture: yes

- **Goal:** the prompt bracket and the Needs you shape mark the places where DeckTerm already asks for an answer.
- **Files:** `web/styles.css` (Next `:8246-8269`, quick replies `:3965-3987`, Sessions agents bar `:8462`);
  `web/agent-overview.js:590-596` (label "Next request" when the target needs you, "Next done" when only done or error
  remain, disabled "Nothing needs you" as today); `web/feature-guide.js` ("next-agent" line);
  `web/agent-overview.test.js` (new cases).
- **What changes:** Next is amber only when a session needs you; the quick-reply row gets the bracket and the demo's
  answer-button look (number shown as `kbd`) while the agent waits, instead of the blue tint. Ctrl+Shift+X stays.
- **Must look identical:** which keys the chips send (`web/quick-replies.js` untouched) and when they show.
- **Verify:** `web/quick-replies.test.js` unchanged and green; new label cases in `web/agent-overview.test.js`;
  `web/feature-guide.test.js` green. Screenshots: D2, P1, P2.
- **Owner sees:** P1 first (he asked for the phone picture of the request first), then D2.
- **Risk and revert:** low; revert the commit. The full card with the question (F1) is not part of this slice.

### Slice 12. Top bar and brand mark, size S, picture: yes

- **Goal:** the toolbar takes the new button and spacing look and shows logo B's mark.
- **Depends on:** logo B merged into `dev` (its own branch places the mark in the toolbar and launcher). If logo B has
  already placed the mark, this slice only aligns spacing and colours.
- **Files:** `web/styles.css` (toolbar `:53-247`, `:1771` rows); `web/index.html:31-80` only if the mark needs a
  wrapper.
- **What changes:** toolbar height stays 48 px (design open point 8); the Agents panel toggle stays the first, top-left
  control (design open point 9) with the mark after it; the mark is one colour (`--text`), never amber; icon buttons 36
  px desktop, 44 px phone.
- **Must look identical:** toolbar order and height; `web/toolbar-layout.js` density behaviour.
- **Verify:** `web/toolbar-layout.test.js` and `tests/navigation-surface.spec.ts` green. Screenshots: D1, D2 (toolbar
  crop), P3.
- **Owner sees:** the toolbar crop. A different placement (for example the demo's toggle on the right) only as a
  second picture if he asks for it.
- **Risk and revert:** low; revert the commit.

### Slice 13. Overlays and sheets share one construction, size M, picture: yes

- **Goal:** modals, panels, sheets, the palette and toasts use one scrim, one radius family, one shadow pair and one
  header pattern.
- **Files:** `web/styles.css` (modals `:4354`, tools sheet `:1965`, task and Setup panels `:2474`, `:3016`, compose
  sheet `:6048`, settings sheet `:11377`, command palette `:4020`, toasts `:5813`, surface windows `:8101`).
- **What changes:** `--scrim` (already from slice 2), `--radius-md` for dialogs and `--radius-lg` for the top
  corners of phone sheets, `--shadow-modal` and `--shadow-float`, `--type-heading` titles with the close button in the
  same corner, `--space-*` paddings for these containers only. `z-index` values unchanged (design open point 4).
- **Must look identical:** what is inside each overlay; which element sits on top of which.
- **Verify:** `web/styles-cascade.test.js` (Setup and Sessions inside a window keep their chrome rules) green;
  `tests/keyboard-surfaces.spec.ts`, `tests/command-palette.spec.ts`, `tests/workspace-windows.spec.ts` green.
  Screenshots: D5, D6, P3, P4.
- **Owner sees:** D6 and P3 before and after.
- **Risk and revert:** low; revert the commit.

### Slice 14. Motion in CSS, size M, picture: yes (recording)

- **Goal:** three durations, three curves, no loops, no hover motion.
- **Files:** `web/styles.css`.
- **What changes:** the four endless loops go (design 1.5): the working pulse, the needs-input ring (it plays once,
  `--dur-glide` `--ease-out`, when the state class is added), the indeterminate progress loop (a still faint bar) and
  the connecting and reconnecting `pulse` (the Offline shape is enough); the nine `transition: all` hover rules lose
  their transition; overlay, palette and tile entry, the determinate progress line, press (scale 0.97) and focus (one
  2 px `--focus` outline, no transition) use the tokens per design 5.2.
- **Must look identical:** final states of everything; the connecting chip still appears after 0.4 s.
- **Verify:** a cascade-test case that no `animation` in our sheets has `infinite`; a case that the connecting chip
  still has its delayed `forwards` animation. Recordings: D2 while a session changes to needs you;
  D6 opening and closing; D5 opening.
- **Owner sees:** the three recordings.
- **Risk and revert:** someone used the pulse to see that an agent is alive; the Working shape replaces it. Revert the
  commit.

### Slice 15. Motion that needs script, size M, picture: yes (recording)

- **Goal:** state changes animate once per real change, toasts and sheets enter and leave smoothly, reconnecting shows
  its attempt.
- **Files:** `web/agent-overview.js` (the renderer marks rows whose state changed since the last render, keyed by
  session id); `web/app.js` (the same for tabs in `applyWorkspaceSignals`; the reconnect attempt number on the tile
  for the chip text; sheet open and close keep the sheet until its leave animation ends); `web/toast-service.js`
  (enter across 10 px, leave, neighbours move with `--ease-move`); unit tests for each pure part.
- **What changes:** design 5.2 rows "Session change", "Needs you" (trigger), "Phone request" (slide and scrim, no
  drag), "Toast stack", "Empty workspace", "Reconnecting".
- **Must look identical:** the refresh cadence of the lists (no animation on a refresh without a change).
- **Verify:** `web/agent-overview.test.js` new case: rendering the same sessions twice marks nothing; one changed
  state marks one row. `web/toast-service.test.js` new case for the leave sequence; existing cases green.
  `tests/reconnect-tab-status.spec.ts` green. Recordings: D2 state change, P3 sheet open and close, D2 toast stack.
- **Owner sees:** the three recordings.
- **Risk and revert:** a sheet kept in the DOM during its leave animation must not take taps (it gets `inert` at once).
  Revert the commit.

### Slice 16. Reduced motion, size S, picture: yes (recording)

- **Goal:** with reduced motion on, every adopted motion jumps to its final state, component by component.
- **Files:** `web/styles.css` (one `html.still` or media rule per animated component, replacing the five scattered
  blocks); `web/app.js` (sets the `still` class from `matchMedia("(prefers-reduced-motion: reduce)")` and its changes;
  turns `cursorBlink` off while it is set, if the owner agrees, design open point 6); `web/toast-service.js:469-472`
  (reads the class).
- **What changes:** reduced motion becomes complete and in one place; no blanket `animation: none`.
- **Must look identical:** final states, including the connecting chip, which must still become visible.
- **Verify:** cascade-test cases resolving, under the reduced-motion media, the connecting chip's final opacity
  (visible) and the absence of transitions on the overlays; a unit case in `web/toast-service.test.js` that a toast is
  removed at once with the class set. Recordings: the slice 14 and 15 scenes with reduced motion emulated.
- **Owner sees:** the same scenes as slices 14 and 15 with reduced motion on.
- **Risk and revert:** low; revert the commit.

## Order, dependencies and size

| Slice | Depends on | Owner sees a picture | Size |
|---|---|---|---|
| 1. Token layer, no visible change | none | no | M |
| 2. Neutral palette values | 1 | yes | S |
| 3. IDE shell colours to tokens | 2 | yes | M |
| 4. Main chrome literals to tokens | 2 | yes | M |
| 5. Git, explorer, settings, admin, extra keys, interaction.css | 2 | yes | M |
| 6. Amber means only needs you | 4, 5 | yes | M |
| 7. Type | 1 | yes | M |
| 8. One state model with Error and Offline | none (code), 6 for colours | yes | M |
| 9. State shapes in the lists | 6, 8 | yes | M |
| 10. State shapes on tabs and the connection | 8, 9 | yes | M |
| 11. Needs-you look on Next and quick replies | 6, 9 | yes | S |
| 12. Top bar and brand mark | 2, logo B | yes | S |
| 13. Overlays and sheets | 2, 4 | yes | M |
| 14. Motion in CSS | 10, 13 | yes (recording) | M |
| 15. Motion that needs script | 14 | yes (recording) | M |
| 16. Reduced motion | 15 | yes (recording) | S |

The owner's four approved parts map onto this order: colours and type are slices 1 to 7, agent states 8 to 10, the
"needs you" card's look 11, motion 14 to 16; slices 12 and 13 carry the top bar and overlays the demo also showed.

## Delivery record

- **Slice 1, 12 December 2026.** Landed with no visible change: eleven pictures (ten scenes) before and after differ in
  0 pixels, with and without the terminal areas. Where the plan and the stylesheet disagreed, the stylesheet won:
  `--z-bar` is `auto` (the toolbar sets no `z-index`), `--z-dialog` is 1000 (`.modal`), `--z-overlay` is 1200 (the
  command palette, which sits above dialogs today) and `--z-toast` is 1300; `--space-N` is N × 4 px for N in 1, 2, 3,
  4, 5, 6, 8, 10 and 12. The picture spec is `tests/look-screens.spec.ts` (opt-in, private instance only); it turns
  off Chromium's partial raster and fakes the server-load figures so that two runs of the same tree are identical. Its
  mask boxes cover whole terminals, so a window or sheet drawn over a terminal is inside a box: later slices compare
  with the boxes included as well.
- **Slice 2, 12 December 2026.** The surfaces, `--border`, `--text`, `--secondary` and `--muted` took the values of
  design 2.1, and the primary button became the light button (`--primary-fill` = `--text`, hover `--secondary`, ink
  `--surface-0`); state colours, the terminal theme and the IDE shell's greys are unchanged. Every text token reads at
  4.5 or more on every surface (lowest: `--muted` on `--surface-3`, 4.76; checked in `web/design-tokens.test.js`). Five
  more buttons already read `--btn-green` with white text, so only their text took `--primary-ink`: `.item-copy`,
  `.compose-sheet-btn-primary`, `.git-commit .btn-primary`, and in the IDE shell `.ide-scm-commit-btn` and
  `.ide-tasks-empty-action` (that one keeps a green-tint border until slice 3). Nine backdrops, not six, read
  `var(--scrim)`: the six of design 1.2 plus the command palette (desktop and phone) and the phone file-explorer
  backdrop; the token test checks that none keeps a literal. The theme colour (`web/index.html`, the manifest's
  `theme_color`) is #12141b; the manifest's `background_color` was left at #161b22. For slice 5: "Delete permanently"
  in the file-trash dialog (`.btn.danger`, red text from `web/interaction.css:216` on the button fill) reads 2.71:1 on
  the light fill (1.38:1 on the old green), still below 4.5. In the pictures the light New button is now the brightest
  thing in the toolbar, brighter than the needs-you chip.
- **Slice 3, 12 December 2026.** The IDE shell section and the git source-control section (from the `GIT SOURCE
  CONTROL` banner to the Settings window rules) hold no colour literal any more: 129 of their 130 literals became
  tokens, and `web/design-tokens.test.js` checks both sections, including `var()` fallbacks, and that none of the
  eight undefined names the slice replaces is read there. 97 of the 129 were dead fallbacks behind properties that
  are defined (`var(--text-secondary, #999)` and the like), so they became the token the property already gave and
  nothing changed on screen; four more sat behind `--accent-blue` or `--bg-primary` and took the token of their
  role (the current branch `--text`, the Start Worker fill and edge `--primary-fill`, the Replace ink
  `--primary-ink`). The undefined names took tokens by role: `--bg-input` `--surface-2`, `--bg-sidebar`
  `--surface-1`, `--bg-selected` `--surface-3` with a 2 px `--text` edge (the demo's selected row, so a selected
  task no longer looks like a hovered one), `--bg-hover-strong` `--surface-3` (the three replace buttons rest on
  `--surface-2` so the hover still shows), `--success` `--done`, `--warning` neutral (`--text` for the "too many
  files" banner, `--secondary` for the eligibility badge and the skipped results; the failed result reads `--error`),
  `--accent-primary` `--secondary` for the commit hash and `--text` for the active replace toggle, and the two blue
  primary buttons (Start Worker, Replace) became the light primary button. Git letters keep their meaning: added,
  untracked and renamed read `--done`, deleted and conflict `--error`. Git "modified" keeps #e2c08d, the one literal
  the token test allows, until slice 6 decides it (design open point 10). On the operator's decision the seven
  `--accent-blue` reads without a fallback moved too, by what they mark: the active activity-bar edge, the active
  sidebar action (the Explorer pop-out toggle) and the active editor-tab edge read `--text`; the two keyboard focus
  rings (activity items, tab close buttons) `--focus`; the diff tab's "±" `--secondary`, like the settings tab's
  gear beside it; the terminal sash's hover and drag `--border-strong`, like the sidebar sash. Nothing in either
  section marks working, so neither reads `--accent-blue` any more (checked by the token test). Only the two D3
  pictures change: the commit message box (#1e1e1e to `--surface-2`) and the active activity-bar edge (blue to
  `--text`); the other nine scenes differ in 0 pixels. Blue that still means "selected" in D3 comes from rules
  outside these sections: the active toolbar buttons and the active pane outline (slice 4), and the selected Agents
  row (the Agents panel section, which slice 4's file list leaves out and slice 9 touches only for its pills).
- **Slice 4, 12 December 2026.** The toolbar, tabs, terminal container and tiles, toolbar rows (tools sheet, Session
  Manager, Setup and task panels), command palette, modals, toasts, compose sheet and surface windows read tokens, and
  so do the Agents panel's selected row and its toolbar toggle: 171 declarations changed (139 held a neutral or blue
  literal, 30 read `--accent-blue`, one read the undefined `--border-color` with the old border grey, one dropped a
  dead `#3fb950` fallback behind `--accent-green`). Tokens were chosen by role: a control's resting fill
  `--surface-2`, hover and selected `--surface-3`, a card or divider edge `--border-subtle`, a text field's edge
  `--border`, a hover edge `--border-strong`, deep wells (code output, counts) `--surface-0`, the old near-opaque
  panel fills `--surface-1` (design 2.1), kicker labels and bullets `--secondary`, links and focus `--focus` (the
  three soft focus halos keep their look as `color-mix()` of `--focus`). Selected, pressed and active read
  `--surface-3` with a `--text` edge, also the Agents panel's selected row, the Agents panel toggle and the active
  tab (its blue glow became a 2 px `--text` top edge, as the IDE editor tab). The active pane's ring is `--secondary`
  (its blue glow dropped): clearly apart from an inactive pane's `--border` without being the loudest thing on the
  screen. Where one rule gives hover and keyboard focus the same look, hover stays neutral and keyboard focus keeps a
  `--focus` ring: `.launcher-row` and `.session-row` gained a `:focus-visible` rule; the font buttons and the pane
  detach button already had one. The info toast's edge, icon and action read `--secondary`. Kept on purpose, and
  listed with their owner in `web/design-tokens.test.js`: the tab colour fallbacks and the colour legend (slice 6),
  blue that means running, the "ports" tab signal and the info attention dot (slices 9 and 10), and white ink on the
  red close fills (slice 8). The terminal's own scrollbar (still the pre-slice-2 greys), the phone edge fades over the
  terminal and the input-method underline are drawn inside the terminal box, which this slice had to leave unchanged:
  slice 5 owns them, as the last neutral-colour slice, with its own picture check of the terminal box. Shadows made
  only of black wait for slice 13, and green, red, amber and purple are state colours. The token test checks every part
  for neutral or blue literals and `--accent-blue` reads outside that list, that the list does not go stale, that nine
  selected or pressed rules read `--surface-3` with a `--text` edge, the four focus rings and the active pane's ring.
  The surface windows have two parts: their banner holds only the workspace-row rules, and the window rules follow the
  Agents panel section. In the pictures the terminal boxes differ only at the active pane's ring and where the toast
  lies over a terminal (P1: 0 pixels). The Sessions button keeps its green tint, and the three end-to-end specs named
  above run after the merge.
- **Slice 5, 12 December 2026.** The git panel (both parts: the old panel rules and the lazygit layout), the file
  explorer, the extra keys, the Settings sheet and `web/interaction.css` read tokens by the slice 4 role rules: 73
  declarations changed and three were added. Selected, current and latched read `--surface-3` with a `--text` edge
  (the git file row, the timeline row, the active segmented button, the current branch, which gained an inset 2 px edge,
  the latched modifier key, and the open extra-keys toggle, which gained the selected fill); focus rings, links and the
  focused text fields read `--focus`; commit hashes, hunk headers and git icons read `--secondary`; the lazygit
  `.panel-active` ring reads `--secondary` like the active pane. Dead fallbacks went (`var(--accent-red, #ff7b72)`
  and the like became the token the property already gave), the undefined `--border-color` became `--border`, the
  file dialog's backdrop reads `--scrim` and its primary button is the light primary button. Git letters keep their
  meaning (deleted reads `--error`, added keeps its green), diff lines keep green and red, and git "modified" stays as
  it is for slice 6. The Settings and Users admin rules are unchanged: they keep reading `--color-accent`, and the
  one literal there (white ink on the Accent fill) waits for slice 6. Inside the terminal box the scrollbar, the phone
  edge fades and the input-method underline read tokens; in the pictures only the edge fades show (one colour step,
  the 14 px strips at both sides of the phone terminal), because headless Chromium hides scrollbars and no scene
  composes text. "Delete permanently" in the file-trash dialog is now a red danger button (`--error` fill, the white
  ink of the other red confirm buttons): 3.35:1, still below 4.5 until slice 8 decides that ink. The extra-keys toggle
  rule that read three undefined properties is removed: `web/index.html` has no `#extra-keys-toggle-btn` and no
  script creates one (`web/app.js` only looks it up with optional chaining). `web/design-tokens.test.js` now checks
  both sheets whole, including `@keyframes` and `@container` blocks: no colour literal outside `:root` except 149
  listed declarations, each with its owner (slices 6 to 13, or kept for good: diff lines, git added and deleted, the
  reconnect overlay), plus two kinds recognised by shape (black-only shadows for slice 13, `#000` in mask images).
  Twenty-six declarations sit in rules no slice's file list names; the operator assigned them to slice 8 (the Setup
  check colours and two error tints, 10), slice 12 (the Sessions button, server load chips and phone action bars, 9)
  and slice 13 (floating bars and the file editor's backdrop, 7). Ten more had no owner: touch scrolling (3) and the
  developer debug overlay (5) go to slice 13, the app panel's pills (2) to slice 8. The ten terminal-box entries that
  slice 4 handed to this slice are gone from slice 4's kept list.

- **Slice 6, 12 December 2026.** Amber now means only "needs you": outside the `--needs` definition neither sheet
  holds an amber-family value (checked in `web/design-tokens.test.js`: a list of amber hex values and rgb triples plus
  every literal with a hue from 25 to 60 degrees), and nothing reads `--accent-orange`. Lost their amber: the toast
  warning edge, icon and action (`--secondary`); the Setup warning badge and check label, the high-load server chip, the
  "Terminal too small" banner (it was red on a dark red fill, not orange: now `--text` on `--surface-2` with a
  `--border-strong` edge) and the session termination countdown (neutral `--text`, each with a warning sign: the text
  glyph U+26A0 in one new `::before` rule of seven selectors); the Users admin "Needs review" and "Suspended" badges and the account
  warning line (`--text`, with the same sign); the agent tab badge (`--text` on `--surface-3` with a
  `--border-strong` edge, the tab edge `--border`) and the Sessions agent chip (the same pill); paused progress
  (`--secondary`); the "(Monitor)" label (`--secondary`, its edge `--border-strong`); git "modified" in the old panel,
  the lazygit layout and Source Control (`--secondary` with its letter, the badge tint a 20 % `color-mix()` of it);
  the commit hash (`--secondary`); the launcher's Restore action, the paste size and the "no results" search count
  (`--text`; the search field's edge `--border-strong`); the owner role badge (`--text`); the debug overlay's edge and
  text; the folder icon in the file explorer (`--secondary`, it was #d9a441 and not in design 1.6); the connecting dot
  in the toolbar (`--offline`, as the token table says; slice 10 gives it its shape). The needs-you places read
  `var(--needs)`, their tints a `color-mix()` of it with the alpha they had: the tab attention dot and its ring, the
  needs-input chip and row edge in Sessions, the tier 0 pill, the phone summary chip and the Next button. Their text
  was #f7d27a, which the token table maps to `--needs` as well, so the text step is larger than the hue step: lighter
  yellow to amber, 9.2 to 9.8:1 before and 6.3 to 7.1:1 now. The palettes lost #d29922 and #ffa657
  without moving any other folder: the working-folder colour is the hash modulo the list length, so
  `web/terminal-colors.js` and its copy in `web/app.js` keep their ten slots, and the two slots that held amber and
  orange now hold fixed substitutes far from amber (amber to violet #a371f7, orange to light blue #79c0ff); eight
  distinct colours remain, and only a folder that hashed to one of those two slots changes colour, once
  (`web/terminal-colors.test.js` checks this against the old ten-colour list for 1,201 folder names, and that the copy
  in `web/app.js` holds the same slots). The tile-group list in `web/app.js` is picked by a running group index, so it
  keeps its seven slots too; its amber third slot is now violet #a371f7, which no other group slot uses. The tab
  gradient fallbacks and the colour legend show the first three slots (blue, green, violet): they stay listed, now as
  kept for good. In the pictures no tab dot changed.
  The Accent setting offers blue, green, purple and pink; `migrateDeprecatedStoreSettings` moves a stored "orange" to
  "blue" on every load (a no-op once moved), and both settings test files gained an "orange migrates to blue" case.
  The Users admin primary buttons (Add person, Invite) are the light primary button (`--primary-fill`, ink
  `--primary-ink`, 15.37:1, hover `--primary-fill-hover` in one new rule); they had white on the Accent fill. Accent colours where the Accent still shows (the active
  category edge, focused fields, the checked toggle with its `--surface-0` knob, the admin role badge's text on
  `--surface-2`): blue 6.66:1 as text and 7.53:1 under the knob, green 6.62 and 7.49, purple 5.01 and 5.67, pink 6.69
  and 7.56 (white ink would have read 2.53, 2.54, 3.35 and 2.51). Still amber: the needs-you places; the scrollback
  search highlight (`web/search-overlay.js`, the recorded exception); the terminal's own ANSI yellow and bright yellow
  (design 1.3); the vendored diff2html sheet under `/assets/` (its "changed" colours; a versioned file is never edited);
  Chromium's own focus ring, which is orange on Linux and shows on the Sessions sheet's close button, a control with no
  `:focus-visible` rule of ours. Kept list: the 38 entries owned by slice 6 (amber, git "modified", the Accent ink) and the four
  of the Next button (slice 11; it reads `--needs` now) are gone, the seven palette entries are kept for good, 107
  entries remain. One existing assertion entry was removed, with the operator's
  approval: `"--accent-orange": "#d29922"` in the token test's table of older names, because this slice deletes the
  property it pinned.

- **Slice 7, 12 December 2026.** Two families, one scale, three weights. `--font-mono` is defined in `:root` as
  "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace (every fallback the old stacks named, Menlo
  included), and every interface monospace stack reads it: 27 literal "JetBrains Mono" stacks, 3 ui-monospace stacks,
  6 `var(--font-mono, ...)` reads (the plan counted four; the sign-in page added two) and the 2 sign-in shorthands. The
  terminal's own stack (the rule that names "Symbols Nerd Font") is unchanged. **How the tokens are read.** Each step of
  the scale has a size token (`--type-micro-size: 11px` up to `--type-display-size: 23px`) and the pair token reads it
  (`--type-micro: var(--type-micro-size)/14px`), so every size is written once. Chrome reads the size token: in 323
  rules the old `font-size` line became `font-size: var(--type-<step>-size)` (micro 106, caption 98, small 65, body 22,
  lead 16, heading 10, display 6) and nothing else in the rule changed, so each rule keeps its own family, weight and
  line height and a form control keeps the browser's control face. Running text reads the pair through the shorthand
  and takes its line height: 18 rules (descriptions, intros, hints, notes, help, the file-name dialog's text) read
  `font: var(--type-<step>) var(--font-ui)` followed by `font-weight: inherit`, and 8 of them lose their own line
  height (1.35 to 1.5). The sign-in page's six shorthands read pairs before this slice and still do. Two sizes stay
  outside the scale: the 48px reconnect icon and the `0` that hides a tab badge in a narrow tab strip. `body` reads
  `font-family: var(--font-ui)` and `font-size: var(--type-body-size)`. **Micro and caption.** Sizes from 9 to 11.5 px
  take micro (11px) in 109 rules of dense desktop chrome (tab badges, counts, pills, kickers, IDE and git meta, the
  toolbar, Setup, Tasks, help, Users admin) and caption (12px) in the 7 rules that belong to a phone surface: the tools
  sheet kicker and button descriptions, the Sessions chips, the phone bar's tight labels, the extra keys under 400px,
  the compose sheet's history heading and the Users admin session table under 768px. **Weights.** 26 `700`, 5 `800`
  and 1 `bold` became 600. Headings, `strong` and `th` whose rule sets no weight keep the browser's bold (700). Ruling of 12 December: the goal's three weights is therefore not met for these fourteen rules yet; giving them `font-weight: var(--weight-strong)` is a visible change (700 to 600) and goes to the owner as its own picture with slice 8. Done with slice 8's pictures: those fourteen rules and two that set no size and so were not counted (`.session-row-title`, the `strong` that holds a Sessions row's name, and `.git-panel-header h3`) read `font-weight: var(--weight-strong)`, and `web/design-tokens.test.js` now fails when any rule for a heading, `strong`, `b` or `th` (by tag, or by a class the markup puts on one) leaves the weight to the browser.
  **Nothing shrank from the inherited 16 px.** `body` now sets 14px, so the two places that had no size of their own
  and read 16px before, the command palette's title and the Sessions row names, read `--type-lead-size` (16px); the
  pictures' type dump lists no element that was 16px by inheritance and is smaller now. **Mono with a weight above 400**
  (JetBrains Mono ships only weight 400, so the browser synthesises it, as before): `.sessions-available-badge`,
  `.tab-count`, `.tools-sheet-font-value` and its toolbar copy, `.git-file-status`, `.dimension-overlay`,
  `.ide-history-file-status`, `.file-item .file-git-status`, `.file-item .file-git-folder-count` (600) and
  `.agents-group-count` (500). **Tabular figures.** The keys (`.launcher-keys kbd`, `.command-palette-footer kbd`,
  `.command-palette-item-key`, `.help-content kbd`, `.git-shortcuts kbd`, `.dock-placeholder-action kbd`), the counts
  (`.tab-count`, `.sessions-available-badge`, `.agents-group-count`, `.git-file-group-count`, `.ide-scm-group-count`,
  `.ide-search-group-count`, `.ide-replace-file-count`, `.file-item .file-git-folder-count`,
  `.terminal-search-bar .search-count`) and the timestamps (`.item-time`, `.git-commit-date`) read the mono family with
  `tabular-nums`. JetBrains Mono's normal line height is taller than the interface font's, so the five count pills in a
  header (`.agents-group-count`, `.git-file-group-count`, `.ide-scm-group-count`, `.ide-search-group-count`,
  `.ide-replace-file-count`) take `line-height: 1` and `.tab-count`, `.terminal-search-bar .search-count`,
  `.item-time` and `.git-commit-date` take 1.15; rules with a line height of their own keep it.
  `web/design-tokens.test.js` checks that the scale has seven size tokens and each pair reads its size token, that every
  `font-size` reads a size token (or is `0` or the 48px icon), that every font shorthand is `inherit` or a pair token
  followed by `var(--font-ui)` or `var(--font-mono)`, that only the 18 running-text rules and the sign-in page read a
  pair, that no weight is above 600, that `--font-mono` is defined once, that no monospace stack is left outside
  `:root` and the terminal's rule, what `body` reads, that the palette title and the Sessions row names stay 16px,
  and the tabular places. **Where the plan and the stylesheet differ:** the stylesheet had 338 `font-size`
  declarations (plus 5 in `web/interaction.css`), not 328; the plan defines the tokens as pairs only, and the size
  tokens are added so chrome can read a size without the shorthand; `body` reads the size token, not the plan's
  `font: var(--type-body) var(--font-ui)`, because the shorthand's line height (20px) would change every box that sizes
  itself from the line height it inherits; `--font-ui` keeps today's stack (the design's `system-ui` first is not part
  of this slice); `--font-mono` keeps Menlo; and the token test's list of names the token layer must not define no
  longer holds `--font-mono` (thirteen names now, approved by the operator). In the pictures a control's box changes
  only where its size moved onto the scale (keys, the history scope buttons, the tools sheet descriptions) or a key
  turned mono (the palette's shortcut keys are up to 26 px wider, which cuts one more palette description at 1440px:
  "Show or hide the Agents panel").

- **Landing of slices 7 and 8, 13 December 2026.** The owner chose slice 7 with the smallest text at 11 px and the third
  group colour turquoise (`#39c5cf` in `GROUP_COLORS`, pinned in `web/terminal-colors.test.js`), and slice 8 with both
  parts (the lighter headings and the error state). They merged onto a `dev` that had moved: the rules that audit item
  R6 appended to `web/interaction.css` now read the scale, and of the audit trail's five rules that read a pair through
  the `font` shorthand, the three kinds of running text keep it (named in `web/design-tokens.test.js`) and the two
  labels read the size alone.

- **Slice 9, 13 December 2026.** The Agents panel and the IDE Agents view (one renderer, `renderAgentListHtml`), the
  Sessions sheet and dock, and the phone summary chip show the state shapes of design 3.1. **How a shape is drawn.**
  Only CSS, from the state tokens: a 12 px box whose `::before` and `::after` draw the dot, ring, half-filled ring,
  disc and the dark (`--surface-0`) check and cross, the geometry of the approved demo; the cross is two 1.5 px
  diagonal gradients of a 5 px square, because the demo's third element (an `<i>`) does not exist in our markup. An
  Agents row puts a `.state-shape state-<state>` element in front of its status, inside a new `.agents-row-state`
  wrapper, for the five states a row can have (Offline has no list row; its shape is defined for slice 10's tabs).
  A Sessions row draws the shape on its existing tier icon (`.agent-tier-icon[data-tier]`), whose glyph stays as text
  at font size 0 with its `aria-label`: the shared row builder (`web/session-actions.js`) is pinned byte for byte
  by a golden test, so this side is CSS only. In the Agents rows the glyph stays in the status as text and is clipped
  next to a shape (never `display: none`); a row without a state (↺ Resume, · Shell) shows its glyph, neutral, in the
  shape's place. **No pill.** The status lost its tint, border and fixed 88 px width; it keeps the pill's 20 px height
  and its column is at least as wide as "Needs you" (`calc(18px + 5em)` at 11 px), so the titles line up and get
  15 px more room (Agents panel 119 to 134 px, IDE view 159 to 174 px); every row height and the order of the rows are
  unchanged (measured in the page, D2, D3-ide-agents and P2). Labels read their state token (Idle `--muted`,
  Resume `--secondary`); the Sessions attention chips for done and error and the phone chip for done read
  `color-mix()` tints of `--done` and `--error` with the alphas they had, the phone chip gained an error colour,
  and the "running" chip of a plain shell is neutral (design 3.4 item 5). The Next button is unchanged. Two things in
  the stylesheet stay only because existing assertions pin them: the Needs you pill's tint and border
  (`[data-tier="0"].agents-row-status, .agent-tier-icon[data-tier="0"]`, pinned in `web/design-tokens.test.js`) are
  overridden by a later rule, not removed, and the Error status keeps the classes of the red Sessions chip (pinned in
  `web/agent-overview.test.js`), whose pill the same rule clears. The kept entries owned by slice 9 are gone with their
  literals: the 21 of owner "lists" and the three "running" entries of slice 4's list. `tests/look-screens.spec.ts` gained a
  row-box dump (`DECKTERM_QA_LOOK_ROWS=1`) and a "shapes-200" scene (the six shapes at twice the size). No motion.

- **Slice 10, 13 December 2026.** A terminal tab shows one state. `applyWorkspaceSignals` in `web/app.js` keeps the
  tab's signals (agent, screen status, unseen attention, whether the agent runs, a non-zero exit) and
  `applyWorkspaceConnectionState` its connection, and both call `applyWorkspaceTabState`, which sets one `data-state`
  on the tab from `tabState` in `web/terminal-colors.js`: slice 8's `sessionState` with a lost connection as Offline
  (`workspaceConnection` reads the panes as the tab's `.reconnecting` and `.disconnected` classes do) and a non-zero
  exit as Error, ranked below Offline and Needs you. A plain shell, also one that runs a build, has no state, and an
  `info` notification puts nothing on the tab (design 3.3). **The shape.** The 8 px attention dot became the 12 px
  state shape: the same element (`.tab-attention`) now also carries `state-shape state-<state>`, so slice 9's rules
  draw it; it keeps the corner it had (4 px from the top and the right) and stays outside the tab's grid, so the tab
  widths, the tab row height and the copy-fit stages are unchanged (measured in the page at 1440 px with five and ten
  tabs and at 390 px). Its accessible name is the state's word, and the tab's tooltip ends with "State: <word>". Needs
  you keeps its endless ring until slice 14, now tied to the state (`.tab[data-state="needs-you"]`); nothing else on a
  tab moves that did not move before. **Neutral badges.** The agent's name stays `--text` on `--surface-3` also while
  it responds (the green "responding" badge is gone); "Running", ports and worktree read `--secondary` on `--surface-3`
  with a `--border-strong` edge and the tab edge `--border` (they were blue and green). The Running dot is neutral and
  keeps its pulse until slice 14. A non-zero exit keeps its red tab edge, as a `color-mix()` of `--error`; the progress
  line reads `--working` and `--error`. **The connection.** A reconnecting or disconnected tab shows the Offline shape
  and no longer pulses, dims or turns its dot red. The toolbar's connection dot is `--muted` when connected (design 3.4
  item 8); while connecting, reconnecting or disconnected `web/app.js` gives it `state-shape state-offline`, so it is the
  dashed ring (its connecting pulse stays until slice 14); its glyph stays as text and it has `role="img"` with the
  status as its name. The connecting chip over a terminal reads `color-mix()` of `--surface-1`. **The live dot in
  the lists.** Slice 9 found the green "●" in front of every Sessions row (`.session-badge.active`) read like a second
  state next to the shapes; it reads `--muted` now, like the connected dot. The pinned `.tab-attention[data-kind=
  "needs-input"]` background stays in the sheet for the token test, but no element carries `data-kind` any more. The
  kept entries owned by slice 10 are gone with their literals: the 25 of owner "tabs" and the 12 tab entries of slice
  4's list. `tests/look-screens.spec.ts` gained a tab-box dump (`DECKTERM_QA_LOOK_TABS=1`), the "tabs" scenes (the tab
  row at 200 percent, the same page after its active terminal lost its connection, ten tabs) and empty working-folder
  fields in every picture.

- **Slice 11, 13 December 2026.** The places where DeckTerm already asks for an answer take the "needs you" look.
  **Next.** One pure function, `nextButton` in `web/agent-overview.js`, gives both Next buttons (the Agents panel and
  IDE view, and the Sessions sheet through `web/app.js`) their words: "Next request" when the session Next goes to
  needs you, "Next done" when only done or error sessions are left to visit, and the disabled "Next" with "Nothing needs
  you" as before; the title names the session and its state ("Go to api (needs you)"), and the accessible name starts
  with the visible label. The button carries `data-next-kind` ("request" or "done"). Amber follows the session Next
  goes to, not any session: when the one that needs you is the session in view, Next skips it (as before) and says
  "Next done" in neutral, so an amber button always leads to a request. The amber rule of `.agents-next-btn` is
  unchanged (pinned in `web/design-tokens.test.js`); a later rule makes `[data-next-kind="done"]` a neutral button
  (`--surface-2`, `--border-strong` edge, `--text`). The label does not wrap (`white-space: nowrap`). No Needs you
  shape was added inside the button: the slice's list of changes names only the amber, and the wider label already
  costs the summary room (see below). **Quick replies.** While the agent waits (the row's `data-state="waiting"`,
  decided by `web/quick-replies.js` as before, untouched) the row shows the prompt bracket of the approved look: an
  amber 2 px edge with an 8 px tick at its top and bottom, drawn as backgrounds in an 8 px transparent left border of
  the row. A negative margin moves that border into the extra keys' padding, so the chips keep their place, and a
  scrolling row never paints a chip over its own border; the edge fade of a row scrolled sideways keeps the first 8 px
  whole. The chips take the demo's answer-button look: `--surface-2` with a `--border` edge, `--text`, the small
  radius and medium weight, `--surface-3` when pressed; the menu numbers 1 to 3 are a `<kbd>` (made by
  `renderQuickReplies` in `web/app.js`; the chip's text, name and the key it sends are unchanged) drawn as a 22 px key
  in mono with `--secondary` ink, and a number chip keeps its 44 px width. While the agent is busy the chips keep
  their pill look and the number reads as plain text. The chips stay 44 px tall (design section 6 names 52 px on a
  phone; that question went back to the operator). Ctrl+Shift+X is unchanged. **Measured in the page** (CSS pixels,
  before and after): the Agents panel's Next 56 × 28 to 98.5 × 28 ("Next request") or 84 × 28 ("Next done"); with one
  of each state the summary next to it wraps onto three lines instead of two, so the panel's head grows from 56 to
  73.5 px and the rows below move down by 17.5 px (with "Next done" the head stays 56 px); the Sessions sheet's Next
  56 × 28 to 98.5 × 28, its agents bar 45 to 47 px (the summary wraps onto two lines); the quick-reply row 48 px tall
  before and after, chips 1 to 3 44 × 44 before and after, Enter, Esc, Shift+Tab and Ctrl+C 1 to 2 px narrower (the
  medium weight). The kept entries owned by slice 11 are gone with their literals: the three quick-reply entries and
  their owner "quickReplies". `tests/look-screens.spec.ts` gained the "answer places" scenes (the Agents panel's head
  with Next, the same when nothing needs you, the Sessions sheet's agents bar and the quick-reply row, at 200 percent,
  each with a `.boxes.json` of the measured boxes); P1 and the quick-reply scene now wait until the row shows that the
  agent waits (before, P1 caught the row while the agent's screen was being redrawn, which counts as "busy"), and the
  Sessions rows' folder line is hidden in every picture like the working-folder fields. No motion.

- **Slice 12, 13 December 2026.** The top bar takes the approved look's buttons, and nothing in it moves. **Icon
  buttons.** In the toolbar the icon buttons (the Agents panel toggle, Sessions, the completion-sound bell, Browse) and
  the phone's menu button are the demo's quiet tool button: no fill and no visible edge at rest (the 1 px edge stays,
  transparent, so no box changes), `--secondary` ink and `--radius-sm`. One rule, `.toolbar :where(.btn-icon)`,
  does it; `:where()` keeps it as weak as `.btn-icon`, so the hover rule (`--surface-3`, a `--border-strong` edge, `--text`) and every pressed
  or open rule still win: the shown Agents panel toggle, open Sessions and the bell's "always" mode keep `--surface-3`
  with a `--text` edge. The menu button's own rule took the same look (its hover reads `--surface-3`). The other
  toolbar buttons (New, the desktop actions with the IDE button, the phone-landscape actions), the working-folder field,
  the server load chips and the phone's bottom action buttons took `--radius-sm` (they had 8, 6 and 16 px); a pressed
  phone-landscape action reads the selected look instead of a blue tint. **The brand mark** reads `--text` (it had
  #e8eaf0); the launcher's lockup keeps `--secondary`, as logo B placed it. **Colours.** The Sessions button's green
  tint and its asymmetric corners were dead (the later `.btn-icon` rule hid them) and are removed; the server load
  chips read `--surface-2` with a `--border-subtle` edge (they were 3 and 5 percent white over the toolbar, within a
  few levels of those tokens); the phone's bottom action bar is one `--surface-1` surface like the toolbar (both its
  rules, the touch chrome and the narrow window; it was a gradient of the pre-slice-2 greys). Its black shadow waits for
  slice 13. **Sizes and spacing stay.** `--toolbar-height` stays 48 px (the measured toolbar is 65 px on a desktop and
  63 px on a phone, before and after: the tab strip reserves 52 px), the toggle stays first with the mark after it, icon
  buttons stay 36 px on a desktop, the toolbar's gap and side padding read `--space-2` and `--space-3` (the same 8 and
  12 px), and the session group keeps its 1 px gap. On a phone New and Sessions stay 44 px, but the menu button stays
  36 px and the bell 40 px: at 390 px with the agents chip the tab strip is 74 px wide, and 44 px for both would take
  12 px more from it (to 62 px); the question went back to the operator. **Measured in the page** (CSS pixels, before
  and after, `tests/look-screens.spec.ts` "toolbar boxes" and "top bar" scenes): every toolbar control's box, the
  toolbar's box and the tab strip's box are identical at 1440x900, 1024x768 and 390x844 (with and without the agents
  chip), on the launcher and with five tabs; five tabs at 1440 px are one row of 122 px tabs with the mark shown, at
  1400 px one row of 120 px tabs with the mark given way, as before. The kept entries owned by slice 12 are gone with
  their literals: the brand mark (owner "brand") and the nine of owner "topBar" (Sessions button 2, server load chips 2,
  the menu button's hover 1, the phone action bars 2, the phone-landscape pressed action 2). `tests/look-screens.spec.ts`
  gained the "top bar" scenes (the desktop toolbar on the launcher and with five sessions, the phone's top bar and bottom
  action bar, at 200 percent, each with a `.toolbar.json` of the boxes and colours) and the box files at the sizes
  above. No motion was added; the hover lift and the connecting pulse stay.

- **Slice 13, 13 December 2026.** Modals, the tools sheet, the task and Setup panels, the compose sheet, the Settings
  sheet, the command palette, toasts and the surface windows share one construction. **Scrim.** Every backdrop already
  read `--scrim` since slice 2; the file editor's backdrop (`.file-editor-modal`, a pre-slice-2 grey) reads it now
  too (inside a desktop window the editor still has none). **Radius.** Dialogs and panels read `--radius-md` (9 px):
  the modals (12 px), the tools sheet on a desktop (22), the task and Setup panels (18), the compose sheet (14), the
  Settings sheet on a desktop (24), the command palette (10), toasts and surface windows and the window snap preview (8),
  and the file-name dialog in `web/interaction.css` (12). A phone sheet's free corners read `--radius-lg` (16 px): the
  tools sheet's and the compose sheet's top corners (24 and 16) and the bottom corners of the command palette, which
  hangs from the top of a phone (14). The compose sheet floats on a desktop, so it takes `--radius-md` there. The task
  and Setup panels fill a phone below the toolbar and stay square. **Shadows.** Dialogs and panels read
  `--shadow-modal` (the modals, the tools sheet, the task and Setup panels, the compose sheet, the Settings sheet on a
  desktop, the command palette, the file-name dialog, and of the Files sheet and the file editor only their shadow:
  other branches change their order, so nothing else of theirs moved); the inset 1 px ring the palette, the Settings
  sheet and the Files sheet had stays after the shared shadow. Toasts, windows and the small floating things read
  `--shadow-float`: the tile close confirmation, the git overflow menu, the "Terminal too small" banner, the size badge,
  the scrollback search bar, the touch scrolling thumb (with its thin dark ring) and its jump button, the layout editor's
  drag ghost and the app panel; the window in front (`.surface-window.active`) lifts to `--shadow-modal`, as it had a
  heavier shadow before. **Headers.** The titles of the tools sheet, the task panel (and the Sessions sheet, which shares
  its rule), the Setup panel, the modals and the compose sheet read `--type-heading-size` (19 px, from 23 and 16 px; the
  Settings sheet's already did) with `--weight-strong`; each rule keeps its line height. The task and Setup headers put
  the close button (with the Board button beside it) in the top corner, as the tools sheet already did; the one-line
  Sessions, Settings and modal headers keep it centred. The surface window's title bar keeps its 12 px title: it is the
  window's 34 px drag bar, and a 19 px title would crowd it (a question for the operator). **Paddings.** Container
  paddings on the 4 px scale read `--space-*` (the modals' header, body and actions 16 px, the palette's host, header
  and results, the phone tools sheet, the file-name dialog 24 px, the 16 and 8 px parts of the compose sheet, the
  Settings header and the toast); the values off the scale stay (18 px in the tools sheet, task and Setup panels, 14
  and 10 px parts, the window title bar), so nothing inside an overlay changes size. **Measured in the page** (CSS
  pixels, `tests/look-screens.spec.ts` "overlays" scenes, before and after, at 1440x900 and 390x844): every overlay's
  box, every close button's box and every content area's size are unchanged; the tools sheet's header is 4.5 px lower
  (45.5 to 41 px, the title's line 25.5 to 21 px) on both sizes, and so are the task panel's and the Setup panel's on a
  phone (3.5 to 4.5 px), so their content starts that much higher and a little more of it fits; the modal and compose
  titles grow (18 to 22 px line) inside headers whose height the close button sets, so those headers keep their height;
  the task panel's close button moves up 36.5 px on a phone, into the header's top corner (the Setup panel's 1.5 px).
  Close buttons keep their sizes (36, 40 and 44 px icon buttons, the compose sheet's 32 or 44 px, the toast's 28 or 36
  px, the modals' text button). **No z-index moved** (design open point 4; `web/design-tokens.test.js` pins the overlays
  this slice touches, the file editor and the Files sheet left out on purpose). **Colours.** The kept entries owned by
  slice 13 are gone with their literals: the floating bars and the file editor's backdrop (7: the fullscreen exit button
  and the size badge read a 90 % `color-mix()` of `--surface-1`, the search bar's edges `--border-strong`, its buttons
  `--surface-2` and focus `--focus`), touch scrolling (3) and the developer debug overlay and panel (5: a `color-mix()`
  of `--surface-0`, its text `--done`, its close button `--error` with `--surface-0` ink). A shadow made only of black is
  no longer recognised by shape: every one left is listed, and seven are, under a new owner "open": the buttons' lift
  (`.btn`, its hover and press), the tile groups and the bars docked to an edge (the extra keys over the phone keyboard
  and the phone's bottom action bar, whose upward shadow `--shadow-float` cannot draw). They are not overlays, so the
  plan's pair does not name them; that question went back to the operator. `#000` in a mask image stays (it is opacity,
  never painted). No motion was added; the toast's entry, the window snap preview's and every other transition stay.
  `tests/look-screens.spec.ts` gained the "overlays" scenes (the overlays picture with a toast, the palette and the
  Settings window, the Help dialog D8, the phone Setup panel P5 and Settings sheet P6, a toast, the Settings window and
  the Help dialog at 200 percent, and the box files), and every picture hides the detail of a palette row that names a
  place (a session's folder, a file's folder).

- **Slice 14, 13 December 2026.** Motion in CSS: nothing loops for ever, ordinary hover does not move, and what
  moves reads the three duration tokens (`--dur-quick` 100 ms, `--dur-step` 160 ms, `--dur-glide` 240 ms) and
  the curve tokens. Only `web/styles.css` and, for the name dialogs, `web/interaction.css` changed; no script.
  **The four loops.** The working pulse is gone from the Running badge's dot and from the agent badge's dot (its
  `prefers-reduced-motion: no-preference` block held only that pulse and went with it); the connecting and
  reconnecting toolbar dot keeps the still Offline shape; progress with no percentage is a still faint bar across
  the tab (`width: 100%`, `opacity: 0.6`, the old reduced-motion look); their keyframes (`tab-running-pulse`,
  `tab-progress-indeterminate`, `pulse`) are deleted. A working session is still told apart from an idle one by
  its shape (the half-filled ring against the empty ring, slice 10), as the recordings show. **Needs you rings
  once**: `.tab[data-state="needs-you"] > .tab-attention` plays `tab-attention-ring` one time with
  `--dur-glide` and `--ease-out` when the tab's state becomes Needs you; the endless declaration is gone. With the
  operator's approval the one expected value in `web/design-tokens.test.js` that pinned the endless ring now pins
  the once form, and that test is named "the tab's state shape adds no motion except the Needs you ring, which
  plays once". Measured in the page (a probe listening for `animationstart`, not product code): over 10.5 s after
  a session turned to Needs you, while a shell printed five lines a second, the ring started once; in that time the
  page set that tab's state 8 times (48 times across the six tabs). It does not replay because
  `applyWorkspaceTabState` keeps the tab element and sets the same class again within one task. **Hover.** All
  nine `transition: all` rules lost their transition (`.btn`, `.btn-icon`, `.tab-close`, the pane close and
  detach buttons, `.clipboard-close`, `.panel-refresh` and `.panel-close`, `.git-file-diff` and
  `.git-file-stage`, `.app-panel-close`, and `.tab-dot`, which is not a hover rule but faded the group colour:
  a state shows at once, on the operator's decision); the hover looks, including the 1 px lift of `.btn` and
  `.btn-icon`, now change at once. **Press**: `.btn` and `.btn-icon` scale to 97 percent while pressed, with
  the individual `scale` property and `transition: scale var(--dur-quick) var(--ease-move)`, so the hover lift (a
  `transform`) never animates. **Focus**: every focus ring was already a 2 px `--focus` outline or ring, and no
  transition reaches one any more (the pane buttons and the git file buttons transitioned theirs through `all`).
  The seven focus rings drawn as a box shadow stay as they are and are not merged into one outline rule (the
  operator's decision: that would change their look, not their motion). **Entering things** (`--dur-step`,
  `--ease-out`; the backdrop fades in with `scrim-in`, the box fades in from 6 px below with `overlay-in`, the
  palette drops in from 6 px above with `palette-in`; only the first frame is written, so each ends on its own
  look): the modals and their backdrop (`.modal`, `.modal-content`), the command palette and its backdrop, the
  Setup panel and the Tasks panel with their backdrops where they are overlays (a phone), the file-name dialogs and
  their backdrop, and every movable window (`.surface-window`): the Setup panel, Tasks and Settings, which open as
  windows on a desktop, and also Files, Git and the editor, a window restored when the page loads and a window shown
  again after IDE mode; the operator chose all windows, because every window shares one construction. Inside a
  window the Setup and Tasks panels do not enter again, and the Sessions sheet, which shares the task panel's
  classes, is left to slice 15's sheet motion. An overlay still closes at once (leaving needs script, slice 15).
  **Reduced motion.** One new `@media (prefers-reduced-motion: reduce)` block in `web/styles.css`, after the
  rules it stops, names each of those entering selectors (`animation: none`) and the two button classes
  (`transition: none`), and `web/interaction.css` has one for the name dialog and its backdrop; slice 16 replaces
  both. The five reduced-motion blocks that were there before are unchanged; one of them still stops the ring.
  **Retimed**: tile entry `--dur-step` `--ease-out` (was 0.2 s ease-out), the progress width `--dur-step`
  `--ease-move` (was 0.3 s ease), the connecting chip `--dur-quick` `--ease-out`, still delayed 0.4 s with
  `forwards`, so it still appears after 0.4 s. **Done here from the entries above that said "stays until slice
  14"**: slice 10's ring, Running pulse and connecting pulse; slice 12's hover lift stays, now as a jump; slice 13's
  toast entry, the window snap preview, the settings toggle and the app panel's slide stay for later slices. No
  script waits for an animation or a transition: `web/*.js` has no `animationend`, `transitionend` or
  `getAnimations`; the toasts remove themselves on a 160 ms timer after their own unchanged leave transition, and
  `TILE_CONFIG.ANIMATION_MS` is never read. `web/styles-cascade.test.js` gained eleven cases: no `animation` in
  either sheet loops, the three pulses and the indeterminate slide are gone, the ring plays once from one rule that
  the reduced-motion block still stops, the connecting chip keeps its delayed `forwards` animation, no
  `transition: all` is left and the eight hover rules have no transition, the tab dot has none, the press scale,
  no transition on a focus ring, every retimed or new motion reads only the tokens, and under reduced motion every
  new entry has no animation and the two buttons no transition. Recordings (the owner sees GIFs, before on the
  left): D2 while a session changes to Needs you (also at a quarter of the speed), D6 (the Setup window) opening
  and closing, D5 (the command palette) opening; they were made before the operator's decisions, which change
  nothing they show.

  **Follow-up, not in this slice.** 21 rules still fade a hover colour with durations written as numbers (0.1 to
  0.2 s): `.tab`, `.tile`, `.toolbar-action-btn`, `.ek-btn`, `.clipboard-item`, `.item-copy`, the git
  list items (`.git-file`, `.git-commit-item`, `.git-branch-item`, `.git-stash-item`, `.git-stash-action`),
  `.git-commit .btn-primary`, `.fullscreen-exit`, the IDE activity and sidebar actions, `.settings-toggle`,
  `.tools-sheet-layout-chip`, and four buttons that also lift 1 px over 0.2 s on hover: `.tools-sheet-edit-layout`,
  `.tools-sheet-layout-toggle-btn` with `.tools-sheet-layout-action-btn`, `.tools-sheet-btn` and
  `.mobile-action-btn`. A later change drops the four lifts' transitions and either drops the colour fades or
  times them with `--dur-quick`.

- **Slice 15, 13 December 2026.** Motion that needs script. **Phone sheets** (design 5.2 "Phone request"): the
  tools sheet, the Sessions sheet, the compose sheet and the Settings sheet slide up from the bottom of a phone while
  their scrim fades in (`--dur-glide`, `--ease-out`) and slide back down while it fades out (`--dur-step`,
  `--ease-in`); no drag. A sheet is still closed by its `hidden` class at once, so every "is it open?" check in the
  page and in the tests sees it closed straight away; a new module, `web/sheet-motion.js`, keeps it drawn with
  `is-leaving` until its leave animation has played. The leaving sheet gets `inert` in the same task and
  `pointer-events: none`, so the terminal under it takes the next tap and keystroke; the leave ends on a timer as long
  as the stylesheet's leave animation (never on `animationend`); opening the same sheet during its leave shows it in
  its open place at once (`data-sheet-resumed`, no second entry); with reduced motion, in a hidden tab, on a desktop
  and for the Sessions panel inside a window the stylesheet gives no leave and the sheet goes at once, as before. Focus
  moves where and when it did (each close function and its focus moves are unchanged), and `closeSettings` no longer
  hands focus to a control inside a sheet that is still leaving (it takes its fallback, as for a hidden one). Files, Git, Setup, Tasks, the file editor,
  the "needs you" card, the palette and the dialogs are not phone sheets of that row and are unchanged; no `z-index`
  moved. **Toasts** (row "Toast stack"): a toast enters across 10 px (`toast-in`, `--dur-step`, `--ease-out`) and
  leaves the same way (`--dur-quick`, `--ease-in`); `web/toast-service.js` removes it on a timer as long as that
  transition (it was a fixed 160 ms), and the toasts around one that arrives or goes glide to their new places
  (`.is-moving`, `--dur-step`, `--ease-move`) instead of jumping; an evicted toast, reduced motion and a hidden tab
  still remove it at once. A leaving toast is inert and takes no tap (the operator's decision), so a second tap cannot run its action
  twice. **Reconnecting** (row "Reconnecting"): the tile's chip
  names the attempt ("Reconnecting · attempt 3 of 10", from `nextReconnectChip` in `web/reconnect-classify.js`)
  and its words fade in once per later try; the chip's own delayed entry keeps running. When and how often a terminal
  reconnects is unchanged. While a dropped socket waits for its next try the reconnect overlay (z-index 50, which
  already shows the attempt and a countdown) covers the chip (z-index 25), so the number is seen on the chip only
  where the overlay is not shown; the operator accepted that as it is (the overlay shows the attempt and the countdown
  while a socket waits). **Empty workspace**: the launcher fades up
  4 px when the last terminal closes (`data-entering`), not when a page opens with none. **Session change** (rows
  "Session change" and "Needs you"): `renderAgentsOverview` keeps each session's state from the last render
  (`rowStates`, keyed by session id) and marks the rebuilt rows whose state really changed (`changedRowIds`,
  `data-state-changed`): nothing on the first render, the same states again, a reorder, a new or a removed session,
  or a row that loses its shape; a tab's shape flips `data-state-change` between "a" and "b" once per real change of
  its state (`nextStateChangeMark`). A list that was not drawn in the previous render (the Agents panel shown
  again, an IDE view just mounted) paints fresh and marks nothing. A tab's state counts as known only once the
  server's state of every pane in it has arrived and it is connected, so a page that just loaded marks no tab; a change
  into or out of Offline (the connection, which a replay after every attach blips through) is never marked. A mark is
  taken away after 1 second (`STATE_MARK_HOLD_MS`, longer than the longest of these motions), so a list or tab bar
  hidden and shown again does not play an old change again. A marked row's shape scales in from 75 percent and its label fades in
  (`--dur-quick`, `--ease-out`); a row that turned Needs you also rings once, with a round ring of its own that starts when the scale-in has ended (`state-row-ring`: the shape's box is
  square and the tab's ring starts behind a gap in the tab's background colour); a tab's shape
  scales in on each flip (two keyframe names, `state-shape-change-a` and `-b`, so each flip restarts it), and a tab
  that turns Needs you plays its one ring rule instead, which weighs more. With the operator's approval the two
  expected lists in `web/design-tokens.test.js` that pinned "no motion" now name these rules exactly (any other
  motion on a state shape still fails), and the tests are named "a state shape moves only when its row's state really
  changed" and "the tab's state shape moves only on a real change of state, and Needs you rings once". **Reduced motion**:
  one `@media (prefers-reduced-motion: reduce)` block after the new sheet and launcher rules, one after the
  state-change rules, the toast block gained
  `.toast.is-moving`, and the chip's block its two fade rules; slice 16 replaces them. New unit cases:
  `web/sheet-motion.test.js` (16, registered in `test:unit`), and new cases in `web/agent-overview.test.js` (9),
  `web/toast-service.test.js` (8), `web/reconnect-classify.test.js` (3) and `web/styles-cascade.test.js` (12).
  Recordings (before on the left): P3, the tools sheet opening and closing on a phone, and D2's toast stack, each also
  at a quarter of the speed; and D2 while a session's state changes (before and after).

- **Slice 16, 13 December 2026.** Reduced motion, decided in one place. With the system's "reduce motion"
  setting on, every motion of the look jumps to its final state; with it off nothing a person sees or does
  changes. **One source**: a new script, `web/reduced-motion.js`, loads in `<head>` before the stylesheets
  (a file, because the content security policy allows only scripts from the site) and sets the class `still`
  on the root element from `matchMedia("(prefers-reduced-motion: reduce)")` before the page is first drawn;
  it keeps the class in step when the setting changes while the page is open. The toast service and the
  sheet module read that class instead of asking `matchMedia` themselves (a toast is removed at once and its
  neighbours do not glide; a phone sheet is hidden at once, never `is-leaving`, never `inert`). **The one
  place**: a section at the end of `web/styles.css`, "REDUCED MOTION, IN ONE PLACE", names every animated or
  transitioned component once and sets only its duration to 0 s (`animation-duration`,
  `transition-duration`; the terminal area's smooth scroll becomes a jump). Nothing is switched off
  wholesale, so every final state stays as it was: the connecting chip keeps its 0.4 s delay and its
  `forwards` fill and appears at once after the delay; an entry whose keyframes have only a `from` ends on
  its own look; the rings end invisible. The list is written twice with the same bodies, as
  `html.still ...` and, for a page whose script did not run, `html ...` inside
  `@media (prefers-reduced-motion: reduce)`; the `html` in front makes each entry weigh a little more than
  the rule it stops, also for the name dialogs, whose rules are in `web/interaction.css`, which loads later.
  The coordinator's preferred shape (the three duration tokens set to 0 ms under reduced motion) was not
  built: it needs a second declaration of `--dur-quick`, `--dur-step` and `--dur-glide`, and
  `web/design-tokens.test.js` requires every design token to be declared exactly once, in `:root`; changing
  that assertion was not this slice's to decide. Instead a cascade case fails when an animation or a
  transition is added to either sheet without an entry in the one place, so motion added later cannot miss
  the setting by accident. The 30 transitions timed by a number (0.1 s to 0.3 s: hover and colour fades, the
  tools-sheet buttons' 1 px lift, the app panel slide, the window snap preview, the dimension overlay and the
  touch scroll handle) were not retimed to tokens, because a new duration would change what a person sees with motion on; they are stopped
  by name. Not stopped, on purpose: the thin countdown bar of a toast that closes by itself, which tells how
  long the toast stays. **Removed**: the nine reduced-motion blocks of `web/styles.css` and the one of
  `web/interaction.css`, and the "no-preference" block that held the "needs you" card's entry (now a plain
  rule, stopped in the one place); the reduced-motion rule for the indeterminate progress bar repeated the
  bar's own look and went with its block. **The terminal cursor** (design open point 6): a program decides
  whether its cursor blinks, as before (tmux asks for a steady cursor when it attaches, so a cursor in a tmux
  session does not blink today either); while `still` is set no cursor blinks, whatever the program asks,
  in every open terminal, and when the setting goes off each cursor does again what its program last asked
  for. **Scroll into view**: the three smooth `scrollIntoView` calls of `web/app.js` (a tile on a desktop,
  the git file list, the git diff header on a narrow panel) jump while `still` is set. With the operator's
  approval the expected lists and cases in `web/design-tokens.test.js` and `web/styles-cascade.test.js` that
  pinned the old blocks now assert the same behaviour in the new form (under reduced motion, through the class
  and the media, each of those components has no duration). New unit cases: `web/reduced-motion.test.js`
  (16, registered in `test:unit`), and new cases in `web/styles-cascade.test.js` (5),
  `web/toast-service.test.js` (2) and `web/sheet-motion.test.js` (2). Recordings (motion on the left,
  reduced motion on the right): P3, the tools sheet opening and closing on a phone; D2's toast stack; and D2
  while a session starts to need you, zoomed to its tab and its row and slowed four times.

- **Polish A, 13 December 2026.** Three places of the finished look that read as unfinished. **A cut word in a
  tab's badge.** With five or ten tabs on a 1440 px window every tab is in the `cramped` copy-fit stage and gives
  its badge 31 to 36 px, so "Claude" read "Claud" (`.tabs[data-layout] .tab-signal-badge` is a 64 px slot, never
  wider than the tab's copy, and the inline-flex badge clips its word without an ellipsis). Now a badge whose word
  does not fit shows its dot alone in the badge's 18 px row, without the pill's edge and fill (a dot inside a ring
  would read as a second state shape; the operator's change to the first build): `syncDesktopTabCopyFits` in `web/app.js` decides the
  stages exactly as before, with the full word, and then `syncDesktopTabBadgeFits` reads each tab's badge (its
  scroll and client width, from the layout the stage pass has just measured) and marks the tab
  `data-badge-fit="dot"`; it reads every tab before it writes, so it adds no layout pass. The stylesheet shows
  the dot only (font size 0 keeps the word in the badge's text, so the tooltip and the tab's accessible name still
  carry it) and keeps the badge's 64 px slot in the one-row stages by a margin, so no label loses a pixel. It
  applies to the badges with a dot: an agent's name and "Running". Ports and worktree badges have no dot and stay as
  they were (their word is cut in the middle, "rts 41"; a question for the owner). The tab boxes, the stages and
  the label widths written with `DECKTERM_QA_LOOK_TABS=1` are byte for byte the same before and after, in every
  scene. **A count broken from its word.** The Agents summary broke "1 / error" and "1 / working" at 240 px. Now
  `fillSummary` in `web/agent-overview.js` puts each group ("1 needs you ·", "1 error ·", ..., "1 working") in a
  `.agents-summary-part` that does not wrap, with a plain space between the groups, so a line breaks only after a
  "·". The text, `textContent` and what a screen reader reads are unchanged. `renderAgentListHtml` still returns
  the plain text (a unit test pins the substring "1 needs you · 1 working" in its HTML); `web/app.js` fills the
  parts right after it sets the list's HTML (Agents panel and IDE view) and in the Sessions sheet's agents bar.
  The panel's head and the agents bar keep their heights (the boxes of slice 11's scenes are the same). **Another
  word for a state.** A Sessions row's attention pill said "Finished" and "Needs your input" where the Agents panel
  says "Done" and "Needs you". `ATTENTION_KIND_LABELS` in `web/app.js` (the pill and the attention line of a
  tab's tooltip) now uses the state's word for the three kinds that are states (Needs you, Done, Error);
  "Notification" (`info`, not a state) stays. The agent pill ("claude · idle") takes its word from
  `agentChipState` in `web/agent-overview.js`: the screen status as before ("needs you", "working", "idle"),
  "working" for an output state of "thinking" or "responding" (both Working, design 3.3), and "needs you" instead
  of "needs input" for a fresh notification. No pill was added or removed. Not changed: the tier icon's tooltip
  ("Finished", "Needs your answer", shared with the Agents rows and pinned in `web/agent-overview.test.js`), the
  notification toasts' "Needs your input" (`web/task-signals.js`) and the palette's "thinking" and "responding"
  (`agentActivityWord`, pinned in `web/terminal-colors.test.js`). New unit cases: `web/tab-badge-fit.test.js` (8,
  registered in `test:unit`), `web/agent-overview.test.js` (9) and `web/styles-cascade.test.js` (2).

- **Polish B, 13 December 2026.** Four faults that the first recordings for the public front page showed. **A "Needs
  your input" notice that outlived its reason.** The toast "api: Needs your input" (the session's name first) ran its
  full seven seconds even after the question was answered, so it read as if the agent still waited. Now such a toast
  goes as soon as its session stops waiting, whoever answered and on whatever device: `web/app.js` remembers each one
  it shows (`maybeToastAttention`), and after every refresh of the session list, and whenever the "needs you" card
  appears, `syncNeedsInputToasts` asks `planNeedsInputToast` in `web/task-signals.js`. The agent's status from the
  server decides: a session seen waiting ("blocked") that no longer waits loses its toast; a notice that came before
  the question was on the screen waits for it; with no status known the toast runs its time as before. And the session
  in view whose card shows gets no such toast at all (`shouldToastAttention`, `cardShown`), and a toast raised a
  moment before its card appears goes when the card does: the card is the signal there. A session not in view still
  gets its toast, other notices are unchanged, and sounds and push are not touched. **The reconnect overlay.** It
  showed an emoji (two arrows in a square, drawn by whatever emoji font the machine has) and, during a server restart,
  "next try in 1s" that never changed (the tries come every half second, and the first wait of every outage is one
  second). Now the overlay draws the look's Offline shape, the dashed ring in `--offline` that a reconnecting tab
  shows (`.overlay-icon[data-mark="offline"]`, 40 px in the emoji's 48 px line, still: no loop, so nothing to add to
  the reduced-motion section); "waiting for you to reconnect" shows the same ring. The seconds are named only while
  true: `reconnectSecondsLeft` in `web/reconnect-classify.js` counts a wait longer than a second down in whole seconds
  and names none for a shorter one or once the try is under way, so the words read "Reconnecting... (attempt 1/10)"
  during a restart and "Reconnecting... (attempt 3/10, next try in 4s)", then 3, 2, 1, in a longer outage. The words,
  the attempt count and the other overlays (failed, ended, taken over, locked) are unchanged. **Changed text in a
  diff.** In the Inline diff the editor library drew a 2 px line under every changed character, which read like a
  link; the side-by-side diff had the same lines (pink on the left, green on the right). Our stylesheet now gives
  changed text a tint behind it, as every other diff on the page shows a change: added `--done`, removed `--error`,
  both at 20 percent. The library's rules come after our sheet, so each of ours carries one class more
  (`.cm-editor.cm-merge-b .cm-line .cm-changedText` and the like); `web/vendor/` is not touched. **The active tab's
  name on a phone.** At 390 px the tab strip shows one tab at a time and gets what the top bar leaves: 102 px with a
  two-count agents chip, 74 px with a three-count chip, so the active tab read "2 ap" or only "2". Now, in the
  stylesheet only, a narrow strip drops the tab's decoration first (below 130 px the workspace colour dot and the
  agent badge's dot go; the state shape in the tab's corner stays) and then its number (below 110 px); and a phone in
  portrait (480 px and narrower) has 4 px instead of 8 px at the top bar's sides and between its groups, which gives
  the strip 20 px. A tab then shows "2 api" with two or three sessions and "api" with five sessions in four states;
  every tab follows the same rule, and the other tabs, out of view, show the same parts when the strip is scrolled.
  Names wider than about 40 px (five or six letters) are still cut when the chip shows three counts. New unit cases:
  `web/task-signals.test.js` (9), `web/reconnect-classify.test.js` (3) and `web/styles-cascade.test.js` (3).

## What needs the owner

| Decision | Recommendation in the design | Blocks |
|---|---|---|
| Dense chrome at 11 px (open point 1) | yes, desktop chrome only | slice 7 |
| Accent setting without "orange" (open point 2) | yes | slice 6 |
| Warnings without colour (open point 3) | neutral text and a triangle | slice 6 |
| Toasts stay on top (open point 4) | yes | slice 13 |
| No in-app reduce-motion switch for now (open point 5) | follow the system | slice 16 |
| Cursor blink under reduced motion (open point 6) | blink normally, stop with reduced motion | slice 16 |
| Keep Ctrl+Shift+X, toolbar 48 px, toggle top-left (open points 7 to 9) | yes | slices 11, 12 |
| Git "modified" neutral, search highlight yellow (open point 10) | yes | slice 6 |
| Palettes without amber (open point 11) | yes | slice 6 |

**Decided by the operator on 11 December 2026.** Every recommendation in this table is taken as the working choice, so
no slice waits for an answer: each choice is cheap to change, and the owner sees it in the picture of its slice before
that slice lands and can ask for the other option then. Slice 8 (the Error and Offline states) goes ahead in order; it
is part of the approved direction, which gives every state its own shape and colour. One point is shown to him both
ways in the slice 6 picture: git "modified" in neutral text, and git "modified" in its present yellow as a second
recorded exception beside the search highlight.

## Separate plans (not slices here)

- **F1, the "needs you" card:** the agent's question with answer buttons and a free answer, on desktop and phone.
  Needs F2 or a screen parser for the question text, uses slice 11's look, and starts with a phone picture for the
  owner.
- **F2, agents report their own status:** maps onto the six states of design 3.3.
- **Session history:** a proposal only (design section 7).
