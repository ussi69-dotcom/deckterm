import { describe, expect, test } from "bun:test";

const {
  SELECT_TEXT_TEXTS,
  planSelectTextView,
  selectionTextInside,
  copyNotice,
} = require("./select-text-sheet.js");

const snap = (over = {}) => ({
  text: "hello",
  alternate: false,
  earlierRowsIncluded: 0,
  truncated: false,
  empty: false,
  ...over,
});

describe("planSelectTextView", () => {
  test("a snapshot with text: Copy all on, Copy selection waits for a selection", () => {
    const plan = planSelectTextView({ snapshot: snap() });
    expect(plan.copyAllDisabled).toBe(false);
    expect(plan.copySelectionDisabled).toBe(true);
    expect(plan.showSwitch).toBe(true);
    expect(plan.switchNote).toBe("");
    expect(plan.notices).toEqual([]);
    expect(planSelectTextView({ snapshot: snap(), hasSelection: true }).copySelectionDisabled).toBe(false);
  });

  test("an empty snapshot says so and disables both buttons", () => {
    const plan = planSelectTextView({ snapshot: snap({ text: "", empty: true }), hasSelection: true });
    expect(plan.emptyText).toBe("No text to select.");
    expect(plan.copyAllDisabled).toBe(true);
    expect(plan.copySelectionDisabled).toBe(true);
    expect(planSelectTextView({ snapshot: null }).copyAllDisabled).toBe(true);
  });

  test("the alternate screen replaces the switch with a line", () => {
    const plan = planSelectTextView({ snapshot: snap({ alternate: true }), includeEarlier: true });
    expect(plan.showSwitch).toBe(false);
    expect(plan.switchNote).toBe("Earlier output isn't available in full-screen apps.");
    expect(plan.notices).toEqual([]);
  });

  test("under tmux there is no switch, only a line on scrolling back first", () => {
    const plan = planSelectTextView({ snapshot: snap(), earlierAvailable: false, includeEarlier: true });
    expect(plan.showSwitch).toBe(false);
    expect(plan.switchNote).toBe(
      "To copy older output, scroll the terminal back first, then open Select text again.",
    );
    expect(plan.notices).toEqual([]);
    // A full-screen app under tmux: the full-screen line wins.
    const alt = planSelectTextView({ snapshot: snap({ alternate: true }), earlierAvailable: false });
    expect(alt.switchNote).toBe("Earlier output isn't available in full-screen apps.");
  });

  test("earlier output that added nothing tells the person how to get it", () => {
    const plan = planSelectTextView({ snapshot: snap(), includeEarlier: true });
    expect(plan.notices).toEqual([SELECT_TEXT_TEXTS.noEarlier]);
    expect(SELECT_TEXT_TEXTS.noEarlier).toBe("No earlier output is kept in this view.");
    const added = planSelectTextView({ snapshot: snap({ earlierRowsIncluded: 12 }), includeEarlier: true });
    expect(added.notices).toEqual([]);
  });

  test("a snapshot over the size cap says text was left out", () => {
    const plan = planSelectTextView({ snapshot: snap({ truncated: true }) });
    expect(plan.notices).toEqual(["Some earlier text was left out."]);
  });
});

// Stand-ins for DOM nodes and a Selection: contains() follows a parent chain.
function node(parent = null) {
  return { parent, contains(other) {
    for (let n = other; n; n = n.parent) if (n === this) return true;
    return false;
  } };
}
function selection(ranges, text, collapsed = false) {
  return {
    isCollapsed: collapsed,
    rangeCount: ranges.length,
    getRangeAt: (i) => ranges[i],
    toString: () => text,
  };
}

describe("selectionTextInside", () => {
  const page = node();
  const block = node(page);
  const line = node(block);
  const header = node(page);

  test("a selection inside the snapshot counts", () => {
    const sel = selection([{ startContainer: line, endContainer: line }], "ell");
    expect(selectionTextInside(sel, block)).toBe("ell");
  });

  test("a selection that reaches outside the snapshot does not", () => {
    const sel = selection([{ startContainer: header, endContainer: line }], "Select text hello");
    expect(selectionTextInside(sel, block)).toBe("");
  });

  test("no selection, a collapsed one or no block is nothing", () => {
    expect(selectionTextInside(null, block)).toBe("");
    expect(selectionTextInside(selection([], ""), block)).toBe("");
    expect(selectionTextInside(selection([{ startContainer: line, endContainer: line }], "", true), block)).toBe("");
    expect(selectionTextInside(selection([{ startContainer: line, endContainer: line }], "x"), null)).toBe("");
  });
});

