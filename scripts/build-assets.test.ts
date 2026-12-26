import { expect, spyOn, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { lucideAssetName, verifyAssets } from "./build-assets";
import {
  LUCIDE_ICONS,
  NOT_ICON_WORDS,
  findIconNames,
  lucideKey,
} from "./lucide-subset";

const repositoryRoot = resolve(import.meta.dir, "..");

test("committed self-hosted assets match their pinned sources byte-for-byte", () => {
  expect(verifyAssets()).toEqual([]);
});

// ---------------------------------------------------------------------------
// The Lucide icon subset (scripts/lucide-subset.ts)
// ---------------------------------------------------------------------------

type Lucide = {
  icons: Record<string, unknown>;
  createElement: (node: unknown, attrs?: Record<string, unknown>) => FakeNode;
  createIcons: (options?: Record<string, unknown>) => void;
};

/** Runs a Lucide UMD file the way a page would, without a page. */
function loadLucide(path: string): Lucide {
  const module = { exports: {} as Record<string, unknown> };
  new Function("module", "exports", readFileSync(path, "utf8"))(module, module.exports);
  return module.exports as unknown as Lucide;
}

// The full set as the page loaded it before (the package's minified UMD
// file), and the subset the page loads now.
const full = loadLucide(join(repositoryRoot, "node_modules/lucide/dist/umd/lucide.min.js"));
const subsetName = lucideAssetName();
const subset = loadLucide(join(repositoryRoot, "web/assets", subsetName));
const isIconName = (name: string) => Object.hasOwn(full.icons, lucideKey(name));

type FakeNode = {
  tag: string;
  attrs: Record<string, string>;
  children: FakeNode[];
  setAttribute(name: string, value: string): void;
  appendChild(child: FakeNode): void;
};

/** Just enough of a document for createElement and createIcons. */
function withFakeDocument<T>(run: () => T): T {
  const previous = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    createElementNS: (_ns: string, tag: string): FakeNode => ({
      tag,
      attrs: {},
      children: [],
      setAttribute(name, value) {
        this.attrs[name] = value;
      },
      appendChild(child) {
        this.children.push(child);
      },
    }),
  };
  try {
    return run();
  } finally {
    (globalThis as { document?: unknown }).document = previous;
  }
}

function serialize(node: FakeNode): string {
  const attrs = Object.entries(node.attrs).map(([name, value]) => ` ${name}="${value}"`).join("");
  return `<${node.tag}${attrs}>${node.children.map(serialize).join("")}</${node.tag}>`;
}

/** An <i data-lucide="name"> placeholder in a fake root, run through
 *  createIcons; returns what replaced it (null when nothing did). */
function replacePlaceholder(lucide: Lucide, name: string): string | null {
  let replacement: FakeNode | null = null;
  const element = {
    attributes: [{ name: "data-lucide", value: name }],
    getAttribute: (attr: string) => (attr === "data-lucide" ? name : null),
    parentNode: {
      replaceChild(next: FakeNode) {
        replacement = next;
      },
    },
  };
  const root = {
    querySelectorAll: (selector: string) => (selector === "[data-lucide]" ? [element] : []),
  };
  withFakeDocument(() => lucide.createIcons({ root }));
  return replacement ? serialize(replacement) : null;
}

test("the subset holds exactly the icons the page's code asks for", () => {
  const { asked } = findIconNames(repositoryRoot, isIconName);
  const listed = new Set(LUCIDE_ICONS);
  const missing = [...asked.keys()]
    .filter((name) => !listed.has(name))
    .map((name) => `${name} (${asked.get(name)!.join(", ")})`);
  const unknown = [...asked.keys()]
    .filter((name) => !isIconName(name))
    .map((name) => `${name} (${asked.get(name)!.join(", ")})`);
  const unused = LUCIDE_ICONS.filter((name) => !asked.has(name));
  // missing: add the name to LUCIDE_ICONS in scripts/lucide-subset.ts and run
  // bun run assets:build. unused: remove it there (and rebuild).
  expect({ missing, unknown, unused }).toEqual({ missing: [], unknown: [], unused: [] });
  expect([...LUCIDE_ICONS]).toEqual([...new Set(LUCIDE_ICONS)].sort());
});

