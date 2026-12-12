import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The token layer of the session-signals look (plan:
// docs/plans/2026-12-12-session-signals-look.md, slice 1; design section 2).
// Slice 1 adds the tokens without changing the look: tokens that a rule reads
// hold today's values, the older custom properties are aliases of them, and
// tokens nothing reads yet hold their final values. Later slices change the
// expected values here together with the sheet.
//
// The sheet is parsed the way web/styles-cascade.test.js parses it: ordered
// rules, top level plus one level of @media.

const readSheet = (name) =>
  readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );

function parseRules(text, media = null, out = []) {
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) break;
    const prelude = text.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === "{") depth += 1;
      else if (text[j] === "}") depth -= 1;
      j += 1;
    }
    const body = text.slice(open + 1, j - 1);
    if (prelude.startsWith("@media")) {
      parseRules(body, prelude.replace(/^@media\s*/, ""), out);
    } else if (!prelude.startsWith("@")) {
      const decls = [];
      for (const part of body.split(";")) {
        const colon = part.indexOf(":");
        if (colon < 0) continue;
        decls.push([
          part.slice(0, colon).trim(),
          part.slice(colon + 1).replace(/\s+/g, " ").trim(),
        ]);
      }
      out.push({
        media,
        selectors: prelude.split(",").map((s) => s.replace(/\s+/g, " ").trim()),
        decls,
      });
    }
    i = j;
  }
  return out;
}

const styles = parseRules(readSheet("./styles.css"));
const ownSheets = [...styles, ...parseRules(readSheet("./interaction.css"))];

// Every declaration of a custom property in our own sheets.
const customDeclarations = ownSheets.flatMap((rule) =>
  rule.decls
    .filter(([name]) => name.startsWith("--"))
    .map(([name, value]) => ({ name, value, rule })),
);

// The main :root block (top level, the first one in styles.css).
const root = styles.find(
  (rule) => rule.media === null && rule.selectors.includes(":root"),
);
const rootValue = (name) =>
  root.decls.filter(([key]) => key === name).map(([, value]) => value).at(-1);

// Follows var(--x) chains inside :root to a literal.
function resolveRoot(name, seen = new Set()) {
  if (seen.has(name)) throw new Error(`var() cycle at ${name}`);
  seen.add(name);
  const value = rootValue(name);
  if (value === undefined) return undefined;
  const alias = /^var\((--[\w-]+)\)$/.exec(value);
  return alias ? resolveRoot(alias[1], seen) : value;
}

// Last value of `prop` for an exact selector at the top level.
function resolve(selector, prop) {
  let value;
  for (const rule of styles) {
    if (rule.media !== null || !rule.selectors.includes(selector)) continue;
    for (const [key, v] of rule.decls) if (key === prop) value = v;
  }
  return value;
}