describe("copyNotice", () => {
  test("says Copied, or how to copy instead", () => {
    expect(copyNotice(true)).toMatchObject({ kind: "success", title: "Copied" });
    expect(copyNotice(false)).toMatchObject({
      kind: "error",
      title: "Couldn't copy. Use your device's Copy menu.",
    });
  });
});


// --- The controller, with a small stand-in document (no browser in Bun) ----

function fakeDocument() {
  const doc = { activeElement: null, listeners: {}, selection: null };
  doc.addEventListener = (type, fn) => (doc.listeners[type] ||= new Set()).add(fn);
  doc.removeEventListener = (type, fn) => doc.listeners[type]?.delete(fn);
  doc.getSelection = () => doc.selection;
  doc.getElementById = () => null;
  const make = (tag) => {
    const classes = new Set();
    const el = {
      tagName: String(tag).toUpperCase(),
      children: [],
      parentNode: null,
      attributes: {},
      listeners: {},
      dataset: {},
      hidden: false,
      disabled: false,
      checked: false,
      textContent: "",
      scrollTop: 0,
      scrollHeight: 500,
      get parentElement() {
        return this.parentNode;
      },
      classList: {
        add: (...n) => n.forEach((c) => classes.add(c)),
        remove: (...n) => n.forEach((c) => classes.delete(c)),
        contains: (c) => classes.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c);
          else classes.delete(c);
          return on;
        },
      },
      setAttribute(name, value) {
        this.attributes[name] = String(value);
      },
      getAttribute(name) {
        return name in this.attributes ? this.attributes[name] : null;
      },
      hasAttribute(name) {
        return name in this.attributes;
      },
      removeAttribute(name) {
        delete this.attributes[name];
      },
      addEventListener(type, fn) {
        (this.listeners[type] ||= []).push(fn);
      },
      dispatch(type, extra = {}) {
        const event = { type, target: this, stopPropagation() {}, preventDefault() {}, ...extra };
        for (let node = this; node; node = node.parentNode) {
          for (const fn of node.listeners[type] || []) fn(event);
        }
      },
      click() {
        if (!this.disabled) this.dispatch("click");
      },
      append(...nodes) {
        nodes.forEach((n) => this.appendChild(n));
      },
      appendChild(node) {
        node.parentNode = this;
        this.children.push(node);
        return node;
      },
      contains(node) {
        for (let n = node; n; n = n.parentNode) if (n === this) return true;
        return false;
      },
      focus() {
        doc.activeElement = this;
      },
      blur() {
        if (doc.activeElement === this) doc.activeElement = null;
      },
      get isConnected() {
        return doc.body.contains(this);
      },
    };
    Object.defineProperty(el, "className", {
      get: () => [...classes].join(" "),
      set: (v) => {
        classes.clear();
        String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
      },
    });
    return el;
  };
  doc.createElement = make;
  doc.body = make("body");
  doc.find = (cls, root = doc.body) => {
    if (root.classList.contains(cls)) return root;
    for (const child of root.children) {
      const hit = doc.find(cls, child);
      if (hit) return hit;
    }
    return null;
  };
  return doc;
}

function makeSheet({ withToasts = false, snapshot = { text: "line one\nline two", alternate: false, earlierRowsIncluded: 0, truncated: false, empty: false }, write = async () => {} } = {}) {
  const doc = fakeDocument();
  const terminal = doc.createElement("div");
  doc.body.appendChild(terminal);
  const opener = doc.createElement("button");
  doc.body.appendChild(opener);
  const toasts = doc.createElement("section");
  toasts.className = "toast-region";
  if (withToasts) doc.body.appendChild(toasts);
  opener.focus();
  const asked = [];
  const written = [];
  const notices = [];
  const closes = [];
  const sheet = new SelectTextSheet({
    document: doc,
    mount: doc.body,
    takeSnapshot: (includeEarlier) => {
      asked.push(includeEarlier);
      return typeof snapshot === "function" ? snapshot(includeEarlier) : snapshot;
    },
    writeClipboard: async (text) => {
      written.push(text);
      return write(text);
    },
    notify: (n) => notices.push(n),
    onClose: (info) => closes.push(info),
    requestFrame: (fn) => fn(),
  });
  return { doc, sheet, terminal, opener, toasts, asked, written, notices, closes };
}

