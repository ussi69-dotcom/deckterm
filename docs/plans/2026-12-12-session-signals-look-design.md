# Session signals look: design

Date: 12 December 2026. Status: proposed, not started. Branch: work lands on `dev` only, one slice at a time.
Based on the look-and-motion demo the owner approved on 11 December 2026 (a self-contained page with its own
stylesheet, a behaviour script and the designer's notes, kept outside this repository) and on a reading of the code at
`dev` (HEAD `23c2024`). The implementation plan is the twin document
[2026-12-12-session-signals-look.md](./2026-12-12-session-signals-look.md).

## In plain words

DeckTerm gets a calmer, more consistent look in which one colour, amber, means exactly one thing: an agent is waiting
for your answer. Each session state (needs you, working, done, idle, error, offline) gets its own small shape as well
as its own colour, so it reads at a glance, on a phone, in a screenshot and for people who do not see colours well;
motion only announces a change and stops completely when the device asks for reduced motion. The terminals, their
colours and their output, the layout, the toolbar order and the phone sheets stay as they are. The owner approved the
direction "in parts" (colours and type, agent states, the "needs you" card, motion), so it lands in small slices and
each is shown to him on the real app before it merges.

### Names used in this plan

- **Demo**: the approved proposal page. It is a design reference, not code to copy; its rules are what this plan adopts.
- **Token**: a CSS custom property defined once under `:root` in `web/styles.css`, for example `--surface-0`, and
  used everywhere else through `var(...)`.
- **Alias**: an old custom property that now points at a new token, for example `--bg-primary: var(--surface-0)`,
  so existing rules keep working while values move to the new names.
- **Colour literal**: a colour written directly in a rule (`#999`, `rgba(88, 166, 255, 0.12)`) instead of through a token.
- **Agents panel**: the desktop left panel that lists every session by project with the ones that need you first
  (`web/agent-overview.js` renders it; the IDE mode "Agents" view uses the same renderer).
- **Tier**: the Agents panel's status rank for a session, 0 to 6 (`web/agent-overview.js:5-12`).
- **agentStatus**: the server's reading of an agent's screen, one of `working`, `blocked`, `idle`
  (`backend/agent-status.ts:26`), with the name of the screen rule that matched (for example `live_blocked_form`).
- **agentState**: an older signal that only says output is flowing (`thinking`, `responding`).
- **Attention**: the last notification an agent sent through a terminal escape sequence (OSC 9, 777 or 99), with a kind
  (`needs-input`, `done`, `error`, `info`). It counts as **unseen** until the session is looked at.
- **Quick replies**: the row of answer chips (1, 2, 3, Enter, Esc, Shift+Tab, Ctrl+C) above the extra keys on touch
  layouts while an agent waits (`web/quick-replies.js`).
- **Sessions sheet / Sessions dock**: the list of all sessions, a sheet on phones and a window or bottom dock on
  desktop (`body.sessions-docked`, `web/app.js:14448-14452`).
- **IDE mode**: the desktop-only (768 px and wider) VS Code-style layout. Phones keep sheets.
- **Prompt bracket**: the demo's amber mark around an agent's question: a 2 px left rule with short ticks at its top and
  bottom.
- **Private instance**: a DeckTerm started for one check on a spare port with its own short state folder and a clean
  environment, never the development or production service.
- **Contrast ratio**: the WCAG 2 ratio between two colours (formula in section 2.3).

---

# Design

## 1. The situation today (read on `dev`)

### 1.1 Stylesheets and custom properties

- Two stylesheets of our own load last (`web/index.html:23-24`): `web/styles.css` (11,663 lines) and
  `web/interaction.css` (255 lines, keyboard-access rules). Before them come the font and diff sheets under `/assets/`
  and the vendored `web/vendor/xterm.css` (`:19-22`), which is never edited.
- `web/styles.css` has 34 custom-property declarations: 22 in the main `:root` (`web/styles.css:4-29`), two
  overrides in a second `:root` inside the phone media query (`:5324-5326`), three on `.toolbar` (`:58-60`), three
  more of `--tab-label-max-width` (`:1794`, `:1798`, `:1802`) and four of `--toast-accent` (`:5858`, `:5882`,
  `:5886`, `:5890`). 26 distinct names in all.
- The 22 `:root` properties: `--bg-primary` #0d1117, `--bg-secondary` #161b22, `--bg-tertiary` #21262d,
  `--bg-hover` #30363d, `--border-primary` #30363d, `--border-hover` #484f58, `--text-primary` #c9d1d9,
  `--text-secondary` #8b949e, `--text-muted` #6e7681, `--accent-blue` #58a6ff, `--accent-green` #3fb950,
  `--accent-red` #f85149, `--accent-orange` #d29922, `--btn-green` #238636, `--btn-green-hover` #2ea043,
  `--focus-ring` (= `--accent-blue`), and six layout sizes (`--toolbar-height` 48px, `--toolbar-overlay-offset`
  48px, `--mobile-action-bar-height` 76px, `--extra-keys-height` 52px, `--tile-gap` 4px, `--resize-handle` 12px).
- **Names read but never defined.** Rules read 14 property names that no stylesheet defines. Most carry a fallback, so
  today they show the fallback: `--font-mono` (falls back to `monospace`; `:7444`, `:7471`, `:10100`, `:10254`),
  `--bg-input` (#1e1e1e), `--accent-primary` (#569cd6 or #4a9eff), `--bg-selected`, `--accent-blue-hover`,
  `--bg-sidebar` (#181818), `--bg-hover-strong`, `--warning` (#e0a030), `--success` (#4caf50), `--border-color`
  (all in the IDE shell and git sections, `:3334`, `:7706`, `:9216-10288`). `--color-accent` is set by script from
  the Accent colour setting (`web/app.js:8904-8914`) and read with a `--accent-blue` fallback in the Settings and
  user-admin rules (`:10839-11299`). Three have no fallback at all: `--accent-color`, `--bg-color` and
  `--accent-hover` in the extra-keys toggle rule (`:6837-6844`), so that rule sets nothing today. Consequence for this
  plan: **defining any of these names changes the look**, so the token layer must not use them (section 2.2).
- Other properties are set from script on elements, not in CSS: tab colours `--color-1` to `--color-3` and their
  `-solid` forms (`web/app.js:13153-13173`), `--group-color` (`:1368`), `--desktop-tab-columns` and
  `--desktop-tab-width` (`:7303-7304`), `--dock-height` (`:14453`), `--ide-terminal-height` (`:13768`),
  `--app-vvh` and `--app-vv-top` (`:19050-19051`), `--bottom-chrome-inset` (`:6925`).
- A unit test already parses `web/styles.css` and resolves the cascade for a few selectors
  (`web/styles-cascade.test.js`: sticky git headers, the connecting chip's offsets, Setup and Sessions inside a
  window, the xterm helper textarea). It is the model for the token test in slice 1.

### 1.2 Colour literals outside `:root`

Counted with a script over `web/styles.css` (comments removed; hex and `rgb()`/`rgba()`/`hsl()` forms): **519
literals outside `:root`, 179 distinct values**. `web/interaction.css` adds 22 (mostly the same GitHub-dark values).
Script files hold more: the xterm theme (20 values, `web/app.js:16928-16950`), two copies of the tab colour palette
(`web/terminal-colors.js:1-12` and the fallback in `web/app.js:184-195`), `GROUP_COLORS` for tile groups
(`web/app.js:146-154`), the accent map (`web/app.js:8904-8914`) and the scrollback-search highlights
(`web/search-overlay.js:89-114`).

The most repeated literals: `rgba(255, 255, 255, a)` 88 times (white overlays at 3 to 16 percent), `rgba(88, 166,
255, a)` 82 times (blue tints), `rgba(0, 0, 0, a)` 39 (shadows, backdrops), `#999` 34, `#fff` 26, `rgba(63, 185, 80,
a)` 23 (green tints), the amber family 33 (`rgba(240, 180, 41, a)` 12, `rgba(210, 153, 34, a)` 9, `#d29922` 7,
`#f7d27a` 4, `#f0b429` 1), `#ddd` 12.

By section of the stylesheet (the file's own banner comments):

| Section (first line) | Literals | What is in it |
|---|---|---|
| Toolbar rows (`:1771`) | 133 | the phone tools sheet 44, Setup panel 34, session chips 17, task panel 15, Session Manager rows 9, toolbar actions 8, mobile action bar 6 |
| IDE shell (`:8978`) | 126 | source control 32, tasks view 27, search 22, replace 14, activity bar 9, editor tabs 8, sidebar 7, history 7; a separate VS Code grey palette (`#999` 34, `#fff` 15, `#ddd` 12, `#1e1e1e` 7, `#858585` 7) |
| Tabs (`:248`) | 58 | signal badges, attention dot, progress line, multicolour workspace tabs |
| Agents panel (`:8124`) | 27 | tier pills, Next button, phone summary chip |
| Terminal container and tiles (`:881`) | 25 | tile chrome, pane controls |
| Git panel, lazygit layout (`:6859`) | 25 | file status colours, diff lines |
| Extra keys (`:3785`) | 17 | key buttons, quick-reply chips |
| Toolbar (`:53`) | 16 | buttons, the green New button |
| Modals (`:4354`) | 13 | dialog chrome, the `rgba(0, 0, 0, 0.7)` backdrop |
| Command palette (`:4020`) | 9 | |
| Dimension overlay (`:6703`) | 9 | |
| Scrollback search bar (`:7845`) | 7 | |
| Git source control (`:10595`) | 7 | |
| 16 smaller sections | 47 | toasts 3, compose sheet 4, settings sheet 5, file explorer 3, and others |

A second count by selector keyword (first matching keyword wins, so it is approximate) gives the same picture: IDE
shell 126, sheets and phone 72, tabs 44, modals and dialogs 42, agents and operators 34, git 32, toolbar 29, terminal
and tiles 24, file explorer 18, tasks 15, palette 12, extra keys 9, settings 5, sessions dock 5, toasts 3, other 49.

Backdrops ("scrims") use six different values: `rgba(3, 7, 12, a)` at 0.54 (task panel `:2485`, Setup `:3031`),
0.58 (tools sheet `:1976`), 0.6 (compose sheet `:6069`), 0.7 (settings sheet `:11398`), and `rgba(0, 0, 0, 0.7)`
for modals (`:4364`). There are 32 distinct `box-shadow` values in 47 declarations and 25 distinct
`border-radius` values in 201 (4px 40, 8px 33, 6px 32, 999px 26, 10px 16, then 20 rarer ones).

### 1.3 The terminal's own colours

The terminal is drawn by xterm.js from a theme object in script, not from CSS: background #0d1117, foreground
#c9d1d9, cursor #58a6ff, selection #264f78 and the sixteen ANSI colours (`web/app.js:16928-16950`). The font is
`TERMINAL_FONT_FAMILY`, JetBrains Mono first (`web/app.js:102-104`), and the cursor blinks (`cursorBlink: true`,
`web/app.js:16955`). The tile behind it uses `var(--bg-primary)` (`web/styles.css:1309`). Since the WebGL renderer
(`web/terminal-renderer.js`) the terminal rows are a canvas, so CSS cannot recolour terminal text.

Clash check: the demo's page background `--surface-0` #0e1016 against the terminal background #0d1117 has a contrast
ratio of 1.00 (each channel differs by one step out of 255), so the page and the terminal stay visually one surface.
The terminal's text #c9d1d9 stays at 12.26:1 on its background; the page's text becomes brighter (#e4e7ef), which is
acceptable because terminal text and interface text sit in different places. The terminal's ANSI yellow (#d29922) and
bright yellow (#e3b341) are amber-like; they come from programs' output and stay, because the amber rule governs
DeckTerm's own interface, not what programs print. **Decision: the xterm theme is not changed by this plan.**

### 1.4 Type

- Interface font: `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif` on `body`
  (`web/styles.css:37-38`). `body` sets no font size, so text that does not set its own inherits the browser
  default (16 px).
- 328 `font-size` declarations with 20 distinct values: 12px 93, 11px 80, 13px 65, 14px 22, 10px 20, 16px 8, 15px 7,
  20px 5, 9px 4, 11.5px 4, 10.5px 4, 22px 4, 18px 4, 24px 2, and one each of 0, 48px, 12.5px, 0.85rem, 9.5px, 17px.
- 106 `font-weight` declarations: 600 ×65, 700 ×26, 500 ×8, 800 ×5, 400 ×1, bold ×1.
- Monospace in the interface: `"JetBrains Mono", monospace` ×27, `var(--font-mono, monospace)` ×4,
  `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` ×3. JetBrains Mono ships only in weight 400
  (`web/assets/jetbrains-mono-5.0.0-400.css` and its files); a heavier weight would be synthesised by the browser.

### 1.5 Motion

- 45 `transition` declarations in `web/styles.css` (4 of them `none`), nine of them `transition: all ...` on hover
  states (for example `:90`, `:216`, `:413`, `:864`, `:1397`). Durations written on single-line `transition` and `animation`
  declarations: 150 ms ×11, 200 ms ×12, 180 ms, 300 ms ×2, a 400 ms delay, and the loops below. Curves: `ease`, `ease-in-out`, `ease-out`, `linear`.
- Nine `@keyframes`; four run forever: the running and agent-working dot pulse (`tab-running-pulse` 1.6 s,
  `:583`, `:740`), the needs-input ring on the tab dot (`tab-attention-ring` 2 s, `:619`), the indeterminate
  progress line (1.4 s, `:683`) and the connecting status dot and reconnecting tab (`pulse` 1 s, `:3758`, `:3774`).
  The others play once: tile entry (`:5666`), toast entry and its countdown bar (`:5878`, `:5995`), and the
  delayed connecting chip (`:11478`).
- Reduced motion today: five `@media (prefers-reduced-motion: reduce)` blocks (`:695`, `:5675`, `:6039`, `:11500`,
  `:11613`), one `no-preference` block that only allows the agent pulse (`:737`), and one check in script
  (`web/toast-service.js:469-472`). Coverage is partial: the `pulse` loop and the nine hover transitions ignore it.
- **The connecting chip depends on its animation to become visible**: it starts at `opacity: 0` and an animation with
  `forwards` fill brings it to 1 after 0.4 s (`:11477-11478`); its reduced-motion rule shortens the duration instead
  of removing it (`:11500-11505`). A blanket "animation: none" rule, as in the demo, would hide the Reconnecting chip
  for good. Reduced motion therefore has to be handled per component.
- There is no motion or animation setting: the settings schema has 22 keys and none concerns motion
  (`web/settings-schema.js`, keys at lines 19 to 318). The only appearance setting is the Accent colour (blue, green,
  purple, orange, pink; `:18-33`).

### 1.6 Where amber is used today

Amber already marks "needs you" in most places: the tier 0 pill (`web/styles.css:8396-8401`), the Next button
(`:8246-8262`), the phone summary chip (`:8449-8453`), the needs-input chip and row border in the Sessions list
(`:2826-2830`, `:2852-2854`) and the tab attention dot (`:617-620`). It also means many other things:

| Use | Where | Meaning today |
|---|---|---|
| Agent tab badge tint `rgba(210, 153, 34)` | `:709-718` | an agent is present (idle or waiting) |
| Agent chip in Sessions rows | `:2814-2818` | an agent is present |
| `--accent-orange` | toasts `:5885-5886`, server stats `:3727-3728`, size warning `:6766-6770`, paste size `:4470`, search "no results" `:7908-7914`, termination countdown `:2768-2771`, launcher "restorable" `:1044-1046`, git commit hash `:7574-7575`, owner role and warn badge `:11292-11320` | warning, or just emphasis |
| `#d29922` | Setup warnings `:3170-3172`, `:3226-3228`, paused progress `:677-679` | warning, paused |
| `#f59e0b` | read-only "(Monitor)" tab `:551-560` | monitor mode |
| `#e3b341` | git "modified" `:7222-7224`, `:7317-7318` | git status |
| `#e0a030` | IDE replace warnings `:10189-10249` | warning |
| Connecting status dot | `:3755-3758` | reconnecting |
| Tab and group palettes | `web/terminal-colors.js:1-12` (#d29922, #ffa657), `web/app.js:146-154` (#d29922) | a colour per working folder or tile group |
| Accent colour "orange" | `web/app.js:8904-8914`, `web/settings-schema.js:18-33` | the owner's choice of highlight |
| Search matches | `web/search-overlay.js:89-114` | matches inside the terminal |

---

## 2. The token set to adopt

### 2.1 The tokens

Values are the demo's unless marked "real-app addition". "Replaces" names today's property (which becomes an alias in
slice 1) and the main literal clusters that move to the token in later slices.

| Token | Value | Replaces today |
|---|---|---|
| `--surface-0` | #0e1016 | `--bg-primary` (#0d1117): page, tiles, terminal surround |
| `--surface-1` | #12141b | `--bg-secondary` (#161b22): toolbar, panels, sheets; `rgba(13, 17, 23, 0.98)` ×5 and `rgba(22, 27, 34, 0.9x)` panel fills; the IDE's `#181818` |
| `--surface-2` | #1a1d27 | `--bg-tertiary` (#21262d): inputs, cards, toasts; the IDE's `#1e1e1e` ×7; white overlays at 3 to 5 percent |
| `--surface-3` | #232735 | `--bg-hover` (#30363d): hover and selected rows; white overlays at 6 to 16 percent |
| `--border-subtle` | #1f2330 | `rgba(255, 255, 255, 0.08)` ×32 where it is a divider inside a panel |
| `--border` | #343a4d | `--border-primary` (#30363d) |
| `--border-strong` | #484f58 (real-app addition, today's value kept) | `--border-hover`; the demo has no hover border |
| `--text` | #e4e7ef | `--text-primary` (#c9d1d9); `#fff` ×26 and `#ddd` ×12 used as text |
| `--secondary` | #9aa1b2 | `--text-secondary` (#8b949e); the IDE's `#999` ×34 and `#858585` ×7 |
| `--muted` | #8992a7 | `--text-muted` (#6e7681) |
| `--needs` | #f5a524 | `#f0b429`, `rgba(240, 180, 41, a)` ×12, `#f7d27a` ×4; the only amber left |
| `--working` | #5aa9ff | `--accent-blue` (#58a6ff) where it means running or working; `#79c0ff`, `#a5d0ff`, `#b6dcff`, `rgba(121, 192, 255, a)` |
| `--done` | #3ecf8e | `--accent-green` (#3fb950); `#9be7a9`, `rgba(63, 185, 80, a)` ×23 |
| `--error` | #ff808b | `--accent-red` (#f85149); `#ffb3ad`, `rgba(248, 81, 73, a)` ×11 |
| `--offline` | #a4a8ba | new; today a lost connection is red (`:3745-3747`, `:3781-3783`) or orange (`:3755-3758`) |
| `--focus` | #8ea2ff | `--focus-ring` (today `--accent-blue`) |
| `--scrim` | rgb(3 5 10 / 0.64) | the six backdrop values in 1.2 |
| `--primary-fill`, `--primary-fill-hover`, `--primary-ink` | real-app addition: `--text`, `--secondary`, `--surface-0` (the demo's `.primary` button) | `--btn-green` (#238636), `--btn-green-hover` (#2ea043), white text on green |
| `--font-ui` | system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif | the `body` stack (`:37-38`); the demo drops Roboto and puts `system-ui` first |
| `--font-mono` | "JetBrains Mono", ui-monospace, "SFMono-Regular", Consolas, monospace | the three monospace stacks in 1.4 (defined in slice 7, not slice 1, see 2.2) |
| `--type-caption` | 12px/16px | 12px, 12.5px |
| `--type-small` | 13px/20px | 13px, 0.85rem |
| `--type-body` | 14px/22px | 14px |
| `--type-lead` | 16px/24px | 15px, 16px, 17px |
| `--type-heading` | 19px/26px | 18px, 20px |
| `--type-display` | 23px/30px | 22px, 24px |
| `--type-micro` | 11px/14px (real-app addition, open point 1) | 9px to 11.5px in dense chrome |
| `--weight-regular`, `--weight-medium`, `--weight-strong` | 400, 500, 600 | 700, 800 and bold become 600 |
| `--space-1` ... `--space-12` | 4, 8, 12, 16, 20, 24, 32, 40, 48 px (demo `--s1` to `--s12`) | new code only; no sweep of existing paddings |
| `--radius-sm`, `--radius-md`, `--radius-lg` | 5px, 9px, 16px | 3 to 6 px; 8 to 12 px; 14 to 24 px |
| `--radius-pill` | 999px (real-app addition) | 999px ×26; `50%` circles stay |
| `--shadow-float` | 0 6px 20px rgb(0 0 0 / 0.26) | toast, popover and window shadows |
| `--shadow-modal` | 0 24px 64px rgb(0 0 0 / 0.46) | `0 24px 60px rgba(0, 0, 0, 0.45)` ×3 and the other dialog shadows |
| `--z-bar`, `--z-overlay`, `--z-dialog`, `--z-toast` | today's numbers, not the demo's (open point 4) | the 28 distinct `z-index` values stay; the tokens name the main layers |
| `--dur-quick`, `--dur-step`, `--dur-glide` | 100ms, 160ms, 240ms (demo `--quick`, `--step`, `--glide`) | 150 ms; 180 and 200 ms; 300 ms |
| `--ease-out`, `--ease-in`, `--ease-move` | cubic-bezier(.2,.8,.2,1), cubic-bezier(.4,0,1,1), cubic-bezier(.4,0,.2,1) (demo `--out`, `--in`, `--move`) | `ease-out`; `ease-in`; `ease` and `ease-in-out` |

`--accent-orange` gets no new token and no alias: its uses are removed one by one in slice 6 and the property is
deleted then. `--accent-blue` is aliased to `--working` (the values differ by two or three steps per channel); its
79 uses and the 82 blue-tint literals that do not mean "working" (selection, links, active borders) move to `--text`,
`--focus` or a neutral in slices 3 to 5.

### 2.2 Naming rules

- Colour, surface, radius and shadow names follow the demo, so the designer's later work maps one to one.
- Motion, type and spacing names get a prefix (`--dur-`, `--ease-`, `--type-`, `--space-`): the demo's `--in`,
  `--out`, `--step`, `--body` or `--s4` are too generic for an 11,663-line sheet with properties also set from script.
- **Names the token layer must not define**, because rules already read them with a fallback that is on screen today
  (1.1): `--font-mono`, `--bg-input`, `--accent-primary`, `--bg-selected`, `--accent-blue-hover`,
  `--bg-sidebar`, `--bg-hover-strong`, `--warning`, `--success`, `--border-color`, `--color-accent`,
  `--accent-color`, `--bg-color`, `--accent-hover`. Slices 3 to 5 replace those reads with tokens; `--font-mono`
  is defined in slice 7 on purpose.

### 2.3 Contrast

Formula (WCAG 2): each sRGB channel c is divided by 255 and linearised (c/12.92 when c is at most 0.04045, otherwise
((c + 0.055)/1.055) to the power 2.4); relative luminance L = 0.2126 R + 0.7152 G + 0.0722 B; ratio = (L of the lighter
+ 0.05)/(L of the darker + 0.05). Thresholds: 4.5 for normal text, 3 for large text and for non-text marks (state
shapes, focus rings, input borders). All ratios below were computed for this plan with that formula.

Proposed tokens, text and state colours on each surface:

| Foreground | on `--surface-0` | on `--surface-1` | on `--surface-2` | on `--surface-3` |
|---|---|---|---|---|
| `--text` #e4e7ef | 15.37 | 14.87 | 13.59 | 12.01 |
| `--secondary` #9aa1b2 | 7.35 | 7.11 | 6.50 | 5.74 |
| `--muted` #8992a7 | 6.10 | 5.90 | 5.39 | 4.76 |
| `--needs` #f5a524 | 9.32 | 9.01 | 8.24 | 7.28 |
| `--working` #5aa9ff | 7.75 | 7.49 | 6.85 | 6.05 |
| `--done` #3ecf8e | 9.53 | 9.22 | 8.42 | 7.45 |
| `--error` #ff808b | 7.89 | 7.63 | 6.98 | 6.17 |
| `--offline` #a4a8ba | 8.05 | 7.79 | 7.12 | 6.29 |
| `--focus` #8ea2ff | 7.93 | 7.68 | 7.02 | 6.20 |
| `--border` #343a4d | 1.68 | 1.63 | 1.49 | 1.32 |
| `--border-subtle` #1f2330 | 1.21 | 1.17 | 1.07 | 1.05 |

Every text and state colour passes 4.5 on every surface. Borders are decorative (below 3) and never carry meaning
alone; input borders use `--muted` (5.90 on `--surface-1`), as in the demo. Inside shapes: the dark check mark on
`--done` is 9.53, the dark cross on `--error` 7.89; the primary button's dark text on `--text` is 15.37 and on its
hover fill (`--secondary`) 7.35. The designer's note that muted text "moves from #697084 to #8992a7 for 4.76:1 on
hover" checks out: #8992a7 on `--surface-3` is 4.76, and #697084 there would be 3.01.

Today, for comparison (on #0d1117, #161b22, #21262d, #30363d):

| Foreground | bg-primary | bg-secondary | bg-tertiary | bg-hover |
|---|---|---|---|---|
| `--text-primary` #c9d1d9 | 12.26 | 11.21 | 9.86 | 7.91 |
| `--text-secondary` #8b949e | 6.15 | 5.62 | 4.95 | 3.97 |
| `--text-muted` #6e7681 (47 uses) | 4.12 | 3.77 | 3.31 | 2.66 |
| `--accent-red` #f85149 | 5.65 | 5.16 | 4.54 | 3.64 |
| white on `--btn-green` #238636 | 4.63 (one value) | | | |

Today's muted text fails 4.5 on every surface, secondary text fails on hover rows, and the IDE's `#858585` on
`#1e1e1e` is 4.52, just over. The new set fixes all of these. Amber text on today's amber tint (the tier 0 pill,
`#f7d27a` on 14 percent `#f0b429` over #161b22) is 9.04; the demo drops tinted pills, so this case disappears.

Idle (`--muted` ring) and offline (`--offline` dashed ring) are close in colour (both grey); they are told apart by
shape, which is why shapes must render at 12 px or larger (section 3).

---

## 3. The state vocabulary

### 3.1 The six states

Shapes are 12 px squares drawn with CSS, as in the demo; the glyph that is in the DOM today stays as text for screen
readers and existing tests (slice 9 explains how).

| State | Shape | Colour | Label |
|---|---|---|---|
| Needs you | filled dot inside a ring | `--needs` | Needs you |
| Working | ring with the left half filled | `--working` | Working |
| Done | filled disc with a dark check | `--done` | Done |
| Idle | empty ring | `--muted` | Idle |
| Error | filled disc with a dark cross | `--error` | Error |
| Offline | dashed empty ring | `--offline` | Offline |

When several apply to one session, one state shows, in this order: Offline, Needs you, Error, Done, Working, Idle. It
matches today's attention order (needs-input above error above done above info, `web/task-signals.js:78`).

### 3.2 Where states appear today

| State | Agents panel and IDE Agents view | Sessions sheet and dock | Tab | Phone | Push and app badge |
|---|---|---|---|---|---|
| Needs you | tier 0 pill "● Needs you", amber (`web/agent-overview.js:33-42`, `:625`; `web/styles.css:8396-8401`) | tier icon ● (`web/app.js:8485`), amber chip and row border (`styles.css:2826-2830`, `:2852-2854`) | amber 8 px attention dot with an endless ring (`styles.css:617-645`; `web/app.js:12716-12727`) | summary chip "● n" amber (`agent-overview.js:360-376`; `styles.css:8449-8453`); quick replies, tinted blue while waiting (`styles.css:3983-3987`; `web/quick-replies.js:94-131`) | "Agent needs your input" or "Operator name needs your input" (`backend/services/push-notifications.ts:158-169`, `:191-201`); app badge counts unseen attention of every kind (`web/app.js:13085-13104`) |
| Working | tier 2 pill "◐ Working", blue (`styles.css:8410-8415`) | tier icon ◐ | agent badge dot pulses (`styles.css:737-742`), badge turns green while "responding" (`:744-752`); running shell: blue badge with a pulsing dot (`:565-584`); progress line (`:647-692`) | chip "◐ n" | none |
| Done | tier 1 pill "✓ Done", green (`styles.css:8403-8408`) | tier icon ✓, green chip (`:2832-2836`) | green attention dot (`:622-624`) | chip "✓ n", green (`:8455-8459`) | "Agent turn finished", "Command finished"; app badge |
| Idle | tier 3 pill "○ Idle", neutral (`styles.css:8357-8372`) | tier icon ○ | amber agent badge with a still dot (`:709-735`) | not counted | none |
| Error | no tier: an unseen error is ranked and shown as "✓ Done" (`agent-overview.js:213-218`); only the tooltip says "Reported an error" (`:516-517`) | red chip (`styles.css:2838-2842`) | red attention dot (`:626-628`); red border after a non-zero exit (`:596-598`); red progress (`:673-675`) | counted as done | none for an agent error |
| Offline | none | none | reconnecting tab pulses (`styles.css:3772-3775`); disconnected tab dims with a red dot (`:3777-3783`); tile chip "Connecting…" or "Reconnecting…" (`:11461-11483`); toolbar status dot green when connected, orange pulsing while connecting, red when disconnected (`:3741-3759`) | same tile chip | none |

No favicon or document title changes with state: no script in `web/` sets `document.title` or a favicon; the only
icon is the fixed manifest icon (a green square, `web/app-icon.svg`; theme colour #161b22 in
`web/manifest.webmanifest` and `web/index.html:10`).

### 3.3 Mapping today's values onto the six states

| Today's value | Computed in | New state |
|---|---|---|
| agentStatus `blocked` (tier 0) | `backend/agent-status.ts`, `agent-overview.js:211` | Needs you |
| unseen `needs-input` attention, no agentStatus (tier 0) | `agent-overview.js:217` | Needs you |
| agentStatus `working`; agentState `thinking` or `responding`; `running` with an agent (tier 2) | `agent-overview.js:212`, `:222-229`; `web/terminal-colors.js:175-202` | Working |
| agentStatus `idle` with unseen `done` or `needs-input`; unseen `done` without agentStatus (tier 1) | `agent-overview.js:213-218` | Done |
| unseen `error` attention, with or without agentStatus (tier 1 today) | `agent-overview.js:213-218` | **Error** (change) |
| agentStatus `idle` or an agent with nothing unseen (tier 3) | `agent-overview.js:215`, `:230` | Idle |
| connection `connecting`, `reconnecting`, `disconnected` | `web/app.js:12280-12297` | Offline |
| non-zero exit of a shell command | `tab.dataset.exitStatus` (`web/app.js:12713`) | Error, on the tab only |
| no agent (tier 4, "Shell") | | no state shape |
| resumable ended row (tier 5, "↺ Resume", purple) | `agent-overview.js:205-206` | no state: an action, shown neutral |
| ended row (tier 6) | | no state: muted text |
| `info` attention (blue dot) | `styles.css:630-632` | no state: nothing on the tab, text in the tooltip |

### 3.4 Where today's states and the demo's do not line up

1. **Error is not a state today.** An agent's unseen error is folded into "Done" with a check mark. The new Error state
   needs a tier of its own in `web/agent-overview.js` (between Needs you and Done in the sort order), new counts in
   the summary ("1 error") and the phone chip. That is a behaviour change with unit tests, not only a colour.
2. **Offline is not an agent state today.** It is the terminal connection, shown on tabs and tiles in red or orange.
   The demo makes it a neutral grey dashed ring; red stays for errors only.
3. **Green means two things today**: "done" and an agent "responding" on its tab badge (`styles.css:744-752`). Working
   becomes blue everywhere.
4. **Amber means "an agent is present"** on the tab badge and the Sessions agent chip (1.6). The agent name stays; its
   amber goes.
5. **Plain shells.** The demo's states are about agents. A shell running a build has no agent state today ("Working is
   about agents", `agent-overview.js:219-221`) and shows a blue "Running" tab badge. Recommendation: keep the word
   "Running" in neutral `--secondary` without a state shape, so a dev server never looks like an agent at work.
6. **"Next" visits done sessions too.** The Agents panel's Next goes to the first session that needs you **or** finished
   unseen (`agent-overview.js:378-388`); the demo's "Next request" visits only Needs you. See section 6.
7. **Resume is purple** (tier 5, `styles.css:8418-8423`). Purple is not in the vocabulary; Resume becomes a neutral
   action label.
8. **The connection dot is green when all is well** (`styles.css:3741-3743`), the colour of Done. Recommendation:
   connected shows no colour (a `--muted` dot), and only Offline gets a shape.
9. **Shape size.** Today's tab attention dot is 8 px (`styles.css:605-606`); the demo's shapes are 12 px and a dashed
   1.5 px ring is not readable at 8 px. Tabs need room for a 12 px shape (risk 9.4).

---

## 4. Type

- **Families.** Interface: `--font-ui` (the system font, as today, with `system-ui` first). Mono: `--font-mono`
  (JetBrains Mono, already shipped) for the terminal, the wordmark, timestamps, counts and keyboard shortcuts (`kbd`).
  The demo uses the mono family at weight 600 for the wordmark; only weight 400 ships, so either a new versioned font
  file is added under `/assets/` (never by changing the existing file in place) or the wordmark uses 400. Logo B owns
  the wordmark (it lands on its own branch), so this plan uses 400 and leaves the choice to that work.
- **Scale.** Six steps from the demo plus one real-app step:

| Token | Size / line height | Today's sizes it absorbs | Count today |
|---|---|---|---|
| `--type-micro` (addition) | 11px/14px | 9, 9.5, 10, 10.5, 11, 11.5 px in tab badges, pills, group counts, IDE meta | 113 |
| `--type-caption` | 12px/16px | 12, 12.5 px | 94 |
| `--type-small` | 13px/20px | 13 px, 0.85rem | 66 |
| `--type-body` | 14px/22px | 14 px | 22 |
| `--type-lead` | 16px/24px | 15, 16, 17 px | 16 |
| `--type-heading` | 19px/26px | 18, 20 px | 9 |
| `--type-display` | 23px/30px | 22, 24 px | 6 |
| stays | 48 px | the reconnect overlay icon (`.overlay-icon`, `styles.css:1750`) | 1 |

- **Weights.** 400, 500, 600 only; 700 (26), 800 (5, badges such as `.task-badge` and `.setup-status-badge`) and
  `bold` (1) become 600.
- **Body size.** `body` gets `--type-body` (14 px). Today it inherits 16 px, so text without its own size shrinks;
  slice 7 lists those elements from its before and after pictures.
- The terminal's own font size is a user setting (`terminal.fontSize`, default 14, `web/settings-schema.js:37-45`)
  and is not touched.

---

## 5. Motion

### 5.1 Rules

- Three durations (`--dur-quick` 100 ms, `--dur-step` 160 ms, `--dur-glide` 240 ms) and three curves: entering things
  settle (`--ease-out`), leaving things clear the way (`--ease-in`), moving things keep their identity
  (`--ease-move`).
- Motion only where something is announced: a state change, an overlay or sheet opening or closing, a toast arriving
  or leaving, a press.
- Loops are removed. A state is shown by its shape, not by a pulse.
- Because the Agents panel and the Sessions list are rebuilt from HTML on every refresh
  (`agent-overview.js:576-638`), an animation tied to element creation would replay on every refresh. A state-change
  animation plays only when the renderer knows the state changed (it keeps the previous state per session id and
  marks the changed row).
- Elements hidden with `display: none` (sheets use `.hidden`, for example `styles.css:1972`) cannot animate out
  by CSS alone; leaving animations need a short script step that removes the element after the animation, as
  `web/toast-service.js` already does for toasts.

### 5.2 The demo's thirteen examples in the real app

| Demo example | Real place | Decision |
|---|---|---|
| Session change: shape scales from 75 percent, label fades in, quick/out | state shape in Agents rows, Sessions rows, tabs | adopted, once per real change |
| Needs you: one ring expands and fades, glide/out | the Needs you shape wherever it appears | adopted; replaces the endless `tab-attention-ring` (`styles.css:617-645`) |
| Switch tabs: underline moves and resizes, step/move | tab bar | not adopted: DeckTerm tabs wrap into rows and columns (`web/app.js:7303-7304`), so a sliding underline would cross rows; the active tab keeps its own marking |
| Overlay: fade and 6 px up, step/out; out quick/in | modals (`styles.css:4358`), Setup and task panels, name dialogs | adopted |
| Commands: fade and 6 px down | command palette (`styles.css:4020`) | adopted |
| Phone request: sheet slides from the bottom, scrim fades, glide/out; drag to dismiss | phone tools sheet, Sessions sheet, compose sheet, settings sheet | slide and scrim adopted; drag to dismiss not adopted (no sheet has a grip today; it is a new interaction for its own slice) |
| First run: same sheet motion | the first-run setup card in the launcher (not a sheet in the real app) | adopted as the "empty workspace" fade only |
| Toast stack: fade across 10 px, neighbours move vertically | `web/toast-service.js` and the toast styles (`styles.css:5856-6045`) | adopted (today: 6 px up in 180 ms, neighbours jump) |
| Empty workspace: fade up 4 px | workspace launcher | adopted for the moment the last terminal closes; the "Good to know" tips stay still as written (`web/workspace-launcher.js:562-563`) |
| Press: scale to 97 percent and back, quick/move | buttons, except tabs, list rows and terminal keys that repeat | adopted |
| Focus: 2 px outline, immediate | every focusable control (today 37 uses of `--focus-ring`, seven of them as a box shadow) | adopted; one outline rule, never transitioned |
| Reconnecting: attempt count fades once per retry | tile chip and status dot (today `pulse` 1 s forever, `styles.css:3755-3770`) | adopted; needs the attempt number in the DOM (small script change) |
| Loading: progress scales on each chunk, step/move | determinate OSC 9;4 progress line (`styles.css:664-671`, today `width 0.3s ease`) | adopted; the indeterminate loop becomes a still faint bar (today's reduced-motion fallback, `:703-706`) |

Also kept, retimed to the tokens: tile entry (`styles.css:5642-5679`) as an announced object.

### 5.3 What never moves

Terminal output and the terminal canvas; scrollback; the Agents list reordering when tiers change (rows jump, no
animated reorder); a working session (no pulse); progress between updates; ordinary hover (the nine `transition: all`
hover rules lose their transition); focus; tile resizing (already `transition: none`, `styles.css:1336`); the dimension
overlay; extra keys while typing.

### 5.4 Reduced motion and settings

- The system setting (`prefers-reduced-motion: reduce`) is the switch. When it is on, every adopted motion jumps to its
  final state at once, per component (not a blanket `animation: none`, because of the connecting chip in 1.5).
- One class on the root element (`still`, as in the demo) mirrors the system setting so script-driven motion (toasts)
  and CSS read one source. A user setting can later toggle the same class; none is added now (open point 5).
- The terminal cursor's blink is xterm's own (`cursorBlink: true`) and is not CSS. See open point 6.

---

## 6. The "needs you" card and "Next request"

What exists today:

- **Agents panel Next** (desktop and IDE view): one button, amber, "Next", with the shortcut Ctrl+Shift+X
  (`web/keyboard-shortcuts.js:68-74`); it visits needs-you sessions and unseen done sessions
  (`agent-overview.js:378-388`, rendered at `:593-596`). The Sessions sheet on phones has the same Next.
- **Quick replies** (touch layouts only): chips that send keys (1, 2, 3, Enter, Esc, Shift+Tab, Ctrl+C) while the agent
  is `blocked` (`web/quick-replies.js:12-35`, `:94-125`). They do not know the question; they send keystrokes.
- **Attention and push**: the tab dot and the push notification say that an agent needs input, never what it asks:
  push bodies are generic on purpose so terminal output never leaves the host
  (`backend/services/push-notifications.ts:160-169`).
- **Task signals**: the toolbar task badge (⚙ running, ⏸ waiting, `web/task-signals.js:36-37`) is separate from
  agents and rarely used.

The demo's card shows the agent's question as a heading inside the prompt bracket, numbered answer buttons, and a field
for a free answer; "Next request" (Alt+J in the demo) jumps to the next session that needs you.

**Look (this plan, slice 11):**
- The prompt bracket and the Needs you shape become the single "needs you" mark: on the quick replies row while the
  agent waits (today tinted blue), on the Agents Next button, on the phone summary chip.
- Next keeps its behaviour and shortcut; it is amber only when at least one session needs you. When only done or error
  sessions remain it turns neutral and says "Next done". Its label becomes "Next request" when the target needs you.
- Quick-reply chips get the demo's answer-button look (40 px desktop, 52 px phone height, number key shown as `kbd`).

**New feature, its own slice and plan (F1, "needs you card"):** showing the question and its choices requires the
question text. Two sources exist or are approved: (a) the server already reads the agent's screen and matches a
"blocked form" rule; the captured fixtures show the question and numbered options on screen
(`backend/fixtures/agent-screens/claude-2.1.308-blocked-question-form.txt`), so a parser could extract them per agent
version; (b) the approved proposal that agents report their own status (F2) could carry the question and choices
directly. Either way the card sends the chosen answer as keystrokes through the existing input path, the text stays
inside the authenticated page (never in a push), and the owner wants to see the phone picture first. F1 depends on F2
or on a screen parser, and on slice 11 for its look.

**New feature, its own plan (F2, "agents report their own status"):** an agent tells DeckTerm "working", "needs you"
(with its question), "done" or "error" itself, instead of DeckTerm reading its screen. It feeds the same six states;
this plan only requires that it maps onto section 3.3.

---

## 7. Out of scope

- **Session history** (the demo's History dialog: a list of a session's state changes with times). It needs a stored
  log of state changes per session. Proposal only: the server already records `agentStatusChangedAt` and a
  per-session events sequence exists in the foundation state, so a later plan can check whether it is enough.
- The needs-you card (F1) and agents reporting their own status (F2): own plans (section 6).
- Drag to dismiss phone sheets; an animated tab underline; animated reordering of the Agents list.
- The terminal's colours, font and cursor; a light theme; a theme editor.
- Logo B and the brand mark itself (its own branch); this plan only places it (slice 12).
- A sweep of every padding and margin to the spacing tokens.

---

## 8. Open points

Each point is something in the approved direction that does not fit the real app as it is, with one recommendation.

1. **The demo's smallest size is 12 px; today 113 declarations are below 12 px** (tab badges, 88 px tier pills,
   group counts, IDE meta). Moving them all to 12 px widens tabs and pills and can push tab labels into truncation.
   Recommendation: add `--type-micro` 11 px for dense desktop chrome only, 12 px everywhere else; the owner sees it in
   the slice 7 picture.
2. **The Accent colour setting** (blue, green, purple, orange, pink) contradicts "one amber accent that means only needs
   you": "orange" is amber, and any accent recolours Settings controls. Recommendation: drop "orange" from the options
   (a stored "orange" falls back to blue through a migration step in `web/settings-migration.js`) and keep the setting for the
   Settings and user-admin highlights only; never for states.
3. **Warnings have no colour in the demo.** Today they are orange (1.6). Recommendation: a warning is neutral text with
   a warning icon (triangle) and, in toasts, a `--secondary` edge; coral stays for errors, amber for needs you.
4. **Layers.** The demo stacks toasts (20) below overlays (30) and dialogs (40); in DeckTerm toasts are on top of
   everything (toast region 1300, palette 1200, compose 1100, modal 1000; `styles.css:5820`, `:4024`, `:6056`,
   `:4358`), so an Undo stays visible after a dialog closes. Recommendation: keep today's order and numbers; the
   `--z-` tokens name them.
5. **A "Reduce motion" switch.** The demo has one as a demo control; DeckTerm has no motion setting. Recommendation:
   follow the system setting only now; the `still` class makes an in-app switch a one-line addition if the owner asks.
6. **The terminal cursor blinks** while the demo's notes say the cursor stays still. Recommendation: keep blinking
   normally (a terminal convention the owner is used to) and turn blinking off when reduced motion is on; show both in
   the slice 16 clip.
7. **Shortcut.** The demo's Next request uses Alt+J; while a terminal has focus most key combinations become input for the
   shell (Alt+J reaches it as Meta+J), and only Ctrl+Shift+letter combinations reach DeckTerm everywhere
   (`web/keyboard-shortcuts.js:5-10`). Recommendation: keep Ctrl+Shift+X.
8. **Toolbar height.** The demo's top bar is 60 px tall; DeckTerm's is 48 px (`--toolbar-height`), and every pixel
   is a terminal row. Recommendation: keep 48 px.
9. **Agents panel toggle placement.** The demo puts "Toggle agents" with the tools on the right; the recorded decision
   is that the toggle is the first, top-left control, in the same place whether the panel is shown or hidden
   (`docs/plans/2026-10-22-agent-attention-design.md:212`, `web/index.html:34-35`). Recommendation: keep the toggle
   first and put logo B's mark right after it; any other placement only with the owner's picture.
10. **Git and search colours.** Git "modified" is amber-yellow (#e3b341) and scrollback-search matches are yellow
    (`web/search-overlay.js:89-114`). Recommendation: git "modified" uses `--secondary` with its "M" letter (added
    and deleted keep green and red); search matches keep yellow because they are inside the terminal and only during
    an explicit search; record that as the one exception.
11. **Tab and group palettes** include amber and orange (`web/terminal-colors.js:1-12`, `web/app.js:146-154`,
    `:184-195`). Recommendation: remove #d29922 and #ffa657 from all three copies (eight colours remain); a working
    folder that hashed to amber changes colour once.

---

## 9. Risks

1. **The size of `web/styles.css`.** 11,663 lines, 519 colour literals, 179 distinct values, rules for the same
   element spread far apart (the reason `web/styles-cascade.test.js` exists). A value change can be cancelled by a
   later rule. Mitigation: the token layer first (no visible change, proven by identical screenshots), then one
   cluster per slice with before and after pictures; extend the cascade test for each selector a slice depends on.
2. **Hard-coded colours that bypass tokens.** The IDE shell alone has 126 literals in its own VS Code grey palette;
   the tools sheet 44; session chips 17. A token change leaves them as they are, so after slice 2 the app looks mixed
   until slices 3 to 5 land. Mitigation: slices 2 to 5 land close together; the owner sees slice 2 as a direction picture and slices 3 to 5 as one
   before and after.
3. **Undefined custom properties with visible fallbacks** (14 names, 1.1). Defining one by accident recolours the IDE
   or git panels. Mitigation: the token test fails if the token layer defines any of them.
4. **Tab layout.** Tabs size their label by measurement (`data-copy-fit` wrapped, truncated, cramped,
   `styles.css:545-549`; `--tab-label-max-width` 72 to 120 px). A 12 px state shape and new type sizes change
   truncation. Mitigation: slice 10 runs the existing tab specs (`tests/navigation-surface.spec.ts:500-515` reads the
   label's text overflow and line height) and pictures at 1440 and 390 px.
5. **End-to-end specs that read colours, sizes or glyphs.** Colours: `tests/mobile-regressions.spec.ts:369-374`
   (transparent helper textarea, not affected) and `:507` (pointer events). Sizes: `tests/workspace-pane-ux.spec.ts:548-563`
   (20 px desktop pane controls) and the 44 px touch controls in `tests/mobile-regressions.spec.ts`; 13 specs and the shared
   fixtures measure bounding boxes. Glyphs: `tests/agents-phone.spec.ts:100`, `:122`, `:260` ("● 1", "●", "✓ 1") and
   `web/agent-overview.test.js:267`, `:401`. Screenshots: five specs save debugging screenshots and
   `tests/frontend-assets.spec.ts` saves review pictures when `DECKTERM_QA_SCREENSHOTS` is set; none compares pixels.
   Mitigation: keep the glyphs in the DOM as text (shapes are drawn beside them and the glyph is visually hidden), keep
   control sizes, and treat any existing test change as needing the operator's explicit approval.
6. **The IDE shell** has its own palette, its own section of the sheet and several undefined-property fallbacks. It is
   desktop only and is where the owner works least on a phone. Mitigation: its own slice (3), pictures in IDE mode.
7. **The vendored xterm styles** (`web/vendor/xterm.css`) and the CodeMirror bundle are never edited. Any override
   goes into our own sheets, scoped under DeckTerm classes; the terminal theme is not changed (1.3).
8. **Reduced motion done with one blanket rule would break the connecting chip** (1.5). Mitigation: per-component
   rules and a test that resolves the chip's final opacity under reduced motion.
9. **Immutable assets.** Files under `/assets/` with a version in the name are never changed in place; a new font
   weight would be a new file name.

## 10. Sources

All counts and ratios were computed for this plan from the files at `dev` `23c2024` with small scripts (CSS rules
parsed with comments removed; contrast with the WCAG 2 formula in 2.3). The demo's token values, examples and the
designer's notes were read from the approved demo files. The recorded toolbar decision is in
`docs/plans/2026-10-22-agent-attention-design.md:212`. No library facts are used beyond what the repository's own code
shows.
