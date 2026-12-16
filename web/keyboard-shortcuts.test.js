import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  KEYBOARD_SHORTCUTS,
  SHORTCUT_SECTIONS,
  buildHelpSections,
  listedCombos,
  shortcutForAction,
  withShortcutHints,
  isHelpShortcut,
  formatCombo,
  compactCombos,
  isTextEntryElement,
  isKeyInTextField,
} from "./keyboard-shortcuts";

test("no key combination is listed twice", () => {
  const combos = listedCombos();
  expect(new Set(combos).size).toBe(combos.length);
});

test("every shortcut has an id, a section, a label and keys or a gesture", () => {
  const ids = new Set();
  for (const shortcut of KEYBOARD_SHORTCUTS) {
    expect(typeof shortcut.id).toBe("string");
    expect(ids.has(shortcut.id)).toBe(false);
    ids.add(shortcut.id);
    expect(SHORTCUT_SECTIONS).toContain(shortcut.section);
    expect(shortcut.label.length).toBeGreaterThan(0);
    const hasKeys = Array.isArray(shortcut.keys) && shortcut.keys.length > 0;
    expect(hasKeys || Boolean(shortcut.gesture)).toBe(true);
  }
});

test("the quick-open shortcut is listed and the search keys are unambiguous", () => {
  const combos = listedCombos();
  expect(combos).toContain("Ctrl+P");
  expect(combos).toContain("Ctrl+Shift+P");
  // Scrollback search is documented as Ctrl+Shift+F only (plain Ctrl+F goes to
  // the shell while a terminal has focus).
  expect(combos).toContain("Ctrl+Shift+F");
  expect(combos).not.toContain("Ctrl+F");
});

test("F1 is not presented as a terminal-wide help key", () => {
  const help = KEYBOARD_SHORTCUTS.find((s) => s.id === "help");
  expect(help.keys.map(formatCombo)).toEqual(["Ctrl+Shift+?"]);
  expect(help.note).toMatch(/F1/);
  expect(help.note).toMatch(/outside the terminal/);
  expect(listedCombos()).not.toContain("F1");
});

test("keys that xterm turns into shell input are marked outside-terminal", () => {
  const byCombo = new Map(
    KEYBOARD_SHORTCUTS.flatMap((s) =>
      (s.keys || []).map((combo) => [formatCombo(combo), s]),
    ),
  );
  for (const combo of ["Ctrl+P", "Ctrl+G", "Ctrl+Z", "F11", "Alt+Shift+←"]) {
    expect(byCombo.get(combo)?.scope).toBe("outside-terminal");
  }
  for (const combo of ["Ctrl+N", "Ctrl+W", "Ctrl+Tab", "Ctrl+1–9"]) {
    expect(byCombo.get(combo)?.scope).toBe("app-window");
  }
  for (const combo of ["Ctrl+Shift+P", "Ctrl+Shift+F", "Ctrl+Shift+D"]) {
    expect(byCombo.get(combo)?.scope).toBeUndefined();
  }
});

test("buildHelpSections keeps the section order and drops empty sections", () => {
  const sections = buildHelpSections();
  expect(sections.map((s) => s.title)).toEqual(SHORTCUT_SECTIONS);
  const general = sections[0];
  expect(general.rows[0]).toMatchObject({
    id: "command-palette",
    combos: [["Ctrl", "Shift", "P"]],
    scopeLabel: "",
  });
  const quickOpen = general.rows.find((r) => r.id === "quick-open");
  expect(quickOpen.scopeLabel).toBe("outside terminal");
  expect(
    buildHelpSections([
      { id: "x", section: "Mouse", gesture: "Drag", label: "Y" },
    ]).map((s) => s.title),
  ).toEqual(["Mouse"]);
  expect(buildHelpSections(null)).toEqual([]);
});

test("shortcutForAction maps palette action ids to their first combo", () => {
  expect(shortcutForAction("search-terminal")).toBe("Ctrl+Shift+F");
  expect(shortcutForAction("split-workspace")).toBe("Ctrl+Shift+D");
  expect(shortcutForAction("open-help")).toBe("Ctrl+Shift+?");
  expect(shortcutForAction("no-such-action")).toBe("");
});

test("withShortcutHints takes palette hints from the registry, keeping others", () => {
  const actions = [
    { id: "search-terminal", title: "Search", keybinding: "Ctrl+F" },
    { id: "detach-terminal-pane", title: "Move Pane to New Tab" },
    { id: "font-increase", title: "Bigger", keybinding: "Ctrl+=" },
    { id: "open-git", title: "Open Git" },
  ];
  const hinted = withShortcutHints(actions);
  expect(hinted.map((action) => action.keybinding)).toEqual([
    "Ctrl+Shift+F",
    "Ctrl+Shift+G",
    "Ctrl+=",
    undefined,
  ]);
  // Inputs are not mutated; other fields pass through.
  expect(actions[0].keybinding).toBe("Ctrl+F");
  expect(hinted[1].title).toBe("Move Pane to New Tab");
  expect(withShortcutHints(null)).toEqual([]);
});

