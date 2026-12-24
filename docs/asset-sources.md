# Self-hosted browser assets

DeckTerm serves its browser dependencies from `web/assets/`. The build script
copies the pinned npm packages and checks their bytes without contacting the
network. `web/assets/manifest.json` records every served file, its byte count,
SHA-256 hash, source path or URL, version, license, and any documented transform.

## Sources

| Asset                        | Version | Source                                                                                                     | License                                        |
| ---------------------------- | ------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Lucide UMD, icon subset      | 1.94.0  | `node_modules/lucide/dist/umd/lucide.js`, cut down to the icons the page uses (below)                      | ISC, plus MIT for listed Feather-derived icons |
| diff2html JavaScript and CSS | 3.8.17  | `node_modules/diff2html/bundles/`                                                                          | MIT                                            |
| uPlot JavaScript and CSS     | 1.6.32  | `node_modules/uplot/dist/uPlot.iife.min.js` and `uPlot.min.css`                                            | MIT                                            |
| JetBrains Mono 400           | 5.3.1   | `node_modules/@fontsource/jetbrains-mono/400.css` and its referenced font files                            | SIL OFL 1.1                                    |
| Symbols Nerd Font Mono       | v3.4.0  | Nerd Fonts commit `fa7b859994228a9c8759f99c55a8d31ee92a1b5e`                                               | MIT                                            |

The Nerd Fonts TTF and license are committed inputs. They came from the
immutable `v3.4.0` tag, not the moving `master` branch. Their expected hashes
are enforced by the build script:

```
SymbolsNerdFontMono-Regular-v3.4.0.ttf  f0f624d9b474bea1662cf7e862d44aebe1ae1f6c7f9cb7a0ca5d0e5ac9561c60
licenses/nerd-fonts-v3.4.0-LICENSE       84a7a98c82140fb12c37fe42b93805baa16024cb3e5acc599b7ffe612c55d847
```

The page uses a few dozen of Lucide's icons, so it does not load the whole set (429 KB).
`scripts/build-assets.ts` writes `lucide-1.94.0-subset-<hash>.js`: Lucide's own UMD wrapper and
runtime code (`createElement`, `createIcons`) and, unchanged, only the icon definitions named in
`LUCIDE_ICONS` in `scripts/lucide-subset.ts`. The name carries a hash of the content, because
`/assets/` files with a version in the name are served as immutable: a changed icon list is a new
file, the build removes the old one and points `web/index.html` at the new one. The manifest
records the transform. `scripts/build-assets.test.ts` reads the page's code under `web/` and
fails when the code asks for an icon that is not in the list, when the list holds an icon nothing
asks for, or when an icon draws anything other than what the full set draws. To add an icon, use
it in `web/`, add its name to `LUCIDE_ICONS` and run `bun run assets:build`.

uPlot draws the charts of the Monitor. The page loads its script before `web/host-chart.js`, the
only file that calls it. It fits the page's content security policy (scripts from DeckTerm's own
address only, nothing made from text): `scripts/build-assets.test.ts` fails when a new version
contains `eval`, `new Function` or code that writes markup.

Run `bun run assets:build` after intentionally changing a pinned asset dependency.
Run `bun run assets:check` in CI or before review. The check compares the
committed outputs with the installed, exact dependency versions and never
starts the application or fetches the network.