const hex = (value) => {
  const raw = String(value || "").trim().toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(raw);
  return short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}` : raw;
};

// Design 2.1, with the value each token has after slice 1.
const TOKENS = {
  // Read today (through the aliases below): today's values.
  "--surface-0": "#0d1117",
  "--surface-1": "#161b22",
  "--surface-2": "#21262d",
  "--surface-3": "#30363d",
  "--border": "#30363d",
  "--border-strong": "#484f58",
  "--text": "#c9d1d9",
  "--secondary": "#8b949e",
  "--muted": "#6e7681",
  "--working": "#58a6ff",
  "--done": "#3fb950",
  "--error": "#f85149",
  "--focus": "#58a6ff",
  "--primary-fill": "#238636",
  "--primary-fill-hover": "#2ea043",
  "--primary-ink": "#ffffff",
  // body reads it: today's body stack (slice 7 changes it).
  "--font-ui": '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  // Nothing reads these yet: final values.
  "--border-subtle": "#1f2330",
  "--needs": "#f5a524",
  "--offline": "#a4a8ba",
  "--scrim": "rgb(3 5 10 / 0.64)",
  "--type-micro": "11px/14px",
  "--type-caption": "12px/16px",
  "--type-small": "13px/20px",
  "--type-body": "14px/22px",
  "--type-lead": "16px/24px",
  "--type-heading": "19px/26px",
  "--type-display": "23px/30px",
  "--weight-regular": "400",
  "--weight-medium": "500",
  "--weight-strong": "600",
  "--space-1": "4px",
  "--space-2": "8px",
  "--space-3": "12px",
  "--space-4": "16px",
  "--space-5": "20px",
  "--space-6": "24px",
  "--space-8": "32px",
  "--space-10": "40px",
  "--space-12": "48px",
  "--radius-sm": "5px",
  "--radius-md": "9px",
  "--radius-lg": "16px",
  "--radius-pill": "999px",
  "--shadow-float": "0 6px 20px rgb(0 0 0 / 0.26)",
  "--shadow-modal": "0 24px 64px rgb(0 0 0 / 0.46)",
  "--z-bar": "auto",
  "--z-dialog": "1000",
  "--z-overlay": "1200",
  "--z-toast": "1300",
  "--dur-quick": "100ms",
  "--dur-step": "160ms",
  "--dur-glide": "240ms",
  "--ease-out": "cubic-bezier(0.2, 0.8, 0.2, 1)",
  "--ease-in": "cubic-bezier(0.4, 0, 1, 1)",
  "--ease-move": "cubic-bezier(0.4, 0, 0.2, 1)",
};

// Today's custom properties and the colour each one showed before slice 1.
const TODAY = {
  "--bg-primary": "#0d1117",
  "--bg-secondary": "#161b22",
  "--bg-tertiary": "#21262d",
  "--bg-hover": "#30363d",
  "--border-primary": "#30363d",
  "--border-hover": "#484f58",
  "--text-primary": "#c9d1d9",
  "--text-secondary": "#8b949e",
  "--text-muted": "#6e7681",
  "--accent-blue": "#58a6ff",
  "--accent-green": "#3fb950",
  "--accent-red": "#f85149",
  "--accent-orange": "#d29922",
  "--btn-green": "#238636",
  "--btn-green-hover": "#2ea043",
  "--focus-ring": "#58a6ff",
};

// Which token each older name is an alias of (--accent-orange has none).
const ALIASES = {
  "--bg-primary": "--surface-0",
  "--bg-secondary": "--surface-1",
  "--bg-tertiary": "--surface-2",
  "--bg-hover": "--surface-3",
  "--border-primary": "--border",
  "--border-hover": "--border-strong",
  "--text-primary": "--text",
  "--text-secondary": "--secondary",
  "--text-muted": "--muted",
  "--accent-blue": "--working",
  "--accent-green": "--done",
  "--accent-red": "--error",
  "--focus-ring": "--focus",
  "--btn-green": "--primary-fill",
  "--btn-green-hover": "--primary-fill-hover",
};

// Design 2.2: rules read these with a fallback that is on screen today, so
// defining one would change the look (--font-mono is defined in slice 7).
// --color-accent is set by script from the Accent setting, never in a sheet.
const FORBIDDEN = [
  "--font-mono",
  "--bg-input",
  "--accent-primary",
  "--bg-selected",
  "--accent-blue-hover",
  "--bg-sidebar",
  "--bg-hover-strong",
  "--warning",
  "--success",
  "--border-color",
  "--color-accent",
  "--accent-color",
  "--bg-color",
  "--accent-hover",
];

// The layer each --z- token names and the rule that holds its number today
// (design, open point 4). The toolbar sets no z-index, hence auto.
const LAYERS = {
  "--z-bar": ".toolbar",
  "--z-dialog": ".modal",
  "--z-overlay": ".command-palette",
  "--z-toast": ".toast-region",
};

const isColour = (value) => /^(#|rgb)/.test(value);

test("every design token is defined exactly once, in the main :root", () => {
  expect(root).toBeDefined();
  for (const name of Object.keys(TOKENS)) {
    const declarations = customDeclarations.filter((d) => d.name === name);
    expect({ name, count: declarations.length }).toEqual({ name, count: 1 });
    expect(declarations[0].rule).toBe(root);
  }
});

test("each token holds its slice-1 value", () => {
  for (const [name, expected] of Object.entries(TOKENS)) {
    const value = resolveRoot(name);
    expect({ name, value: isColour(expected) ? hex(value) : value }).toEqual({
      name,
      value: expected,
    });
  }
});

test("today's custom properties are aliases and resolve to today's colours", () => {
  for (const [name, alias] of Object.entries(ALIASES)) {
    expect({ name, value: rootValue(name) }).toEqual({
      name,
      value: `var(${alias})`,
    });
  }
  for (const [name, colour] of Object.entries(TODAY)) {
    expect({ name, colour: hex(resolveRoot(name)) }).toEqual({ name, colour });
    // Defined once, so no later rule changes what the alias gives.
    expect(customDeclarations.filter((d) => d.name === name).length).toBe(1);
  }
});

test("none of the fourteen names the design forbids is defined", () => {
  expect(FORBIDDEN.length).toBe(14);
  const defined = customDeclarations
    .map((d) => d.name)
    .filter((name) => FORBIDDEN.includes(name));
  expect(defined).toEqual([]);
});

test("each --z- token keeps the number its layer uses today", () => {
  const zTokens = Object.keys(TOKENS).filter((name) => name.startsWith("--z-"));
  expect(zTokens.sort()).toEqual(Object.keys(LAYERS).sort());
  for (const [name, selector] of Object.entries(LAYERS)) {
    const today = resolve(selector, "z-index") ?? "auto";
    expect({ name, value: resolveRoot(name) }).toEqual({ name, value: today });
  }
});

test("body reads the interface font from --font-ui", () => {
  expect(resolve("body", "font-family")).toBe("var(--font-ui)");
});
