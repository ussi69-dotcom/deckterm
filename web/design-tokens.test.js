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

// Slice 4: the main chrome reads tokens. In the toolbar, tabs, terminal
// container and tiles, toolbar rows (tools sheet, Session Manager, Setup and
// task panels), command palette, modals, toasts, compose sheet and surface
// windows, no neutral or blue colour literal is left and nothing reads
// --accent-blue (the working colour's old name) or the undefined
// --border-color, except the declarations listed in SLICE_4_KEPT. Other hues
// (green, red, amber, purple) are state colours that later slices own, and a
// shadow made only of black is left for slice 13 (one shadow pair).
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
  // and the colour legend: the tab palettes are decided in slice 6.
  ["tabs", ".tab-dot", "background"],
  ["tabs", ".tab.multicolor", "background"],
  ["tabs", ".tab.multicolor", "border-color"],
  ["tabs", ".tab.multicolor:hover", "background"],
  ["tabs", ".tab.multicolor.active", "background"],
  ["tabs", ".tab.multicolor.active", "box-shadow"],
  ["tabs", ".tab.multicolor .tab-dot", "background"],
  ["modals", ".legend-gradient", "background"],
  // Blue that means running or a tab signal: state shapes on tabs, slice 10.
  ["tabs", '.tab[data-primary-signal="running"]', "border-color"],
  ["tabs", '.tab[data-primary-signal="running"] .tab-signal-badge', "background"],
  ["tabs", '.tab[data-primary-signal="running"] .tab-signal-badge', "border-color"],
  ["tabs", '.tab[data-primary-signal="running"] .tab-signal-badge', "color"],
  ["tabs", '.tab[data-primary-signal="running"] .tab-signal-badge::before', "background"],
  ["tabs", '.tab-attention[data-kind="info"]', "background"],
  ["tabs", ".tab-progress", "background"],
  ["tabs", ".tab-progress::after", "background"],
  ["tabs", '.tab[data-primary-signal="ports"]', "border-color"],
  ["tabs", '.tab[data-primary-signal="ports"] .tab-signal-badge', "background"],
  ["tabs", '.tab[data-primary-signal="ports"] .tab-signal-badge', "border-color"],
  ["tabs", '.tab[data-primary-signal="ports"] .tab-signal-badge', "color"],
  // Running in the Sessions list: state shapes in the lists, slice 9.
  ["toolbar rows", ".session-chip-running", "border-color"],
  ["toolbar rows", ".session-chip-running", "background"],
  ["toolbar rows", ".session-chip-running", "color"],
  // White ink on the red close and confirm fills: decided with the error
  // colour (slice 8).
  ["terminal container and tiles", ".tile-close-btn:hover, .tile-close-btn:focus-visible", "color"],
  ["terminal container and tiles", ".tile-close-confirm .confirm-close", "color"],
  // Drawn inside the terminal box, which this slice must leave unchanged:
  // the terminal's scrollbar, the phone's edge fades over the terminal (they
  // fade to transparent) and the input-method underline.
  ["terminal container and tiles", ".terminal-wrapper::before", "background"],
  ["terminal container and tiles", ".terminal-wrapper::after", "background"],
  ["terminal container and tiles", ".terminal-wrapper .xterm .xterm-viewport, .xterm .xterm-viewport", "scrollbar-color"],
  ["terminal container and tiles", ".terminal-wrapper .xterm .xterm-viewport::-webkit-scrollbar-track, .xterm .xterm-viewport::-webkit-scrollbar-track", "background"],
  ["terminal container and tiles", ".terminal-wrapper .xterm .xterm-viewport::-webkit-scrollbar-track, .xterm .xterm-viewport::-webkit-scrollbar-track", "border-left"],
  ["terminal container and tiles", ".terminal-wrapper .xterm .xterm-viewport::-webkit-scrollbar-thumb, .xterm .xterm-viewport::-webkit-scrollbar-thumb", "background"],
  ["terminal container and tiles", ".terminal-wrapper .xterm .xterm-viewport::-webkit-scrollbar-thumb, .xterm .xterm-viewport::-webkit-scrollbar-thumb", "border"],
  ["terminal container and tiles", ".terminal-wrapper .xterm .xterm-viewport::-webkit-scrollbar-thumb:hover, .xterm .xterm-viewport::-webkit-scrollbar-thumb:hover", "background"],
  ["terminal container and tiles", ".terminal-wrapper .xterm .xterm-viewport::-webkit-scrollbar-thumb:active, .xterm .xterm-viewport::-webkit-scrollbar-thumb:active", "background"],
  ["terminal container and tiles", "body.touch-input-mode .xterm .composition-view.active", "text-decoration-color"],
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