test("isHelpShortcut: Ctrl+Shift+? anywhere, F1 and ? only outside the terminal", () => {
  const ev = (o) => ({
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    key: "",
    code: "",
    ...o,
  });
  const ctrlShiftSlash = ev({
    ctrlKey: true,
    shiftKey: true,
    key: "?",
    code: "Slash",
  });
  expect(isHelpShortcut(ctrlShiftSlash, { inTerminal: true })).toBe(true);
  // Layouts where Shift+/ is not "?" still match on the physical key.
  expect(
    isHelpShortcut(
      ev({ ctrlKey: true, shiftKey: true, key: "_", code: "Slash" }),
      {
        inTerminal: true,
      },
    ),
  ).toBe(true);

  expect(isHelpShortcut(ev({ key: "F1" }), { inTerminal: true })).toBe(false);
  expect(isHelpShortcut(ev({ key: "F1" }), { inTerminal: false })).toBe(true);
  expect(isHelpShortcut(ev({ key: "F1" }), { editable: true })).toBe(true);

  expect(isHelpShortcut(ev({ key: "?", shiftKey: true }), {})).toBe(true);
  expect(
    isHelpShortcut(ev({ key: "?", shiftKey: true }), { editable: true }),
  ).toBe(false);
  expect(
    isHelpShortcut(ev({ key: "?", shiftKey: true }), { inTerminal: true }),
  ).toBe(false);

  expect(isHelpShortcut(ev({ key: "p", ctrlKey: true }), {})).toBe(false);
  expect(isHelpShortcut(null)).toBe(false);
});

test("compactCombos folds alternatives that share their modifiers", () => {
  expect(
    compactCombos([
      ["Alt", "Shift", "↑"],
      ["Alt", "Shift", "↓"],
    ]),
  ).toEqual({ prefix: ["Alt", "Shift"], finals: ["↑", "↓"] });
  expect(
    compactCombos([
      ["Ctrl", "+"],
      ["Ctrl", "-"],
    ]),
  ).toEqual({
    prefix: ["Ctrl"],
    finals: ["+", "-"],
  });
  expect(compactCombos([["Ctrl", "+"]])).toBeNull();
  expect(
    compactCombos([
      ["Ctrl", "A"],
      ["Alt", "B"],
    ]),
  ).toBeNull();
  expect(compactCombos([["F1"], ["F2"]])).toBeNull();
  expect(compactCombos(null)).toBeNull();
});

test("the Agents panel and Next agent shortcuts work everywhere and name their actions", () => {
  const byId = new Map(KEYBOARD_SHORTCUTS.map((s) => [s.id, s]));
  const panel = byId.get("agents-panel");
  const next = byId.get("next-agent");
  expect(panel.keys.map(formatCombo)).toEqual(["Ctrl+Shift+L"]);
  expect(next.keys.map(formatCombo)).toEqual(["Ctrl+Shift+X"]);
  // Ctrl+Shift+letter never reaches the shell, so no scope note.
  expect(panel.scope).toBeUndefined();
  expect(next.scope).toBeUndefined();
  expect(shortcutForAction("agents")).toBe("Ctrl+Shift+L");
  expect(shortcutForAction("next-agent")).toBe("Ctrl+Shift+X");
  expect(panel.label).toMatch(/Agents panel/);
  expect(next.label).toMatch(/Next agent/);
});


// ── Keys typed into text fields ─────────────────────────────────────────────
// Page-wide shortcuts must leave a text field's own keys alone (letters, Ctrl+Z
// undo, CodeMirror's Ctrl+G and Alt+Shift+arrows) while the terminal, whose
// keys arrive through xterm's hidden textarea, keeps every shortcut it has.

const el = ({ tag = "DIV", type, editable = false, inTerminal = false } = {}) => ({
  tagName: tag,
  type,
  isContentEditable: editable,
  closest: (selector) => (inTerminal && selector === ".xterm" ? {} : null),
});

