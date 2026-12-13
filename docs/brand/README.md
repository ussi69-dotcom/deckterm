# DeckTerm brand files

The DeckTerm mark is a letter D drawn as a terminal window: the body is the D,
and inside it sit a prompt (`>`) and a cursor (`_`). All files share one
geometry on a 64 x 64 grid.

## Files

| File | What it is for |
| --- | --- |
| `deckterm-mark.svg` | The main mark: amber body, dark ink, transparent background. Use it on dark backgrounds (and in this repository's README). |
| `deckterm-mark-light.svg` | The same mark for light backgrounds: deeper amber body, light ink. |
| `deckterm-mark-mono.svg` | The one-colour mark: light grey body, dark ink. This is the version used inside the app. |
| `deckterm-mark-small.svg` | The small variant for 16 px and below: no cursor, a bolder prompt. |

The app's own icon files live in `web/`:

| File | What it is for |
| --- | --- |
| `web/app-icon.svg` | Installed-app icon: the amber mark on a dark rounded tile. |
| `web/app-icon-maskable.svg` | The same without rounded corners (full bleed), the mark inside the inner 80 % safe circle, for platforms that crop icons to their own shape. |
| `web/icon-192.png`, `web/icon-512.png` | PNG copies of `app-icon.svg` (transparent corners). Also the push notification icon. |
| `web/icon-maskable-512.png` | PNG copy of `app-icon-maskable.svg`. |
| `web/apple-touch-icon.png` | 180 px, full bleed, opaque: the home-screen icon on iPhone and iPad. |
| `web/favicon.svg` | Browser tab icon: the small variant without a tile. It switches colours with the browser's light or dark scheme. |
| `web/favicon-32.png` | PNG fallback of the favicon in its dark-scheme colours, transparent background. |

Inside the app the mark is drawn from one place, `web/brand-mark.js` (the
toolbar brand and the launcher lockup).

## Colours

| Use | Body | Ink (prompt and cursor) |
| --- | --- | --- |
| On dark | `#f5a524` | `#0e1016` |
| On light | `#d98a00` | `#f4f5f7` (`#ffffff` in the small variant) |
| One colour | `#e8eaf0` | `#0e1016` |
| Favicon, dark scheme | `#f5a524` | `#1b1f2a` |
| Favicon, light scheme | `#d98a00` | `#ffffff` |

The app icon tile is `#0e1016`.

## The rule

Amber is the state colour inside the app: it means "an agent needs you". So the
mark inside the app is always one-colour (its body follows `currentColor`).
Amber appears only outside the app's interface: the app icon, the browser tab
icon and these brand files.

## Regenerating the PNGs

The PNGs are rendered from the SVGs in `web/` by
`scripts/render-brand-icons.mjs`, which uses the Chromium of the Playwright
that `tests/` already installs (no extra dependency):

```bash
cd tests && npm ci && npx playwright install chromium && cd ..
node scripts/render-brand-icons.mjs
```

Run it after changing `web/app-icon.svg`, `web/app-icon-maskable.svg` or
`web/favicon.svg`, and commit the PNGs it writes. The output is deterministic
for a given Chromium build.
