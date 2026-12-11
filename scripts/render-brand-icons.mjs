// Renders the PNG copies of the brand icons from their SVG sources in web/,
// with the Chromium of the Playwright that tests/ already installs (no new
// dependency). Run from anywhere, after `cd tests && npm ci`:
//
//   node scripts/render-brand-icons.mjs
//
// Each PNG is rendered at its exact pixel size (device scale factor 1).
// Transparent outputs keep the corners outside the rounded tile clear; the
// full-bleed outputs (maskable, Apple touch icon) are opaque.
import { writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "../tests/node_modules/playwright/index.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

export const BRAND_ICON_TARGETS = [
  { source: "web/app-icon.svg", output: "web/icon-192.png", size: 192, transparent: true },
  { source: "web/app-icon.svg", output: "web/icon-512.png", size: 512, transparent: true },
  { source: "web/app-icon-maskable.svg", output: "web/icon-maskable-512.png", size: 512, transparent: false },
  { source: "web/app-icon-maskable.svg", output: "web/apple-touch-icon.png", size: 180, transparent: false },
  // The favicon fallback uses the dark-scheme colours of favicon.svg.
  { source: "web/favicon.svg", output: "web/favicon-32.png", size: 32, transparent: true, colorScheme: "dark" },
];

async function render(browser, target) {
  const svg = await readFile(root + target.source);
  const context = await browser.newContext({
    viewport: { width: target.size, height: target.size },
    deviceScaleFactor: 1,
    colorScheme: target.colorScheme || "dark",
  });
  const page = await context.newPage();
  const background = target.transparent ? "transparent" : "#0e1016";
  const src = `data:image/svg+xml;base64,${svg.toString("base64")}`;
  await page.setContent(
    `<!doctype html><style>html,body{margin:0;background:${background}}img{display:block}</style>` +
      `<img src="${src}" width="${target.size}" height="${target.size}">`,
  );
  await page.locator("img").evaluate((img) => img.decode());
  const png = await page.screenshot({
    type: "png",
    omitBackground: target.transparent,
    clip: { x: 0, y: 0, width: target.size, height: target.size },
  });
  await context.close();
  writeFileSync(root + target.output, png);
  return `${target.output} (${target.size}x${target.size}${target.transparent ? ", transparent" : ""})`;
}

const browser = await chromium.launch();
try {
  for (const target of BRAND_ICON_TARGETS) {
    console.log(await render(browser, target));
  }
} finally {
  await browser.close();
}