test("isTextEntryElement: text inputs, textareas, selects and editable regions", () => {
  expect(isTextEntryElement(el({ tag: "INPUT" }))).toBe(true);
  expect(isTextEntryElement(el({ tag: "INPUT", type: "search" }))).toBe(true);
  expect(isTextEntryElement(el({ tag: "INPUT", type: "Number" }))).toBe(true);
  expect(isTextEntryElement(el({ tag: "TEXTAREA" }))).toBe(true);
  expect(isTextEntryElement(el({ tag: "SELECT" }))).toBe(true);
  // CodeMirror's editor is a contenteditable div.
  expect(isTextEntryElement(el({ editable: true }))).toBe(true);
  // xterm's helper textarea is a text entry element; isKeyInTextField is the
  // place that leaves the terminal out.
  expect(isTextEntryElement(el({ tag: "TEXTAREA", inTerminal: true }))).toBe(true);
  for (const type of ["checkbox", "radio", "button", "submit", "range", "file"]) {
    expect(isTextEntryElement(el({ tag: "INPUT", type }))).toBe(false);
  }
  expect(isTextEntryElement(el({ tag: "BUTTON" }))).toBe(false);
  expect(isTextEntryElement(el())).toBe(false);
  expect(isTextEntryElement(null)).toBe(false);
  expect(isTextEntryElement({})).toBe(false);
});

test("isKeyInTextField: a field yes, the terminal and the page no", () => {
  const ev = (target) => ({ target, key: "z", ctrlKey: true });
  expect(isKeyInTextField(ev(el({ tag: "INPUT" })))).toBe(true);
  expect(isKeyInTextField(ev(el({ tag: "TEXTAREA" })))).toBe(true);
  expect(isKeyInTextField(ev(el({ editable: true })))).toBe(true);
  expect(isKeyInTextField(ev(el({ tag: "TEXTAREA", inTerminal: true })))).toBe(
    false,
  );
  expect(isKeyInTextField(ev(el({ tag: "BODY" })))).toBe(false);
  expect(isKeyInTextField(ev(el({ tag: "INPUT", type: "checkbox" })))).toBe(
    false,
  );
  expect(isKeyInTextField(ev(null))).toBe(false);
  expect(isKeyInTextField(null)).toBe(false);
});

// The page's own handlers live in app.js (no module to import); read the
// source the way input-senders.test.js does and check each one asks.
const appSource = readFileSync(join(import.meta.dir, "app.js"), "utf8");

function appClassBody(name) {
  const start = appSource.indexOf(`class ${name} {`);
  if (start < 0) throw new Error(`class ${name} not found in app.js`);
  const next = appSource.indexOf("\nclass ", start + 1);
  return appSource.slice(start, next < 0 ? appSource.length : next);
}

function keydownBlock(body, endMarker) {
  const start = body.indexOf('document.addEventListener("keydown"');
  expect(start).toBeGreaterThan(-1);
  const end = body.indexOf(endMarker, start);
  expect(end).toBeGreaterThan(start);
  return body.slice(start, end);
}

test("the layout undo (Ctrl+Z) leaves a text field's own undo alone", () => {
  const block = keydownBlock(appClassBody("TileManager"), "this.undo()");
  expect(block).toContain("isKeyInTextField(e)");
});

test("git panel letter keys stay out of the editor and every text field", () => {
  const body = appClassBody("GitManager");
  const start = body.indexOf("setupKeyboardShortcuts()");
  const block = keydownBlock(body.slice(start), 'case "j":');
  expect(block).toContain("isTextEntryElement(e.target)");
  // A focused checkbox (Amend) keeps Space for itself.
  expect(block).toContain('e.target.tagName === "INPUT"');
  // The old test only knew INPUT and TEXTAREA, so CodeMirror (a
  // contenteditable div) lost j, k, Space, c, b and r to the panel.
  expect(block).not.toContain('tagName === "TEXTAREA"');
});

test("Ctrl+G and Alt+Shift+arrows leave a text field to the field", () => {
  const body = appClassBody("TerminalManager");
  const start = body.indexOf("setupKeyboardShortcuts()");
  const block = keydownBlock(body.slice(start), "setupMobileSwipe()");
  expect(block).toContain("const inTextField = isKeyInTextField(e);");
  expect(block).toMatch(/e\.key === "g" &&[^{]*!inTextField/);
  for (const arrow of ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"]) {
    expect(block).toMatch(
      new RegExp(`!inTextField &&\\s*e\\.altKey &&\\s*e\\.shiftKey &&\\s*e\\.key === "${arrow}"`),
    );
  }
});

test("app.js has one text-field test, from keyboard-shortcuts.js", () => {
  expect(appSource).not.toContain("function isEditableTarget(");
  expect(appSource).toContain("KeyboardShortcuts?.isTextEntryElement");
  expect(appSource).toContain("KeyboardShortcuts?.isKeyInTextField");
  const focused = appSource.slice(
    appSource.indexOf("  isEditableElementFocused() {"),
    appSource.indexOf("  isTerminalInputFocused() {"),
  );
  expect(focused).toContain("isTextEntryElement(");
  expect(focused).not.toContain('"checkbox"');
});
