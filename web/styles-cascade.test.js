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

// Look slice 16: reduced motion is handled in one place at the end of
// styles.css, written twice with the same bodies: "html.still <selector>" (the
// class web/reduced-motion.js sets on the root element) and, for a page whose
// script did not run, "html <selector>" inside
// @media (prefers-reduced-motion: reduce). underStill() resolves a property
// of a selector both ways; when the two disagree it returns both.
const REDUCED = (media) => media.includes("prefers-reduced-motion: reduce");
function underStill(selector, prop) {
  const byClass = resolve(`html.still ${selector}`, prop);
  const byMedia = resolve(`html ${selector}`, prop, REDUCED);
  return byClass === byMedia ? byClass : { byClass, byMedia };
}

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
  // One rule plays it; under reduced motion (the class and the media) the one
  // place at the end of the sheet gives it no duration, so it does not play.
  const once = ruleIndex(NEEDS_YOU_RING);
  expect(once).toBeGreaterThanOrEqual(0);
  expect(underStill(NEEDS_YOU_RING, "animation-duration")).toBe("0s");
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
  ]);
  // Inside a desktop window the Setup and task panels do not enter again:
  // the window does.
  expect(resolve(".surface-window-body > .setup-panel .setup-panel-shell", "animation")).toBe("none");
  expect(resolve(".surface-window-body > .task-panel .task-panel-shell", "animation")).toBe("none");
});

// Since slice 16 the one place at the end of styles.css stops what slice 14
// added: the entries of the overlays, the palette, the windows and the name
// dialogs, and the press of the two button classes.
test("reduced motion stops the entries and the press slice 14 added", () => {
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
    expect({ selector, duration: underStill(selector, "animation-duration") }).toEqual({ selector, duration: "0s" });
  }
  for (const selector of [".btn", ".btn-icon"]) {
    expect({ selector, duration: underStill(selector, "transition-duration") }).toEqual({ selector, duration: "0s" });
  }
  // The name dialogs' rules live in interaction.css, which loads after
  // styles.css; their entries in the one place weigh more ("html" in front),
  // and interaction.css keeps no reduced-motion block of its own.
  for (const selector of [".file-name-dialog", ".file-name-dialog::backdrop"]) {
    expect({ selector, duration: underStill(selector, "animation-duration") }).toEqual({ selector, duration: "0s" });
  }
  expect(interactionCss.includes("prefers-reduced-motion")).toBe(false);
  // Without the media and the class they still enter.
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
  const still = [".workspace-launcher[data-entering]:not([hidden])", ".toast"];
  for (const [, root, box, scrim] of PHONE_SHEETS) {
    still.push(box, scrim, leavingOf(root, box), leavingOf(root, scrim));
  }
  for (const selector of still) {
    expect({ selector, duration: underStill(selector, "animation-duration") }).toEqual({ selector, duration: "0s" });
  }
  // A toast arrives with an animation and leaves and glides with transitions.
  expect(resolve(".toast", "transition")).toBeUndefined();
  for (const selector of [".toast.is-moving", ".toast.is-leaving"]) {
    expect({ selector, duration: underStill(selector, "transition-duration") }).toEqual({ selector, duration: "0s" });
  }
  for (const fade of ["a", "b"]) {
    const chip = `.tile[data-connection-status="reconnecting"][data-reconnect-fade="${fade}"]::after`;
    expect({ chip, duration: underStill(chip, "animation-duration") }).toEqual({ chip, duration: "0s" });
  }
  // Without the media and the class they still move.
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
  for (const selector of [
    ".agents-row[data-state-changed] .state-shape",
    ".agents-row[data-state-changed] .state-shape.state-needs-you",
    ".agents-row[data-state-changed] .agents-row-word",
    '.tab-attention[data-state-change="a"]',
    '.tab-attention[data-state-change="b"]',
  ]) {
    expect({ selector, duration: underStill(selector, "animation-duration") }).toEqual({ selector, duration: "0s" });
  }
});

test("a leaving toast takes no tap", () => {
  expect(resolve(".toast.is-leaving", "pointer-events")).toBe("none");
});

// Look slice 16: reduced motion in one place. With the system's "reduce
// motion" setting on, every motion jumps to its final state, decided by one
// section at the end of styles.css (see underStill above).
const interactionRules = parseRules(interactionCss);
// Both sheets in load order (styles.css, then interaction.css).
function resolveBoth(selector, prop, mediaMatches = () => false) {
  let value;
  for (const rule of [...rules, ...interactionRules]) {
    if (rule.media !== null && !mediaMatches(rule.media)) continue;
    if (!rule.selectors.includes(selector)) continue;
    if (prop in rule.decls) value = rule.decls[prop];
  }
  return value;
}
const STILL_DECLS = ["animation-duration: 0s", "transition-duration: 0s", "scroll-behavior: auto"];