test("every other Lucide icon name in the page's code is a known plain word", () => {
  const { asked, words } = findIconNames(repositoryRoot, isIconName);
  // A quoted word that is an icon name but was not read as asking for an
  // icon: either the page shows it as an icon in a way findIconNames does not
  // know yet (teach it that form), or it is a plain word (add it to
  // NOT_ICON_WORDS with what it is).
  const unclassified = [...words.keys()]
    .filter((name) => !Object.hasOwn(NOT_ICON_WORDS, name))
    .map((name) => `${name} (${words.get(name)!.join(", ")})`);
  const stale = Object.keys(NOT_ICON_WORDS).filter((name) => !words.has(name) && !asked.has(name));
  const askedAfterAll = Object.keys(NOT_ICON_WORDS).filter((name) => asked.has(name));
  expect({ unclassified, stale, askedAfterAll }).toEqual({ unclassified: [], stale: [], askedAfterAll: [] });
});

test("each icon in the subset draws exactly what the full set draws", () => {
  const keys = [...new Set(LUCIDE_ICONS.map(lucideKey))].sort();
  expect(Object.keys(subset.icons).sort()).toEqual(keys);
  for (const key of keys) {
    expect({ key, node: subset.icons[key] }).toEqual({ key, node: full.icons[key] });
  }
  for (const name of LUCIDE_ICONS) {
    const drawn = replacePlaceholder(subset, name);
    expect(drawn).toContain(`class="lucide lucide-${name}"`);
    expect({ name, drawn }).toEqual({ name, drawn: replacePlaceholder(full, name) });
    const attrs = { "data-lucide": name, class: `lucide lucide-${name}` };
    expect(withFakeDocument(() => serialize(subset.createElement(subset.icons[lucideKey(name)], attrs)))).toBe(
      withFakeDocument(() => serialize(full.createElement(full.icons[lucideKey(name)], attrs))),
    );
  }
});

test("an unknown icon name leaves its placeholder in place, as the full set does", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(replacePlaceholder(full, "no-such-icon")).toBeNull();
    expect(replacePlaceholder(subset, "no-such-icon")).toBeNull();
    // An icon of the full set that the page never asks for: the same.
    expect(isIconName("zodiac-leo")).toBe(true);
    expect(replacePlaceholder(subset, "zodiac-leo")).toBeNull();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(String(warn.mock.calls[2][0])).toContain("icon name was not found");
  } finally {
    warn.mockRestore();
  }
});

