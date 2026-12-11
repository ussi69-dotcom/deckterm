import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { brandMarkSvg, mountBrandMarks } from "./brand-mark";

const webPath = (relativePath) =>
  fileURLToPath(new URL(relativePath, import.meta.url));
const readText = (relativePath) => readFileSync(webPath(relativePath), "utf8");
const AMBER = /#f5a524|#d98a00/i;

test("brandMarkSvg: one-colour mark (currentColor body), never amber", () => {
  const svg = brandMarkSvg({ size: 22 });
  expect(svg).toContain('fill="currentColor"');
  expect(svg).toContain('width="22"');
  expect(svg).toContain('aria-hidden="true"');
  expect(svg).toContain("M8 6h22a26 26 0 0 1 0 52H8a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3z");
  // Full variant: the prompt and the cursor.
  expect(svg).toContain('d="M16 21l10 11-10 11"');
  expect(svg).toContain("<rect");
  expect(svg).not.toMatch(AMBER);
  expect(brandMarkSvg({ size: 28 })).toContain('width="28"');
});

test("brandMarkSvg: 16 px and below draws the small variant without the cursor", () => {
  const svg = brandMarkSvg({ size: 16 });
  expect(svg).toContain('d="M16 19l12 13-12 13"');
  expect(svg).toContain('stroke-width="8.5"');
  expect(svg).not.toContain("<rect");
  expect(svg).not.toMatch(AMBER);
});

test("mountBrandMarks fills every [data-brand-mark] element at its size", () => {
  const nodes = [
    { dataset: { brandMark: "22" }, innerHTML: "" },
    { dataset: { brandMark: "14" }, innerHTML: "" },
  ];
  const root = {
    querySelectorAll: (selector) =>
      selector === "[data-brand-mark]" ? nodes : [],
  };
  expect(mountBrandMarks(root)).toBe(2);
  expect(nodes[0].innerHTML).toContain('width="22"');
  expect(nodes[0].innerHTML).toContain("<rect");
  expect(nodes[1].innerHTML).not.toContain("<rect");
  expect(mountBrandMarks(null)).toBe(0);
});

test("manifest lists the app icons with the right purpose, and every file exists", () => {
  const manifest = JSON.parse(readText("./manifest.webmanifest"));
  const icons = manifest.icons.map(({ src, sizes, type, purpose }) => ({
    src,
    sizes,
    type,
    purpose,
  }));
  expect(icons).toEqual([
    { src: "/app-icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    { src: "/app-icon-maskable.svg", sizes: "any", type: "image/svg+xml", purpose: "maskable" },
  ]);
  for (const icon of icons) {
    expect(existsSync(webPath(`.${icon.src}`))).toBe(true);
  }
  // A PNG's real pixel size matches what the manifest says.
  for (const icon of icons.filter((entry) => entry.type === "image/png")) {
    const png = readFileSync(webPath(`.${icon.src}`));
    const size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
    expect(size).toBe(icon.sizes);
  }
});

test("index.html links the favicon files and the Apple icon, not the old data-URI icon", () => {
  const indexHtml = readText("./index.html");
  expect(indexHtml).toContain(
    '<link rel="icon" type="image/svg+xml" href="/favicon.svg"',
  );
  expect(indexHtml).toContain(
    '<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"',
  );
  expect(indexHtml).toContain(
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png"',
  );
  expect(indexHtml).not.toContain("data:image/svg+xml");
  for (const name of ["favicon.svg", "favicon-32.png", "apple-touch-icon.png"]) {
    expect(existsSync(webPath(`./${name}`))).toBe(true);
  }
  const apple = readFileSync(webPath("./apple-touch-icon.png"));
  expect([apple.readUInt32BE(16), apple.readUInt32BE(20)]).toEqual([180, 180]);
  // Colour type 2 = RGB without an alpha channel: no transparency.
  expect(apple[25]).toBe(2);
  // The page's content policy loads images from its own origin.
  const boundary = readFileSync(
    webPath("../backend/services/browser-boundary.ts"),
    "utf8",
  );
  expect(boundary).toMatch(/img-src 'self'/);
});

test("favicon.svg is the small variant and follows the colour scheme", () => {
  const svg = readText("./favicon.svg");
  expect(svg).toContain('d="M16 19l12 13-12 13"');
  expect(svg).not.toContain("<rect");
  expect(svg).toContain("prefers-color-scheme: light");
  expect(svg).toMatch(/#f5a524[\s\S]*#1b1f2a[\s\S]*#d98a00[\s\S]*#ffffff/);
});

test("the toolbar brand sits right after the Agents panel toggle, decorative only", () => {
  const indexHtml = readText("./index.html");
  const toggleEnd = indexHtml.indexOf(
    "</button>",
    indexHtml.indexOf('id="agents-panel-toggle"'),
  );
  const nextTag = indexHtml.slice(toggleEnd + "</button>".length).match(/<(?!!--)[a-z][^>]*>/);
  expect(nextTag[0]).toContain('class="toolbar-brand"');
  expect(nextTag[0]).toContain('data-brand-mark="22"');
  expect(nextTag[0]).toContain('aria-hidden="true"');
  expect(nextTag[0]).not.toContain("title=");
  // brand-mark.js loads before the launcher that uses it.
  expect(indexHtml.indexOf("/brand-mark.js")).toBeGreaterThan(-1);
  expect(indexHtml.indexOf("/brand-mark.js")).toBeLessThan(
    indexHtml.indexOf("/workspace-launcher.js"),
  );
});

test("push notifications use the PNG app icon", () => {
  const worker = readText("./service-worker.js");
  expect(worker).toContain('icon: "/icon-192.png"');
  expect(existsSync(webPath("./icon-192.png"))).toBe(true);
});

test("the brand files exist and are not ignored by git (releases ship the git tree)", () => {
  const files = [
    "web/app-icon.svg",
    "web/app-icon-maskable.svg",
    "web/icon-192.png",
    "web/icon-512.png",
    "web/icon-maskable-512.png",
    "web/apple-touch-icon.png",
    "web/favicon.svg",
    "web/favicon-32.png",
    "web/brand-mark.js",
    "docs/brand/deckterm-mark.svg",
    "docs/brand/deckterm-mark-light.svg",
    "docs/brand/deckterm-mark-mono.svg",
    "docs/brand/deckterm-mark-small.svg",
    "docs/brand/README.md",
    "scripts/render-brand-icons.mjs",
  ];
  const repo = webPath("../");
  for (const file of files) expect(existsSync(repo + file)).toBe(true);
  const ignored = Bun.spawnSync(["git", "check-ignore", "--no-index", ...files], {
    cwd: repo,
  });
  // Exit 1: none of the paths is ignored.
  expect(ignored.stdout.toString()).toBe("");
  expect(ignored.exitCode).toBe(1);
});