test("reduced motion is decided in one place, the same for the class and for the media", () => {
  // One media block in styles.css, none in interaction.css, and no
  // "no-preference" block that would let motion through elsewhere.
  expect(css.match(/@media[^{]*prefers-reduced-motion[^{]*{/g)).toEqual(["@media (prefers-reduced-motion: reduce) {"]);
  expect(interactionCss.includes("prefers-reduced-motion")).toBe(false);
  const byMedia = rules.filter((rule) => rule.media !== null && REDUCED(rule.media));
  const byClass = rules.filter((rule) => rule.media === null && rule.selectors.some((s) => s.startsWith("html.still ")));
  expect(byMedia.length).toBeGreaterThan(8);
  const shape = (list, prefix) =>
    list.map((rule) => ({
      selectors: rule.selectors.map((s) => {
        expect({ s, prefixed: s.startsWith(prefix) }).toEqual({ s, prefixed: true });
        return s.slice(prefix.length);
      }),
      decls: rule.decls,
    }));
  // The same selectors with the same bodies, in the same order.
  expect(shape(byClass, "html.still ")).toEqual(shape(byMedia, "html "));
  // Each body only shortens a duration (or makes a scroll jump): nothing is
  // switched off wholesale, so every final state stays as it is.
  for (const rule of byMedia) {
    const decls = Object.entries(rule.decls).map(([prop, value]) => `${prop}: ${value}`);
    expect({ selectors: rule.selectors, decls: decls.filter((d) => !STILL_DECLS.includes(d)) }).toEqual({ selectors: rule.selectors, decls: [] });
  }
  // The class appears nowhere else in the sheets.
  const elsewhere = rules.filter((rule) => !byClass.includes(rule) && rule.selectors.some((s) => /\.still\b/.test(s)));
  expect(elsewhere).toEqual([]);
  expect(/\.still\b/.test(interactionCss)).toBe(false);
});

test("every animation and transition in our sheets jumps under reduced motion", () => {
  // A motion added later without an entry in the one place fails here.
  // Not stopped, on purpose: a toast's countdown bar, which shows how long
  // the toast stays (it shrinks once, linearly, over the toast's time).
  const ON_PURPOSE = new Set([".toast-progress-bar"]);
  const missing = [];
  for (const [sheet, list] of [["styles.css", rules], ["interaction.css", interactionRules]]) {
    for (const rule of list) {
      if (rule.media !== null && REDUCED(rule.media)) continue;
      for (const [prop, longhand, still] of [
        ["animation", "animation-duration", "0s"],
        ["animation-name", "animation-duration", "0s"],
        ["transition", "transition-duration", "0s"],
        ["scroll-behavior", "scroll-behavior", "auto"],
      ]) {
        const value = rule.decls[prop];
        if (value === undefined || /^(none|auto)$/.test(value)) continue;
        for (const selector of rule.selectors) {
          if (ON_PURPOSE.has(selector) || selector.startsWith("html")) continue;
          if (underStill(selector, longhand) !== still) missing.push({ sheet, selector, prop, value });
        }
      }
    }
  }
  expect(missing).toEqual([]);
  expect(resolve(".toast-progress-bar", "animation-name")).toBe("toast-progress");
  // No blanket "animation: none" or "transition: none" over unrelated
  // components: what is left is set on one component each.
  for (const prop of ["animation", "transition"]) {
    for (const { selector } of declarationsOf(css, prop).filter(({ value }) => value === "none")) {
      expect({ selector, blanket: /^(\*|html|body|:root)\b|,\s*\*/.test(selector) }).toEqual({ selector, blanket: false });
    }
  }
});

test("under reduced motion the connecting chip still ends visible", () => {
  // It starts invisible; its animation keeps its 0.4 s delay (a number, not a
  // token) and its forwards fill, and only its duration becomes 0 s: after
  // the delay it jumps to the last frame, opacity 1, and stays there.
  for (const chip of [
    '.tile[data-connection-status="connecting"]::after',
    '.tile[data-connection-status="reconnecting"]::after',
    '.tile[data-connection-status="reconnecting"][data-reconnect-fade="a"]::after',
    '.tile[data-connection-status="reconnecting"][data-reconnect-fade="b"]::after',
  ]) {
    const animation = norm(resolve(chip, "animation"));
    expect({ chip, entry: animation.split(",")[0].trim() }).toEqual({
      chip,
      entry: "tile-connecting-chip-in var(--dur-quick) var(--ease-out) 0.4s forwards",
    });
    expect({ chip, duration: underStill(chip, "animation-duration"), delay: underStill(chip, "animation-delay"), fill: underStill(chip, "animation-fill-mode"), name: underStill(chip, "animation-name"), animation: underStill(chip, "animation") }).toEqual({
      chip,
      duration: "0s",
      delay: undefined,
      fill: undefined,
      name: undefined,
      animation: undefined,
    });
  }
  const lastFrame = (/@keyframes tile-connecting-chip-in\s*{\s*to\s*{\s*opacity:\s*([\d.]+);?\s*}\s*}/.exec(css) || [])[1];
  expect(lastFrame).toBe("1");
  expect(resolve('.tile[data-connection-status="connecting"]::after', "opacity")).toBe("0");
});

test("under reduced motion the overlays and the sheets do not move", () => {
  const phone = (m) => m === "(max-width: 768px)" || m === "(max-width: 767px)";
  const parts = [
    ".modal",
    ".modal-content",
    ".command-palette",
    ".command-palette-panel",
    ".setup-panel-backdrop",
    ".setup-panel-shell",
    ":where(#task-panel) .task-panel-backdrop",
    ":where(#task-panel) .task-panel-shell",
    ".surface-window",
    ".file-name-dialog",
    ".file-name-dialog::backdrop",
    ".needs-you-card:not([hidden])",
  ];
  for (const [, root, box, scrim] of PHONE_SHEETS) parts.push(box, scrim, leavingOf(root, box), leavingOf(root, scrim));
  for (const selector of parts) {
    // No transition at all, with or without motion; and no animation length
    // under reduced motion (the class and the media).
    expect({ selector, transition: resolveBoth(selector, "transition", phone), duration: underStill(selector, "animation-duration") }).toEqual({
      selector,
      transition: undefined,
      duration: "0s",
    });
  }
});

// What every touched or listed motion resolves to with motion on (no reduce
// media, no class), read from the stylesheets before slice 16. The phone
// sheets are read in the phone width their rules need. The "needs you" card's
// entry used to sit in a (prefers-reduced-motion: no-preference) block, which
// matches whenever motion is on; it is now a plain rule with the same value.
const MOTION_ON_BEFORE_SLICE_16 = [
  ['.tab[data-state="needs-you"] > .tab-attention', "animation", null, "tab-attention-ring var(--dur-glide) var(--ease-out)"],
  ['.tab-attention[data-state-change="a"]', "animation", null, "state-shape-change-a var(--dur-quick) var(--ease-out)"],
  ['.tab-attention[data-state-change="b"]', "animation", null, "state-shape-change-b var(--dur-quick) var(--ease-out)"],
  [".agents-row[data-state-changed] .state-shape", "animation", null, "state-shape-change-a var(--dur-quick) var(--ease-out)"],
  [".agents-row[data-state-changed] .state-shape.state-needs-you", "animation", null, "state-shape-change-a var(--dur-quick) var(--ease-out), state-row-ring var(--dur-glide) var(--ease-out) var(--dur-quick)"],
  [".agents-row[data-state-changed] .agents-row-word", "animation", null, "state-label-change var(--dur-quick) var(--ease-out)"],
  [".modal", "animation", null, "scrim-in var(--dur-step) var(--ease-out)"],
  [".modal-content", "animation", null, "overlay-in var(--dur-step) var(--ease-out)"],
  [".command-palette", "animation", null, "scrim-in var(--dur-step) var(--ease-out)"],
  [".command-palette-panel", "animation", null, "palette-in var(--dur-step) var(--ease-out)"],
  [".setup-panel-backdrop", "animation", null, "scrim-in var(--dur-step) var(--ease-out)"],
  [".setup-panel-shell", "animation", null, "overlay-in var(--dur-step) var(--ease-out)"],
  [":where(#task-panel) .task-panel-backdrop", "animation", null, "scrim-in var(--dur-step) var(--ease-out)"],
  [":where(#task-panel) .task-panel-shell", "animation", null, "overlay-in var(--dur-step) var(--ease-out)"],
  [".surface-window", "animation", null, "overlay-in var(--dur-step) var(--ease-out)"],
  [".file-name-dialog", "animation", null, "overlay-in var(--dur-step) var(--ease-out)"],
  [".file-name-dialog::backdrop", "animation", null, "scrim-in var(--dur-step) var(--ease-out)"],
  [".needs-you-card:not([hidden])", "animation", null, "needs-you-in var(--dur-step) var(--ease-out)"],
  [".tile", "animation", null, "tile-enter var(--dur-step) var(--ease-out)"],
  [".toast", "animation", null, "toast-in var(--dur-step) var(--ease-out)"],
  ['.tile[data-connection-status="connecting"]::after', "animation", null, "tile-connecting-chip-in var(--dur-quick) var(--ease-out) 0.4s forwards"],
  ['.tile[data-connection-status="reconnecting"]::after', "animation", null, "tile-connecting-chip-in var(--dur-quick) var(--ease-out) 0.4s forwards"],
  ['.tile[data-connection-status="reconnecting"][data-reconnect-fade="a"]::after', "animation", null, "tile-connecting-chip-in var(--dur-quick) var(--ease-out) 0.4s forwards, tile-chip-attempt-a var(--dur-quick) var(--ease-out)"],
  ['.tile[data-connection-status="reconnecting"][data-reconnect-fade="b"]::after', "animation", null, "tile-connecting-chip-in var(--dur-quick) var(--ease-out) 0.4s forwards, tile-chip-attempt-b var(--dur-quick) var(--ease-out)"],
  [".tools-sheet-panel", "animation", "(max-width: 768px)", "sheet-in var(--dur-glide) var(--ease-out)"],
  [".tools-sheet-backdrop", "animation", "(max-width: 768px)", "scrim-in var(--dur-glide) var(--ease-out)"],
  [".tools-sheet.is-leaving .tools-sheet-panel", "animation", "(max-width: 768px)", "sheet-out var(--dur-step) var(--ease-in) forwards"],
  [".tools-sheet.is-leaving .tools-sheet-backdrop", "animation", "(max-width: 768px)", "scrim-out var(--dur-step) var(--ease-in) forwards"],
  [":where(#sessions-panel) .task-panel-shell", "animation", "(max-width: 768px)", "sheet-in var(--dur-glide) var(--ease-out)"],
  [":where(#sessions-panel) .task-panel-backdrop", "animation", "(max-width: 768px)", "scrim-in var(--dur-glide) var(--ease-out)"],
  [":where(#sessions-panel).is-leaving .task-panel-shell", "animation", "(max-width: 768px)", "sheet-out var(--dur-step) var(--ease-in) forwards"],
  [":where(#sessions-panel).is-leaving .task-panel-backdrop", "animation", "(max-width: 768px)", "scrim-out var(--dur-step) var(--ease-in) forwards"],
  [".settings-sheet-shell", "animation", "(max-width: 767px)", "sheet-in var(--dur-glide) var(--ease-out)"],
  [".settings-sheet-backdrop", "animation", "(max-width: 767px)", "scrim-in var(--dur-glide) var(--ease-out)"],
  [".settings-sheet.is-leaving .settings-sheet-shell", "animation", "(max-width: 767px)", "sheet-out var(--dur-step) var(--ease-in) forwards"],
  [".settings-sheet.is-leaving .settings-sheet-backdrop", "animation", "(max-width: 767px)", "scrim-out var(--dur-step) var(--ease-in) forwards"],
  ["body.chrome-mobile .compose-sheet-panel", "animation", null, "sheet-in var(--dur-glide) var(--ease-out)"],
  ["body.chrome-mobile .compose-sheet-backdrop", "animation", null, "scrim-in var(--dur-glide) var(--ease-out)"],
  ["body.chrome-mobile .compose-sheet.is-leaving .compose-sheet-panel", "animation", null, "sheet-out var(--dur-step) var(--ease-in) forwards"],
  ["body.chrome-mobile .compose-sheet.is-leaving .compose-sheet-backdrop", "animation", null, "scrim-out var(--dur-step) var(--ease-in) forwards"],
  [".workspace-launcher[data-entering]:not([hidden])", "animation", null, "launcher-in var(--dur-step) var(--ease-out)"],
  [".btn", "transition", null, "scale var(--dur-quick) var(--ease-move)"],
  [".btn-icon", "transition", null, "scale var(--dur-quick) var(--ease-move)"],
  [".tab-progress::after", "transition", null, "width var(--dur-step) var(--ease-move)"],
  [".toast.is-moving", "transition", null, "transform var(--dur-step) var(--ease-move)"],
  [".toast.is-leaving", "transition", null, "opacity var(--dur-quick) var(--ease-in), transform var(--dur-quick) var(--ease-in)"],
  [".tab", "transition", null, "background-color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, opacity 0.15s ease, transform 0.15s ease"],
  [".tile", "transition", null, "box-shadow 0.2s, border-color 0.2s"],
  [".tile-close-container", "transition", null, "opacity 0.15s"],
  [".toolbar-action-btn", "transition", null, "border-color 0.15s ease, background 0.15s ease, color 0.15s ease"],
  [".tools-sheet-edit-layout", "transition", "(max-width: 768px)", "border-color 0.2s ease, background 0.2s ease, transform 0.2s ease"],
  [".tools-sheet-layout-toggle-btn", "transition", "(max-width: 768px)", "border-color 0.2s ease, background 0.2s ease, transform 0.2s ease"],
  [".tools-sheet-layout-action-btn", "transition", "(max-width: 768px)", "border-color 0.2s ease, background 0.2s ease, transform 0.2s ease"],
  [".tools-sheet-layout-chips", "transition", "(max-width: 768px)", "border-color 0.2s ease, background 0.2s ease, box-shadow 0.2s ease"],
  [".tools-sheet-layout-chip", "transition", "(max-width: 768px)", "opacity 0.18s ease, border-color 0.18s ease, background 0.18s ease, transform 0.18s ease"],
  [".tools-sheet-btn", "transition", "(max-width: 768px)", "border-color 0.2s ease, background 0.2s ease, transform 0.2s ease"],
  [".mobile-action-btn", "transition", null, "border-color 0.2s ease, background 0.2s ease, transform 0.2s ease, color 0.2s ease"],
  [".ek-btn", "transition", null, "background 0.15s, border-color 0.15s, color 0.15s, transform 0.15s"],
  [".fullscreen-exit", "transition", null, "opacity 0.2s"],
  [".clipboard-item", "transition", null, "background 0.2s"],
  [".item-copy", "transition", null, "background 0.2s"],
  [".git-file", "transition", null, "background 0.15s"],
  [".git-commit .btn-primary", "transition", null, "background 0.2s"],
  [".app-panel", "transition", null, "transform 0.3s ease"],
  [".dimension-overlay", "transition", null, "opacity 0.15s ease-out"],
  [".git-file-actions", "transition", null, "opacity 0.15s"],
  [".git-commit-item", "transition", null, "background 0.15s"],
  [".git-branch-item", "transition", null, "background 0.15s"],
  [".git-stash-item", "transition", null, "background 0.15s"],
  [".git-stash-action", "transition", null, "opacity 0.15s"],
  [".surface-window-snap-preview", "transition", null, "left 120ms ease, top 120ms ease, width 120ms ease, height 120ms ease"],
  ["body.ide-mode .ide-activity-item", "transition", null, "color 0.12s, background 0.12s"],
  ["body.ide-mode .ide-sidebar-action", "transition", null, "color 0.1s, background 0.1s"],
  [".settings-toggle", "transition", null, "background 0.15s ease, border-color 0.15s ease"],
  [".settings-toggle::before", "transition", null, "transform 0.15s ease, background 0.15s ease"],
  [".touch-scroll-thumb", "transition", null, "width 0.12s ease, right 0.12s ease, opacity 0.12s ease"],
  // The Monitor (22 December 2026): its bars, a new range, the enlarged panel.
  [".host-monitor-fill", "transition", null, "width var(--dur-step) var(--ease-out)"],
  ['.host-monitor-view[data-fade="a"] .host-monitor-chart', "animation", null, "host-monitor-fade-a var(--dur-quick) var(--ease-out)"],
  ['.host-monitor-view[data-fade="b"] .host-monitor-chart', "animation", null, "host-monitor-fade-b var(--dur-quick) var(--ease-out)"],
  ['.host-monitor-view[data-enlarged="true"] .host-monitor-panel', "animation", null, "host-monitor-fade-a var(--dur-step) var(--ease-out)"],
];

test("with motion on, every listed motion resolves to what it was before slice 16", () => {
  for (const [selector, prop, media, value] of MOTION_ON_BEFORE_SLICE_16) {
    const motionOn = (m) => m === media || m.includes("prefers-reduced-motion: no-preference");
    expect({ selector, prop, value: norm(resolveBoth(selector, prop, motionOn)) }).toEqual({ selector, prop, value });
  }
  expect(resolve("#terminal-container", "scroll-behavior")).toBe("smooth");
  // The list covers every entry of the one place.
  const listed = new Set(MOTION_ON_BEFORE_SLICE_16.map(([selector]) => selector));
  const inOnePlace = rules
    .filter((rule) => rule.media === null && rule.selectors.some((s) => s.startsWith("html.still ")))
    .flatMap((rule) => rule.selectors.map((s) => s.slice("html.still ".length)))
    .filter((s) => s !== "#terminal-container");
  expect(inOnePlace.filter((s) => !listed.has(s))).toEqual([]);
});


// Look polish A: a tab badge whose word does not fit shows its dot only, as
// a whole small pill that keeps the badge's 64 px slot in the one-row
// stages; and a summary count stays on one line with its word.
test("a badge that shows only its dot is an 18 px pill, and keeps the badge's slot in the one-row stages", () => {
  const slot = px(resolve(".tabs[data-layout] .tab-signal-badge", "width"));
  expect(slot).toBe(64);
  for (const signal of ["agent", "agent-responding", "running"]) {
    const dot = `.tabs[data-layout] .tab[data-badge-fit="dot"][data-primary-signal="${signal}"] .tab-signal-badge`;
    expect({
      signal,
      width: resolve(dot, "width"),
      minWidth: resolve(dot, "min-width"),
      flex: resolve(dot, "flex"),
      padding: resolve(dot, "padding"),
      gap: resolve(dot, "gap"),
      fontSize: resolve(dot, "font-size"),
    }).toEqual({ signal, width: "18px", minWidth: "18px", flex: "0 0 18px", padding: "0", gap: "0", fontSize: "0" });
    // The dot alone, at the left under the label, with no edge and no fill:
    // a dot inside a ring would read as a second state shape (Needs you).
    expect({
      signal,
      justify: resolve(dot, "justify-content"),
      border: resolve(dot, "border-color"),
      background: resolve(dot, "background"),
    }).toEqual({ signal, justify: "flex-start", border: "transparent", background: "none" });
    for (const stage of ["roomy", "compact"]) {
      const inline = `.tabs[data-layout] .tab[data-badge-fit="dot"][data-copy-fit="${stage}"][data-primary-signal="${signal}"] .tab-signal-badge`;
      expect(px(resolve(dot, "width")) + px(resolve(inline, "margin-inline-end"))).toBe(slot);
    }
  }
  // Ports and worktree badges have no dot to show: no rule shrinks them.
  for (const signal of ["ports", "worktree"]) {
    expect(resolve(`.tabs[data-layout] .tab[data-badge-fit="dot"][data-primary-signal="${signal}"] .tab-signal-badge`, "width")).toBeUndefined();
  }
});

test("a summary count stays on one line with its word", () => {
  expect(resolve(".agents-summary-part", "white-space")).toBe("nowrap");
});


// Look polish B: changed text in a CodeMirror diff (inline and side by side)
// is a tint from the state tokens, like every other diff on the page, not
// the editor library's 2 px underline, which read like a link.
test("changed text in a diff is a token tint that outweighs the editor library's underline", () => {
  const added = ".cm-editor.cm-merge-b .cm-line .cm-changedText";
  const removed = [".cm-editor.cm-merge-a .cm-line .cm-changedText", ".cm-editor.cm-merge-b .cm-deletedChunk .cm-deletedText"];
  expect(resolve(added, "background")).toBe("color-mix(in srgb, var(--done) 20%, transparent)");
  for (const selector of removed) {
    expect({ selector, background: resolve(selector, "background") }).toEqual({
      selector,
      background: "color-mix(in srgb, var(--error) 20%, transparent)",
    });
  }
  // The library's rules (web/vendor/codemirror.js, never edited) come after
  // this sheet, so ours must weigh more: count the classes, where "&",
  // "&light" and "&dark" each stand for one class of the editor's theme.
  const vendor = readFileSync(fileURLToPath(new URL("./vendor/codemirror.js", import.meta.url)), "utf8");
  const theirs = [...vendor.matchAll(/"([^"]*\.cm-(?:changedText|deletedText)[^"]*)":\{background:"([^"]*)"/g)]
    .flatMap((match) => match[1].split(","))
    .map((selector) => selector.trim())
    .filter((selector) => /cm-(changedText|deletedText)$/.test(selector));
  expect(theirs.length).toBeGreaterThan(0);
  const classes = (selector) => (selector.match(/\./g) || []).length + (selector.match(/&/g) || []).length;
  const heaviest = Math.max(...theirs.map(classes));
  for (const selector of [added, ...removed]) {
    expect({ selector, outweighs: classes(selector) > heaviest }).toEqual({ selector, outweighs: true });
  }
});


// Look polish B: the reconnect overlay draws the look's Offline shape (a
// dashed ring in --offline), not an emoji, and it does not move.
test("the reconnect overlay's mark is the Offline shape, still", () => {
  const mark = '.overlay-icon[data-mark="offline"]';
  expect({
    border: resolve(mark, "border"),
    radius: resolve(mark, "border-radius"),
    fontSize: resolve(mark, "font-size"),
    animation: resolve(mark, "animation"),
  }).toEqual({
    border: "2px dashed var(--offline)",
    radius: "50%",
    fontSize: "0",
    animation: undefined,
  });
  // The tab's Offline shape is the same dashed ring in the same colour.
  expect(resolve(".state-shape.state-offline", "color")).toBe("var(--offline)");
  expect(resolve(".state-shape.state-offline::before", "border")).toBe("1.5px dashed currentColor");
});

// Look polish B: on a narrow phone tab strip the active tab's name shows in
// full; the colour dot and the agent badge's dot give way first, then the
// number. @container blocks are read here (parseRules skips them).
function containerRules(name) {
  const out = [];
  const re = new RegExp("@container " + name + " \\(max-width: (\\d+)px\\)\\s*\\{", "g");
  let match;
  while ((match = re.exec(css))) {
    let depth = 1;
    let j = re.lastIndex;
    while (j < css.length && depth > 0) {
      if (css[j] === "{") depth += 1;
      else if (css[j] === "}") depth -= 1;
      j += 1;
    }
    for (const rule of parseRules(css.slice(re.lastIndex, j - 1))) out.push({ maxWidth: Number(match[1]), ...rule });
  }
  return out;
}

test("a narrow phone tab strip drops the tab's decoration, then its number, never its name or close", () => {
  const rules = containerRules("deckterm-tabs");
  const hiddenAt = (selector) =>
    rules.filter((rule) => rule.selectors.includes(selector) && rule.decls.display === "none").map((rule) => rule.maxWidth);
  expect(hiddenAt("body.chrome-mobile .tab > .tab-dot")).toEqual([129]);
  expect(hiddenAt("body.chrome-mobile .tab .tab-signal-badge:not([hidden])")).toEqual([129]);
  expect(hiddenAt("body.chrome-mobile .tab > .tab-index")).toEqual([109]);
  for (const rule of rules) {
    for (const selector of rule.selectors) {
      expect({ selector, hidesName: /tab-label|tab-copy|tab-close|tab-attention/.test(selector) && rule.decls.display === "none" }).toEqual({
        selector,
        hidesName: false,
      });
    }
  }
  // A phone in portrait gives the strip 20 px more: 4 px sides and gaps.
  const portrait = (media) => media.includes("max-width: 480px");
  expect({
    left: resolve("body.chrome-mobile .toolbar", "padding-left", portrait),
    right: resolve("body.chrome-mobile .toolbar", "padding-right", portrait),
    gap: resolve("body.chrome-mobile .toolbar-row-1", "gap", portrait),
  }).toEqual({ left: "var(--space-1)", right: "var(--space-1)", gap: "var(--space-1)" });
  // Wider screens keep 8 px.
  expect(resolve("body.chrome-mobile .toolbar-row-1", "gap")).toBe("8px");
});

// The session title (audit 2026-12-11, H3): a tab named after its agent's
// title (or a name the person gave) can be long. Its label ends in an
// ellipsis at every copy-fit stage, so the rule must come after the stage
// rules that set "clip"; on a phone it is capped so the tab stays as narrow
// as a folder-named one.
test("a tab named after a title ends in an ellipsis and stays narrow on a phone", () => {
  const lastIndex = (selector) =>
    rules.reduce((found, rule, i) => (rule.selectors.includes(selector) ? i : found), -1);
  for (const source of ["title", "name"]) {
    const desktop = `.tab[data-label-source="${source}"] .tab-label`;
    expect(resolve(desktop, "text-overflow")).toBe("ellipsis");
    expect(lastIndex(desktop)).toBeGreaterThan(lastIndex('.tab[data-copy-fit="wrapped"] .tab-label'));
    const phone = `body.chrome-mobile .tab[data-label-source="${source}"] .tab-label`;
    expect(resolve(phone, "max-width", () => false)).toMatch(/^\d+(\.\d+)?em$/);
    expect(lastIndex(phone)).toBeGreaterThan(lastIndex("body.chrome-mobile .tab-label"));
  }
});

// Phone details (audit of 11 December 2026, measured again on 16 December):
// on a touch screen every control a finger presses takes at least 44 x 44
// CSS px. Where the bar or the row has no room, the drawn control keeps its
// size and an invisible ::before grows its hit area (::after on the settings
// switch, whose ::before is its knob); where there is room the control grows.
// All of it sits in (pointer: coarse), so a desktop with a mouse is unchanged.
const onTouch = (media) => media.includes("(pointer: coarse)");
const HIT_AREA = "min(0px, calc((100% - 44px) / 2))";
// The top bar's bell and chip have a 1 px gap on one side, so their areas
// grow towards the room they have (see the stylesheet).
const TOP_BAR_INSETS = {
  ".notification-sound-toggle":
    "min(0px, calc((100% - 44px) / 2)) min(0px, calc(100% - 43px)) min(0px, calc((100% - 44px) / 2)) -1px",
  ".agents-summary-chip":
    "min(0px, calc((100% - 44px) / 2)) min(0px, calc(100% - 39px)) min(0px, calc((100% - 44px) / 2)) -5px",
};
const GROWN_BY_HIT_AREA = [
  [".toolbar-toggle", "::before"],
  [".notification-sound-toggle", "::before"],
  [".agents-summary-chip", "::before"],
  [".agents-next-btn", "::before"],
  [".toast-action", "::before"],
  [".toast-dismiss", "::before"],
  ["#file-explorer-close", "::before"],
  ["#tools-sheet-close", "::before"],
  ["#settings-sheet-close", "::before"],
  [".settings-toggle", "::after"],
];

test("on touch, a small control keeps its drawn size and gets a 44 px hit area", () => {
  for (const [selector, pseudo] of GROWN_BY_HIT_AREA) {
    const area = selector + pseudo;
    expect({
      area,
      content: resolve(area, "content", onTouch),
      position: resolve(area, "position", onTouch),
      inset: resolve(area, "inset", onTouch)?.replace(/\s+/g, " "),
      // The control is the area's containing block.
      control: resolve(selector, "position", onTouch),
    }).toEqual({
      area,
      content: '""',
      position: "absolute",
      inset: TOP_BAR_INSETS[selector] ?? HIT_AREA,
      control: "relative",
    });
    // A desktop gets no hit area.
    expect({ area, desktop: resolve(area, "inset") }).toEqual({ area, desktop: undefined });
  }
  // The chip clips its own children, and that would clip its hit area too.
  expect(resolve(".agents-summary-chip", "overflow")).toBe("hidden");
  expect(resolve(".agents-summary-chip", "overflow", onTouch)).toBe("visible");
});

test("on touch, controls with room around them grow to 44 px", () => {
  const sizes = {
    fileRowAndHeaderWidth: resolve(".file-item .file-actions button", "width", onTouch),
    fileRowAndHeaderHeight: resolve(".file-item .file-actions button", "height", onTouch),
    fileHeaderWidth: resolve(".file-explorer-action.btn-icon", "width", onTouch),
    fileHeaderHeight: resolve(".file-explorer-action.btn-icon", "height", onTouch),
    breadcrumb: resolve(".file-breadcrumb-button", "min-height", onTouch),
    toolsBrowseWidth: resolve(".tools-sheet-browse", "width", onTouch),
    toolsBrowseHeight: resolve(".tools-sheet-browse", "height", onTouch),
    toolsDirectory: resolve(".tools-sheet-directory", "min-height", onTouch),
    gitBranchHeight: resolve(".git-branch.clickable", "line-height", onTouch),
    gitBranchWidth: resolve(".git-branch.clickable", "min-width", onTouch),
    gitCommit: resolve(".git-commit-area #git-commit-btn", "min-height", onTouch),
    gitAmend: resolve(".git-amend", "min-height", onTouch),
    gitHistoryRow: resolve(".git-commit-item", "min-height", onTouch),
    settingsSearch: resolve(".settings-search-input", "min-height", onTouch),
    settingsSelect: resolve(".settings-select", "min-height", onTouch),
    settingsNumber: resolve(".settings-number", "min-height", onTouch),
    settingsText: resolve(".settings-text", "min-height", onTouch),
  };
  for (const [name, value] of Object.entries(sizes)) {
    expect({ name, value }).toEqual({ name, value: "44px" });
  }
});

// Claim (a) of the audit: the row actions (Download, Rename, Delete) showed
// only on hover, and a phone has none. A tap on the size at a row's right end
// made the actions appear under the finger, so the same tap pressed Delete.
// On touch they are always shown, like the Git rows' actions; the size makes
// room for them (as it does on a desktop's hover), and Edit, which opens the
// file the way a tap on the row already does, stays out of the row.
test("on touch, a file row shows its actions without hover", () => {
  expect(resolve(".file-item .file-actions", "display")).toBe("none");
  expect(resolve(".file-item .file-actions", "display", onTouch)).toBe("flex");
  expect(resolve(".file-item .file-size", "display", onTouch)).toBe("none");
  expect(resolve(".file-item .file-actions .edit", "display", onTouch)).toBe("none");
  expect(resolve(".file-item .file-actions .edit", "display")).toBeUndefined();
  // The 44 px buttons reach over the row's border: the row stays 44 px.
  expect(resolve(".file-item .file-actions button", "margin-block", onTouch)).toBe("-1px");
});

// Compose sheet photos: a thumbnail's remove button is 24 px; on a touch
// screen an invisible area around it makes it a 44 px target. That area
// grows sideways and down only, so it never covers the text box above the
// photos, and a mouse gets no larger area at all.
test("a photo's remove button: a 44 px tap area on touch only, never reaching up", () => {
  const button = ".compose-sheet-image-remove";
  const area = `${button}::before`;
  const coarse = (media) => media.includes("(pointer: coarse)");
  // No area for a mouse.
  expect(resolve(area, "content")).toBeUndefined();
  for (const [selector, media] of [
    [`body.chrome-mobile ${area}`, () => false],
    [area, coarse],
  ]) {
    const get = (prop) => resolve(selector, prop, media);
    expect({ selector, content: get("content"), inset: get("inset"), top: get("top") }).toEqual({
      selector,
      content: '""',
      inset: undefined,
      top: "0",
    });
    // The area is placed inside the button's 1 px border.
    const size = px(resolve(button, "width"));
    expect(size).toBe(24);
    const inner = size - 2 * px(resolve(button, "border").split(" ")[0]);
    expect(inner - px(get("left")) - px(get("right"))).toBe(44);
    expect(inner - px(get("bottom"))).toBe(44);
  }
});

test("a photo's remove-button area stays off its neighbour and off the text box", () => {
  const coarse = (media) => media.includes("(pointer: coarse)");
  // The button sticks out of its thumbnail by -right; its area by a further
  // -right of the area. On touch the space between two thumbnails must be
  // wider than both, so the area never lies over the next thumbnail (whose
  // own area starts inside that thumbnail, far from this one).
  const overhang = -px(resolve(".compose-sheet-image-remove", "right"));
  for (const [scope, media] of [
    ["body.chrome-mobile ", () => false],
    ["", coarse],
  ]) {
    const gap = px(resolve(`${scope}.compose-sheet-images`, "column-gap", media));
    const border = px(resolve(".compose-sheet-image-remove", "border").split(" ")[0]);
    const reach =
      overhang - border - px(resolve(`${scope}.compose-sheet-image-remove::before`, "right", media));
    expect({ scope, clear: gap - reach > 0 }).toEqual({ scope, clear: true });
  }
  // Above: the button's top (-8 px over the thumbnail) stays below the text
  // box, which ends the tray's top padding plus the panel's gap higher up.
  const buttonTop = px(resolve(".compose-sheet-image-remove", "top"));
  const trayPadTop = px(resolve(".compose-sheet-images", "padding").split(" ")[0]);
  const panelGap = px(resolve(".compose-sheet-panel", "gap"));
  expect(-buttonTop).toBeLessThan(trayPadTop + panelGap);
});

// The phone Sessions sheet (night's browser review): a long title stays on
// the first line beside the status dot and ends in an ellipsis; the chips go
// below it, so every row has the same shape.
test("a phone Sessions row keeps its name on one line beside the status", () => {
  const phone = "body.chrome-mobile .session-row-name";
  expect(resolve(phone, "min-width", () => false)).toBe("0");
  expect(resolve(phone, "flex", () => false)).toMatch(/^1 1 calc\(100% - \d+(\.\d+)?rem\)$/);
  expect(resolve(".session-row-name", "white-space")).toBe("nowrap");
  expect(resolve(".session-row-name", "text-overflow")).toBe("ellipsis");
});

test("the Monitor counts the margins that a jump to a part adds", () => {
  const view = readFileSync(fileURLToPath(new URL("./host-monitor-view.js", import.meta.url)), "utf8");
  const counted = Number(/const REVEAL_MARGIN_PX = (\d+);/.exec(view)[1]);
  // Above, below what stays on top, and below, at every width.
  expect(resolve(".host-monitor-panel", "scroll-margin", () => true)).toBe(
    "calc(var(--host-monitor-top, 96px) + var(--space-3)) 0 var(--space-3)",
  );
  expect(px(resolve(":root", "--space-3"))).toBe(counted);
});

test("the room for what stays on top belongs to what is scrolled to, never to the Monitor's whole view", () => {
  // With a padding of the view, a focus in the header itself would scroll the content.
  for (const property of ["scroll-padding", "scroll-padding-top", "scroll-padding-block", "scroll-padding-block-start"]) {
    expect(resolve(".host-monitor-view", property, () => true)).toBeUndefined();
  }
  // The controls of the content are not left under it, the sentences of what needs a look among them:
  // they are a part of the content now, on a tab of their own.
  for (const control of ["button", "[tabindex]"]) {
    expect(resolve(`.host-monitor-content ${control}`, "scroll-margin-top", () => true)).toBe("var(--host-monitor-top, 96px)");
  }
  const margins = rules.filter(({ decls }) => Object.keys(decls).some((name) => name.startsWith("scroll-margin")));
  expect(margins.flatMap(({ selectors }) => selectors).filter((selector) => /monitor-(bar|look$|range|other-ranges|all-ranges|resume|more$|menu|confirm)/.test(selector))).toEqual([]);
});

// The room above a part of the Monitor's content when it is scrolled to, from every
// rule that fits it: the heaviest selector wins, and of two as heavy the later one.
// parts: its classes and attributes, written as in a selector.
function roomAbove(parts) {
  const around = [".host-monitor-view", ".host-monitor-content"];
  const simple = /\.[\w-]+|\[[^\]]+\]|^[a-z]+/g;
  const fits = (compound, own) => {
    const without = [...compound.matchAll(/:not\(([^)]*)\)/g)].map(([, inner]) => inner);
    const wanted = compound.replace(/:not\([^)]*\)/g, "").match(simple) ?? [];
    return wanted.every((part) => own.includes(part)) && !without.some((inner) => fits(inner, own));
  };
  let best = { weight: -1, room: undefined };
  for (const { media, selectors, decls } of rules) {
    const room = decls["scroll-margin-top"] ?? decls["scroll-margin"]?.split(" 0 ")[0];
    if (media !== null || room === undefined) continue;
    for (const selector of selectors) {
      const compounds = selector.split(" ");
      const own = compounds.pop();
      if (!fits(own, parts) || !compounds.every((compound) => fits(compound, around))) continue;
      // What is in :not() counts as well; an element's name only breaks a tie of the rest.
      const weight = (selector.match(/\.[\w-]+|\[[^\]]+\]/g) ?? []).length + (/^[a-z]/.test(own) ? 0.1 : 0);
      if (weight >= best.weight) best = { weight, room };
    }
  }
  return best.room;
}

