import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Cascade guards for styles.css. styles.css is one large hand-edited sheet, so
// a later same-specificity rule can silently cancel a newer one. These tests
// parse the sheet into ordered rules (top level plus one level of @media) and
// resolve a property the way the cascade does for equal specificity: the last
// matching declaration wins.

const css = readFileSync(
  fileURLToPath(new URL("./styles.css", import.meta.url)),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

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
      const decls = {};
      for (const part of body.split(";")) {
        const colon = part.indexOf(":");
        if (colon < 0) continue;
        decls[part.slice(0, colon).trim()] = part.slice(colon + 1).trim();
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

const rules = parseRules(css);

// Last value of `prop` for an exact `selector`, considering top-level rules and
// rules inside any @media whose condition `mediaMatches` accepts.
function resolve(selector, prop, mediaMatches = () => false) {
  let value;
  for (const rule of rules) {
    if (rule.media !== null && !mediaMatches(rule.media)) continue;
    if (!rule.selectors.includes(selector)) continue;
    if (prop in rule.decls) value = rule.decls[prop];
  }
  return value;
}

const px = (value) => {
  const match = /^(-?\d+(?:\.\d+)?)px$/.exec(String(value || ""));
  if (!match) throw new Error(`expected a px length, got ${value}`);
  return Number(match[1]);
};

test("git file-group headers stay sticky (no later rule resets position)", () => {
  expect(resolve(".git-file-group-header", "position")).toBe("sticky");
  expect(resolve(".git-file-group-header", "top")).toBe("0");
});

test("connecting chip clears the touch pane controls", () => {
  const coarse = (media) => media.includes("(pointer: coarse)");
  const chip = '.tile[data-connection-status="reconnecting"]::after';
  const chipRight = px(resolve(chip, "right", coarse));

  // Multi-pane touch layout shows detach + close side by side.
  const containerRight = px(resolve(".tile-close-container", "right", coarse));
  const gap = px(resolve(".tile-close-container", "gap", coarse));
  const closeWidth = px(resolve(".tile-close-btn", "width", coarse));
  const detachWidth = px(resolve(".tile-detach-btn", "width", coarse));
  const controlsReach = containerRight + detachWidth + gap + closeWidth;

  expect(closeWidth).toBe(44);
  expect(chipRight).toBeGreaterThan(controlsReach);
});

test("connecting chip clears the desktop pane controls", () => {
  const chip = '.tile[data-connection-status="connecting"]::after';
  const fine = (media) => media.includes("(pointer: fine)");
  const chipRight = px(resolve(chip, "right", fine));
  // Desktop stacks the 20px controls vertically in the right gutter.
  const containerRight = px(resolve(".tile-close-container", "right", fine));
  const closeWidth = px(resolve(".tile-close-btn", "width", fine));
  expect(chipRight).toBeGreaterThan(containerRight + closeWidth);
});

test("Setup and Sessions lose their overlay chrome inside a desktop window", () => {
  // Setup: no backdrop, no fixed full-screen host, shell fills the window.
  expect(resolve(".surface-window-body > .setup-panel", "position")).toBe(
    "static",
  );
  expect(
    resolve(
      ".surface-window-body > .setup-panel .setup-panel-backdrop",
      "display",
    ),
  ).toBe("none");
  expect(
    resolve(
      ".surface-window-body > .setup-panel .setup-panel-shell",
      "position",
    ),
  ).toBe("static");
  // The window titlebar carries the title and the close button.
  expect(
    resolve(
      ".surface-window-body > .setup-panel .setup-panel-header",
      "display",
    ),
  ).toBe("none");
  // Sessions shares the .task-panel host rules (backdrop hidden, static
  // shell) and drops its own title + close for the titlebar's.
  expect(
    resolve(
      ".surface-window-body > .task-panel .task-panel-backdrop",
      "display",
    ),
  ).toBe("none");
  expect(
    resolve(
      ".surface-window-body > #sessions-panel #sessions-panel-title",
      "display",
    ),
  ).toBe("none");
  expect(
    resolve(
      ".surface-window-body > #sessions-panel #sessions-panel-close",
      "display",
    ),
  ).toBe("none");
});

test("touch layouts pin the xterm helper textarea to the terminal's top-left", () => {
  const coarse = (media) => media.includes("(pointer: coarse)");
  const tablet = "body.touch-input-mode .xterm .xterm-helper-textarea";
  const phone =
    "body.touch-input-mode.chrome-mobile .xterm .xterm-helper-textarea";
  for (const [selector, media] of [
    [tablet, coarse],
    [phone, () => false],
  ]) {
    expect(resolve(selector, "top", media)).toBe("0 !important");
    expect(resolve(selector, "left", media)).toBe("0 !important");
  }
  // Desktop (fine pointer, no phone chrome) leaves xterm's own positioning.
  expect(resolve(tablet, "top")).toBeUndefined();
  expect(resolve(".xterm .xterm-helper-textarea", "top")).toBeUndefined();
});

// Look slice 10: a tab shows one 12 px state shape where the 8 px attention
// dot was, and a lost connection is the Offline shape, not a pulse or red.
test("the tab state shape is 12 px and sits outside the tab grid", () => {
  const appJs = readFileSync(fileURLToPath(new URL("./app.js", import.meta.url)), "utf8");
  // The tab's markup carries the shape element with the shared class.
  expect(appJs).toContain('<span class="tab-attention state-shape" role="img" hidden></span>');
  expect(px(resolve(".state-shape", "width"))).toBe(12);
  expect(px(resolve(".state-shape", "height"))).toBe(12);
  // No rule for the tab's shape sizes it otherwise (the old dot was 8 px).
  for (const rule of rules) {
    if (!rule.selectors.some((selector) => selector.includes("tab-attention"))) continue;
    for (const prop of ["width", "height", "min-width", "min-height", "flex"]) {
      expect({ selectors: rule.selectors, prop, value: rule.decls[prop] }).toEqual({
        selectors: rule.selectors,
        prop,
        value: undefined,
      });
    }
  }
  // Absolutely placed in the corner (above the shared rule's position).
  expect(resolve(".tab > .tab-attention", "position")).toBe("absolute");
  expect(resolve(".tab > .tab-attention", "top")).toBe("4px");
  expect(resolve(".tab > .tab-attention", "right")).toBe("4px");
});

test("a reconnecting or disconnected tab neither pulses, dims nor turns red", () => {
  for (const selector of [".tab.reconnecting", ".tab.disconnected"]) {
    expect({ selector, animation: resolve(selector, "animation"), opacity: resolve(selector, "opacity") }).toEqual({
      selector,
      animation: undefined,
      opacity: undefined,
    });
  }
  expect(resolve(".tab.disconnected .tab-dot", "background-color")).toBeUndefined();
});

// Look slice 14: motion in CSS (design section 5). Three durations
// (--dur-quick, --dur-step, --dur-glide) and three curves (--ease-out,
// --ease-in, --ease-move); nothing loops for ever, ordinary hover does not
// move, and a state is shown by its shape, not by a pulse.
const interactionCss = readFileSync(
  fileURLToPath(new URL("./interaction.css", import.meta.url)),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");
const SHEETS = { "styles.css": css, "interaction.css": interactionCss };

// Every declaration of `prop` in a sheet, in any block (top level, any
// @media, @keyframes frames), with the selector or prelude of its block.
function declarationsOf(text, prop) {
  const found = [];
  const pattern = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;{}]+)`, "g");
  let match;
  while ((match = pattern.exec(text))) {
    const open = text.lastIndexOf("{", match.index + 1);
    const before = text.slice(0, open);
    const start = Math.max(before.lastIndexOf("}"), before.lastIndexOf("{"), before.lastIndexOf(";")) + 1;
    found.push({ selector: before.slice(start).replace(/\s+/g, " ").trim(), value: match[1].trim() });
  }
  return found;
}

// Index of the last top-level or @media rule that names `selector`.
const ruleIndex = (selector, mediaMatches = () => false) =>
  rules.findLastIndex(
    (rule) => (rule.media === null || mediaMatches(rule.media)) && rule.selectors.includes(selector),
  );

const NEEDS_YOU_RING = '.tab[data-state="needs-you"] > .tab-attention';

test("no animation in our stylesheets loops for ever", () => {
  const loops = [];
  for (const [sheet, text] of Object.entries(SHEETS)) {
    for (const prop of ["animation", "animation-iteration-count"]) {
      for (const { selector, value } of declarationsOf(text, prop)) {
        if (/\binfinite\b/.test(value)) loops.push({ sheet, selector, value });
      }
    }
  }
  expect(loops).toEqual([]);
  // The keyframes of the loops that went are gone with them.
  for (const name of ["tab-running-pulse", "tab-progress-indeterminate", "pulse"]) {
    expect({ name, defined: new RegExp(`@keyframes ${name}\\s*{`).test(css) }).toEqual({ name, defined: false });
  }
});

test("a working agent, a running command and a lost connection do not pulse", () => {
  const still = [
    '.tab[data-primary-signal="running"] .tab-signal-badge::before',
    '.tab[data-primary-signal^="agent"][data-agent-working="true"] .tab-signal-badge::before',
    ".status-dot.connecting",
    ".status-dot.reconnecting",
  ];
  const motionSafe = (media) => media.includes("prefers-reduced-motion: no-preference");
  for (const selector of still) {
    expect({ selector, animation: resolve(selector, "animation", motionSafe) }).toEqual({ selector, animation: undefined });
  }
  // The connecting dot keeps its Offline colour (the shape is enough).
  expect(resolve(".status-dot.connecting", "color")).toBe("var(--offline)");
});

test("the indeterminate progress line is a still faint bar", () => {
  const bar = '.tab-progress[data-state="indeterminate"]::after';
  expect({
    animation: resolve(bar, "animation"),
    width: resolve(bar, "width"),
    opacity: resolve(bar, "opacity"),
  }).toEqual({ animation: undefined, width: "100%", opacity: "0.6" });
});

test("Needs you rings once, with the glide duration and the out curve", () => {
  expect(resolve(NEEDS_YOU_RING, "animation")).toBe("tab-attention-ring var(--dur-glide) var(--ease-out)");
  // One rule plays it; the existing reduced-motion block (animation: none for
  // the same selector) comes after it and still stops it.
  const reduce = (media) => media.includes("prefers-reduced-motion: reduce");
  const once = ruleIndex(NEEDS_YOU_RING);
  const still = ruleIndex(NEEDS_YOU_RING, reduce);
  expect(once).toBeGreaterThanOrEqual(0);
  expect(still).toBeGreaterThan(once);
  expect(rules[still].decls.animation).toBe("none");
  expect(resolve(NEEDS_YOU_RING, "animation", reduce)).toBe("none");
  // No second selector plays the tab's ring, first or later in its list
  // (nothing side-steps the token tests' filters on .tab-attention). An
  // Agents row that turned Needs you plays a ring of its own, state-row-ring
  // (look slice 15).
  const ringRules = Object.values(SHEETS).flatMap((text) =>
    declarationsOf(text, "animation")
      .filter(({ value }) => value.includes("tab-attention-ring"))
      .map(({ selector, value }) => ({ selector, value: value.replace(/\s+/g, " ") })),
  );
  expect(ringRules).toEqual([{ selector: NEEDS_YOU_RING, value: "tab-attention-ring var(--dur-glide) var(--ease-out)" }]);
});

test("the connecting chip still appears after 0.4 s with a forwards animation", () => {
  for (const status of ["connecting", "reconnecting"]) {
    const chip = `.tile[data-connection-status="${status}"]::after`;
    const animation = resolve(chip, "animation");
    expect({ status, opacity: resolve(chip, "opacity") }).toEqual({ status, opacity: "0" });
    expect(animation.split(/\s+/)[0]).toBe("tile-connecting-chip-in");
    expect(animation).toMatch(/\s0\.4s\s+forwards$/);
  }
  expect(/@keyframes tile-connecting-chip-in\s*{\s*to\s*{\s*opacity:\s*1;?\s*}\s*}/.test(css)).toBe(true);
});

test("hover does not move: the hover rules lose their transition", () => {
  for (const selector of [
    ".tab-close",
    ".tile-close-btn",
    ".tile-detach-btn",
    ".clipboard-close",
    ".panel-refresh",
    ".panel-close",
    ".git-file-diff",
    ".git-file-stage",
    ".app-panel-close",
  ]) {
    expect({ selector, transition: resolve(selector, "transition") }).toEqual({ selector, transition: undefined });
  }
  // The buttons move only when pressed: their one transition is the press.
  expect(resolve(".btn", "transition")).toBe("scale var(--dur-quick) var(--ease-move)");
  expect(resolve(".btn-icon", "transition")).toBe("scale var(--dur-quick) var(--ease-move)");
  // No "transition: all" is left in either sheet.
  const all = [];
  for (const [sheet, text] of Object.entries(SHEETS)) {
    for (const { selector, value } of declarationsOf(text, "transition")) {
      if (/(^|,)\s*all\b/.test(value)) all.push({ sheet, selector, value });
    }
  }
  expect(all).toEqual([]);
});

test("the tab dot shows its colour at once", () => {
  expect(resolve(".tab-dot", "transition")).toBeUndefined();
});

test("a press scales a button to 97 percent", () => {
  expect(resolve(".btn:active", "scale")).toBe("0.97");
  expect(resolve(".btn-icon:active", "scale")).toBe("0.97");
});

test("a focus ring is never transitioned", () => {
  // Every rule that draws a keyboard focus ring (outline or box-shadow on
  // :focus-visible): the same element without :focus-visible does not
  // transition that property (or all).
  const offenders = [];
  for (const rule of rules) {
    const ring = ["outline", "box-shadow"].filter((prop) => prop in rule.decls);
    if (ring.length === 0) continue;
    for (const selector of rule.selectors) {
      if (!selector.endsWith(":focus-visible")) continue;
      const base = selector.slice(0, -":focus-visible".length);
      const transition = resolve(base, "transition", () => true) || "";
      for (const prop of ring) {
        if (new RegExp(`(^|,)\\s*(all|${prop})\\b`).test(transition)) offenders.push({ selector, prop, transition });
      }
    }
  }
  expect(offenders).toEqual([]);
});

test("motion reads only the duration and curve tokens", () => {
  const MOTION = [
    [NEEDS_YOU_RING, "animation"],
    [".tile", "animation"],
    [".tab-progress::after", "transition"],
    ['.tile[data-connection-status="connecting"]::after', "animation"],
    [".btn", "transition"],
    [".btn-icon", "transition"],
    [".modal", "animation"],
    [".modal-content", "animation"],
    [".command-palette", "animation"],
    [".command-palette-panel", "animation"],
    [".surface-window", "animation"],
    [".setup-panel-backdrop", "animation"],
    [".setup-panel-shell", "animation"],
    [":where(#task-panel) .task-panel-backdrop", "animation"],
    [":where(#task-panel) .task-panel-shell", "animation"],
  ];
  for (const [selector, prop] of MOTION) {
    const value = resolve(selector, prop) || "";
    // The chip's 0.4 s is a delay, not a duration: it stays as written.
    const rest = value.replace(/\s0\.4s\s+forwards$/, "");
    expect({ selector, tokens: /var\(--dur-(quick|step|glide)\)/.test(rest) && /var\(--ease-(out|in|move)\)/.test(rest), literal: /\d(m?s)\b|\b(ease|ease-in|ease-out|ease-in-out|linear)\b(?!-)/.test(rest.replace(/var\([^)]*\)/g, "")) }).toEqual({ selector, tokens: true, literal: false });
  }
  // Entering things settle: the overlays, the palette and the windows enter
  // with the step duration and the out curve, from a few pixels away.
  for (const selector of [".modal-content", ".surface-window", ".setup-panel-shell", ":where(#task-panel) .task-panel-shell"]) {
    expect({ selector, animation: resolve(selector, "animation") }).toEqual({ selector, animation: "overlay-in var(--dur-step) var(--ease-out)" });
  }
  expect(resolve(".command-palette-panel", "animation")).toBe("palette-in var(--dur-step) var(--ease-out)");
  expect(/@keyframes overlay-in\s*{\s*from\s*{\s*opacity:\s*0;\s*transform:\s*translateY\(6px\);?\s*}\s*}/.test(css)).toBe(true);
  expect(/@keyframes palette-in\s*{\s*from\s*{\s*opacity:\s*0;\s*transform:\s*translateY\(-6px\);?\s*}\s*}/.test(css)).toBe(true);
  // The name dialogs (interaction.css) enter the same way.
  expect(declarationsOf(interactionCss, "animation")).toEqual([
    { selector: ".file-name-dialog", value: "overlay-in var(--dur-step) var(--ease-out)" },
    { selector: ".file-name-dialog::backdrop", value: "scrim-in var(--dur-step) var(--ease-out)" },
    // The reduced-motion rule for both (see the reduced-motion case below).
    { selector: ".file-name-dialog, .file-name-dialog::backdrop", value: "none" },
  ]);
  // Inside a desktop window the Setup and task panels do not enter again:
  // the window does.
  expect(resolve(".surface-window-body > .setup-panel .setup-panel-shell", "animation")).toBe("none");
  expect(resolve(".surface-window-body > .task-panel .task-panel-shell", "animation")).toBe("none");
});

// Until slice 16 replaces it, one reduced-motion block per sheet stops what
// slice 14 added: the entries of the overlays, the palette, the windows and
// the name dialogs, and the press of the two button classes.
test("reduced motion stops the entries and the press slice 14 added", () => {
  const reduce = (media) => media.includes("prefers-reduced-motion: reduce");
  for (const selector of [
    ".modal",
    ".modal-content",
    ".command-palette",
    ".command-palette-panel",
    ".setup-panel-backdrop",
    ".setup-panel-shell",
    ":where(#task-panel) .task-panel-backdrop",
    ":where(#task-panel) .task-panel-shell",
    ".surface-window",
  ]) {
    expect({ selector, animation: resolve(selector, "animation", reduce) }).toEqual({ selector, animation: "none" });
  }
  for (const selector of [".btn", ".btn-icon"]) {
    expect({ selector, transition: resolve(selector, "transition", reduce) }).toEqual({ selector, transition: "none" });
  }
  // The name dialogs live in interaction.css: its own block, after the rules.
  const interactionRules = parseRules(interactionCss);
  const inInteraction = (selector, prop) => {
    let value;
    for (const rule of interactionRules) {
      if (rule.media !== null && !reduce(rule.media)) continue;
      if (rule.selectors.includes(selector) && prop in rule.decls) value = rule.decls[prop];
    }
    return value;
  };
  for (const selector of [".file-name-dialog", ".file-name-dialog::backdrop"]) {
    expect({ selector, animation: inInteraction(selector, "animation") }).toEqual({ selector, animation: "none" });
  }
  // Without the media they still enter (the block only applies under it).
  expect(resolve(".modal-content", "animation")).toBe("overlay-in var(--dur-step) var(--ease-out)");
});

// Look slice 15: motion that needs script. The phone sheets (tools,
// Sessions, compose, Settings) slide up with their scrim and slide back down
// while web/sheet-motion.js keeps them drawn (is-leaving); toasts enter and
// leave across 10 px and their neighbours glide; the reconnecting chip names
// the attempt; the launcher fades up when the last terminal closes.
const PHONE_SHEETS = [
  // [media the sheet is a phone sheet in (null: none needed), root, box, scrim]
  ["(max-width: 768px)", ".tools-sheet", ".tools-sheet-panel", ".tools-sheet-backdrop"],
  ["(max-width: 768px)", ":where(#sessions-panel)", ":where(#sessions-panel) .task-panel-shell", ":where(#sessions-panel) .task-panel-backdrop"],
  ["(max-width: 767px)", ".settings-sheet", ".settings-sheet-shell", ".settings-sheet-backdrop"],
  [null, "body.chrome-mobile .compose-sheet", "body.chrome-mobile .compose-sheet-panel", "body.chrome-mobile .compose-sheet-backdrop"],
];
const leavingOf = (root, part) => {
  const tail = part.split(" ").at(-1);
  return `${root}.is-leaving ${tail}`;
};

test("a phone sheet slides up with its scrim and back down, timed by the tokens", () => {
  for (const [media, root, box, scrim] of PHONE_SHEETS) {
    const phone = (m) => m === media;
    expect({ box, enter: resolve(box, "animation", phone), leave: resolve(leavingOf(root, box), "animation", phone) }).toEqual({
      box,
      enter: "sheet-in var(--dur-glide) var(--ease-out)",
      leave: "sheet-out var(--dur-step) var(--ease-in) forwards",
    });
    expect({ scrim, enter: resolve(scrim, "animation", phone), leave: resolve(leavingOf(root, scrim), "animation", phone) }).toEqual({
      scrim,
      enter: "scrim-in var(--dur-glide) var(--ease-out)",
      leave: "scrim-out var(--dur-step) var(--ease-in) forwards",
    });
  }
  expect(/@keyframes sheet-in\s*{\s*from\s*{\s*transform:\s*translateY\(100%\);?\s*}\s*}/.test(css)).toBe(true);
  expect(/@keyframes sheet-out\s*{\s*to\s*{\s*transform:\s*translateY\(100%\);?\s*}\s*}/.test(css)).toBe(true);
  expect(/@keyframes scrim-out\s*{\s*to\s*{\s*opacity:\s*0;?\s*}\s*}/.test(css)).toBe(true);
});

test("on a desktop, and inside a window, a sheet has no motion and still closes at once", () => {
  // No animation outside the phone media (web/sheet-motion.js then finds no
  // leave and hides the sheet at once).
  for (const selector of [".tools-sheet-panel", ".tools-sheet-backdrop", ".settings-sheet-shell", ".compose-sheet-panel", ".task-panel-shell"]) {
    expect({ selector, animation: resolve(selector, "animation", (m) => m === "(min-width: 768px)") }).toEqual({
      selector,
      animation: undefined,
    });
  }
  // The Sessions rules weigh one class (:where), so the window rule, which
  // weighs three, stops the Sessions panel inside a window.
  expect(resolve(".surface-window-body > .task-panel .task-panel-shell", "animation")).toBe("none");
  expect(css.includes("#sessions-panel .task-panel-shell")).toBe(false);
});

test("a leaving sheet keeps its open layout and takes no tap", () => {
  expect(resolve(".tools-sheet.hidden.is-leaving", "display")).toBe("block");
  expect(resolve(":where(#sessions-panel).task-panel.hidden.is-leaving", "display")).toBe("block");
  expect(resolve(".compose-sheet.hidden.is-leaving", "display")).toBe("flex");
  expect(resolve(".settings-sheet.hidden.is-leaving", "display")).toBe("flex");
  // Its open look: the same display the open sheet has.
  expect(resolve(".compose-sheet", "display")).toBe("flex");
  expect(resolve(".settings-sheet", "display")).toBe("flex");
  for (const root of [".tools-sheet", ":where(#sessions-panel)", ".compose-sheet", ".settings-sheet"]) {
    for (const selector of [`${root}.is-leaving`, `${root}.is-leaving *`]) {
      expect({ selector, pointer: resolve(selector, "pointer-events") }).toEqual({ selector, pointer: "none" });
    }
  }
});

test("a sheet opened again during its leave does not enter a second time", () => {
  for (const selector of [
    ".tools-sheet[data-sheet-resumed] .tools-sheet-panel",
    ".tools-sheet[data-sheet-resumed] .tools-sheet-backdrop",
    ":where(#sessions-panel)[data-sheet-resumed] .task-panel-shell",
    ":where(#sessions-panel)[data-sheet-resumed] .task-panel-backdrop",
    ".settings-sheet[data-sheet-resumed] .settings-sheet-shell",
    ".settings-sheet[data-sheet-resumed] .settings-sheet-backdrop",
    "body.chrome-mobile .compose-sheet[data-sheet-resumed] .compose-sheet-panel",
    "body.chrome-mobile .compose-sheet[data-sheet-resumed] .compose-sheet-backdrop",
  ]) {
    expect({ selector, animation: resolve(selector, "animation") }).toEqual({ selector, animation: "none" });
  }
});

test("toasts enter and leave across 10 px, and their neighbours glide with the move curve", () => {
  expect(resolve(".toast", "animation")).toBe("toast-in var(--dur-step) var(--ease-out)");
  expect(/@keyframes toast-in\s*{\s*from\s*{\s*opacity:\s*0;\s*transform:\s*translateX\(10px\);/.test(css)).toBe(true);
  expect(resolve(".toast.is-leaving", "transform")).toBe("translateX(10px)");
  expect(resolve(".toast.is-leaving", "opacity")).toBe("0");
  expect(resolve(".toast.is-leaving", "transition").replace(/\s+/g, " ")).toBe(
    "opacity var(--dur-quick) var(--ease-in), transform var(--dur-quick) var(--ease-in)",
  );
  expect(resolve(".toast.is-moving", "transition")).toBe("transform var(--dur-step) var(--ease-move)");
  // The leave comes after the move, so a moving toast that starts to leave
  // takes the leave's transition.
  const at = (selector, prop) => rules.findLastIndex((r) => r.media === null && r.selectors.includes(selector) && prop in r.decls);
  expect(at(".toast.is-leaving", "transition")).toBeGreaterThan(at(".toast.is-moving", "transition"));
});

test("the reconnecting chip names the attempt and fades once per try while its entry keeps running", () => {
  const base = '.tile[data-connection-status="reconnecting"]';
  expect(resolve(`${base}[data-reconnect-label]::after`, "content")).toBe("attr(data-reconnect-label)");
  // Without a label it keeps its word.
  expect(resolve(`${base}::after`, "content")).toBe('"Reconnecting…"');
  for (const fade of ["a", "b"]) {
    const value = resolve(`${base}[data-reconnect-fade="${fade}"]::after`, "animation").replace(/\s+/g, " ");
    expect(value).toBe(
      `tile-connecting-chip-in var(--dur-quick) var(--ease-out) 0.4s forwards, tile-chip-attempt-${fade} var(--dur-quick) var(--ease-out)`,
    );
    expect(new RegExp(`@keyframes tile-chip-attempt-${fade}\\s*{\\s*from\\s*{\\s*opacity:\\s*0\\.5;?\\s*}\\s*to\\s*{\\s*opacity:\\s*1;?\\s*}\\s*}`).test(css)).toBe(true);
  }
});

test("the launcher fades up 4 px only when the last terminal closed", () => {
  expect(resolve(".workspace-launcher", "animation")).toBe(undefined);
  expect(resolve(".workspace-launcher[data-entering]:not([hidden])", "animation")).toBe("launcher-in var(--dur-step) var(--ease-out)");
  expect(/@keyframes launcher-in\s*{\s*from\s*{\s*opacity:\s*0;\s*transform:\s*translateY\(4px\);?\s*}\s*}/.test(css)).toBe(true);
});

test("reduced motion stops everything slice 15 added", () => {
  const reduce = (media) => media.includes("prefers-reduced-motion: reduce");
  const still = [".workspace-launcher[data-entering]:not([hidden])"];
  for (const [, root, box, scrim] of PHONE_SHEETS) {
    still.push(box, scrim, leavingOf(root, box), leavingOf(root, scrim));
  }
  for (const selector of still) {
    expect({ selector, animation: resolve(selector, "animation", reduce) }).toEqual({ selector, animation: "none" });
  }
  for (const selector of [".toast", ".toast.is-moving", ".toast.is-leaving"]) {
    expect({ selector, transition: resolve(selector, "transition", reduce) }).toEqual({ selector, transition: "none" });
  }
  for (const fade of ["a", "b"]) {
    const chip = `.tile[data-connection-status="reconnecting"][data-reconnect-fade="${fade}"]::after`;
    expect({ chip, duration: resolve(chip, "animation-duration", reduce) }).toEqual({ chip, duration: "0s" });
  }
  // Without the media they still move.
  expect(resolve(".tools-sheet-panel", "animation", (m) => m === "(max-width: 768px)")).toBe("sheet-in var(--dur-glide) var(--ease-out)");
});

// Look slice 15, round 2 (the operator approved the state-change motion):
// a state that really changed moves once, on its Agents row and on its tab.
const norm = (value) => String(value ?? "").replace(/\s+/g, " ");
test("a changed row's shape scales in once and its label fades in, timed by the tokens", () => {
  expect(norm(resolve(".agents-row[data-state-changed] .state-shape", "animation"))).toBe(
    "state-shape-change-a var(--dur-quick) var(--ease-out)",
  );
  // Needs you also rings once on the row, after the scale-in (the ring would
  // fade in with the shape and not be seen). The ring is the row's own: round
  // (the shape's box is square, and a box-shadow follows the box), and without
  // the tab ring's 2 px gap in the tab's background colour.
  const needsYouRow = ".agents-row[data-state-changed] .state-shape.state-needs-you";
  expect(norm(resolve(needsYouRow, "animation"))).toBe(
    "state-shape-change-a var(--dur-quick) var(--ease-out), state-row-ring var(--dur-glide) var(--ease-out) var(--dur-quick)",
  );
  expect(resolve(needsYouRow, "border-radius")).toBe("50%");
  const rowRing = (/@keyframes state-row-ring\s*{([\s\S]*?})\s*}/.exec(css) || [])[1] || "";
  expect(norm(rowRing).trim()).toBe(
    "0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--needs) 55%, transparent); } 100% { box-shadow: 0 0 0 5px color-mix(in srgb, var(--needs) 0%, transparent); }",
  );
  expect(rowRing).not.toContain("--bg-");
  expect(norm(resolve(".agents-row[data-state-changed] .agents-row-word", "animation"))).toBe(
    "state-label-change var(--dur-quick) var(--ease-out)",
  );
  // Without the mark nothing moves (a rebuild with the same state).
  for (const selector of [".state-shape", ".agents-row .state-shape", ".agents-row-word"]) {
    expect({ selector, animation: resolve(selector, "animation") }).toEqual({ selector, animation: undefined });
  }
  expect(/@keyframes state-shape-change-a\s*{\s*from\s*{\s*opacity:\s*0;\s*transform:\s*scale\(0\.75\);?\s*}\s*}/.test(css)).toBe(true);
  expect(/@keyframes state-label-change\s*{\s*from\s*{\s*opacity:\s*0\.35;?\s*}\s*}/.test(css)).toBe(true);
});

test("a tab's shape moves on each real change; a tab that turns Needs you rings instead", () => {
  for (const mark of ["a", "b"]) {
    expect(resolve(`.tab-attention[data-state-change="${mark}"]`, "animation")).toBe(
      `state-shape-change-${mark} var(--dur-quick) var(--ease-out)`,
    );
  }
  // Two names with the same frames, so a flip restarts the motion.
  const frames = (name) => (new RegExp(`@keyframes ${name}\\s*{([^}]*})\\s*}`).exec(css) || [])[1];
  expect(frames("state-shape-change-a")).toBeTruthy();
  expect(frames("state-shape-change-b")).toBe(frames("state-shape-change-a"));
  // The Needs you tab keeps its one ring rule, which weighs more than the mark.
  expect(resolve('.tab[data-state="needs-you"] > .tab-attention', "animation")).toBe(
    "tab-attention-ring var(--dur-glide) var(--ease-out)",
  );
});

test("reduced motion stops the state-change motion", () => {
  const reduce = (media) => media.includes("prefers-reduced-motion: reduce");
  for (const selector of [
    ".agents-row[data-state-changed] .state-shape",
    ".agents-row[data-state-changed] .state-shape.state-needs-you",
    ".agents-row[data-state-changed] .agents-row-word",
    '.tab-attention[data-state-change="a"]',
    '.tab-attention[data-state-change="b"]',
  ]) {
    expect({ selector, animation: resolve(selector, "animation", reduce) }).toEqual({ selector, animation: "none" });
  }
});

test("a leaving toast takes no tap", () => {
  expect(resolve(".toast.is-leaving", "pointer-events")).toBe("none");
});
