import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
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

// Follows var(--x) chains inside :root to a literal. A var() inside a longer
// value is replaced too: since slice 7 a pair token reads its size token
// (--type-micro: var(--type-micro-size)/14px resolves to 11px/14px).
function resolveRoot(name, seen = new Set()) {
  if (seen.has(name)) throw new Error(`var() cycle at ${name}`);
  seen.add(name);
  const value = rootValue(name);
  if (value === undefined) return undefined;
  const alias = /^var\((--[\w-]+)\)$/.exec(value);
  if (alias) return resolveRoot(alias[1], seen);
  return value.replace(/var\((--[\w-]+)\)/g, (_, inner) => resolveRoot(inner, new Set(seen)));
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
  "--btn-green": "#e4e7ef",
  "--btn-green-hover": "#9aa1b2",
  "--focus-ring": "#58a6ff",
};

// Which token each older name is an alias of.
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
// defining one would change the look (--font-mono, defined in slice 7, left the list then).
// --color-accent is set by script from the Accent setting, never in a sheet.
const FORBIDDEN = [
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

test("none of the thirteen names the design forbids is defined", () => {
  expect(FORBIDDEN.length).toBe(13);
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
// Slice 6 took the one literal that waited here: git "modified" reads
// --secondary with its letter (design, open point 10), so nothing is allowed.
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
const SLICE_6_LITERALS = [];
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

// Slice 4: the main chrome reads tokens. In the toolbar, tabs, terminal
// container and tiles, toolbar rows (tools sheet, Session Manager, Setup and
// task panels), command palette, modals, toasts, compose sheet and surface
// windows, no neutral or blue colour literal is left and nothing reads
// --accent-blue (the working colour's old name) or the undefined
// --border-color, except the declarations listed in SLICE_4_KEPT. Other hues
// (green, red, amber, purple) are state colours that later slices own, and a
// shadow made only of black is left to the whole-sheet check further down
// (since slice 13 every one of them is listed there).
// Each part is found by its banner comment; the surface windows have two
// parts because the Agents panel section sits between their banner and
// their rules.
const slicePart = (startMarker, endMarker) => {
  const from = rawStyles.indexOf(startMarker);
  const to = from < 0 ? -1 : rawStyles.indexOf(endMarker, from);
  if (from < 0 || to < 0) throw new Error(`section not found: ${startMarker}`);
  // A marker inside a comment starts (or ends) the part at that comment.
  const back = (at) => {
    const open = rawStyles.lastIndexOf("/*", at);
    return open > rawStyles.lastIndexOf("*/", at) ? open : at;
  };
  return parseRules(
    rawStyles.slice(back(from), back(to)).replace(/\/\*[\s\S]*?\*\//g, ""),
  );
};
const CHROME_SECTIONS = {
  toolbar: slicePart("\n   TOOLBAR\n", "\n   TABS\n"),
  tabs: slicePart("\n   TABS\n", "\n   TERMINAL CONTAINER & TILES\n"),
  "terminal container and tiles": slicePart(
    "\n   TERMINAL CONTAINER & TILES\n",
    "\n   TERMINAL OVERLAY (reconnect/error states)",
  ),
  "toolbar rows": slicePart("\n   TOOLBAR ROWS - Desktop", "\n   FILE EXPLORER SURFACE\n"),
  "command palette": slicePart("\n   COMMAND PALETTE\n", "\n   MODALS\n"),
  modals: slicePart("\n   MODALS\n", "\n   FULLSCREEN MODE\n"),
  toasts: slicePart("\n   TOASTS (qol/toasts-compose)", "/* ===== end TOASTS ===== */"),
  "compose sheet": slicePart(
    "\n   COMPOSE SHEET (qol/toasts-compose)",
    "/* ===== end COMPOSE SHEET ===== */",
  ),
  "surface windows": [
    ...slicePart("\n   SURFACE WINDOWS —", "\n   AGENTS PANEL —"),
    ...slicePart("#surface-windows-layer {", "\n   SESSIONS BOTTOM DOCK —"),
  ],
};

// Kept on purpose, each with the slice that owns it. Matched by section,
// selector list and property.
const SLICE_4_KEPT = [
  // The workspace colour of a tab (set by script; these are its fallbacks)
  // and the colour legend: the palette's first three colours, without amber
  // since slice 6 (blue, green, violet: the third slot's substitute).
  ["tabs", ".tab-dot", "background"],
  ["tabs", ".tab.multicolor", "background"],
  ["tabs", ".tab.multicolor", "border-color"],
  ["tabs", ".tab.multicolor:hover", "background"],
  ["tabs", ".tab.multicolor.active", "background"],
  ["tabs", ".tab.multicolor.active", "box-shadow"],
  ["tabs", ".tab.multicolor .tab-dot", "background"],
  ["modals", ".legend-gradient", "background"],
  // Slice 10 took the blue of running and of the tab signals (state shapes
  // on tabs): those entries left this list with their literals.
  // White ink on the red close and confirm fills: decided with the error
  // colour (slice 8).
  ["terminal container and tiles", ".tile-close-btn:hover, .tile-close-btn:focus-visible", "color"],
  ["terminal container and tiles", ".tile-close-confirm .confirm-close", "color"],
];

const ANY_LITERAL = /#[0-9a-f]{3,8}\b|\brgba?\([^)]*\)|(?<![\w-])(?:white|black|gr[ae]y)(?![\w-])/gi;
// Neutral: the channels differ by 24 or less. Blue: a hue from 190 to 260
// degrees. A colour keyword counts as neutral.
function neutralOrBlue(literal) {
  const value = literal.toLowerCase();
  let rgb;
  if (value.startsWith("#")) {
    let digits = value.slice(1);
    if (digits.length <= 4) digits = [...digits].map((c) => c + c).join("");
    rgb = [0, 2, 4].map((at) => parseInt(digits.slice(at, at + 2), 16));
  } else if (value.startsWith("rgb")) {
    rgb = value
      .slice(value.indexOf("(") + 1, -1)
      .split(/[\s,/]+/)
      .slice(0, 3)
      .map(Number);
  } else {
    return true;
  }
  const max = Math.max(...rgb);
  const spread = max - Math.min(...rgb);
  if (spread <= 24) return true;
  const [r, g, b] = rgb;
  const sector =
    max === r ? ((g - b) / spread + 6) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
  const hue = sector * 60;
  return hue >= 190 && hue <= 260;
}
const blackShadowOnly = (prop, literals) =>
  /shadow$/.test(prop) &&
  literals.length > 0 &&
  literals.every((literal) => /^rgba\(0, 0, 0,/.test(literal));

const chromeFindings = (section, rules) =>
  rules.flatMap((rule) =>
    rule.decls
      .filter(([prop, value]) => {
        const literals = value.match(ANY_LITERAL) ?? [];
        if (blackShadowOnly(prop, literals)) return false;
        return (
          literals.some(neutralOrBlue) || /var\(--(?:accent-blue|border-color)\b/.test(value)
        );
      })
      .map(([prop, value]) => ({ section, selector: rule.selectors.join(", "), prop, value })),
  );

test("the classifier sorts the chrome's colours as the slice means", () => {
  for (const literal of ["#fff", "#8b949e", "rgba(255, 255, 255, 0.08)", "rgba(13, 17, 23, 0.98)", "#58a6ff", "rgba(31, 111, 235, 0.2)", "#79c0ff"]) {
    expect({ literal, flagged: neutralOrBlue(literal) }).toEqual({ literal, flagged: true });
  }
  for (const literal of ["#3fb950", "#f85149", "#d29922", "rgba(240, 180, 41, 0.14)", "#d2b8ff"]) {
    expect({ literal, flagged: neutralOrBlue(literal) }).toEqual({ literal, flagged: false });
  }
});

test("the main chrome holds no neutral or blue literal outside the kept list", () => {
  const unexpected = [];
  for (const [section, rules] of Object.entries(CHROME_SECTIONS)) {
    expect({ section, rules: rules.length > 5 }).toEqual({ section, rules: true });
    for (const found of chromeFindings(section, rules)) {
      const kept = SLICE_4_KEPT.some(
        ([s, selector, prop]) => s === section && selector === found.selector && prop === found.prop,
      );
      if (!kept) unexpected.push(found);
    }
  }
  expect(unexpected).toEqual([]);
});

test("every kept declaration still exists, so the list cannot go stale", () => {
  for (const [section, selector, prop] of SLICE_4_KEPT) {
    const present = chromeFindings(section, CHROME_SECTIONS[section]).some(
      (found) => found.selector === selector && found.prop === prop,
    );
    expect({ section, selector, prop, present }).toEqual({ section, selector, prop, present: true });
  }
});

// Selected looks the same everywhere: the third surface with a text-coloured
// edge (the demo's selected row), the Agents panel's selected row included.
const SELECTED = [
  [".agents-row.active", { background: "var(--surface-3)", "border-left-color": "var(--text)" }],
  [".command-palette-item.selected", { background: "var(--surface-3)", "box-shadow": "inset 2px 0 0 var(--text)" }],
  [".file-item.selected", { background: "var(--surface-3)", "border-color": "var(--text)" }],
  [".dir-item.selected", { background: "var(--surface-3)", border: "1px solid var(--text)" }],
  [".toolbar-action-btn.active", { background: "var(--surface-3)", "border-color": "var(--text)" }],
  [".mobile-action-btn.active", { background: "var(--surface-3)", "border-color": "var(--text)" }],
  ['.tools-sheet-layout-toggle-btn[aria-pressed="true"]', { background: "var(--surface-3)", "border-color": "var(--text)" }],
  [".btn-icon.active", { background: "var(--surface-3)", "border-color": "var(--text)" }],
  // The Agents panel toggle sits in the toolbar with the other pressed buttons.
  ['.agents-panel-toggle[aria-pressed="true"]', { background: "var(--surface-3)", "border-color": "var(--text)" }],
];

test("a selected row or pressed control reads --surface-3 with a --text edge", () => {
  for (const [selector, expected] of SELECTED) {
    for (const [prop, value] of Object.entries(expected)) {
      expect({ selector, prop, value: resolve(selector, prop) }).toEqual({ selector, prop, value });
    }
  }
});

// Where one rule gives hover and keyboard focus the same neutral look, a
// later :focus-visible rule keeps a ring in the focus colour (--focus-ring is
// the alias of --focus).
const FOCUS_MARKS = [
  [".launcher-row:focus-visible", "outline", "2px solid var(--focus)"],
  [".session-row:focus-visible", "box-shadow", "0 0 0 2px var(--focus)"],
  [".tools-sheet-font-button:focus-visible", "box-shadow", "inset 0 0 0 2px var(--focus-ring)"],
  [".tile-detach-btn:focus-visible", "outline", "2px solid var(--focus-ring)"],
];

test("keyboard focus keeps a --focus ring where hover and focus share a rule", () => {
  expect(rootValue("--focus-ring")).toBe("var(--focus)");
  for (const [selector, prop, value] of FOCUS_MARKS) {
    expect({ selector, prop, value: resolve(selector, prop) }).toEqual({ selector, prop, value });
  }
});

// The active pane's ring is --secondary: clearly apart from an inactive
// pane's --border without being the loudest thing on screen.
test("the active pane reads a --secondary ring", () => {
  expect(resolve(".tile.active", "border-color")).toBe("var(--secondary)");
  expect(resolve(".tile.active", "box-shadow")).toBe("0 0 0 1px var(--secondary)");
});

// Slice 5: the last neutral and blue literals of the git panel, the file
// explorer, the extra keys, the Settings sheet and web/interaction.css read
// tokens, and so do the three things slice 4 left inside the terminal box
// (the terminal's scrollbar, the phone edge fades, the input-method
// underline). From here on no colour literal is left in either sheet outside
// :root, except the declarations below. Every entry names its owner: a later
// slice, or "kept" for the exceptions the plan keeps for good. One kind is
// recognised by shape instead of listed: #000 inside a mask image (opacity,
// never painted). Until slice 13 a shadow made only of black was recognised by
// shape as well; since then each one left is listed.
// Every block counts: top level, @media, @container and @keyframes frames.
function everyDeclaration(text, at = "", out = []) {
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) break;
    const prelude = text.slice(i, open).replace(/\s+/g, " ").trim();
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === "{") depth += 1;
      else if (text[j] === "}") depth -= 1;
      j += 1;
    }
    const body = text.slice(open + 1, j - 1);
    if (prelude.startsWith("@keyframes")) {
      // A frame's selector is written after its animation's name.
      everyDeclaration(body, prelude, out);
    } else if (prelude.startsWith("@")) {
      everyDeclaration(body, at, out);
    } else {
      const selector = at ? `${at} ${prelude}` : prelude;
      for (const part of body.split(";")) {
        const colon = part.indexOf(":");
        if (colon < 0) continue;
        out.push({
          selector,
          prop: part.slice(0, colon).trim(),
          value: part.slice(colon + 1).replace(/\s+/g, " ").trim(),
        });
      }
    }
    i = j;
  }
  return out;
}

const SHEETS = {
  "styles.css": readSheet("./styles.css"),
  "interaction.css": readSheet("./interaction.css"),
};
const sheetLiterals = (sheet) =>
  everyDeclaration(SHEETS[sheet])
    .filter((d) => d.selector !== ":root")
    .map((d) => ({ sheet, ...d, literals: d.value.match(ANY_LITERAL) ?? [] }))
    .filter((d) => d.literals.length > 0);
const isBlack = (literal) =>
  /^rgba\(0, 0, 0,/.test(literal) || /^#000[0-9a-f]?$/i.test(literal) || /^#000000([0-9a-f]{2})?$/i.test(literal);
const shapeOwner = (d) => {
  if (/mask-image$/.test(d.prop) && d.literals.every((l) => /^#000$/i.test(l))) return "maskAlpha";
  return null;
};

// Who owns each kept literal. "kept": stays for good (plan, slice 5: search
// highlights, diff lines, git added and deleted, the reconnect overlay; the
// search highlights live in web/search-overlay.js, not in a sheet). "open": no
// slice names it yet: since slice 13 that is the black shadows of the
// buttons, the tile groups and the bars docked to an edge (edgeShadow).
const OWNERS = {
  maskAlpha: ["kept", "#000 in a mask image is opacity, never painted"],
  diff: ["kept", "diff lines keep their green and red"],
  gitAddDel: ["kept", "git added and deleted keep their green and red tints"],
  reconnect: ["kept", "the reconnect overlay over a terminal"],
  // Slice 6 emptied its four owners (amber, git "modified", the Accent ink)
  // and slice 11's Next button: they read tokens now. The palette fallbacks
  // stay literal on purpose. Slice 9 emptied "lists" (the state colours in
  // the Sessions list, the Agents tier pills and the phone summary chip),
  // and slice 10 "tabs" (the tab signals, the attention dot, the progress
  // line and the connecting chip). Slice 11 emptied "quickReplies" (the
  // blue tint of the quick-reply chips while the agent waits), and slice 12
  // "brand" and "topBar" (the brand mark, the Sessions button, the server
  // load chips and the phone action bars).
  palette: ["kept", "the workspace palette's first three colours (no amber since slice 6) and its legend"],
  errorInk: [8, "white ink and hover fill of the red confirm buttons, decided with the error colour"],
  setupState: [8, "done and error colours of the Setup checks, decided with the state colours"],
  stateTint: [8, "error tints of the error box and the delete hover, decided with the error colour"],
  appStatus: [8, "the app panel's online and offline pills, decided with the state colours"],
  // Slice 13 gave every overlay the shared shadow pair and emptied its owners
  // (the floating bars and the file editor's backdrop, touch scrolling, the
  // debug overlay, and the black shadows of the overlays). These shadows sit
  // on a button or on a bar docked to an edge, which the plan's overlay pair
  // does not name; the operator decides them.
  edgeShadow: ["open", "black shadows of the buttons, the tile groups and the bars docked to an edge (not overlays)"],
};

const SLICE_5_ALLOWED = [
  ["styles.css", ".d2h-del", "background", "diff"],
  ["styles.css", ".d2h-ins", "background", "diff"],
  ["styles.css", ".diff-line.diff-add", "background", "diff"],
  ["styles.css", ".diff-line.diff-del", "background", "diff"],
  ["styles.css", ".diff-line.diff-del", "color", "diff"],
  ["styles.css", ".git-file-status.added", "background", "gitAddDel"],
  ["styles.css", ".git-file-status.deleted", "background", "gitAddDel"],
  ["styles.css", ".git-file-group-icon.staged", "background", "gitAddDel"],
  ["styles.css", ".git-file-group-icon.deleted", "background", "gitAddDel"],
  ["styles.css", ".terminal-overlay", "background", "reconnect"],
  ["styles.css", ".tab.multicolor", "background", "palette"],
  ["styles.css", ".tab.multicolor", "border-color", "palette"],
  ["styles.css", ".tab.multicolor:hover", "background", "palette"],
  ["styles.css", ".tab.multicolor.active", "background", "palette"],
  ["styles.css", ".tab.multicolor.active", "box-shadow", "palette"],
  ["styles.css", ".tab.multicolor .tab-dot", "background", "palette"],
  ["styles.css", ".legend-gradient", "background", "palette"],
  ["styles.css", ".tile-close-btn:hover, .tile-close-btn:focus-visible", "color", "errorInk"],
  ["styles.css", ".tile-close-confirm .confirm-close", "color", "errorInk"],
  ["styles.css", ".tile-close-confirm .confirm-close:hover", "background", "errorInk"],
  ["interaction.css", ".file-trash-actions .danger", "color", "errorInk"],
  ["styles.css", ".setup-status-badge.ok", "background", "setupState"],
  ["styles.css", ".setup-status-badge.ok", "color", "setupState"],
  ["styles.css", ".setup-status-badge.failed", "background", "setupState"],
  ["styles.css", ".setup-status-badge.failed", "color", "setupState"],
  ["styles.css", ".setup-check.ok span", "background", "setupState"],
  ["styles.css", ".setup-check.ok span", "color", "setupState"],
  ["styles.css", ".setup-check.failed span", "background", "setupState"],
  ["styles.css", ".setup-check.failed span", "color", "setupState"],
  ["styles.css", ".file-item .file-actions button.danger:hover", "background", "stateTint"],
  ["styles.css", ".error", "background", "stateTint"],
  // Black shadows of a button and of bars docked to an edge: not overlays,
  // so slice 13 left them out of the overlay pair (see OWNERS).
  ["styles.css", ".btn", "box-shadow", "edgeShadow"],
  ["styles.css", ".btn:hover", "box-shadow", "edgeShadow"],
  ["styles.css", ".btn:active", "box-shadow", "edgeShadow"],
  ["styles.css", ".tile.grouped", "box-shadow", "edgeShadow"],
  ["styles.css", "body.virtual-keyboard-open .extra-keys", "box-shadow", "edgeShadow"],
  ["styles.css", "body.chrome-mobile .mobile-action-bar", "box-shadow", "edgeShadow"],
  ["styles.css", ".mobile-action-bar", "box-shadow", "edgeShadow"],
  ["styles.css", ".needs-you-card", "box-shadow", "edgeShadow"],
  ["styles.css", ".app-status.online", "background", "appStatus"],
  ["styles.css", ".app-status.offline", "background", "appStatus"],
];

const allowedOwner = (d) =>
  SLICE_5_ALLOWED.find(
    ([sheet, selector, prop]) => sheet === d.sheet && selector === d.selector && prop === d.prop,
  )?.[3];

test("no colour literal is left outside :root except the owned list", () => {
  const unexpected = [];
  for (const sheet of Object.keys(SHEETS)) {
    for (const d of sheetLiterals(sheet)) {
      if (!shapeOwner(d) && !allowedOwner(d)) {
        unexpected.push({ sheet, selector: d.selector, prop: d.prop, value: d.value });
      }
    }
  }
  expect(unexpected).toEqual([]);
});

test("every owned entry still holds a literal and names its owner", () => {
  const found = Object.keys(SHEETS).flatMap(sheetLiterals);
  for (const [sheet, selector, prop, owner] of SLICE_5_ALLOWED) {
    const present = found.some((d) => d.sheet === sheet && d.selector === selector && d.prop === prop);
    expect({ sheet, selector, prop, present }).toEqual({ sheet, selector, prop, present: true });
    expect({ selector, owner, known: owner in OWNERS }).toEqual({ selector, owner, known: true });
  }
  for (const [owner, [slice, why]] of Object.entries(OWNERS)) {
    const named = slice === "kept" || slice === "open" || (slice >= 6 && slice <= 13);
    expect({ owner, named, why: why.length > 10 }).toEqual({ owner, named: true, why: true });
  }
});

// Selected, pressed, current and latched read --surface-3 with a --text edge,
// as in slice 4.
const SELECTED_5 = [
  [".git-file.selected", { background: "var(--surface-3)", outline: "1px solid var(--text)" }],
  [".git-timeline-row.selected", { background: "var(--surface-3)", "border-left-color": "var(--text)" }],
  [".git-segmented > button.active", { background: "var(--surface-3)", color: "var(--text)" }],
  [".git-branch-item.current", { background: "var(--surface-3)", "box-shadow": "inset 2px 0 0 var(--text)" }],
  [".ek-btn.ek-modifier.active", { background: "var(--surface-3)", "border-color": "var(--text)" }],
  ['.ek-toggle[aria-expanded="true"]', { background: "var(--surface-3)", "border-color": "var(--text)" }],
];

test("slice 5's selected and pressed states read --surface-3 with a --text edge", () => {
  for (const [selector, expected] of SELECTED_5) {
    for (const [prop, value] of Object.entries(expected)) {
      expect({ selector, prop, value: resolve(selector, prop) }).toEqual({ selector, prop, value });
    }
  }
});

test('"Delete permanently" is a red danger button, and the dead toggle rule is gone', () => {
  const danger = everyDeclaration(SHEETS["interaction.css"]).filter(
    (d) => d.selector === ".file-trash-actions .danger",
  );
  expect(Object.fromEntries(danger.map((d) => [d.prop, d.value]))).toEqual({
    background: "var(--error)",
    color: "#fff",
  });
  // No element carries the id, so the rule that read three undefined
  // properties is removed rather than given tokens.
  const html = readFileSync(fileURLToPath(new URL("./index.html", import.meta.url)), "utf8");
  expect(html.includes('id="extra-keys-toggle-btn"')).toBe(false);
  expect(SHEETS["styles.css"].includes("#extra-keys-toggle-btn.active")).toBe(false);
  expect(customDeclarations.some((d) => /^--(accent-color|bg-color|accent-hover)$/.test(d.name))).toBe(false);
  expect(/var\(--(accent-color|bg-color|accent-hover)\)/.test(SHEETS["styles.css"])).toBe(false);
});

// Slice 6: amber means only "needs you" (design 1.6 and open points 2, 3, 10
// and 11). Outside the --needs definition in :root, neither sheet holds an
// amber-family value: the needs-you places read var(--needs) (their tints are
// color-mix() of it, with the alpha they had), and every other former amber
// use (warnings, the agent badge and chip, paused progress, the Monitor tab,
// git "modified", the folder icon, the palette's amber) reads a neutral token.
// The one recorded exception, the scrollback-search highlight, keeps its
// yellow; it is drawn by web/search-overlay.js, not by a sheet.
const AMBER_HEX = [
  "#f5a524", "#f0b429", "#f7d27a", "#f2cf7f", "#d29922", "#f59e0b",
  "#e3b341", "#e2c08d", "#e0a030", "#d9a441", "#ffa657", "#bb8009",
];
const AMBER_RGB = [
  [245, 165, 36], [240, 180, 41], [247, 210, 122], [242, 207, 127],
  [210, 153, 34], [245, 158, 11], [227, 179, 65], [226, 192, 141],
  [224, 160, 48], [217, 164, 65], [255, 166, 87], [187, 128, 9],
];
const literalRgb = (literal) => {
  const value = literal.toLowerCase();
  if (value.startsWith("#")) {
    let digits = value.slice(1);
    if (digits.length <= 4) digits = [...digits].map((c) => c + c).join("");
    return [0, 2, 4].map((at) => parseInt(digits.slice(at, at + 2), 16));
  }
  if (value.startsWith("rgb")) {
    return value.slice(value.indexOf("(") + 1, -1).split(/[\s,/]+/).slice(0, 3).map(Number);
  }
  return null;
};
// Amber family: a hue from 25 to 60 degrees that is not a near-neutral.
const amberFamily = (rgb) => {
  const max = Math.max(...rgb);
  const spread = max - Math.min(...rgb);
  if (spread <= 24) return false;
  const [r, g, b] = rgb;
  const sector =
    max === r ? ((g - b) / spread + 6) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
  const hue = sector * 60;
  return hue >= 25 && hue <= 60;
};
const amberFindings = () =>
  Object.keys(SHEETS).flatMap((sheet) =>
    everyDeclaration(SHEETS[sheet])
      .filter((d) => !(d.selector === ":root" && d.prop === "--needs"))
      .flatMap((d) =>
        (d.value.match(ANY_LITERAL) ?? [])
          .map((literal) => ({ literal, rgb: literalRgb(literal) }))
          .filter(({ literal, rgb }) =>
            AMBER_HEX.includes(hex(literal)) ||
            (rgb && (AMBER_RGB.some((a) => a.every((c, i) => c === rgb[i])) || amberFamily(rgb))),
          )
          .map(({ literal }) => ({ sheet, selector: d.selector, prop: d.prop, literal })),
      ),
  );

test("the classifier knows the amber family", () => {
  for (const literal of ["#f5a524", "#d29922", "rgba(240, 180, 41, 0.14)", "#e2c08d", "#ffa657", "#d9a441"]) {
    expect({ literal, amber: amberFamily(literalRgb(literal)) }).toEqual({ literal, amber: true });
  }
  for (const literal of ["#3fb950", "#f85149", "#ff7b72", "#58a6ff", "#bc8cff", "#f778ba", "#9aa1b2", "#2b0f0e"]) {
    expect({ literal, amber: amberFamily(literalRgb(literal)) }).toEqual({ literal, amber: false });
  }
});

test("the only amber-family values in our stylesheets are var(--needs) and the search-highlight exception", () => {
  expect(rootValue("--needs")).toBe("#f5a524");
  expect(amberFindings()).toEqual([]);
  // Nothing reads the old warning colour any more, in a sheet or in script.
  const appJs = readFileSync(fileURLToPath(new URL("./app.js", import.meta.url)), "utf8");
  for (const [name, text] of [...Object.entries(SHEETS), ["app.js", appJs]]) {
    expect({ name, reads: /var\(--accent-orange\b/.test(text) }).toEqual({ name, reads: false });
  }
  // The recorded exception: search matches inside the terminal stay yellow.
  const search = readFileSync(fileURLToPath(new URL("./search-overlay.js", import.meta.url)), "utf8");
  expect(/#(?:ffd33d|f2cc60|e3b341|d29922|ffa657|ffff00|ff0)|yellow/i.test(search)).toBe(true);
  // No kept entry names slice 6 as its owner any more.
  expect(Object.entries(OWNERS).filter(([, [slice]]) => slice === 6)).toEqual([]);
});

// The needs-you places read var(--needs); nothing else about them changed
// (each tint keeps the alpha its amber literal had).
const NEEDS_YOU = [
  ['.tab-attention[data-kind="needs-input"]', "background", "var(--needs)"],
  ["@keyframes tab-attention-ring 0%", "box-shadow", "0 0 0 2px var(--bg-tertiary), 0 0 0 2px color-mix(in srgb, var(--needs) 55%, transparent)"],
  ["@keyframes tab-attention-ring 100%", "box-shadow", "0 0 0 2px var(--bg-tertiary), 0 0 0 7px color-mix(in srgb, var(--needs) 0%, transparent)"],
  ['.session-chip-attention[data-kind="needs-input"]', "border-color", "color-mix(in srgb, var(--needs) 50%, transparent)"],
  ['.session-chip-attention[data-kind="needs-input"]', "background", "color-mix(in srgb, var(--needs) 14%, transparent)"],
  ['.session-chip-attention[data-kind="needs-input"]', "color", "var(--needs)"],
  ['.session-row[data-attention="needs-input"]', "border-color", "color-mix(in srgb, var(--needs) 40%, transparent)"],
  [".agents-next-btn", "border", "1px solid color-mix(in srgb, var(--needs) 55%, transparent)"],
  [".agents-next-btn", "background", "color-mix(in srgb, var(--needs) 16%, transparent)"],
  [".agents-next-btn", "color", "var(--needs)"],
  [".agents-next-btn:hover:not(:disabled)", "background", "color-mix(in srgb, var(--needs) 26%, transparent)"],
  ['[data-tier="0"].agents-row-status, .agent-tier-icon[data-tier="0"]', "border-color", "color-mix(in srgb, var(--needs) 55%, transparent)"],
  ['[data-tier="0"].agents-row-status, .agent-tier-icon[data-tier="0"]', "background", "color-mix(in srgb, var(--needs) 14%, transparent)"],
  ['[data-tier="0"].agents-row-status, .agent-tier-icon[data-tier="0"]', "color", "var(--needs)"],
  ['.agents-summary-chip[data-attention="needs-you"]', "border-color", "color-mix(in srgb, var(--needs) 60%, transparent)"],
  ['.agents-summary-chip[data-attention="needs-you"]', "background", "color-mix(in srgb, var(--needs) 16%, transparent)"],
  ['.agents-summary-chip[data-attention="needs-you"]', "color", "var(--needs)"],
];

test("every needs-you place reads var(--needs)", () => {
  const all = everyDeclaration(SHEETS["styles.css"]);
  for (const [selector, prop, value] of NEEDS_YOU) {
    const found = all.filter((d) => d.selector === selector && d.prop === prop).map((d) => d.value);
    expect({ selector, prop, found }).toEqual({ selector, prop, found: [value] });
  }
});

// Design open point 3: a warning is neutral text with a warning sign (a
// triangle); the warning toast's edge, icon and action read --secondary.
const WARNING_SIGNS = [
  ".setup-status-badge.warning::before",
  ".setup-check.warning span::before",
  ".server-stats .stat.warning::before",
  ".size-warning::before",
  ".session-row small.session-termination-countdown::before",
  ".users-admin-badge.warn::before",
  ".users-admin-detail-warn::before",
];

test("warnings are neutral with a warning sign", () => {
  expect(resolve('.toast[data-kind="warning"]', "--toast-accent")).toBe("var(--secondary)");
  const all = everyDeclaration(SHEETS["styles.css"]);
  const sign = all.filter((d) => d.prop === "content" && d.value === '"\\26A0\\FE0E"').map((d) => d.selector);
  for (const selector of WARNING_SIGNS) {
    expect({ selector, sign: sign.some((s) => s.split(", ").includes(selector)) }).toEqual({ selector, sign: true });
  }
});

// A load chip's sign is drawn on the chip's corner, out of the flow: a chip
// that starts or stops warning keeps its width, so the toolbar beside it does
// not move (in the flow the sign took about 18 px from the tab strip).
test("a load chip's warning sign is out of the flow", () => {
  const all = everyDeclaration(SHEETS["styles.css"]);
  const valuesOf = (selector, prop) =>
    all.filter((d) => d.selector === selector && d.prop === prop).map((d) => d.value);
  expect(valuesOf(".server-stats .stat", "position")).toEqual(["relative"]);
  expect(valuesOf(".server-stats .stat.warning::before", "position")).toEqual(["absolute"]);
  expect(valuesOf(".server-stats .stat.warning::before", "margin-right")).toEqual(["0"]);
});

// Slice 7: type. Two families, one scale, three weights (design section 4).
// Each step of the scale has a size token (--type-micro-size: 11px) and a
// size/line-height pair that reads it (--type-micro: var(--type-micro-size)/14px).
// Chrome reads the size token, font-size: var(--type-<step>-size), and keeps
// its own family, weight and line height; running text reads the pair through
// the font shorthand and takes its line height. The only other sizes allowed
// are 0 and the 48px reconnect overlay icon. Both sheets, every block (top
// level, @media, @container, @keyframes), outside :root.
const STEPS = ["micro", "caption", "small", "body", "lead", "heading", "display"];
const SIZE_TOKENS = STEPS.map((step) => "--type-" + step + "-size");
const PAIR_TOKENS = STEPS.map((step) => "--type-" + step);
const ownDeclarations = () =>
  Object.keys(SHEETS).flatMap((sheet) =>
    everyDeclaration(SHEETS[sheet])
      .filter((d) => d.selector !== ":root")
      .map((d) => ({ sheet, ...d })),
  );
const SIZE_READ = new RegExp("^var\\((" + SIZE_TOKENS.join("|") + ")\\)$");
const TOKEN_FONT = new RegExp(
  "^var\\((" + PAIR_TOKENS.join("|") + ")\\) var\\(--font-(ui|mono)\\)$",
);

test("the scale has seven size tokens, and each pair token reads its size token", () => {
  expect(SIZE_TOKENS.map((name) => rootValue(name))).toEqual([
    "11px",
    "12px",
    "13px",
    "14px",
    "16px",
    "19px",
    "23px",
  ]);
  for (const name of SIZE_TOKENS) {
    expect({ name, count: customDeclarations.filter((d) => d.name === name).length }).toEqual({
      name,
      count: 1,
    });
  }
  for (const step of STEPS) {
    const pair = rootValue("--type-" + step);
    expect({ step, pair: /^var\(--type-[\w-]+-size\)\/\d+px$/.test(pair) && pair.startsWith("var(--type-" + step + "-size)/") }).toEqual({ step, pair: true });
  }
});

test("every font size in our stylesheets reads a size token of the scale", () => {
  const off = ownDeclarations()
    .filter((d) => d.prop === "font-size")
    .filter(
      (d) =>
        !SIZE_READ.test(d.value) &&
        d.value !== "0" &&
        !(d.value === "48px" && d.selector === ".overlay-icon"),
    )
    .map(({ sheet, selector, value }) => ({ sheet, selector, value }));
  expect(off).toEqual([]);
  const shorthands = ownDeclarations()
    .filter((d) => d.prop === "font")
    .filter((d) => d.value !== "inherit" && !TOKEN_FONT.test(d.value))
    .map(({ sheet, selector, value }) => ({ sheet, selector, value }));
  expect(shorthands).toEqual([]);
});

// Only running text reads a pair through the font shorthand: the eighteen
// rules of slice 7 and the sign-in page, which read pairs before it. Chrome
// gives nothing back after a shorthand, so no rule reverts a font property.
const RUNNING_TEXT = [
  ".launcher-setup-text, .launcher-setup-error",
  ".launcher-setup-note",
  ".task-panel-intro",
  ".task-empty-hint",
  ".setup-bootstrap-hint",
  ".help-note",
  ".help-footnote",
  ".compose-sheet-intro",
  ".git-empty-text",
  ".dock-placeholder-hint",
  ".ide-sidebar-detached-hint",
  ".settings-row-desc",
  ".settings-env-desc",
  ".users-admin-sessions-intro",
  ".users-admin-detail-text",
  ".users-admin-session-confirm-text",
  ".overlay-message",
  ".file-name-dialog p",
];
// The audit trail landed on dev beside slice 7. Its three kinds of running
// text keep their pairs; its two labels read the size alone, like every
// other label.
const AUDIT_TRAIL_TEXT = [
  ".audit-trail-intro",
  ".audit-trail-notice",
  ".audit-trail-empty, .audit-trail-end",
];
const SIGN_IN_PAIRS = [
  ".signin-card h1",
  ".signin-card p",
  ".signin-card #signin-object-id",
  ".signin-card .signin-note",
  ".signin-bootstrap label",
  ".signin-bootstrap input",
];
test("only running text reads a pair through the font shorthand", () => {
  const readers = ownDeclarations()
    .filter((d) => d.prop === "font" && d.value !== "inherit")
    .map((d) => d.selector);
  expect([...readers].sort()).toEqual(
    [...RUNNING_TEXT, ...AUDIT_TRAIL_TEXT, ...SIGN_IN_PAIRS].sort(),
  );
  const reverted = ownDeclarations()
    .filter((d) => /^(font|line-height)/.test(d.prop) && /\brevert\b/.test(d.value))
    .map(({ sheet, selector, prop }) => ({ sheet, selector, prop }));
  expect(reverted).toEqual([]);
});

test("no font weight above 600 and no bold", () => {
  const heavy = ownDeclarations()
    .filter((d) => d.prop === "font-weight")
    .filter((d) => !/^var\(--weight-(regular|medium|strong)\)$/.test(d.value))
    // Running text gives back the weight it inherits after the shorthand.
    .filter((d) => d.value !== "inherit")
    .filter((d) => !/^\d+$/.test(d.value) || Number(d.value) > 600)
    .map(({ sheet, selector, value }) => ({ sheet, selector, value }));
  expect(heavy).toEqual([]);
});

// A heading, strong, b or th whose rules set no weight keeps the browser's
// bold, 700, which is not one of the three weights (slice 7 left fourteen such
// rules, and the Sessions row title and the git panel title had no rule with a
// size at all). A rule is a heading rule when the last part of its selector
// (what it styles) names one of those elements: by its tag (".modal-header h3",
// ".users-admin-table th") or by a class that the markup puts on such an
// element (an h3 with class "settings-group-heading" made in web/app.js, a
// strong with class "session-row-title" in web/session-actions.js). The class
// list is read from web/index.html and the scripts of web/, in three forms:
// a tag written with class="...", el("h3", "class", ...) and
// createElement("h3") followed by className = "...". Rules for one element
// are grouped by that class, or by the tag and the last class or id before it
// (".surface-window-body > .task-panel .task-panel-header h3" belongs with
// ".task-panel-header h3"); one rule of the group setting a weight, or the
// font shorthand, is enough.
const BOLD_BY_DEFAULT = "(h[1-6]|strong|b|th)";
function boldClassesInMarkup() {
  const dir = fileURLToPath(new URL("./", import.meta.url));
  const names = readdirSync(dir).filter(
    (name) => name === "index.html" || (name.endsWith(".js") && !name.endsWith(".test.js")),
  );
  const classes = new Set();
  const add = (list) => {
    for (const name of list.split(/\s+/)) if (name && !/[${}]/.test(name)) classes.add(name);
  };
  for (const name of names) {
    const source = readFileSync(dir + name, "utf8");
    for (const m of source.matchAll(new RegExp("<" + BOLD_BY_DEFAULT + "\\b[^>]*?\\bclass=\"([^\"]*)\"", "g"))) add(m[2]);
    for (const m of source.matchAll(new RegExp("\\bel\\(\\s*\"" + BOLD_BY_DEFAULT + "\"\\s*,\\s*\"([^\"]*)\"", "g"))) add(m[2]);
    for (const m of source.matchAll(
      new RegExp("(?:const|let) (\\w+) = (?:doc|document)\\.createElement\\(\"" + BOLD_BY_DEFAULT + "\"\\);([\\s\\S]{0,400})", "g"),
    )) {
      const set = new RegExp("\\b" + m[1] + "\\.className = \"([^\"]+)\"").exec(m[3]);
      if (set) add(set[1]);
    }
  }
  return classes;
}
const BOLD_CLASSES = boldClassesInMarkup();
function headingKey(selector) {
  const parts = selector.split(/\s*[>+~]\s*|\s+/).filter(Boolean);
  const subject = parts[parts.length - 1].replace(/::?[\w-]+(\([^)]*\))?/g, "");
  const named = [...subject.matchAll(/\.([\w-]+)/g)].map((m) => m[1]).find((name) => BOLD_CLASSES.has(name));
  if (named) return "." + named;
  const tag = new RegExp("^" + BOLD_BY_DEFAULT + "(?![\\w-])").exec(subject);
  if (!tag) return null;
  const before = parts.length > 1 ? (parts[parts.length - 2].match(/[.#][\w-]+/g) || []).at(-1) : "";
  return (before ? before + " " : "") + tag[1];
}

test("the markup scan finds the classes put on headings, strong and th", () => {
  for (const name of ["settings-group-heading", "session-row-title", "users-admin-section-title", "launcher-tips-title"]) {
    expect({ name, found: BOLD_CLASSES.has(name) }).toEqual({ name, found: true });
  }
});

test("every heading, strong and th rule sets a weight of the three", () => {
  const groups = new Map();
  for (const d of ownDeclarations()) {
    for (const selector of d.selector.replace(/^@keyframes \S+ /, "").split(",")) {
      const key = headingKey(selector.trim());
      if (!key) continue;
      const group = groups.get(key) || { sheet: d.sheet, selector: selector.trim(), weight: false };
      if (d.prop === "font-weight" || d.prop === "font") group.weight = true;
      groups.set(key, group);
    }
  }
  expect(groups.size).toBeGreaterThan(20);
  const unweighted = [...groups.entries()]
    .filter(([, group]) => !group.weight)
    .map(([key, group]) => ({ sheet: group.sheet, key }));
  expect(unweighted).toEqual([]);
});

test("--font-mono is defined once, in :root, with JetBrains Mono first", () => {
  const defined = customDeclarations.filter((d) => d.name === "--font-mono");
  expect(defined.length).toBe(1);
  expect(defined[0].rule).toBe(root);
  expect(defined[0].value.startsWith('"JetBrains Mono",')).toBe(true);
  expect(defined[0].value.endsWith("monospace")).toBe(true);
});

// The terminal's own stack (it also names the Nerd Font symbols) belongs to
// the terminal and stays a literal; nothing else names a monospace family or
// reads --font-mono with a fallback.
const TERMINAL_FONT_RULE = ".terminal-wrapper .xterm";
test("no literal monospace stack outside :root and the terminal's own rule", () => {
  const literal = ownDeclarations()
    .filter((d) => d.prop === "font-family" || d.prop === "font")
    .filter((d) => /monospace|JetBrains|SFMono|Menlo|Consolas|var\(--font-mono,/.test(d.value))
    .filter((d) => d.selector !== TERMINAL_FONT_RULE)
    .map(({ sheet, selector, value }) => ({ sheet, selector, value }));
  expect(literal).toEqual([]);
  const terminal = ownDeclarations().filter(
    (d) => d.selector === TERMINAL_FONT_RULE && d.prop === "font-family",
  );
  expect(terminal.map((d) => d.value)).toEqual([
    '"JetBrains Mono", "Symbols Nerd Font", "Cascadia Code", "Fira Code", monospace',
  ]);
});

// body reads the body size; it sets no shorthand and no line height, because
// the pair's 22px line height would change every box that sizes itself from
// the inherited line height.
test("body reads --type-body-size and --font-ui, with no shorthand", () => {
  expect(resolve("body", "font-size")).toBe("var(--type-body-size)");
  expect(resolve("body", "font-family")).toBe("var(--font-ui)");
  expect(resolve("body", "font")).toBeUndefined();
  expect(resolve("body", "line-height")).toBeUndefined();
});

// The two places that were 16px only because body set no size keep it.
test("the command palette title and the Sessions row names stay 16px", () => {
  expect(resolve(".command-palette-title", "font-size")).toBe("var(--type-lead-size)");
  expect(resolve(".session-row-name", "font-size")).toBe("var(--type-lead-size)");
});

// Timestamps, counts and keyboard keys read the mono family with tabular
// figures, so a number column does not jitter.
const TABULAR = [
  ".launcher-keys kbd",
  ".command-palette-footer kbd",
  ".command-palette-item-key",
  ".help-content kbd",
  ".git-shortcuts kbd",
  ".dock-placeholder-action kbd",
  ".tab-count",
  ".sessions-available-badge",
  ".agents-group-count",
  ".git-file-group-count",
  ".ide-scm-group-count",
  ".ide-search-group-count",
  ".ide-replace-file-count",
  ".file-item .file-git-folder-count",
  ".terminal-search-bar .search-count",
  ".item-time",
  ".git-commit-date",
];
test("timestamps, counts and kbd read the mono family with tabular figures", () => {
  for (const selector of TABULAR) {
    expect({
      selector,
      family: resolve(selector, "font-family"),
      numeric: resolve(selector, "font-variant-numeric"),
    }).toEqual({ selector, family: "var(--font-mono)", numeric: "tabular-nums" });
  }
});

// Slice 9: state shapes in the lists (design 3.1). Each state has a 12 px
// shape drawn in CSS from its state token; the Agents rows' status lost its
// pill and its fixed 88 px width; the Sessions rows' tier icon is the shape
// itself; Resume and a running shell are neutral; the phone chip takes the
// state colours. The slice adds no motion.
// State, its token and its tier number (Offline has no tier: slice 10).
const SHAPE_TONES = {
  "needs-you": ["var(--needs)", 0],
  working: ["var(--working)", 2],
  done: ["var(--done)", 1],
  idle: ["var(--muted)", 3],
  error: ["var(--error)", 7],
  offline: ["var(--offline)", null],
};
const shapeRules = () =>
  everyDeclaration(SHEETS["styles.css"]).filter((d) =>
    /state-shape|\.agent-tier-icon\[data-tier="[01237]"\]/.test(d.selector),
  );

test("each of the six state shapes reads its state token", () => {
  for (const [state, [tone, tier]] of Object.entries(SHAPE_TONES)) {
    expect({ state, color: resolve(`.state-shape.state-${state}`, "color") }).toEqual({ state, color: tone });
    if (tier !== null) {
      // The label and the Sessions tier icon share one colour rule per tier.
      const selector = `[data-tier="${tier}"].agents-row-status, .agent-tier-icon[data-tier="${tier}"]`;
      const colors = everyDeclaration(SHEETS["styles.css"])
        .filter((d) => d.selector === selector && d.prop === "color")
        .map((d) => d.value);
      expect({ state, colors }).toEqual({ state, colors: [tone] });
    }
  }
  // Inside Done and Error the mark is the darkest surface.
  const marks = shapeRules().filter((d) => /::after$/.test(d.selector) && /surface-0/.test(d.value));
  expect(marks.some((d) => d.selector.includes("state-done::after"))).toBe(true);
  expect(marks.some((d) => d.selector.includes("state-error::after"))).toBe(true);
  // Every colour in the shape rules is a token.
  for (const d of shapeRules()) {
    expect({ selector: d.selector, prop: d.prop, literals: d.value.match(ANY_LITERAL) ?? [] }).toEqual({
      selector: d.selector,
      prop: d.prop,
      literals: [],
    });
  }
});

test("a shape is a 12 px square, in the Agents rows and as the Sessions tier icon", () => {
  const box = everyDeclaration(SHEETS["styles.css"]).filter((d) => d.selector.split(", ")[0] === ".state-shape");
  const props = Object.fromEntries(box.map((d) => [d.prop, d.value]));
  expect({ width: props.width, height: props.height, flex: props.flex }).toEqual({
    width: "12px",
    height: "12px",
    flex: "0 0 12px",
  });
  const selectors = box[0].selector.split(", ");
  for (const tier of ["0", "1", "2", "3", "7"]) {
    expect(selectors).toContain(`.agent-tier-icon[data-tier="${tier}"]`);
  }
  // Rows without a state keep a neutral glyph in the shape's place.
  expect(selectors).not.toContain('.agent-tier-icon[data-tier="4"]');
  expect(selectors).not.toContain('.agent-tier-icon[data-tier="5"]');
});

test("the Agents status has no pill and no fixed width, and hides the glyph only next to a shape", () => {
  expect(resolve(".agents-row-status", "width")).toBeUndefined();
  expect(resolve(".agents-row-status", "border-radius")).toBeUndefined();
  expect(resolve(".agents-row .agents-row-status", "background")).toBe("none");
  expect(resolve(".agents-row .agents-row-status", "border-color")).toBe("transparent");
  // The glyph stays in the page: clipped, never display: none.
  const hidden = ".state-shape + .agents-row-status > .agents-row-icon";
  expect(resolve(hidden, "clip-path")).toBe("inset(50%)");
  expect(resolve(hidden, "display")).toBeUndefined();
  expect(resolve(".agents-row-icon", "width")).toBe("12px");
});

test("Resume and a running shell are neutral, the phone chip takes the state colours", () => {
  expect(resolve('[data-tier="5"].agents-row-status', "color")).toBe("var(--secondary)");
  expect(resolve(".agent-tier-icon", "color")).toBe("var(--secondary)");
  expect(resolve(".agent-tier-icon", "border")).toBeUndefined();
  expect(resolve(".session-chip-running", "color")).toBe("var(--secondary)");
  expect(resolve('.agents-summary-chip[data-attention="done"]', "color")).toBe("var(--done)");
  expect(resolve('.agents-summary-chip[data-attention="error"]', "color")).toBe("var(--error)");
  expect(resolve('.session-chip-attention[data-kind="done"]', "color")).toBe("var(--done)");
  expect(resolve('.session-chip-attention[data-kind="error"]', "color")).toBe("var(--error)");
});

// Since look slice 15 a shape moves once when its row's state really
// changed (data-state-changed); these are the only motion rules a state shape
// has, and any other one fails here.
test("a state shape moves only when its row's state really changed", () => {
  const rules = [
    ...shapeRules(),
    ...everyDeclaration(SHEETS["styles.css"]).filter((d) => /agents-row-(state|status|icon)/.test(d.selector)),
  ];
  expect(rules.length).toBeGreaterThan(20);
  expect(
    rules.filter((d) => /^(transition|animation)/.test(d.prop)).map((d) => [d.selector, d.prop, d.value.replace(/\s+/g, " ")]),
  ).toEqual([
    [".agents-row[data-state-changed] .state-shape", "animation", "state-shape-change-a var(--dur-quick) var(--ease-out)"],
    [
      ".agents-row[data-state-changed] .state-shape.state-needs-you",
      "animation",
      "state-shape-change-a var(--dur-quick) var(--ease-out), state-row-ring var(--dur-glide) var(--ease-out) var(--dur-quick)",
    ],
    // Under reduced motion none of it moves: the one place at the end of
    // styles.css (look slice 16) gives it no duration, for the class "still"
    // and for the media query.
    ["html.still .agents-row[data-state-changed] .state-shape, html.still .agents-row[data-state-changed] .state-shape.state-needs-you, html.still .agents-row[data-state-changed] .agents-row-word", "animation-duration", "0s"],
    ["html .agents-row[data-state-changed] .state-shape, html .agents-row[data-state-changed] .state-shape.state-needs-you, html .agents-row[data-state-changed] .agents-row-word", "animation-duration", "0s"],
  ]);
});

test("no kept entry names slice 9 as its owner any more", () => {
  expect(Object.entries(OWNERS).filter(([, [slice]]) => slice === 9)).toEqual([]);
  expect(SLICE_4_KEPT.filter(([, selector]) => selector === ".session-chip-running")).toEqual([]);
});

// Slice 10: state shapes on tabs and the connection (design 3.1, 3.4 items 3,
// 5 and 8). A tab's signal badge is neutral (the agent's name, "Running",
// ports, worktree): what a session is doing is its state shape. Connected is
// a muted dot, and a lost connection is the Offline shape, never red.
test("tab signal badges are neutral, and responding is no longer green", () => {
  const badge = (signal) => `.tab[data-primary-signal="${signal}"] .tab-signal-badge`;
  const tab = (signal) => `.tab[data-primary-signal="${signal}"]`;
  for (const signal of ["agent", "agent-responding"]) {
    expect({ signal, color: resolve(badge(signal), "color"), edge: resolve(tab(signal), "border-color") }).toEqual({
      signal,
      color: "var(--text)",
      edge: "var(--border)",
    });
  }
  for (const signal of ["running", "ports", "worktree"]) {
    expect({
      signal,
      color: resolve(badge(signal), "color"),
      background: resolve(badge(signal), "background"),
      edge: resolve(tab(signal), "border-color"),
    }).toEqual({ signal, color: "var(--secondary)", background: "var(--surface-3)", edge: "var(--border)" });
  }
  expect(resolve(`${badge("running")}::before`, "background")).toBe("currentColor");
  // No green in the tab's signal, state, exit and progress rules any more
  // (the workspace colours of .tab-dot and .tab.multicolor are a palette).
  const tabRules = everyDeclaration(SHEETS["styles.css"]).filter((d) =>
    /data-primary-signal|tab-signal-badge|tab-attention|data-exit-status|tab-progress|data-state|\.tab\.(reconnecting|disconnected)/.test(d.selector),
  );
  expect(tabRules.length).toBeGreaterThan(20);
  expect(tabRules.filter((d) => /--done|--accent-green|#3fb950|63, 185, 80/.test(d.value))).toEqual([]);
});

test("the connection dot is muted when connected and Offline otherwise", () => {
  expect(resolve(".status-dot.connected", "color")).toBe("var(--muted)");
  expect(resolve(".status-dot.disconnected", "color")).toBe("var(--offline)");
  expect(resolve(".status-dot.connecting", "color")).toBe("var(--offline)");
  // The live-session dot in the Sessions rows reads like the connected dot.
  expect(resolve(".session-badge.active", "color")).toBe("var(--muted)");
  // The connecting chip over a terminal reads tokens.
  expect(resolve('.tile[data-connection-status="connecting"]::after', "background")).toBe("color-mix(in srgb, var(--surface-1) 92%, transparent)");
});

test("a non-zero exit and the progress line read the state tokens", () => {
  expect(resolve('.tab[data-exit-status="error"]', "border-color")).toBe("color-mix(in srgb, var(--error) 40%, transparent)");
  expect(resolve(".tab-progress::after", "background")).toBe("var(--working)");
  expect(resolve('.tab-progress[data-state="error"]::after', "background")).toBe("var(--error)");
});

test("the tab's state shape moves only on a real change of state, and Needs you rings once", () => {
  const shapeHost = everyDeclaration(SHEETS["styles.css"]).filter((d) => /\.tab-attention/.test(d.selector));
  const moving = shapeHost.filter((d) => /^(transition|animation)/.test(d.prop));
  expect(moving.map((d) => [d.selector, d.value])).toEqual([
    ['.tab[data-state="needs-you"] > .tab-attention', "tab-attention-ring var(--dur-glide) var(--ease-out)"],
    // Look slice 15: each real change of the tab's state flips its mark
    // (web/app.js), which restarts the shape's scale-in once.
    ['.tab-attention[data-state-change="a"]', "state-shape-change-a var(--dur-quick) var(--ease-out)"],
    ['.tab-attention[data-state-change="b"]', "state-shape-change-b var(--dur-quick) var(--ease-out)"],
    // Under reduced motion the ring and the scale-in stop: the one place at the
    // end of styles.css (look slice 16) gives them no duration, for the class
    // "still" and for the media query.
    ['html.still .tab[data-state="needs-you"] > .tab-attention, html.still .tab-attention[data-state-change="a"], html.still .tab-attention[data-state-change="b"]', "0s"],
    ['html .tab[data-state="needs-you"] > .tab-attention, html .tab-attention[data-state-change="a"], html .tab-attention[data-state-change="b"]', "0s"],
  ]);
  // No colour of its own: the state class gives it.
  expect(shapeHost.filter((d) => /^(background|color|box-shadow)$/.test(d.prop)).map((d) => d.selector)).toEqual([
    '.tab-attention[data-kind="needs-input"]',
  ]);
});

test("no kept entry names slice 10 as its owner any more", () => {
  expect(Object.entries(OWNERS).filter(([, [slice]]) => slice === 10)).toEqual([]);
  expect(SLICE_4_KEPT.filter(([section, selector]) => section === "tabs" && !/tab-dot|multicolor/.test(selector))).toEqual([]);
});

// Slice 11: the "needs you" look on Next and the quick replies (design 6).
// Next keeps its amber rule (pinned in NEEDS_YOU above) for "Next request";
// when only done or error sessions are left to visit it is a neutral button
// that says "Next done". While the agent waits for an answer, the quick-reply
// row carries the prompt bracket of the approved look (an amber edge with a
// short tick at its top and bottom, drawn in the row's own left border, so a
// chip never scrolls over it) and the chips take the answer-button look, the
// menu numbers drawn as keys. The chips read tokens, so slice 11's kept
// entries left the list with their literals.
test('"Next done" is a neutral button, and the label never wraps', () => {
  const done = '.agents-next-btn[data-next-kind="done"]';
  expect({
    color: resolve(done, "color"),
    background: resolve(done, "background"),
    edge: resolve(done, "border-color"),
    hover: resolve(`${done}:hover:not(:disabled)`, "background"),
  }).toEqual({
    color: "var(--text)",
    background: "var(--surface-2)",
    edge: "var(--border-strong)",
    hover: "var(--surface-3)",
  });
  expect(resolve(".agents-next-btn", "white-space")).toBe("nowrap");
});

test("while the agent waits, the quick-reply row shows the prompt bracket and answer buttons", () => {
  const row = '.quick-replies-row[data-state="waiting"]';
  // The bracket lives in an 8 px left border that a negative margin moves
  // into the extra keys' padding, so the chips keep their place.
  expect(resolve(".quick-replies-row", "border-left")).toBe("8px solid transparent");
  expect(resolve(".quick-replies-row", "margin-left")).toBe("-8px");
  const bracket = String(resolve(row, "background")).replace(/\s+/g, " ");
  expect(bracket.match(/linear-gradient\(var\(--needs\), var\(--needs\)\)/g)?.length).toBe(3);
  expect(bracket).toContain("left top / 2px 100% no-repeat border-box");
  expect(bracket).toContain("left top / 8px 2px no-repeat border-box");
  expect(bracket).toContain("left bottom / 8px 2px no-repeat border-box");
  const chip = `${row} .ek-chip`;
  expect({
    background: resolve(chip, "background"),
    edge: resolve(chip, "border-color"),
    color: resolve(chip, "color"),
    radius: resolve(chip, "border-radius"),
    pressed: resolve(`${chip}:active`, "background"),
    numberPadding: resolve(`${chip}:has(> kbd)`, "padding"),
  }).toEqual({
    background: "var(--surface-2)",
    edge: "var(--border)",
    color: "var(--text)",
    radius: "var(--radius-sm)",
    pressed: "var(--surface-3)",
    numberPadding: "0 10px",
  });
  const key = `${chip} > kbd`;
  expect({
    family: resolve(key, "font-family"),
    size: resolve(key, "font-size"),
    color: resolve(key, "color"),
    edge: resolve(key, "border"),
    numeric: resolve(key, "font-variant-numeric"),
  }).toEqual({
    family: "var(--font-mono)",
    size: "var(--type-caption-size)",
    color: "var(--secondary)",
    edge: "1px solid var(--border)",
    numeric: "tabular-nums",
  });
  // While the agent is busy a number is plain chip text, as before.
  expect(resolve(".ek-chip > kbd", "font")).toBe("inherit");
  // The edge fade never hides the bracket.
  for (const selector of [`${row}.ek-fade-start`, `${row}.ek-fade-start.ek-fade-end`]) {
    for (const prop of ["mask-image", "-webkit-mask-image"]) {
      expect({ selector, prop, value: String(resolve(selector, prop)).replace(/\s+/g, " ").slice(0, 51) }).toEqual({
        selector,
        prop,
        value: "linear-gradient(to right, #000 8px, transparent 8px",
      });
    }
  }
  // No blue tint is left on the chips.
  const chipRules = everyDeclaration(SHEETS["styles.css"]).filter((d) => /quick-replies|ek-chip/.test(d.selector));
  expect(chipRules.filter((d) => /--working|--accent-blue|31, 111, 235|88, 166, 255|#cae8ff/i.test(d.value))).toEqual([]);
});

test("app.js draws a menu number of the quick replies as a key", () => {
  const app = readFileSync(fileURLToPath(new URL("./app.js", import.meta.url)), "utf8");
  const start = app.indexOf("  renderQuickReplies() {");
  expect(start).toBeGreaterThan(-1);
  const block = app.slice(start, app.indexOf("\n  }\n", start));
  expect(block).toContain('document.createElement("kbd")');
  expect(block).toContain("/^[0-9]$/.test(reply.label)");
  // The chip's name and the key it sends stay as they were.
  expect(block).toContain('chip.setAttribute("aria-label", reply.ariaLabel)');
  expect(block).toContain("chip.dataset.key = reply.key");
});

test("no kept entry names slice 11 as its owner any more", () => {
  expect(Object.entries(OWNERS).filter(([, [slice]]) => slice === 11)).toEqual([]);
});

// Slice 12: the top bar takes the approved look's buttons (design open points
// 8 and 9: the toolbar stays 48 px, the Agents panel toggle stays first with
// the brand mark after it). The toolbar's icon buttons are quiet tool buttons:
// no fill and no visible edge at rest (the 1 px edge stays, transparent, so no
// box moves), secondary ink and the small radius; a pressed or open button
// keeps the selected look. The brand mark is one colour, the text colour,
// never amber. Sizes and spacing stay as they were (they decide the tab
// strip's room); spacing that sits on the 4 px scale reads the space tokens.
// The brand mark, the Sessions button, the server load chips and the phone
// action bars read tokens, so slice 12's kept entries left the list with
// their literals.
test("the brand mark is one colour, the text colour, never amber", () => {
  expect(resolve(".toolbar-brand", "color")).toBe("var(--text)");
  const brandRules = everyDeclaration(SHEETS["styles.css"]).filter((d) => /toolbar-brand|launcher-brand/.test(d.selector));
  expect(brandRules.filter((d) => /--needs|--accent-orange/.test(d.value))).toEqual([]);
});

// "Say where you are": the instance name beside the brand mark is quiet
// chrome. It reads the neutral tokens (secondary ink, the plain edge, the
// caption size, the small radius) and never a state colour: saturated colour
// is reserved for session states.
test("the instance label is quiet chrome: neutral tokens, never a state colour", () => {
  expect({
    ink: resolve(".toolbar-instance", "color"),
    edge: resolve(".toolbar-instance", "border"),
    size: resolve(".toolbar-instance", "font-size"),
    radius: resolve(".toolbar-instance", "border-radius"),
  }).toEqual({
    ink: "var(--secondary)",
    edge: "1px solid var(--border)",
    size: "var(--type-caption-size)",
    radius: "var(--radius-sm)",
  });
  // The same quiet text in the tools and Sessions sheet headers (phones).
  expect({
    ink: resolve(".sheet-instance", "color"),
    size: resolve(".sheet-instance", "font-size"),
    weight: resolve(".sheet-instance", "font-weight"),
  }).toEqual({
    ink: "var(--secondary)",
    size: "var(--type-caption-size)",
    weight: "var(--weight-regular)",
  });
  const rules = everyDeclaration(SHEETS["styles.css"]).filter((d) => /toolbar-instance|sheet-instance/.test(d.selector));
  expect(rules.length).toBeGreaterThan(0);
  expect(rules.filter((d) => /--(needs|working|done|error|offline|focus|accent-[a-z]+)\b/.test(d.value))).toEqual([]);
});

test("the toolbar's icon buttons are quiet tool buttons, and pressed ones keep the selected look", () => {
  // :where() keeps the rule as weak as .btn-icon, so the hover, pressed and
  // open rules still win.
  const tool = ".toolbar :where(.btn-icon)";
  expect({
    background: resolve(tool, "background"),
    edge: resolve(tool, "border-color"),
    radius: resolve(tool, "border-radius"),
    ink: resolve(tool, "color"),
  }).toEqual({
    background: "transparent",
    edge: "transparent",
    radius: "var(--radius-sm)",
    ink: "var(--secondary)",
  });
  expect(SHEETS["styles.css"].includes(".toolbar .btn-icon {")).toBe(false);
  // The phone's menu button takes the same look.
  expect({
    border: resolve(".toolbar-toggle", "border"),
    radius: resolve(".toolbar-toggle", "border-radius"),
    ink: resolve(".toolbar-toggle", "color"),
    hover: resolve(".toolbar-toggle:hover", "background"),
  }).toEqual({
    border: "1px solid transparent",
    radius: "var(--radius-sm)",
    ink: "var(--text-secondary)",
    hover: "var(--surface-3)",
  });
  // The other toolbar buttons and the working-folder field share the radius.
  for (const selector of [
    ".session-actions .btn-new",
    ".toolbar-action-btn",
    ".landscape-action-btn",
    ".dir-input input",
    ".mobile-action-btn",
    ".server-stats .stat",
  ]) {
    expect({ selector, radius: resolve(selector, "border-radius") }).toEqual({ selector, radius: "var(--radius-sm)" });
  }
  // A pressed phone-landscape action reads the selected look, like the
  // desktop and phone action buttons (slice 4).
  expect({
    background: resolve(".landscape-action-btn.active", "background"),
    edge: resolve(".landscape-action-btn.active", "border-color"),
    ink: resolve(".landscape-action-btn.active", "color"),
  }).toEqual({ background: "var(--surface-3)", edge: "var(--text)", ink: "var(--text-primary)" });
  // The pressed and open toolbar buttons keep --surface-3 with a --text edge.
  for (const selector of [
    ".btn-icon.active",
    '.agents-panel-toggle[aria-pressed="true"]',
    '.sessions-trigger[aria-expanded="true"]',
    '.notification-sound-toggle[data-mode="always"]',
  ]) {
    expect({ selector, background: resolve(selector, "background"), edge: resolve(selector, "border-color") }).toEqual({
      selector,
      background: "var(--surface-3)",
      edge: "var(--text)",
    });
  }
});

test("the Sessions button, the server load chips and the phone action bars read tokens", () => {
  // The Sessions button has no colour of its own: its green tint was hidden
  // by the later .btn-icon rule and is gone.
  const sessions = everyDeclaration(SHEETS["styles.css"]).filter((d) => d.selector === ".sessions-trigger");
  expect(sessions.filter((d) => /^(background|border-color|border-radius)$/.test(d.prop))).toEqual([]);
  expect({
    background: resolve(".server-stats .stat", "background"),
    border: resolve(".server-stats .stat", "border"),
  }).toEqual({ background: "var(--surface-2)", border: "1px solid var(--border-subtle)" });
  // The phone action bar is one surface, like the toolbar (both the touch
  // chrome rule and the narrow-window rule).
  const bars = everyDeclaration(SHEETS["styles.css"]).filter(
    (d) => /^(body\.chrome-mobile )?\.mobile-action-bar$/.test(d.selector) && d.prop === "background",
  );
  expect(bars.map((d) => [d.selector, d.value])).toEqual([
    ["body.chrome-mobile .mobile-action-bar", "var(--surface-1)"],
    [".mobile-action-bar", "var(--surface-1)"],
  ]);
});

test("the top bar keeps its sizes, and its spacing reads the space tokens", () => {
  expect(rootValue("--toolbar-height")).toBe("48px");
  expect({ gap: resolve(".toolbar", "gap"), padding: resolve(".toolbar", "padding") }).toEqual({
    gap: "var(--space-2)",
    padding: "6px var(--space-3)",
  });
  // Icon buttons: 36 px on a desktop; New and Sessions 44 px in the touch
  // chrome (the tab strip's room decides the rest on a phone).
  for (const selector of [".btn-icon", ".notification-sound-toggle", ".sessions-trigger", ".toolbar-toggle"]) {
    expect({ selector, width: resolve(selector, "width"), height: resolve(selector, "height") }).toEqual({
      selector,
      width: "36px",
      height: "36px",
    });
  }
  expect(resolve(".session-actions .btn-new", "height")).toBe("36px");
  expect(resolve(".session-actions", "gap")).toBe("1px");
  const touch = "body.chrome-mobile .session-actions .btn-new";
  expect({ width: resolve(touch, "width"), height: resolve(touch, "height") }).toEqual({ width: "44px", height: "44px" });
});

test("no kept entry names slice 12 as its owner any more", () => {
  expect(Object.entries(OWNERS).filter(([, [slice]]) => slice === 12)).toEqual([]);
});

// Slice 13: overlays and sheets share one construction (plan, slice 13;
// design 2.1 and open point 4). Dialogs and panels (the modals, the tools
// sheet, the task and Setup panels, the compose sheet, the Settings sheet on a
// desktop, the command palette and the file-name dialog) read the dialog
// radius and the modal shadow; a phone sheet's free corners read the large
// radius; toasts, windows and the small floating things over the terminal
// area read the float shadow (the window in front, the modal one). A title
// reads the heading size, and the close button sits in the header's top
// corner. Paddings that sit on the 4 px scale read the space tokens; the rest
// keep their values, so what is inside each overlay keeps its size. No z-index
// moves.
const resolveIn = (media, selector, prop) => {
  let value;
  for (const rule of styles) {
    if (rule.media !== media || !rule.selectors.includes(selector)) continue;
    for (const [key, v] of rule.decls) if (key === prop) value = v;
  }
  return value;
};
// A shadow may keep an inset ring after the shared shadow.
const ownShadow = (value) => String(value).split(", 0 0 0 1px")[0];

const DIALOG_BOXES = [
  ".modal-content",
  ".tools-sheet-panel",
  ".task-panel-shell",
  ".setup-panel-shell",
  ".compose-sheet-panel",
  ".command-palette-panel",
];

test("dialogs and panels read the dialog radius and the modal shadow", () => {
  for (const selector of DIALOG_BOXES) {
    expect({
      selector,
      radius: resolve(selector, "border-radius"),
      shadow: ownShadow(resolve(selector, "box-shadow")),
    }).toEqual({ selector, radius: "var(--radius-md)", shadow: "var(--shadow-modal)" });
  }
  // The Settings sheet is a panel on a desktop and fills a phone.
  expect({
    radius: resolveIn("(min-width: 768px)", ".settings-sheet-shell", "border-radius"),
    shadow: ownShadow(resolveIn("(min-width: 768px)", ".settings-sheet-shell", "box-shadow")),
  }).toEqual({ radius: "var(--radius-md)", shadow: "var(--shadow-modal)" });
  // The Files sheet and the file editor take the shared shadow and nothing
  // else of the construction (other work owns their layout and order).
  for (const selector of [".file-explorer-shell", ".file-editor-shell"]) {
    expect({ selector, shadow: ownShadow(resolve(selector, "box-shadow")) }).toEqual({
      selector,
      shadow: "var(--shadow-modal)",
    });
  }
  // The file-name dialog (New file, Rename, Trash) lives in interaction.css.
  const nameDialog = Object.fromEntries(
    everyDeclaration(SHEETS["interaction.css"])
      .filter((d) => d.selector === ".file-name-dialog")
      .map((d) => [d.prop, d.value]),
  );
  expect({
    radius: nameDialog["border-radius"],
    shadow: nameDialog["box-shadow"],
    padding: nameDialog.padding,
  }).toEqual({ radius: "var(--radius-md)", shadow: "var(--shadow-modal)", padding: "var(--space-6)" });
});

test("a phone sheet's free corners read the large radius", () => {
  expect(resolveIn("(max-width: 768px)", ".tools-sheet-panel", "border-radius")).toBe(
    "var(--radius-lg) var(--radius-lg) 0 0",
  );
  // The compose sheet is docked to the bottom of a phone.
  expect(resolve("body.chrome-mobile .compose-sheet-panel", "border-radius")).toBe(
    "var(--radius-lg) var(--radius-lg) 0 0",
  );
  // The command palette hangs from the top of a phone.
  expect(resolveIn("(max-width: 768px)", ".command-palette-panel", "border-radius")).toBe(
    "0 0 var(--radius-lg) var(--radius-lg)",
  );
  // The task and Setup panels fill the phone below the toolbar, square.
  expect(resolveIn("(max-width: 768px)", ".task-panel-shell", "border-radius")).toBe("0");
});

const FLOATS = [
  ".toast",
  ".surface-window",
  ".tile-close-confirm",
  ".git-overflow-menu",
  ".size-warning",
  ".dimension-overlay",
  ".terminal-search-bar",
  ".touch-scroll-latest",
  ".tools-sheet-layout-ghost",
  ".app-panel",
];

test("toasts, windows and floating things read the float shadow", () => {
  for (const selector of FLOATS) {
    expect({ selector, shadow: resolve(selector, "box-shadow") }).toEqual({
      selector,
      shadow: "var(--shadow-float)",
    });
  }
  // The window in front lifts to the modal shadow.
  expect(resolve(".surface-window.active", "box-shadow")).toBe("var(--shadow-modal)");
  // The touch scrolling thumb keeps its thin dark ring.
  expect(resolve(".touch-scroll-thumb", "box-shadow")).toBe(
    "0 0 0 1px color-mix(in srgb, var(--surface-0) 70%, transparent), var(--shadow-float)",
  );
  for (const selector of [".toast", ".surface-window", ".surface-window-snap-preview"]) {
    expect({ selector, radius: resolve(selector, "border-radius") }).toEqual({
      selector,
      radius: "var(--radius-md)",
    });
  }
  // No overlay keeps a black shadow of its own.
  const overlayRules = everyDeclaration(SHEETS["styles.css"]).filter((d) =>
    [...DIALOG_BOXES, ...FLOATS, ".settings-sheet-shell", ".file-explorer-shell", ".file-editor-shell", ".surface-window.active", ".touch-scroll-thumb"].includes(d.selector),
  );
  expect(
    overlayRules
      .filter((d) => /shadow$/.test(d.prop) && (d.value.match(ANY_LITERAL) ?? []).some(isBlack))
      .map((d) => [d.selector, d.value]),
  ).toEqual([]);
});

test("the file editor's backdrop is the scrim, and the floating bars read tokens", () => {
  expect(resolve(".file-editor-modal", "background")).toBe("var(--scrim)");
  // Inside a desktop window the editor has no backdrop, as before.
  expect(resolve(".surface-window-body > .file-editor-modal", "background")).toBe("none");
  expect({
    fullscreenExit: resolve(".fullscreen-exit", "background"),
    dimension: resolve(".dimension-overlay", "background"),
    searchBar: resolve(".terminal-search-bar", "border"),
    searchButton: resolve(".terminal-search-bar .search-btn", "background"),
    searchHover: resolve(".terminal-search-bar .search-btn:hover", "border-color"),
    searchFocus: resolve(".terminal-search-bar .search-btn:focus-visible", "outline"),
    latest: resolve(".touch-scroll-latest", "background"),
    grip: resolve(".touch-scroll-thumb::after", "background"),
  }).toEqual({
    fullscreenExit: "color-mix(in srgb, var(--surface-1) 90%, transparent)",
    dimension: "color-mix(in srgb, var(--surface-1) 90%, transparent)",
    searchBar: "1px solid var(--border-strong)",
    searchButton: "var(--surface-2)",
    searchHover: "var(--border-strong)",
    searchFocus: "2px solid var(--focus)",
    latest: "color-mix(in srgb, var(--surface-1) 94%, transparent)",
    grip: "repeating-linear-gradient( to bottom, color-mix(in srgb, var(--text) 85%, transparent) 0 1px, transparent 1px 4px )",
  });
  // The developer debug overlay and panel.
  expect({
    overlay: resolve(".debug-overlay", "background"),
    panel: resolve(".debug-panel", "background"),
    panelInk: resolve(".debug-panel", "color"),
    close: resolve(".debug-panel-close", "background"),
    closeInk: resolve(".debug-panel-close", "color"),
  }).toEqual({
    overlay: "color-mix(in srgb, var(--surface-0) 80%, transparent)",
    panel: "color-mix(in srgb, var(--surface-0) 90%, transparent)",
    panelInk: "var(--done)",
    close: "var(--error)",
    closeInk: "var(--surface-0)",
  });
});

const OVERLAY_TITLES = [
  ".tools-sheet-header h2",
  ".task-panel-header h3",
  ".setup-panel-header h3",
  ".modal-header h3",
  ".compose-sheet-heading h2",
  ".settings-sheet-header h3",
];

test("overlay titles read the heading size, with the close button in the top corner", () => {
  for (const selector of OVERLAY_TITLES) {
    expect({
      selector,
      size: resolve(selector, "font-size"),
      weight: resolve(selector, "font-weight"),
    }).toEqual({ selector, size: "var(--type-heading-size)", weight: "var(--weight-strong)" });
  }
  // The close button (or the header's actions with it) sits at the top of
  // a header whose title has a kicker or an intro above or below it; the
  // one-line headers (Sessions, Settings, the modals) keep it centred.
  for (const selector of [
    ".tools-sheet-header",
    ".compose-sheet-header",
    ".task-panel-header:not(.sessions-panel-header)",
    ".setup-panel-header",
  ]) {
    expect({ selector, align: resolve(selector, "align-items") }).toEqual({ selector, align: "flex-start" });
  }
  // Close buttons keep their sizes: 36 px icon buttons (pinned with the top
  // bar), the compose sheet's 32 px (44 px on touch), the toast's 28 px, the
  // modals' text button.
  expect({
    compose: [resolve(".compose-sheet-close", "width"), resolve(".compose-sheet-close", "height")],
    composeTouch: [
      resolveIn("(pointer: coarse)", ".compose-sheet-close", "width"),
      resolveIn("(pointer: coarse)", ".compose-sheet-close", "height"),
    ],
    toast: [resolve(".toast-dismiss", "width"), resolve(".toast-dismiss", "height")],
    modal: [resolve(".modal-close", "padding"), resolve(".modal-close", "font-size")],
  }).toEqual({
    compose: ["32px", "32px"],
    composeTouch: ["44px", "44px"],
    toast: ["28px", "28px"],
    modal: ["4px 8px", "var(--type-heading-size)"],
  });
});

test("overlay paddings on the 4 px scale read the space tokens; the others keep their values", () => {
  expect({
    modalHeader: resolve(".modal-header", "padding"),
    modalBody: resolve(".modal-body", "padding"),
    modalActions: resolve(".modal-actions", "padding"),
    modalFooter: resolve(".modal-footer", "padding"),
    paletteHost: resolve(".command-palette", "padding"),
    paletteHeader: resolve(".command-palette-header", "padding"),
    paletteResults: resolve(".command-palette-results", "padding"),
    compose: resolve(".compose-sheet-panel", "padding"),
    settingsHeader: resolve(".settings-sheet-header", "padding"),
    toast: resolve(".toast", "padding"),
    toolsDesktop: resolve(".tools-sheet-panel", "padding"),
    taskPanel: resolve(".task-panel-shell", "padding"),
    setupPanel: resolve(".setup-panel-shell", "padding"),
    windowTitlebar: resolve(".surface-window-titlebar", "padding"),
    toolsPhone: resolveIn("(max-width: 768px)", ".tools-sheet-panel", "padding"),
    palettePhoneHeader: resolveIn("(max-width: 768px)", ".command-palette-header", "padding"),
    palettePhoneResults: resolveIn("(max-width: 768px)", ".command-palette-results", "padding"),
  }).toEqual({
    modalHeader: "var(--space-4)",
    modalBody: "var(--space-4)",
    modalActions: "var(--space-4)",
    modalFooter: "var(--space-4)",
    paletteHost: "clamp(var(--space-6), 8vh, 80px) var(--space-4) var(--space-6)",
    paletteHeader: "var(--space-2)",
    paletteResults: "var(--space-1)",
    compose: "14px var(--space-4) var(--space-4)",
    settingsHeader: "18px var(--space-4) 14px",
    toast: "10px var(--space-2) var(--space-3) var(--space-3)",
    toolsDesktop: "18px",
    taskPanel: "18px",
    setupPanel: "18px",
    windowTitlebar: "0 6px 0 10px",
    toolsPhone: "var(--space-5) var(--space-4) calc(var(--space-6) + env(safe-area-inset-bottom, 0px))",
    palettePhoneHeader: "calc(var(--space-2) + env(safe-area-inset-top, 0px)) 10px var(--space-2)",
    palettePhoneResults: "var(--space-1) 6px var(--space-2)",
  });
});

// Which element sits on top of which stays as it is (design open point 4):
// the overlays this slice touches keep their numbers. The file editor and the
// Files sheet are left out on purpose: other work changes their order.
const OVERLAY_LAYERS = [
  [".settings-sheet", "580"],
  [".task-panel", "680"],
  [".setup-panel", "682"],
  [".tools-sheet", "684"],
  [".tools-sheet-layout-ghost", "720"],
  [".modal", "1000"],
  [".fullscreen-exit", "1000"],
  [".compose-sheet", "1100"],
  [".command-palette", "1200"],
  [".toast-region", "1300"],
  [".app-panel", "500"],
  [".surface-window-resize", "20"],
  [".git-overflow-menu", "20"],
  [".touch-scroll-indicator", "28"],
  [".size-warning", "50"],
  [".terminal-search-bar", "60"],
  [".dimension-overlay", "100"],
  [".debug-overlay", "100"],
  [".debug-panel", "9999"],
];

test("the overlays keep their z-index numbers", () => {
  for (const [selector, z] of OVERLAY_LAYERS) {
    expect({ selector, z: resolve(selector, "z-index") }).toEqual({ selector, z });
  }
  expect(resolveIn("(max-width: 768px)", ".app-panel", "z-index")).toBe("1000");
});

test("no kept entry names slice 13 as its owner any more", () => {
  expect(Object.entries(OWNERS).filter(([, [slice]]) => slice === 13)).toEqual([]);
});
