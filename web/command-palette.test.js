import { afterEach, test, expect } from "bun:test";
import { ActionRegistry } from "./action-registry";
import {
  CommandPaletteController,
  formatResultDetail,
  getHighlightQuery,
} from "./command-palette";

function createClassList() {
  const classes = new Set();
  return {
    add(...tokens) {
      tokens.forEach((token) => classes.add(token));
    },
    remove(...tokens) {
      tokens.forEach((token) => classes.delete(token));
    },
    contains(token) {
      return classes.has(token);
    },
    setFromString(value) {
      classes.clear();
      String(value || "")
        .split(/\s+/)
        .filter(Boolean)
        .forEach((token) => classes.add(token));
    },
    toString() {
      return [...classes].join(" ");
    },
  };
}

function createFakeElement(tagName, ownerDocument) {
  const classList = createClassList();
  const listeners = new Map();
  const element = {
    tagName: String(tagName || "div").toUpperCase(),
    ownerDocument,
    children: [],
    dataset: {},
    style: {},
    value: "",
    textContent: "",
    type: "",
    parentNode: null,
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    getAttribute(name) {
      return this.attributes[name] ?? null;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    scrollIntoView() {
      this.wasScrolledIntoView = true;
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    dispatchEvent(event) {
      const handlers = listeners.get(event.type) || [];
      handlers.forEach((handler) => handler(event));
      return true;
    },
    focus() {
      ownerDocument.activeElement = this;
    },
    querySelectorAll(selector) {
      const results = [];
      const matcher = selector.startsWith(".")
        ? (node) =>
            selector
              .slice(1)
              .split(".")
              .every((name) => node.classList.contains(name))
        : () => false;

      const walk = (node) => {
        if (matcher(node)) results.push(node);
        node.children.forEach(walk);
      };

      this.children.forEach(walk);
      return results;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    classList,
  };

  Object.defineProperty(element, "className", {
    get() {
      return classList.toString();
    },
    set(value) {
      classList.setFromString(value);
    },
  });

  Object.defineProperty(element, "innerHTML", {
    get() {
      return "";
    },
    set(value) {
      if (value === "") {
        this.children = [];
        this.textContent = "";
      }
    },
  });

  return element;
}

function createFakeDocument() {
  const document = {
    activeElement: null,
    createElement(tagName) {
      return createFakeElement(tagName, document);
    },
  };
  document.body = createFakeElement("body", document);
  return document;
}

function createPaletteDom() {
  const document = createFakeDocument();
  globalThis.document = document;

  const root = document.createElement("div");
  root.className = "command-palette hidden";
  document.body.appendChild(root);

  const panel = document.createElement("div");
  panel.className = "command-palette-panel";
  root.appendChild(panel);

  const header = document.createElement("div");
  header.className = "command-palette-header";
  panel.appendChild(header);

  const input = document.createElement("input");
  input.id = "command-palette-input";
  header.appendChild(input);

  const results = document.createElement("div");
  results.id = "command-palette-results";
  results.className = "command-palette-results";
  panel.appendChild(results);

  const footer = document.createElement("div");
  footer.className = "command-palette-footer";
  panel.appendChild(footer);

  return { document, root, input, results };
}

function createRegistry(runLog = []) {
  const registry = new ActionRegistry();

  registry.register({
    id: "open-git",
    title: "Open Git",
    group: "Actions",
    run: () => runLog.push("open-git"),
  });

  registry.register({
    id: "open-file-manager",
    title: "Open File Manager",
    group: "Actions",
    run: () => runLog.push("open-file-manager"),
  });

  return registry;
}

afterEach(() => {
  delete globalThis.document;
});

test("open and close update hidden state and focus the input", () => {
  const dom = createPaletteDom();
  const controller = new CommandPaletteController({
    ...dom,
    registry: createRegistry(),
  });

  controller.open();

  expect(dom.root.classList.contains("hidden")).toBeFalse();
  expect(document.activeElement).toBe(dom.input);

  controller.close();

  expect(dom.root.classList.contains("hidden")).toBeTrue();
});

test("ArrowDown changes the selected item and Enter runs it", () => {
  const runLog = [];
  const dom = createPaletteDom();
  const controller = new CommandPaletteController({
    ...dom,
    registry: createRegistry(runLog),
  });

  controller.open();

  dom.input.dispatchEvent({
    type: "keydown",
    key: "ArrowDown",
    preventDefault() {},
  });
  dom.input.dispatchEvent({
    type: "keydown",
    key: "Enter",
    preventDefault() {},
  });

  expect(runLog).toEqual(["open-file-manager"]);
  expect(dom.root.classList.contains("hidden")).toBeTrue();
});

test("Escape closes the palette from the keyboard", () => {
  const dom = createPaletteDom();
  const controller = new CommandPaletteController({
    ...dom,
    registry: createRegistry(),
  });

  controller.open();
  dom.input.dispatchEvent({
    type: "keydown",
    key: "Escape",
    preventDefault() {},
  });

  expect(dom.root.classList.contains("hidden")).toBeTrue();
});

test("empty query renders default results", () => {
  const dom = createPaletteDom();
  const controller = new CommandPaletteController({
    ...dom,
    registry: createRegistry(),
  });

  controller.open();

  const resultItems = Array.from(
    dom.results.querySelectorAll(".command-palette-item-title"),
  ).map((node) => node.textContent?.trim());

  expect(resultItems).toEqual(["Open Git", "Open File Manager"]);
});

test("combobox exposes the selected option and clears it on empty results and close", () => {
  const dom = createPaletteDom();
  const controller = new CommandPaletteController({
    ...dom,
    registry: createRegistry(),
  });
  controller.open();
  expect(dom.input.getAttribute("role")).toBe("combobox");
  expect(dom.input.getAttribute("aria-controls")).toBe(dom.results.id);
  expect(dom.input.getAttribute("aria-expanded")).toBe("true");
  controller.moveSelection(1);
  const options = dom.results.querySelectorAll(".command-palette-item");
  expect(options.map((option) => option.getAttribute("aria-selected"))).toEqual(
    ["false", "true"],
  );
  expect(options[1].getAttribute("role")).toBe("option");
  expect(options[1].tabIndex).toBe(-1);
  expect(dom.input.getAttribute("aria-activedescendant")).toBe(options[1].id);
  expect(options[1].wasScrolledIntoView).toBe(true);
  expect(dom.document.activeElement).toBe(dom.input);
  controller.setQuery("does not exist");
  expect(dom.input.getAttribute("aria-activedescendant")).toBeNull();
  controller.close();
  expect(dom.input.getAttribute("aria-expanded")).toBe("false");
});

test("arrow navigation follows visual group order and Tab stays inside the modal", () => {
  const dom = createPaletteDom();
  const runLog = [];
  const registry = {
    getResults: () => [
      {
        id: "workspace",
        title: "Workspace",
        group: "Workspaces",
        run: () => runLog.push("workspace"),
      },
      {
        id: "file",
        title: "File",
        group: "Files",
        run: () => runLog.push("file"),
      },
    ],
  };
  const controller = new CommandPaletteController({ ...dom, registry });
  controller.open();
  expect(
    dom.results
      .querySelectorAll(".command-palette-item-title")
      .map((node) => node.textContent),
  ).toEqual(["File", "Workspace"]);
  expect(controller.visibleResults.map((result) => result.id)).toEqual([
    "file",
    "workspace",
  ]);
  let prevented = false;
  let stopped = false;
  controller.handleKeydown({
    key: "Tab",
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
  });
  expect(prevented && stopped).toBe(true);
  expect(dom.document.activeElement).toBe(dom.input);
  controller.handleKeydown({
    key: "Enter",
    preventDefault() {},
    stopPropagation() {},
  });
  expect(runLog).toEqual(["file"]);
});

test("IME Enter does not execute a command", () => {
  const dom = createPaletteDom();
  const runLog = [];
  const controller = new CommandPaletteController({
    ...dom,
    registry: createRegistry(runLog),
  });
  controller.open();
  controller.handleKeydown({
    key: "Enter",
    isComposing: true,
    preventDefault() {},
  });
  expect(runLog).toEqual([]);
  expect(dom.root.classList.contains("hidden")).toBe(false);
});

test("commands that leave focus in the palette return focus to their opener", () => {
  const dom = createPaletteDom();
  const opener = dom.document.createElement("button");
  dom.document.body.appendChild(opener);
  opener.focus();
  const runLog = [];
  const controller = new CommandPaletteController({
    ...dom,
    registry: createRegistry(runLog),
  });
  controller.open();
  controller.runSelected();
  expect(runLog).toEqual(["open-git"]);
  expect(dom.document.activeElement).toBe(opener);
  expect(dom.root.classList.contains("hidden")).toBe(true);
});

test("command focus destinations win both synchronously and after an await", async () => {
  const dom = createPaletteDom();
  const opener = dom.document.createElement("button");
  const destination = dom.document.createElement("input");
  dom.document.body.appendChild(opener);
  dom.document.body.appendChild(destination);
  let asynchronous = false;
  const controller = new CommandPaletteController({
    ...dom,
    registry: {
      getResults: () => [
        {
          id: "focus",
          title: "Focus editor",
          run: () => {
            if (asynchronous)
              return Promise.resolve().then(() => destination.focus());
            destination.focus();
          },
        },
      ],
    },
  });
  opener.focus();
  controller.open();
  controller.runSelected();
  expect(dom.document.activeElement).toBe(destination);
  asynchronous = true;
  opener.focus();
  controller.open();
  controller.runSelected();
  expect(dom.document.activeElement).toBe(opener);
  await Promise.resolve();
  expect(dom.document.activeElement).toBe(destination);
});

test("rows carry an icon, one-line detail and a keybinding hint", () => {
  const dom = createPaletteDom();
  const registry = new ActionRegistry();
  registry.register({
    id: "new-terminal",
    title: "New Terminal",
    group: "Actions",
    icon: "square-terminal",
    keybinding: "Ctrl+N",
    meta: ["New Terminal", "", "shell", "shell"],
    run: () => {},
  });
  registry.register({
    id: "plain",
    title: "Plain",
    group: "Views",
    run: () => {},
  });
  const iconRoots = [];
  const controller = new CommandPaletteController({
    ...dom,
    registry,
    renderIcons: (root) => iconRoots.push(root),
  });
  controller.open();

  const [first, second] = dom.results.querySelectorAll(".command-palette-item");
  const icon = first.querySelector(".command-palette-item-icon");
  expect(icon.getAttribute("aria-hidden")).toBe("true");
  expect(icon.children[0].getAttribute("data-lucide")).toBe("square-terminal");
  expect(
    first.querySelector(".command-palette-item-detail").textContent,
  ).toBe("shell");
  expect(first.querySelector(".command-palette-item-key").textContent).toBe(
    "Ctrl+N",
  );
  expect(
    second
      .querySelector(".command-palette-item-icon")
      .children[0].getAttribute("data-lucide"),
  ).toBe("eye");
  expect(second.querySelector(".command-palette-item-key")).toBeNull();
  expect(second.querySelector(".command-palette-item-detail")).toBeNull();
  expect(iconRoots).toEqual([dom.results]);
});

test("matched title characters are wrapped in marks", () => {
  const dom = createPaletteDom();
  const controller = new CommandPaletteController({
    ...dom,
    registry: createRegistry(),
    renderIcons: null,
  });
  controller.open();
  controller.setQuery("git");
  const title = dom.results.querySelector(".command-palette-item-title");
  expect(title.children.map((child) => child.tagName)).toEqual([
    "SPAN",
    "MARK",
  ]);
  expect(title.children.map((child) => child.textContent)).toEqual([
    "Open ",
    "Git",
  ]);
  expect(title.children[1].className).toBe("command-palette-match");
});

test("with an empty query recently used results lead their group", () => {
  const dom = createPaletteDom();
  const runs = [];
  const recent = ["open-file-manager"];
  const controller = new CommandPaletteController({
    ...dom,
    registry: createRegistry(),
    rankOf: (result) => recent.indexOf(result.id),
    onRun: (result) => runs.push(result.id),
    renderIcons: null,
  });
  controller.open();
  expect(controller.visibleResults.map((result) => result.id)).toEqual([
    "open-file-manager",
    "open-git",
  ]);
  controller.setQuery("open");
  expect(controller.visibleResults.map((result) => result.id)).toEqual([
    "open-git",
    "open-file-manager",
  ]);
  controller.runSelected();
  expect(runs).toEqual(["open-git"]);
});

test("formatResultDetail drops blanks, repeats and the title itself", () => {
  expect(formatResultDetail("deploy", ["deploy", "/home/deploy", "Active"])).toBe(
    "/home/deploy · Active",
  );
  expect(formatResultDetail("x", null)).toBe("");
});

test("getHighlightQuery strips the session and saved-command prefixes", () => {
  expect(getHighlightQuery("@ dev")).toBe("dev");
  expect(getHighlightQuery("$logs")).toBe("logs");
  expect(getHighlightQuery(" git ")).toBe("git");
});

test("rows show the action description as muted secondary text", () => {
  const dom = createPaletteDom();
  const registry = new ActionRegistry();
  registry.register({
    id: "open-tasks",
    title: "Open Tasks",
    group: "Actions",
    description: "Give an agent a job",
    run: () => {},
  });
  registry.register({
    id: "plain",
    title: "Plain",
    group: "Actions",
    run: () => {},
  });
  registry.register({
    id: "with-meta",
    title: "With Meta",
    group: "Actions",
    description: "Never shown next to meta",
    meta: ["Visible"],
    run: () => {},
  });
  const controller = new CommandPaletteController({
    ...dom,
    registry,
    renderIcons: null,
  });
  controller.open();

  const rows = dom.results.querySelectorAll(".command-palette-item");
  const byId = (id) => rows.find((row) => row.dataset.actionId === id);
  const described = byId("open-tasks");
  const detail = described.querySelector(".command-palette-item-detail");
  expect(detail.textContent).toBe("Give an agent a job");
  expect(detail.className).toContain("command-palette-item-description");
  expect(detail.title).toBe("Give an agent a job");
  expect(
    described.querySelector(".command-palette-item-text").className,
  ).toContain("has-description");
  expect(byId("plain").querySelector(".command-palette-item-detail")).toBeNull();
  // Context in meta (a path, a branch, a state) wins over the description.
  expect(
    byId("with-meta").querySelector(".command-palette-item-detail").textContent,
  ).toBe("Visible");
});

test("the description does not disturb title match highlighting", () => {
  const dom = createPaletteDom();
  const registry = new ActionRegistry();
  registry.register({
    id: "open-git",
    title: "Open Git",
    group: "Actions",
    description: "Review changes and commit",
    run: () => {},
  });
  const controller = new CommandPaletteController({
    ...dom,
    registry,
    renderIcons: null,
  });
  controller.open();
  controller.setQuery("git");
  const title = dom.results.querySelector(".command-palette-item-title");
  expect(title.children.map((child) => child.tagName)).toEqual([
    "SPAN",
    "MARK",
  ]);
  const detail = dom.results.querySelector(".command-palette-item-detail");
  expect(detail.children.length).toBe(0);
  expect(detail.textContent).toBe("Review changes and commit");
});

// ── The palette's git answer per folder ─────────────────────────────────────
//
// web/app.js used to keep a folder's git answer for the life of the tab,
// failures included: one failed request hid the git commands for that folder
// until a reload, and new branches never appeared.

import { readFileSync } from "node:fs";
import { COMMAND_PALETTE_GIT_TTL_MS, isGitContextFresh } from "./command-palette";

function appMethod(name, params, { isAsync = false, globals = {} } = {}) {
  const src = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const head = `\n  ${isAsync ? "async " : ""}${name}(${params}) {\n`;
  const start = src.indexOf(head);
  if (start < 0) throw new Error(`app.js has no method ${name}`);
  const bodyStart = start + head.length;
  const body = src.slice(bodyStart, src.indexOf("\n  }\n", bodyStart));
  const names = Object.keys(globals);
  return new Function(
    ...names,
    `return ${isAsync ? "async " : ""}function (${params}) {\n${body}\n};`,
  )(...names.map((key) => globals[key]));
}

test("isGitContextFresh reuses only a good answer younger than the time limit", () => {
  const now = 1_000_000;
  const good = { isGitRepo: true, gitBranches: ["main"], fetchedAt: now - 1000 };
  expect(COMMAND_PALETTE_GIT_TTL_MS).toBeGreaterThan(0);
  expect(isGitContextFresh(good, now)).toBe(true);
  expect(isGitContextFresh({ ...good, fetchedAt: now - COMMAND_PALETTE_GIT_TTL_MS }, now)).toBe(false);
  // A failed answer, an entry without a time and a time ahead of the clock
  // are asked again.
  expect(isGitContextFresh({ isGitRepo: false, fetchedAt: now }, now)).toBe(false);
  expect(isGitContextFresh({ isGitRepo: true, currentGitBranch: "main" }, now)).toBe(false);
  expect(isGitContextFresh({ ...good, fetchedAt: now + 5000 }, now)).toBe(false);
  expect(isGitContextFresh(undefined, now)).toBe(false);
  expect(isGitContextFresh(null, now)).toBe(false);
});

test("the palette asks again after a failed git answer and refreshes a good one after the time limit", async () => {
  const answers = [];
  const calls = [];
  const fetchStub = async (url) => {
    calls.push(url);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body), { status: next.status });
  };
  const owner = { commandPaletteGitCache: new Map() };
  const ensure = appMethod("ensureCommandPaletteGitContext", "cwd", {
    isAsync: true,
    globals: { fetch: fetchStub, window: { CommandPaletteController: { isGitContextFresh } } },
  });
  const ask = () => ensure.call(owner, "/work/repo");

  answers.push({ status: 500, body: { error: "busy" } });
  expect((await ask()).isGitRepo).toBe(false);
  expect(owner.commandPaletteGitCache.has("/work/repo")).toBe(false);

  answers.push(new Error("offline"));
  expect((await ask()).isGitRepo).toBe(false);
  expect(owner.commandPaletteGitCache.has("/work/repo")).toBe(false);

  answers.push({ status: 200, body: { branches: ["main"], current: "main" } });
  const good = await ask();
  expect(good.isGitRepo).toBe(true);
  expect(good.gitBranches).toEqual(["main"]);
  expect(calls.length).toBe(3);

  // Within the time limit the kept answer is used without a request.
  expect((await ask()).gitBranches).toEqual(["main"]);
  expect(calls.length).toBe(3);

  // After it, a new branch appears.
  owner.commandPaletteGitCache.get("/work/repo").fetchedAt -= COMMAND_PALETTE_GIT_TTL_MS;
  answers.push({ status: 200, body: { branches: ["main", "feature"], current: "feature" } });
  const fresh = await ask();
  expect(fresh.gitBranches).toEqual(["main", "feature"]);
  expect(fresh.currentGitBranch).toBe("feature");
  expect(calls.length).toBe(4);
});

// A folder that is not a git repository is an answer, not a failure: the
// palette keeps it for the same time as a good answer instead of asking on
// every opening.
test("isGitContextFresh keeps a not-a-repository answer for the time limit", () => {
  const now = 1_000_000;
  const notRepo = { isGitRepo: false, notGitRepo: true, fetchedAt: now - 1000 };
  expect(isGitContextFresh(notRepo, now)).toBe(true);
  expect(isGitContextFresh({ ...notRepo, fetchedAt: now - COMMAND_PALETTE_GIT_TTL_MS }, now)).toBe(false);
  expect(isGitContextFresh({ ...notRepo, fetchedAt: undefined }, now)).toBe(false);
});

test("the palette keeps a not-a-repository answer and asks again only after the time limit", async () => {
  const answers = [];
  const calls = [];
  const fetchStub = async (url) => {
    calls.push(url);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body), { status: next.status });
  };
  const owner = { commandPaletteGitCache: new Map() };
  const ensure = appMethod("ensureCommandPaletteGitContext", "cwd", {
    isAsync: true,
    globals: { fetch: fetchStub, window: { CommandPaletteController: { isGitContextFresh } } },
  });
  const ask = () => ensure.call(owner, "/work/plain");
  const notRepo = {
    status: 200,
    body: { error: "Not a git repository", reason: "not_a_repository", isRepository: false },
  };

  answers.push(notRepo);
  const first = await ask();
  expect(first.isGitRepo).toBe(false);
  expect(first.gitBranches).toEqual([]);
  expect(calls.length).toBe(1);

  // The next opening within the time limit asks nothing.
  expect((await ask()).isGitRepo).toBe(false);
  expect(calls.length).toBe(1);

  // After it, the folder is asked again (it may have become a repository).
  owner.commandPaletteGitCache.get("/work/plain").fetchedAt -= COMMAND_PALETTE_GIT_TTL_MS;
  answers.push({ status: 200, body: { branches: ["main"], current: "main" } });
  expect((await ask()).isGitRepo).toBe(true);
  expect(calls.length).toBe(2);

  // A failure is still never kept.
  owner.commandPaletteGitCache.clear();
  answers.push({ status: 400, body: { error: "Git branch failed" } });
  expect((await ask()).isGitRepo).toBe(false);
  expect(owner.commandPaletteGitCache.has("/work/plain")).toBe(false);
});