test("the cards and the holders: a jump to them ends as at a panel, with the same outline", () => {
  const room = roomAbove([".host-monitor-panel"]);
  expect(room).toBe("calc(var(--host-monitor-top, 96px) + var(--space-3))");
  // What takes the focus and is no part to jump to has the bare height.
  expect(roomAbove([".host-monitor-holder", "[tabindex]"])).toBe("var(--host-monitor-top, 96px)");
  expect(roomAbove([".host-monitor-look-list", "[tabindex]"])).toBe("var(--host-monitor-top, 96px)");
  for (const part of [".host-monitor-overview-now", ".host-monitor-holders", ".host-monitor-production"]) {
    expect({ part, room: roomAbove([part, "[tabindex]"]) }).toEqual({ part, room });
    expect(resolve(`${part}.is-called`, "outline")).toBe(resolve(".host-monitor-panel.is-called", "outline"));
  }
});

test("the server's health: a jump ends as at every panel, and a sentence that leads to it is not left under what stays on top", () => {
  expect(roomAbove([".host-monitor-panel", '[data-series="host.health"]', "[tabindex]"])).toBe(roomAbove([".host-monitor-panel"]));
  expect(roomAbove(["button", ".host-monitor-look-open"])).toBe("var(--host-monitor-top, 96px)");
  const narrow = containerRules("host-monitor").filter(({ maxWidth }) => maxWidth === 719);
  const at = (selector, prop) => narrow.filter((rule) => rule.selectors.includes(selector) && prop in rule.decls).at(-1)?.decls[prop];
  expect(at(".host-monitor-look-open", "min-height")).toBe("44px");
  expect(at(".host-monitor-health-charts", "grid-template-columns")).toBe("minmax(0, 1fr)");
});