test("the page loads the subset and the full icon set is no longer shipped", () => {
  const html = readFileSync(join(repositoryRoot, "web/index.html"), "utf8");
  expect(html.match(/\/assets\/lucide-[^"]+/g)).toEqual([`/assets/${subsetName}`]);
  expect(subsetName).toMatch(/^lucide-1\.94\.0-subset-[0-9a-f]{12}\.js$/);
  const shipped = readdirSync(join(repositoryRoot, "web/assets")).filter((name) => name.startsWith("lucide"));
  expect(shipped).toEqual([subsetName]);
});

// ---------------------------------------------------------------------------
// uPlot (the charts of the Monitor, through web/host-chart.js)
// ---------------------------------------------------------------------------

const uplotFile = (pattern: RegExp): string => {
  const shipped = readdirSync(join(repositoryRoot, "web/assets")).filter((name) => pattern.test(name));
  expect(shipped.length).toBe(1);
  return shipped[0];
};

test("the page loads the shipped uPlot script and stylesheet, the script before the module that uses it", () => {
  const html = readFileSync(join(repositoryRoot, "web/index.html"), "utf8");
  const script = uplotFile(/^uplot-\d+\.\d+\.\d+\.iife\.min\.js$/);
  const stylesheet = uplotFile(/^uplot-\d+\.\d+\.\d+\.min\.css$/);
  const asked = [...html.matchAll(/\/assets\/uplot-[^"]+/g)].map(([path]) => path);
  expect(asked.sort()).toEqual([`/assets/${script}`, `/assets/${stylesheet}`].sort());
  const loaded = html.indexOf(`<script src="/assets/${script}"></script>`);
  expect(loaded).toBeGreaterThan(-1);
  expect(html.indexOf('<script src="/host-chart.js')).toBeGreaterThan(loaded);
  expect(readFileSync(join(repositoryRoot, "web/assets/licenses/uplot-MIT.txt"), "utf8")).toContain("Leon Sorokin");
});

// The page's content security policy allows no code made from text. An update
// that needs it would fail only in the browser, so it fails here.
test("the shipped uPlot makes no code or markup from text", () => {
  const source = readFileSync(join(repositoryRoot, "web/assets", uplotFile(/^uplot-.+\.js$/)), "utf8");
  expect(source).not.toMatch(/\beval\b|\bFunction\s*\(|\bimport\s*\(|set(?:Timeout|Interval)\s*\(\s*["'`]/);
  expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  const uPlot = new Function(`${source}; return uPlot;`)() as { sync?: unknown };
  expect(typeof uPlot).toBe("function");
  expect(typeof uPlot.sync).toBe("function");
});

// ---------------------------------------------------------------------------
// diff2html (the Git panel's fallback diff view)
// ---------------------------------------------------------------------------

// The page puts diff2html's output into the panel as HTML (showDiffContent in
// web/app.js), so the library is what keeps a file name or a line of a diff
// from becoming markup. This runs the shipped file, with the page's options,
// on a diff whose names and lines carry tags: an update that stops writing
// them as text fails here. A new element in the list of tags is not wrong by
// itself: look at what the new version draws, then add it.
test("the shipped diff2html writes the file names and lines of a diff as text, not as tags", () => {
  const shipped = readdirSync(join(repositoryRoot, "web/assets")).filter((name) => /^diff2html-.+\.min\.js$/.test(name));
  expect(shipped.length).toBe(1);
  const module = { exports: {} as { html?: (diff: string, options: Record<string, unknown>) => string } };
  new Function("module", "exports", readFileSync(join(repositoryRoot, "web/assets", shipped[0]), "utf8"))(
    module,
    module.exports,
  );
  const hostile = "<img src=x onerror=alert(1)>";
  const name = `a${hostile}.txt`;
  const diff = [
    `diff --git a/${name} b/${name}`,
    "index 1111111..2222222 100644",
    `--- a/${name}`,
    `+++ b/${name}`,
    `@@ -1,3 +1,3 @@ ${hostile}`,
    ` keep ${hostile}`,
    '-old <script>alert(2)</script> "q"',
    "+new <script>alert(3)</script> <b>bold</b>",
    " end",
    'diff --git a/ren"><svg onload=alert(4)>.js b/ren2.js',
    "similarity index 90%",
    'rename from ren"><svg onload=alert(4)>.js',
    "rename to ren2.js",
    "",
  ].join("\n");
  const html = module.exports.html!(diff, {
    drawFileList: false,
    matching: "lines",
    outputFormat: "line-by-line",
    renderNothingWhenEmpty: false,
  });
  // The text arrived, written as text.
  expect(html).toContain("a&lt;img src=x onerror=alert(1)&gt;.txt");
  expect(html).toContain("&lt;script&gt;");
  expect(html).toContain("&lt;b&gt;bold");
  // Only the library's own elements, none of them with an event handler.
  const tags = [...new Set([...html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9-]*)/g)].map(([, tag]) => tag.toLowerCase()))];
  expect(tags.sort()).toEqual(["del", "div", "input", "ins", "label", "path", "span", "svg", "table", "tbody", "td", "tr"]);
  expect([...html.matchAll(/<[^>]*\son[a-z]+\s*=/gi)].map(([found]) => found)).toEqual([]);
});
