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
  expect(subsetName).toMatch(/^lucide-1\.41\.0-subset-[0-9a-f]{12}\.js$/);
  const shipped = readdirSync(join(repositoryRoot, "web/assets")).filter((name) => name.startsWith("lucide"));
  expect(shipped).toEqual([subsetName]);
});
