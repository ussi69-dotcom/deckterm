import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The token layer of the session-signals look (plan:
// docs/plans/2026-12-12-session-signals-look.md, slice 1; design section 2).
// Slice 1 added the tokens without changing the look: the older custom
// properties are aliases of them. Slice 2 gives the surfaces, borders, text,
// scrim and the primary button their final values; the state colours and the
// font keep today's values until their slices. Later slices change the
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

// Design 2.1, with the value each token has after slice 2.
const TOKENS = {
  // Slice 2: the neutral palette takes its final values.
  "--surface-0": "#0e1016",
  "--surface-1": "#12141b",
  "--surface-2": "#1a1d27",
  "--surface-3": "#232735",
  "--border": "#343a4d",
  "--border-strong": "#484f58",
  "--text": "#e4e7ef",
  "--secondary": "#9aa1b2",
  "--muted": "#8992a7",
  // The light primary button: --text, --secondary and --surface-0.
  "--primary-fill": "#e4e7ef",
  "--primary-fill-hover": "#9aa1b2",
  "--primary-ink": "#0e1016",
  // State colours and focus: today's values until their slices.
  "--working": "#58a6ff",
  "--done": "#3fb950",
  "--error": "#f85149",
  "--focus": "#58a6ff",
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

// The older custom properties and the colour each one gives after slice 2
// (before slice 2: #0d1117, #161b22, #21262d, #30363d, #30363d, #c9d1d9,
// #8b949e, #6e7681, and the green button #238636 / #2ea043).
const TODAY = {
  "--bg-primary": "#0e1016",
  "--bg-secondary": "#12141b",
  "--bg-tertiary": "#1a1d27",
  "--bg-hover": "#232735",
  "--border-primary": "#343a4d",
  "--border-hover": "#484f58",
  "--text-primary": "#e4e7ef",
  "--text-secondary": "#9aa1b2",
  "--text-muted": "#8992a7",
  "--accent-blue": "#58a6ff",
  "--accent-green": "#3fb950",
  "--accent-red": "#f85149",
  "--accent-orange": "#d29922",
  "--btn-green": "#e4e7ef",
  "--btn-green-hover": "#9aa1b2",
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

test("each token holds its slice-2 value", () => {
  for (const [name, expected] of Object.entries(TOKENS)) {
    const value = resolveRoot(name);
    expect({ name, value: isColour(expected) ? hex(value) : value }).toEqual({
      name,
      value: expected,
    });
  }
});

test("the older custom properties are aliases and resolve to the expected colours", () => {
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

// Design 2.3: WCAG 2 contrast. Each sRGB channel is divided by 255 and
// linearised (c / 12.92 up to 0.04045, else ((c + 0.055) / 1.055) ^ 2.4);
// L = 0.2126 R + 0.7152 G + 0.0722 B; ratio = (lighter + 0.05) / (darker + 0.05).
const luminance = (colour) => {
  const value = hex(colour);
  if (!/^#[0-9a-f]{6}$/.test(value)) throw new Error(`not a colour: ${colour}`);
  const [r, g, b] = [1, 3, 5].map((at) => {
    const c = parseInt(value.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const TEXT_TOKENS = ["--text", "--secondary", "--muted"];
const SURFACE_TOKENS = ["--surface-0", "--surface-1", "--surface-2", "--surface-3"];

test("every text token reads at 4.5:1 or more on every surface token", () => {
  for (const text of TEXT_TOKENS) {
    for (const surface of SURFACE_TOKENS) {
      const ratio = contrast(resolveRoot(text), resolveRoot(surface));
      expect({ text, surface, pass: ratio >= 4.5, ratio }).toMatchObject({
        text,
        surface,
        pass: true,
      });
    }
  }
  // The primary button's ink on its fill and on its hover fill.
  for (const fill of ["--primary-fill", "--primary-fill-hover"]) {
    const ratio = contrast(resolveRoot("--primary-ink"), resolveRoot(fill));
    expect({ fill, pass: ratio >= 4.5, ratio }).toMatchObject({ fill, pass: true });
  }
  // The formula itself, against two ratios the design lists.
  expect(contrast("#e4e7ef", "#0e1016")).toBeCloseTo(15.37, 2);
  expect(contrast("#8992a7", "#232735")).toBeCloseTo(4.76, 2);
});

// The nine backdrops ("scrims") share one value since slice 2: the six of
// design 1.2, the command palette (desktop and phone) and the phone file
// explorer. Every background these selectors set is var(--scrim).
const BACKDROPS = [
  ".tools-sheet-backdrop",
  ".task-panel-backdrop",
  ".setup-panel-backdrop",
  ".modal",
  ".compose-sheet-backdrop",
  ".settings-sheet-backdrop",
  ".command-palette",
  ".file-explorer-backdrop",
];

test("every backdrop rule reads var(--scrim), with no literal colour", () => {
  const backgrounds = styles.flatMap((rule) =>
    rule.selectors.some((selector) => BACKDROPS.includes(selector))
      ? rule.decls
          .filter(([name]) => name === "background" || name === "background-color")
          .map(([, value]) => ({ selectors: rule.selectors.join(", "), media: rule.media, value }))
      : [],
  );
  expect(backgrounds.length).toBe(9);
  for (const entry of backgrounds) {
    expect(entry).toEqual({ ...entry, value: "var(--scrim)" });
  }
});

// Slice 3: the IDE shell and the git source-control section read tokens, not
// their own VS Code grey palette. Both sections are found by their banner
// comments; the source-control section ends where the Settings window rules
// begin (slice 5). No colour literal is left in a declaration there, not even
// as a var() fallback. The only var() fallbacks the plan keeps are the
// font-mono ones that slice 7 removes, and those hold no colour.
// One literal waits for slice 6: git "modified" has no token yet (design, open
// point 10: neutral with its letter, decided together with amber in slice 6).
const rawStyles = readFileSync(
  fileURLToPath(new URL("./styles.css", import.meta.url)),
  "utf8",
);
const sectionBetween = (startMarker, endMarker) => {
  const marker = rawStyles.indexOf(startMarker);
  const end = rawStyles.indexOf(endMarker, marker);
  if (marker < 0 || end < 0) throw new Error(`section not found: ${startMarker}`);
  const start = rawStyles.lastIndexOf("/*", marker);
  return parseRules(
    rawStyles.slice(start, rawStyles.lastIndexOf("/*", end)).replace(/\/\*[\s\S]*?\*\//g, ""),
  );
};
const IDE_SECTIONS = {
  "IDE shell": sectionBetween("IDE SHELL (Phase 5", "GIT SOURCE CONTROL (Phase 2)"),
  "git source control": sectionBetween("GIT SOURCE CONTROL (Phase 2)", "── Settings window"),
};
const SLICE_6_LITERALS = [{ selector: ".git-status-modified", prop: "color", value: "#e2c08d" }];
const COLOUR_LITERAL = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|(?<![\w-])(?:white|black|gr[ae]y)(?![\w-])/i;
const withoutSlice7Fallbacks = (value) => value.replace(/var\(--font-mono,[^)]*\)/g, "var(--font-mono)");

test("the IDE shell and source-control sections hold no colour literal", () => {
  for (const [section, rules] of Object.entries(IDE_SECTIONS)) {
    expect({ section, rules: rules.length > 10 }).toEqual({ section, rules: true });
    const literals = rules.flatMap((rule) =>
      rule.decls
        .filter(([, value]) => COLOUR_LITERAL.test(withoutSlice7Fallbacks(value)))
        .map(([prop, value]) => ({ selector: rule.selectors.join(", "), prop, value }))
        .filter(
          (found) =>
            !SLICE_6_LITERALS.some(
              (allowed) =>
                allowed.selector === found.selector &&
                allowed.prop === found.prop &&
                allowed.value === found.value,
            ),
        ),
    );
    expect({ section, literals }).toEqual({ section, literals: [] });
  }
});

test("the IDE sections read none of the undefined names that slice 3 replaces", () => {
  const replaced = [
    "--bg-input",
    "--bg-sidebar",
    "--bg-selected",
    "--accent-primary",
    "--accent-blue-hover",
    "--bg-hover-strong",
    "--warning",
    "--success",
  ];
  for (const [section, rules] of Object.entries(IDE_SECTIONS)) {
    const reads = rules.flatMap((rule) =>
      rule.decls
        .filter(([, value]) => replaced.some((name) => value.includes(`var(${name}`)))
        .map(([prop, value]) => ({ selector: rule.selectors.join(", "), prop, value })),
    );
    expect({ section, reads }).toEqual({ section, reads: [] });
  }
});

// Coordinator's decision for slice 3: the blue that marks "selected" or
// "active" in these sections reads --text, keyboard focus reads --focus, and
// nothing there reads --accent-blue (the working colour's old name) any more.
test("the IDE sections read --accent-blue nowhere", () => {
  for (const [section, rules] of Object.entries(IDE_SECTIONS)) {
    const reads = rules.flatMap((rule) =>
      rule.decls
        .filter(([, value]) => value.includes("var(--accent-blue"))
        .map(([prop, value]) => ({ selector: rule.selectors.join(", "), prop, value })),
    );
    expect({ section, reads }).toEqual({ section, reads: [] });
  }
});