const { SelectTextSheet } = require("./select-text-sheet.js");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("SelectTextSheet", () => {
  test("opens with the snapshot, focus on Close, the page behind inert", () => {
    const { doc, sheet, terminal, asked } = makeSheet();
    sheet.open({ targetLabel: "~/project" });
    expect(sheet.isOpen).toBe(true);
    expect(asked).toEqual([false]);
    expect(sheet.els.body.textContent).toBe("line one\nline two");
    expect(sheet.els.target.textContent).toBe("~/project");
    expect(doc.activeElement).toBe(sheet.els.close);
    expect(terminal.hasAttribute("inert")).toBe(true);
    expect(sheet.root.hasAttribute("inert")).toBe(false);
    expect(sheet.els.copyAll.disabled).toBe(false);
    expect(sheet.els.copySelection.disabled).toBe(true);
    // Opened scrolled to the newest line.
    expect(sheet.els.text.scrollTop).toBe(500);
  });

  test("the toast region stays live while the sheet is open", () => {
    const { sheet, terminal, toasts } = makeSheet({ withToasts: true });
    sheet.open();
    expect(terminal.hasAttribute("inert")).toBe(true);
    expect(toasts.hasAttribute("inert")).toBe(false);
    sheet.close();
    expect(terminal.hasAttribute("inert")).toBe(false);
  });

  test("under tmux the switch is hidden and the snapshot never asks for earlier rows", () => {
    const { sheet, asked } = makeSheet();
    sheet.open({ earlierAvailable: false });
    expect(sheet.els.switchRow.hidden).toBe(true);
    expect(sheet.els.switchNote.hidden).toBe(false);
    expect(sheet.els.switchNote.textContent).toBe(
      "To copy older output, scroll the terminal back first, then open Select text again.",
    );
    sheet.els.earlier.checked = true;
    sheet.els.earlier.dispatch("change");
    expect(asked).toEqual([false, false]);
  });

  test("Copy all copies the snapshot and says Copied; the sheet stays open", async () => {
    const { sheet, written, notices } = makeSheet();
    sheet.open();
    sheet.els.copyAll.click();
    await tick();
    expect(written).toEqual(["line one\nline two"]);
    expect(notices.at(-1)).toMatchObject({ title: "Copied" });
    expect(sheet.isOpen).toBe(true);
  });

  test("a refused clipboard write says how to copy instead", async () => {
    const { sheet, notices } = makeSheet({
      write: async () => {
        throw new Error("denied");
      },
    });
    sheet.open();
    sheet.els.copyAll.click();
    await tick();
    expect(notices.at(-1)).toMatchObject({ title: "Couldn't copy. Use your device's Copy menu." });
  });

  test("the switch takes a fresh snapshot with earlier output", () => {
    const { sheet, asked } = makeSheet({
      snapshot: (earlier) => ({
        text: earlier ? "old\nnew" : "new",
        alternate: false,
        earlierRowsIncluded: earlier ? 1 : 0,
        truncated: false,
        empty: false,
      }),
    });
    sheet.open();
    expect(sheet.els.switchRow.hidden).toBe(false);
    expect(sheet.els.earlier.classList.contains("settings-toggle")).toBe(true);
    sheet.els.earlier.checked = true;
    sheet.els.earlier.dispatch("change");
    expect(asked).toEqual([false, true]);
    expect(sheet.els.body.textContent).toBe("old\nnew");
    expect(sheet.els.notice.hidden).toBe(true);
  });

  test("an empty snapshot says so and disables both buttons", () => {
    const { sheet } = makeSheet({
      snapshot: { text: "", alternate: false, earlierRowsIncluded: 0, truncated: false, empty: true },
    });
    sheet.open();
    expect(sheet.els.notice.textContent).toBe("No text to select.");
    expect(sheet.els.copyAll.disabled).toBe(true);
    expect(sheet.els.copySelection.disabled).toBe(true);
  });

  test("Escape closes, gives the page back and names where focus was", () => {
    const { sheet, terminal, opener, closes } = makeSheet();
    sheet.open();
    sheet.root.dispatch("keydown", { key: "Escape" });
    expect(sheet.isOpen).toBe(false);
    expect(terminal.hasAttribute("inert")).toBe(false);
    expect(closes).toEqual([{ restoreFocus: true, previousFocus: opener }]);
  });
});