test("the runs compared: a configuration is a card on a narrow Monitor, with controls a finger can press", () => {
  const narrow = containerRules("host-monitor").filter(({ maxWidth }) => maxWidth === 719);
  const at = (selector, prop) => narrow.filter((rule) => rule.selectors.includes(selector) && prop in rule.decls).at(-1)?.decls[prop];
  for (const row of [".host-monitor-compare-row", ".host-monitor-compared-run"]) {
    expect({ row, columns: at(row, "grid-template-columns") }).toEqual({ row, columns: "repeat(2, minmax(0, 1fr))" });
  }
  for (const control of ["compare-toggle", "compare-choice", "compared-reference"]) {
    expect({ control, height: at(`.host-monitor-${control}`, "height") }).toEqual({ control, height: "44px" });
  }
  // The name of a record's figure can be wider than the screen: it breaks.
  expect(at(".host-monitor-compare-choice", "white-space")).toBe("normal");
  for (const control of ["compare-name", "compared-open"]) {
    expect({ control, height: at(`.host-monitor-${control}`, "min-height") }).toEqual({ control, height: "44px" });
  }
  // The head with the ends of the scale is not seen there: every strip shows them.
  expect(at(".host-monitor-compare-head", "position")).toBe("absolute");
  expect(resolve(".host-monitor-compare-strip .host-monitor-compare-ends", "display")).toBe("none");
  expect(at(".host-monitor-compare-strip .host-monitor-compare-ends:not([hidden])", "display")).toBe("flex");
});

test("the strip of a configuration has no card's colour", () => {
  const parts = rules.filter(({ selectors }) => selectors.some((selector) => /host-monitor-compare-(track|bar|dot|mark)/.test(selector)));
  expect(parts.length).toBeGreaterThan(3);
  expect(parts.filter(({ decls }) => Object.values(decls).some((value) => /--chart-/.test(value)))).toEqual([]);
});