test("the palette drops a failing git answer from the branches route and asks again on the next opening", async () => {
  const calls = [];
  const fetchStub = async (url) => {
    calls.push(url);
    return new Response(
      JSON.stringify({ error: "Git branch failed", message: "fatal: detected dubious ownership in repository" }),
      { status: 400 },
    );
  };
  const owner = { commandPaletteGitCache: new Map() };
  const ensure = appMethod("ensureCommandPaletteGitContext", "cwd", {
    isAsync: true,
    globals: { fetch: fetchStub, window: { CommandPaletteController: { isGitContextFresh } } },
  });
  const first = await ensure.call(owner, "/work/refused");
  expect(first.isGitRepo).toBe(false);
  expect(first.notGitRepo).toBeUndefined();
  expect(owner.commandPaletteGitCache.has("/work/refused")).toBe(false);
  await ensure.call(owner, "/work/refused");
  expect(calls.length).toBe(2);
});

test("the palette reads no branches and no files while the account is turned off, and keeps none from before", async () => {
  const AccessDenied = require("./access-denied.js");
  const calls = [];
  const globals = {
    fetch: async (url) => {
      calls.push(url);
      return new Response("{}", { status: 403 });
    },
    window: { AccessDenied, CommandPaletteController: { isGitContextFresh } },
    COMMAND_PALETTE_TREE_TTL_MS: 30000,
  };
  const owner = {
    commandPaletteGitCache: new Map([["/work/repo", { isGitRepo: true, gitBranches: ["main"], fetchedAt: Date.now() }]]),
    commandPaletteTreeCache: new Map([["/work/repo", { files: ["a.md"], truncated: false, fetchedAt: Date.now() }]]),
    unavailableSentence: () => null,
  };
  const branches = appMethod("ensureCommandPaletteGitContext", "cwd", { isAsync: true, globals });
  const files = appMethod("ensureCommandPaletteTreeContext", "cwd", { isAsync: true, globals });
  AccessDenied.setCallerAccountOff(true);
  try {
    expect(await branches.call(owner, "/work/repo")).toEqual({ isGitRepo: false, gitBranches: [], currentGitBranch: "" });
    expect((await files.call(owner, "/work/repo")).files).toEqual([]);
    await branches.call(owner, "/work/other");
    await files.call(owner, "/work/other");
  } finally {
    AccessDenied.setCallerAccountOff(false);
  }
  expect(calls).toEqual([]);
  // The rows of an open palette are built from these.
  expect([owner.commandPaletteGitCache.size, owner.commandPaletteTreeCache.size]).toEqual([0, 0]);
});
