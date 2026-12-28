import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FileExplorerController,
  breadcrumbSegments,
  breadcrumbRootFor,
  compactBreadcrumbs,
  fileIconName,
  describeTrashItem,
  trashFailureText,
  uploadConflictStep,
  uploadConflictQuestion,
  uploadOutcomeMessage,
} from "./file-explorer";
import { FileTreeStore } from "./file-tree-store";
import { isViewController } from "./view-host";

// Minimal DOM-free element stub: enough surface for bindDom()/syncDom() to run
// without a browser. querySelector returns null (no inner nodes) so render()
// short-circuits the innerHTML work but still drives the injected renderers.
function makeFakeElement() {
  const listeners = {};
  return {
    dataset: {},
    classList: {
      _set: new Set(),
      toggle(name, on) {
        if (on) this._set.add(name);
        else this._set.delete(name);
      },
      contains(name) {
        return this._set.has(name);
      },
    },
    querySelector() {
      return null;
    },
    setAttribute() {},
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners[type] || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    _listeners: listeners,
  };
}

// A node stub the explorer's render() can write into: tracks innerHTML resets
// and appendChild() so a test can count rendered children. The store/render
// path only needs dataset + setAttribute + classList beyond that.
function makeNodeStub(tagName = "div") {
  const node = {
    tagName: tagName.toUpperCase(),
    dataset: {},
    children: [],
    attrs: {},
    _listeners: {},
    classList: {
      _set: new Set(),
      add(name) {
        this._set.add(name);
      },
      toggle(name, on) {
        if (on) this._set.add(name);
        else this._set.delete(name);
      },
      contains(name) {
        return this._set.has(name);
      },
    },
    setAttribute(key, value) {
      this.attrs[key] = value;
    },
    addEventListener(type, handler) {
      (this._listeners[type] ||= []).push(handler);
    },
    removeEventListener() {},
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    contains(child) {
      return (
        child === this || this.children.some((entry) => entry.contains?.(child))
      );
    },
    closest(selector) {
      if (
        selector.startsWith(".") &&
        this.classList.contains(selector.slice(1))
      )
        return this;
      return this.parentNode?.closest?.(selector) || null;
    },
    querySelectorAll(selector) {
      const matches = (entry) =>
        selector.startsWith(".")
          ? entry.classList?.contains(selector.slice(1))
          : entry.tagName === selector.toUpperCase();
      const found = [];
      const walk = (entry) => {
        for (const child of entry.children || []) {
          if (matches(child)) found.push(child);
          walk(child);
        }
      };
      walk(this);
      return found;
    },
    focus() {
      globalThis.document.activeElement = this;
      for (const handler of this._listeners.focus || [])
        handler({ target: this });
    },
  };
  Object.defineProperty(node, "className", {
    get() {
      return [...this.classList._set].join(" ");
    },
    set(value) {
      this.classList._set = new Set(String(value).split(/\s+/).filter(Boolean));
    },
  });
  Object.defineProperty(node, "innerHTML", {
    get() {
      return "";
    },
    set() {
      if (this.contains(globalThis.document?.activeElement))
        globalThis.document.activeElement = globalThis.document.body;
      for (const child of this.children) child.parentNode = null;
      this.children = [];
    },
  });
  return node;
}

// A skeleton-bearing container mirroring index.html's #file-explorer markup:
// querySelector returns real list/breadcrumb stubs so mount() actually binds
// and render() draws INTO them (unlike makeFakeElement, whose querySelector is
// null and only proves no-throw). Used to de-mask the unmount→remount test.
function makeSkeletonContainer() {
  const nodes = {
    "#file-explorer-list": makeNodeStub(),
    "#file-explorer-breadcrumb": makeNodeStub(),
  };
  const base = makeFakeElement();
  base.querySelector = (selector) => nodes[selector] || null;
  base.nodes = nodes;
  return base;
}

// Same as makeSkeletonContainer, plus stand-ins for the header × and footer
// Close buttons (A4b) — each a makeFakeElement() so a test can trigger its
// bound click handler via _listeners.click.
function makeCloseSkeletonContainer() {
  const container = makeSkeletonContainer();
  const closeBtn = makeFakeElement();
  const mobileCloseBtn = makeFakeElement();
  // container.nodes is the same object querySelector() closes over, so
  // mutating it here is visible to the container's own querySelector.
  container.nodes["#file-explorer-close"] = closeBtn;
  container.nodes["#file-explorer-mobile-close"] = mobileCloseBtn;
  return { container, closeBtn, mobileCloseBtn };
}

function clickButton(button) {
  (button._listeners.click || []).forEach((fn) => fn());
}

// render() builds list/breadcrumb rows with document.createElement; bun:test has
// no DOM, so install a minimal element factory for the duration of a callback.
function withFakeDocument(run) {
  const previous = globalThis.document;
  let asynchronous = false;
  const restore = () => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  };
  globalThis.document = {
    getElementById() {
      return null;
    },
    createElement(tagName) {
      return makeNodeStub(tagName);
    },
    createTextNode(text) {
      return { textContent: text };
    },
  };
  try {
    const result = run();
    if (result && typeof result.then === "function") {
      asynchronous = true;
      return result.finally(restore);
    }
    return result;
  } finally {
    if (!asynchronous) restore();
  }
}

function createController(viewportWidth = 1280) {
  const calls = {
    breadcrumb: [],
    list: [],
    status: [],
  };

  const controller = new FileExplorerController({
    viewport: { innerWidth: viewportWidth },
    renderers: {
      breadcrumb: (payload) => calls.breadcrumb.push(payload),
      list: (payload) => calls.list.push(payload),
      status: (payload) => calls.status.push(payload),
    },
  });

  return { controller, calls };
}

function interactiveExplorer() {
  document.body = makeNodeStub("body");
  const controller = new FileExplorerController();
  controller.listEl = makeNodeStub();
  controller.breadcrumbEl = makeNodeStub();
  document.body.appendChild(controller.listEl);
  document.body.appendChild(controller.breadcrumbEl);
  controller.openForWorkspace("keyboard-workspace", "/workspace");
  controller.setWorkspaceItems("keyboard-workspace", [
    { name: "alpha.txt", path: "/workspace/alpha.txt", isDir: false },
    { name: "beta.txt", path: "/workspace/beta.txt", isDir: false },
  ]);
  return controller;
}

function mobileExplorer() {
  const viewport = { innerWidth: 390 };
  document.body = makeNodeStub("body");
  const opener = makeNodeStub("button");
  opener.tabIndex = 0;
  document.body.appendChild(opener);
  const root = makeNodeStub();
  const shell = makeNodeStub("section");
  shell.ownerDocument = document;
  const first = makeNodeStub("button");
  const hidden = makeNodeStub("button");
  const last = makeNodeStub("button");
  for (const button of [first, hidden, last]) {
    button.tabIndex = 0;
    shell.appendChild(button);
  }
  hidden.hidden = true;
  shell.querySelectorAll = () => [first, hidden, last];
  root.appendChild(shell);
  document.body.appendChild(root);
  const controller = new FileExplorerController({ viewport });
  controller.root = root;
  controller.shellEl = shell;
  controller.backdropEl = makeNodeStub();
  controller.getDefaultOpener = () => opener;
  opener.focus();
  controller.openForWorkspace("mobile", "/workspace");
  return { controller, opener, first, last, viewport };
}

test("mobile Files focuses its controls, traps Tab, and closes through the host for Escape and backdrop", async () => {
  await withFakeDocument(async () => {
    const { controller, opener, first, last } = mobileExplorer();
    expect(document.activeElement).toBe(first);
    expect(controller.modalActive).toBe(true);
    let closes = 0;
    controller.onRequestClose = () => {
      closes += 1;
      controller.close();
    };
    controller.handleModalKeydown({
      key: "Tab",
      shiftKey: true,
      preventDefault() {},
      stopPropagation() {},
    });
    expect(document.activeElement).toBe(last);
    controller.handleModalKeydown({
      key: "Tab",
      shiftKey: false,
      preventDefault() {},
      stopPropagation() {},
    });
    expect(document.activeElement).toBe(first);
    controller.handleModalKeydown({
      key: "Escape",
      preventDefault() {},
      stopPropagation() {},
    });
    expect(closes).toBe(1);
    expect(controller.isOpen).toBe(false);
    await Promise.resolve();
    expect(document.activeElement).toBe(opener);
    controller.openForWorkspace("mobile", "/workspace");
    controller.handleBackdropClick({ target: controller.backdropEl });
    expect(closes).toBe(2);
    await Promise.resolve();
    expect(document.activeElement).toBe(opener);
  });
});

test("mobile focus return never steals another surface's focus and is disabled after desktop resize", async () => {
  await withFakeDocument(async () => {
    const { controller, opener, viewport } = mobileExplorer();
    const destination = makeNodeStub("button");
    document.body.appendChild(destination);
    controller.close();
    destination.focus();
    await Promise.resolve();
    expect(document.activeElement).toBe(destination);
    opener.focus();
    controller.openForWorkspace("mobile", "/workspace");
    viewport.innerWidth = 1280;
    controller.resize();
    expect(controller.modalActive).toBe(false);
    expect(controller.mode).toBe("docked");
    destination.focus();
    controller.close();
    await Promise.resolve();
    expect(document.activeElement).toBe(destination);
  });
});

test("file keyboard navigation keeps one entry point and retains the focused action after refresh", () => {
  withFakeDocument(() => {
    const controller = interactiveExplorer();
    let buttons = controller.listEl.querySelectorAll(".file-open");
    expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1]);
    buttons[0].focus();
    let prevented = false;
    const row = buttons[0].parentNode;
    for (const handler of row._listeners.keydown)
      handler({
        key: "ArrowDown",
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {},
      });
    expect(prevented).toBe(true);
    expect(document.activeElement).toBe(buttons[1]);
    expect(buttons.map((button) => button.tabIndex)).toEqual([-1, 0]);
    const rename = buttons[1].parentNode
      .querySelectorAll("button")
      .find((button) => button.dataset.explorerAction === "rename");
    expect(rename.attrs["aria-label"]).toBe("Rename beta.txt");
    rename.focus();
    controller.renderList();
    expect(document.activeElement.dataset.explorerAction).toBe("rename");
    expect(document.activeElement.closest(".file-item").dataset.path).toBe(
      "/workspace/beta.txt",
    );
    buttons = controller.listEl.querySelectorAll(".file-open");
    expect(buttons.map((button) => button.tabIndex)).toEqual([-1, 0]);
  });
});

test("a directory refresh never steals focus from controls entered during loading", () => {
  withFakeDocument(() => {
    const controller = interactiveExplorer();
    controller.listEl.querySelectorAll(".file-open")[1].focus();
    controller.loading = true;
    controller.renderList();
    expect(document.activeElement).toBe(controller.listEl);
    const toolbar = makeNodeStub("button");
    document.body.appendChild(toolbar);
    toolbar.focus();
    controller.loading = false;
    controller.renderList();
    expect(document.activeElement).toBe(toolbar);
    expect(controller.pendingListFocus).toBeNull();
  });
});

test("breadcrumbs are named buttons and retain keyboard focus when rendered again", () => {
  withFakeDocument(() => {
    const controller = interactiveExplorer();
    controller.setWorkspacePath("keyboard-workspace", "/workspace/folder");
    const button = controller.breadcrumbEl.querySelectorAll("button")[0];
    expect(button.attrs["aria-label"]).toBe("Open folder workspace");
    button.focus();
    controller.renderBreadcrumb();
    expect(document.activeElement.dataset.path).toBe("/workspace");
    expect(document.activeElement.tagName).toBe("BUTTON");
  });
});

test("a delayed name adapter cannot write after the explorer is disposed", async () => {
  let resolveName;
  let writes = 0;
  const controller = new FileExplorerController({
    promptImpl: () =>
      new Promise((resolve) => {
        resolveName = resolve;
      }),
    fetchImpl: async () => {
      writes += 1;
      return { ok: true, json: async () => ({}) };
    },
  });
  controller.openForWorkspace("workspace", "/workspace");
  const pending = controller.createFolder();
  controller.dispose();
  resolveName("new-folder");
  expect(await pending).toBe(false);
  expect(writes).toBe(0);
});

test("openForWorkspace chooses docked on desktop and overlay on mobile", () => {
  const desktop = createController(1280).controller;
  desktop.openForWorkspace("ws-1", "/tmp/desktop");
  expect(desktop.mode).toBe("docked");
  expect(desktop.isOpen).toBe(true);

  const mobile = createController(390).controller;
  mobile.openForWorkspace("ws-2", "/tmp/mobile");
  expect(mobile.mode).toBe("overlay");
  expect(mobile.isOpen).toBe(true);
});

test("openForWorkspace with reveal:false targets the workspace without opening", () => {
  const { controller } = createController();

  controller.openForWorkspace("ws-1", "/tmp/workspace-1", null, {
    reveal: false,
  });

  expect(controller.currentWorkspaceId).toBe("ws-1");
  expect(controller.getWorkspacePath("ws-1")).toBe("/tmp/workspace-1");
  expect(controller.isOpen).toBe(false);

  // An explorer the user already opened stays open.
  controller.openForWorkspace("ws-1", "/tmp/workspace-1");
  expect(controller.isOpen).toBe(true);
  controller.openForWorkspace("ws-2", "/tmp/workspace-2", null, {
    reveal: false,
  });
  expect(controller.isOpen).toBe(true);
  expect(controller.currentWorkspaceId).toBe("ws-2");
});

test("a folder is not read while the person's account is turned off: the list says why, as after the server's refusal", async () => {
  const AccessDenied = require("./access-denied");
  const refusal = { error: "DeckTerm account disabled", reason: "user_disabled" };
  const asked = [];
  const controller = new FileExplorerController({
    fetchImpl: async (url) => {
      asked.push(url);
      return { ok: false, status: 403, json: async () => refusal };
    },
  });
  // Another workspace or terminal is shown: Files follows it.
  const follow = async (workspaceId) => {
    controller.openForWorkspace(workspaceId, `/work/${workspaceId}`);
    await controller.loadDir(`/work/${workspaceId}`, workspaceId);
    return [asked.length, controller.loading, controller.error];
  };
  const refused = await follow("a");
  expect(refused).toEqual([1, false, AccessDenied.describeAccessDenied(refusal).text]);
  AccessDenied.setCallerAccountOff(true);
  try {
    expect(await follow("b")).toEqual(refused);
    expect(controller.currentPath).toBe("/work/b");
  } finally {
    AccessDenied.setCallerAccountOff(false);
  }
});

test("currentPathByWorkspace stores separate paths", () => {
  const { controller } = createController();

  controller.setWorkspacePath("ws-a", "/tmp/workspace-a");
  controller.setWorkspacePath("ws-b", "/tmp/workspace-b");

  expect(controller.getWorkspacePath("ws-a")).toBe("/tmp/workspace-a");
  expect(controller.getWorkspacePath("ws-b")).toBe("/tmp/workspace-b");
});

test("selected items are isolated per workspace", () => {
  const { controller } = createController();

  controller.setSelectedItem("ws-a", { path: "/tmp/workspace-a/alpha.txt" });
  controller.setSelectedItem("ws-b", { path: "/tmp/workspace-b/beta.txt" });

  expect(controller.getSelectedItem("ws-a")).toEqual({
    path: "/tmp/workspace-a/alpha.txt",
  });
  expect(controller.getSelectedItem("ws-b")).toEqual({
    path: "/tmp/workspace-b/beta.txt",
  });
});

test("openForWorkspace initializes from cwd only when no prior path exists", () => {
  const { controller } = createController();

  controller.openForWorkspace("ws-a", "/tmp/workspace-a");
  expect(controller.getWorkspacePath("ws-a")).toBe("/tmp/workspace-a");

  controller.setWorkspacePath("ws-a", "/tmp/workspace-a/saved");
  controller.openForWorkspace("ws-a", "/tmp/workspace-a/ignored");
  expect(controller.getWorkspacePath("ws-a")).toBe("/tmp/workspace-a/saved");

  controller.openForWorkspace("ws-b", "/tmp/workspace-b");
  expect(controller.getWorkspacePath("ws-b")).toBe("/tmp/workspace-b");
});

test("render hooks receive workspace path and loading state updates", () => {
  const { controller, calls } = createController();

  controller.openForWorkspace("ws-a", "/tmp/workspace-a");
  controller.setLoading(true);
  controller.setError("Browse failed");

  expect(calls.breadcrumb.at(-1)).toMatchObject({
    workspaceId: "ws-a",
    path: "/tmp/workspace-a",
  });
  expect(calls.list.at(-1)).toMatchObject({
    workspaceId: "ws-a",
    path: "/tmp/workspace-a",
  });
  expect(calls.status.at(-1)).toMatchObject({
    workspaceId: "ws-a",
    loading: true,
    error: "Browse failed",
  });
});

test("controller conforms to the ViewHost lifecycle contract", () => {
  const { controller } = createController();
  expect(isViewController(controller)).toBe(true);
});

test("store model (path/selection/open) survives an unmount — store-level only", () => {
  const { controller } = createController();

  controller.openForWorkspace("ws-a", "/tmp/workspace-a");
  controller.setSelectedItem("ws-a", { path: "/tmp/workspace-a/alpha.txt" });

  controller.unmount();

  // The model lives in the DOM-free store, so it is preserved across unmount().
  // This asserts STORE survival only — not DOM re-render (see next test).
  expect(controller.getWorkspacePath("ws-a")).toBe("/tmp/workspace-a");
  expect(controller.getSelectedItem("ws-a")).toEqual({
    path: "/tmp/workspace-a/alpha.txt",
  });
  expect(controller.isOpen).toBe(true);
});

test("remount into a skeleton-bearing container re-renders restored items into its list", () => {
  withFakeDocument(() => {
    const { controller } = createController();

    // Seed real items so the restored render produces list rows (not a card).
    controller.openForWorkspace("ws-a", "/tmp/workspace-a");
    controller.setWorkspaceItems("ws-a", [
      { name: "alpha.txt", path: "/tmp/workspace-a/alpha.txt", isDir: false },
      { name: "beta.txt", path: "/tmp/workspace-a/beta.txt", isDir: false },
    ]);

    controller.unmount();

    // Mount into a NEW container that carries a real explorer skeleton. The
    // explorer must re-render the restored items INTO that container's list
    // element — proving real re-host, not just no-throw on an empty container.
    const container = makeSkeletonContainer();
    controller.mount(container);

    expect(controller.root).toBe(container);
    const listNode = container.nodes["#file-explorer-list"];
    expect(listNode.dataset.workspaceId).toBe("ws-a");
    expect(listNode.dataset.path).toBe("/tmp/workspace-a");
    // Two restored items -> two row elements appended to the skeleton's list.
    expect(listNode.children.length).toBe(2);
  });
});

test("dispose() mid-load is safe: a fetch resolving after dispose() does not throw", async () => {
  let resolveFetch;
  const fetchImpl = () =>
    new Promise((resolve) => {
      resolveFetch = resolve;
    });

  const controller = new FileExplorerController({
    viewport: { innerWidth: 1280 },
    fetchImpl,
  });
  controller.openForWorkspace("ws-a", "/tmp/workspace-a");

  const loadPromise = controller.loadDir("/tmp/workspace-a", "ws-a");

  // Tear down while the browse is still in flight.
  controller.dispose();
  expect(controller.store).toBe(null);
  expect(controller.disposed).toBe(true);

  // Resolve the fetch AFTER dispose(): the guarded continuation must no-op
  // instead of calling setWorkspaceItems()/render() on the now-null store.
  resolveFetch({
    ok: true,
    json: async () => ({ path: "/tmp/workspace-a", dirs: [], files: [] }),
  });

  await expect(loadPromise).resolves.toBe(null);
});

test("mount binds a container and resize re-renders without throwing", () => {
  const { controller, calls } = createController();
  const container = makeFakeElement();

  controller.mount(container);
  controller.openForWorkspace("ws-a", "/tmp/workspace-a");
  const before = calls.list.length;
  controller.resize();
  expect(calls.list.length).toBeGreaterThan(before);
});

test("an injected store backs the controller's model surface", () => {
  const store = new FileTreeStore();
  const controller = new FileExplorerController({
    viewport: { innerWidth: 1280 },
    store,
  });

  controller.setWorkspacePath("ws-a", "/tmp/shared");
  expect(store.getWorkspacePath("ws-a")).toBe("/tmp/shared");
});

// --- breadcrumbSegments ---

test("breadcrumbSegments: first crumb is root, no segments above it", () => {
  const crumbs = breadcrumbSegments("/home/deploy/project/src", "/home/deploy");
  // Should NOT have "/" or "home" crumbs — only root + below-root segments
  const labels = crumbs.map((c) => c.label);
  expect(labels).not.toContain("/");
  expect(labels).not.toContain("home");
  expect(labels[0]).toBe("deploy"); // basename of root
  expect(labels).toEqual(["deploy", "project", "src"]);
});

test("breadcrumbSegments: each emitted path is within the root", () => {
  const root = "/home/deploy";
  const crumbs = breadcrumbSegments("/home/deploy/a/b/c", root);
  for (const crumb of crumbs) {
    expect(crumb.path.startsWith(root)).toBe(true);
  }
});

test("breadcrumbSegments: path equal to root emits only the root crumb", () => {
  const crumbs = breadcrumbSegments("/home/deploy", "/home/deploy");
  expect(crumbs).toHaveLength(1);
  expect(crumbs[0]).toEqual({ label: "deploy", path: "/home/deploy" });
});

test("breadcrumbSegments: returns [] when path is not under root", () => {
  const crumbs = breadcrumbSegments("/other/path", "/home/deploy");
  expect(crumbs).toEqual([]);
});

test("breadcrumbSegments: returns [] for empty path or root", () => {
  expect(breadcrumbSegments("", "/home/deploy")).toEqual([]);
  expect(breadcrumbSegments("/home/deploy/foo", "")).toEqual([]);
});

// --- createFile ---

test("createFile uses atomic createOnly and reloads", async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, opts) => {
    fetchCalls.push({ url, opts });
    if (url.includes("/api/browse")) {
      return {
        ok: true,
        json: async () => ({ path: "/home/deploy", dirs: [], files: [] }),
      };
    }
    return { ok: true, json: async () => ({}) };
  };
  const promptImpl = (msg) => (msg.includes("File") ? "hello.txt" : null);

  const controller = new FileExplorerController({
    viewport: { innerWidth: 1280 },
    fetchImpl,
    promptImpl,
  });
  controller.openForWorkspace("ws-a", "/home/deploy");
  controller.store.setWorkspacePath("ws-a", "/home/deploy");

  await controller.createFile(null, null, "ws-a");

  const putCall = fetchCalls.find(
    (c) => c.url === "/api/files/content" && c.opts?.method === "PUT",
  );
  expect(putCall).toBeDefined();
  const body = JSON.parse(putCall.opts.body);
  expect(body.path).toBe("/home/deploy/hello.txt");
  expect(body.content).toBe("");
  expect(body.createOnly).toBe(true);

  // A browse reload must have followed
  const browseCall = fetchCalls.find((c) => c.url?.includes("/api/browse"));
  expect(browseCall).toBeDefined();
});

test("createFile no-ops when this.disposed", async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, opts) => {
    fetchCalls.push({ url, opts });
    return { ok: true, json: async () => ({}) };
  };
  const controller = new FileExplorerController({
    viewport: { innerWidth: 1280 },
    fetchImpl,
    promptImpl: () => "file.txt",
  });
  controller.openForWorkspace("ws-a", "/home/deploy");
  controller.store.setWorkspacePath("ws-a", "/home/deploy");
  controller.dispose();

  const result = await controller.createFile(null, null, "ws-a");
  // fetchImpl may be called for the PUT but the reload must not happen because
  // disposed is checked after the response
  expect(result).toBe(false);
});

// --- renameItem ---

test("renameItem POSTs /api/files/rename with {from, to} in same dir and reloads", async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, opts) => {
    fetchCalls.push({ url, opts });
    if (url.includes("/api/browse")) {
      return {
        ok: true,
        json: async () => ({ path: "/home/deploy", dirs: [], files: [] }),
      };
    }
    return { ok: true, json: async () => ({}) };
  };
  const promptImpl = () => "renamed.txt";

  const controller = new FileExplorerController({
    viewport: { innerWidth: 1280 },
    fetchImpl,
    promptImpl,
  });
  controller.openForWorkspace("ws-a", "/home/deploy");
  controller.store.setWorkspacePath("ws-a", "/home/deploy");

  const item = { path: "/home/deploy/old.txt", name: "old.txt", isDir: false };
  await controller.renameItem(item, "ws-a");

  const renameCall = fetchCalls.find(
    (c) => c.url === "/api/files/rename" && c.opts?.method === "POST",
  );
  expect(renameCall).toBeDefined();
  const body = JSON.parse(renameCall.opts.body);
  expect(body.from).toBe("/home/deploy/old.txt");
  expect(body.to).toBe("/home/deploy/renamed.txt");

  // A browse reload must follow
  const browseCall = fetchCalls.find((c) => c.url?.includes("/api/browse"));
  expect(browseCall).toBeDefined();
});

test("renameItem no-ops when this.disposed", async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, opts) => {
    fetchCalls.push({ url, opts });
    return { ok: true, json: async () => ({}) };
  };
  const controller = new FileExplorerController({
    viewport: { innerWidth: 1280 },
    fetchImpl,
    promptImpl: () => "newname.txt",
  });
  controller.openForWorkspace("ws-a", "/home/deploy");
  controller.store.setWorkspacePath("ws-a", "/home/deploy");
  controller.dispose();

  const item = { path: "/home/deploy/old.txt", name: "old.txt", isDir: false };
  const result = await controller.renameItem(item, "ws-a");
  expect(result).toBe(false);
});

// --- A4b: header × and footer Close both route through onRequestClose ---

test("both close buttons invoke onRequestClose when the host wires it", () => {
  withFakeDocument(() => {
    const { container, closeBtn, mobileCloseBtn } =
      makeCloseSkeletonContainer();
    const controller = new FileExplorerController({
      root: container,
      viewport: { innerWidth: 1280 },
    });
    controller.openForWorkspace("ws-a", "/tmp/workspace-a");
    expect(controller.isOpen).toBe(true);

    const calls = [];
    controller.onRequestClose = () => calls.push("requested");

    clickButton(closeBtn);
    clickButton(mobileCloseBtn);

    expect(calls).toEqual(["requested", "requested"]);
    // The chokepoint callback owns closing — the controller's own close()
    // (isOpen = false) must NOT have run as a side effect of the callback path.
    expect(controller.isOpen).toBe(true);
  });
});

test("both close buttons fall back to close() when no onRequestClose is injected", () => {
  withFakeDocument(() => {
    const { container, closeBtn, mobileCloseBtn } =
      makeCloseSkeletonContainer();
    const controller = new FileExplorerController({
      root: container,
      viewport: { innerWidth: 1280 },
    });
    controller.openForWorkspace("ws-a", "/tmp/workspace-a");
    expect(controller.isOpen).toBe(true);

    clickButton(closeBtn);
    expect(controller.isOpen).toBe(false);

    controller.openForWorkspace("ws-a", "/tmp/workspace-a");
    expect(controller.isOpen).toBe(true);

    clickButton(mobileCloseBtn);
    expect(controller.isOpen).toBe(false);
  });
});

// --- A5a: action icons never crush the filename ---

test("a file row has exactly one .file-actions with 4 buttons and an untruncated .file-name", () => {
  withFakeDocument(() => {
    const controller = new FileExplorerController({
      viewport: { innerWidth: 1280 },
    });
    controller.onOpenFile = () => {};

    const longName =
      "a-very-long-filename-that-must-never-be-crushed-by-action-icons.txt";
    const item = {
      name: longName,
      path: `/tmp/workspace-a/${longName}`,
      isDir: false,
      isParent: false,
      size: 1234,
    };
    const snapshot = {
      workspaceId: "ws-a",
      selectedItem: null,
      decorations: {},
      folderDecorations: {},
    };

    const row = controller.createItemElement(item, snapshot);

    expect(row.className).toBe("file-item");
    const actionsChildren = row.children.filter(
      (child) => child.className === "file-actions",
    );
    expect(actionsChildren.length).toBe(1);
    // edit (onOpenFile wired), download, rename, delete.
    expect(actionsChildren[0].children.length).toBe(4);

    const nameChild = row.children.find((child) =>
      child.className?.split(" ").includes("file-name"),
    );
    expect(nameChild.textContent).toBe(longName);
  });
});
// --- Byte sizes ≥ 1 GiB render as gigabytes, not four-digit megabytes ---

test("the size cell shows GB for files of 1 GiB and up", () => {
  withFakeDocument(() => {
    const controller = new FileExplorerController({
      viewport: { innerWidth: 1280 },
    });
    const snapshot = {
      workspaceId: "ws-a",
      selectedItem: null,
      decorations: {},
      folderDecorations: {},
    };
    const sizeTextFor = (size, extra = {}) => {
      const row = controller.createItemElement(
        {
          name: "blob.bin",
          path: "/tmp/workspace-a/blob.bin",
          isDir: false,
          isParent: false,
          size,
          ...extra,
        },
        snapshot,
      );
      return row.children.find((child) => child.className === "file-size")
        .textContent;
    };

    // The regression: 1.5 GiB used to render as "1536.0 MB".
    expect(sizeTextFor(1536 * 1024 * 1024)).toBe("1.5 GB");
    expect(sizeTextFor(1024 * 1024 * 1024)).toBe("1.0 GB");
    // Smaller tiers are unchanged, and a missing/zero size stays blank.
    expect(sizeTextFor(1234)).toBe("1.2 KB");
    expect(sizeTextFor(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(sizeTextFor(0)).toBe("");
  });
});

const trashFixtureItem = {
  id: "trash_fixture_item",
  originalRelPath: "project/notes.txt",
  kind: "file",
  size: 7,
  deletedAt: "2026-09-01T00:00:00Z",
  expiresAt: "2026-10-01T00:00:00Z",
  status: "ready",
  expired: false,
};

function trashResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function trashController(fetchImpl, confirmImpl = () => true) {
  const controller = new FileExplorerController({ fetchImpl, confirmImpl });
  controller.openForWorkspace("trash-workspace", "/allowed/project");
  return controller;
}

test("delete confirms a reversible move, keeps Undo after refresh, and restores using the server root", async () => {
  const calls = [];
  const confirmations = [];
  const controller = trashController(
    async (url, init) => {
      calls.push({ url, init });
      if (init?.method === "DELETE")
        return trashResponse({
          ok: true,
          root: "/allowed",
          trash: trashFixtureItem,
        });
      if (url === "/api/files/trash/restore")
        return trashResponse({ ok: true, path: "/allowed/project/notes.txt" });
      return trashResponse({ path: "/allowed/project", files: [], dirs: [] });
    },
    (message) => {
      confirmations.push(message);
      return true;
    },
  );
  expect(await controller.deleteItem("/allowed/project/notes.txt")).toBe(true);
  expect(confirmations[0]).toContain("Move file to Trash?");
  expect(controller.fileNotice.undo).toEqual({
    id: trashFixtureItem.id,
    root: "/allowed",
  });
  await controller.loadDir("/allowed/project");
  expect(controller.fileNotice.undo.id).toBe(trashFixtureItem.id);
  expect(await controller.undoDelete()).toBe(true);
  const restore = calls.find((call) => call.url === "/api/files/trash/restore");
  expect(JSON.parse(restore.init.body)).toEqual({
    root: "/allowed",
    id: trashFixtureItem.id,
  });
  expect(controller.fileNotice.message).toBe("Item restored from Trash.");
  expect(controller.fileNotice.undo).toBeUndefined();
});

test("failed Trash move never reports success or attempts a permanent fallback", async () => {
  const calls = [];
  const controller = trashController(async (url, init) => {
    calls.push({ url, init });
    return trashResponse({ error: "Trash helper unavailable" }, 503);
  });
  expect(await controller.deleteItem("/allowed/project/notes.txt")).toBe(false);
  expect(calls).toHaveLength(1);
  expect(calls[0].init.method).toBe("DELETE");
  expect(controller.fileNotice).toEqual({
    error: true,
    message: "Trash helper unavailable",
  });
  expect(controller.fileNotice.undo).toBeUndefined();
});

test("a legacy success without recoverable metadata is not presented as an undoable deletion", async () => {
  const controller = trashController(async () => trashResponse({ ok: true }));
  expect(await controller.deleteItem("/allowed/project/notes.txt")).toBe(false);
  expect(controller.fileNotice.error).toBe(true);
  expect(controller.fileNotice.undo).toBeUndefined();
});

test("a delete completing after navigation cannot reload the old path or show stale Undo", async () => {
  let complete;
  const calls = [];
  const controller = trashController((url) => {
    calls.push(url);
    return new Promise((resolve) => {
      complete = resolve;
    });
  });
  const pending = controller.deleteItem("/allowed/project/notes.txt");
  controller.setWorkspacePath("trash-workspace", "/allowed/other");
  complete(
    trashResponse({ ok: true, root: "/allowed", trash: trashFixtureItem }),
  );
  expect(await pending).toBe(false);
  expect(calls).toHaveLength(1);
  expect(controller.currentPath).toBe("/allowed/other");
  expect(controller.fileNotice).toBeNull();
});

test("opening Trash refetches persisted items and restores the list for its authorized root", async () => {
  let gets = 0;
  const calls = [];
  const controller = trashController(async (url, init) => {
    calls.push({ url, init });
    if (url.startsWith("/api/files/trash?")) {
      gets += 1;
      return trashResponse({ root: "/allowed", items: [trashFixtureItem] });
    }
    if (url === "/api/files/trash/restore") return trashResponse({ ok: true });
    return trashResponse({
      path: "/allowed/project",
      files: [{ name: "notes.txt", size: 7 }],
      dirs: [],
    });
  });
  expect(await controller.openTrash()).toBe(true);
  controller.closeTrash();
  expect(await controller.openTrash()).toBe(true);
  expect(gets).toBe(2);
  const state = controller.trashDialog;
  expect(
    await controller.mutateTrashItem("restore", state.items[0], state),
  ).toBe(true);
  expect(state.items).toEqual([]);
  expect(
    controller
      .getWorkspaceItems("trash-workspace")
      .some((item) => item.name === "notes.txt"),
  ).toBe(true);
  expect(
    JSON.parse(
      calls.find((call) => call.url === "/api/files/trash/restore").init.body,
    ),
  ).toEqual({ root: "/allowed", id: trashFixtureItem.id });
});

test("restore collision keeps the Trash item and a retryable Undo with a visible explanation", async () => {
  const controller = trashController(async (url, init) => {
    if (init?.method === "DELETE")
      return trashResponse({ root: "/allowed", trash: trashFixtureItem });
    if (url === "/api/files/trash/restore")
      return trashResponse(
        { error: "Restore destination already exists" },
        409,
      );
    if (url.startsWith("/api/files/trash?"))
      return trashResponse({ root: "/allowed", items: [trashFixtureItem] });
    return trashResponse({ path: "/allowed/project", dirs: [], files: [] });
  });
  await controller.deleteItem("/allowed/project/notes.txt");
  expect(await controller.undoDelete()).toBe(false);
  expect(controller.fileNotice.undo.id).toBe(trashFixtureItem.id);
  expect(controller.fileNotice.busy).toBe(false);
  expect(controller.fileNotice.message).toContain("already exists");
  await controller.openTrash();
  const state = controller.trashDialog;
  expect(
    await controller.mutateTrashItem("restore", state.items[0], state),
  ).toBe(false);
  expect(state.items).toHaveLength(1);
  expect(state.error).toContain("already exists");
  expect(state.busy).toBe(false);
});

test("permanent deletion requires explicit confirmation and serializes duplicate actions", async () => {
  let allow = false;
  let complete;
  let purgeCalls = 0;
  const controller = trashController(
    (url) => {
      if (url.startsWith("/api/files/trash?"))
        return Promise.resolve(
          trashResponse({ root: "/allowed", items: [trashFixtureItem] }),
        );
      purgeCalls += 1;
      return new Promise((resolve) => {
        complete = resolve;
      });
    },
    (message) => {
      expect(message).toContain("This cannot be undone");
      return allow;
    },
  );
  await controller.openTrash();
  const state = controller.trashDialog;
  expect(
    await controller.mutateTrashItem("purge", trashFixtureItem, state),
  ).toBe(false);
  expect(purgeCalls).toBe(0);
  allow = true;
  const pending = controller.mutateTrashItem("purge", trashFixtureItem, state);
  expect(
    await controller.mutateTrashItem("purge", trashFixtureItem, state),
  ).toBe(false);
  expect(purgeCalls).toBe(1);
  complete(trashResponse({ ok: true }));
  expect(await pending).toBe(true);
  expect(state.items).toEqual([]);
});

test("closing or disposing Trash drops pending list results without resurrecting its dialog", async () => {
  let complete;
  const controller = trashController(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const first = controller.openTrash();
  controller.closeTrash();
  complete(trashResponse({ root: "/allowed", items: [trashFixtureItem] }));
  expect(await first).toBe(false);
  expect(controller.trashDialog).toBeNull();
  const second = controller.openTrash();
  controller.dispose();
  complete(trashResponse({ root: "/allowed", items: [trashFixtureItem] }));
  expect(await second).toBe(false);
  expect(controller.trashDialog).toBeNull();
});

test("Undo retains focus while restoring and after a retryable error", async () => {
  await withFakeDocument(async () => {
    document.body = makeNodeStub("body");
    let complete;
    const controller = trashController(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    controller.fileNoticeEl = makeNodeStub();
    document.body.appendChild(controller.fileNoticeEl);
    controller.fileNotice = {
      message: "Moved to Trash.",
      undo: { root: "/allowed", id: trashFixtureItem.id },
      context: controller.fileContext(),
    };
    controller.renderFileNotice();
    controller.fileNoticeEl.querySelectorAll("button")[0].focus();
    const pending = controller.undoDelete();
    expect(document.activeElement).toBe(
      controller.fileNoticeEl.querySelectorAll("button")[0],
    );
    expect(document.activeElement.attrs["aria-disabled"]).toBe("true");
    complete(
      trashResponse({ error: "Restore destination already exists" }, 409),
    );
    expect(await pending).toBe(false);
    expect(document.activeElement).toBe(
      controller.fileNoticeEl.querySelectorAll("button")[0],
    );
    expect(document.activeElement.attrs["aria-disabled"]).toBe("false");
  });
});

test("Undo completion does not steal focus from a new destination", async () => {
  await withFakeDocument(async () => {
    document.body = makeNodeStub("body");
    let complete;
    const controller = trashController(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    controller.loadDir = async () => null;
    controller.fileNoticeEl = makeNodeStub();
    document.body.appendChild(controller.fileNoticeEl);
    const target = makeNodeStub("button");
    document.body.appendChild(target);
    const row = makeNodeStub("button");
    controller.listEl = { querySelector: () => row };
    controller.fileNotice = {
      message: "Moved to Trash.",
      undo: { root: "/allowed", id: trashFixtureItem.id },
      context: controller.fileContext(),
    };
    controller.renderFileNotice();
    controller.fileNoticeEl.querySelectorAll("button")[0].focus();
    const pending = controller.undoDelete();
    target.focus();
    complete(trashResponse({ ok: true }));
    expect(await pending).toBe(true);
    expect(document.activeElement).toBe(target);
  });
});

for (const order of ["success-first", "failure-first"]) {
  test(`overlapping deletes refresh successful A while preserving B's error (${order})`, async () => {
    const pending = new Map();
    let browseCount = 0;
    let firstDeleted = false;
    const controller = trashController((url, init) => {
      if (init?.method === "DELETE") {
        return new Promise((resolve) => {
          pending.set(
            new URL(url, "http://localhost").searchParams.get("path"),
            resolve,
          );
        });
      }
      browseCount += 1;
      return Promise.resolve(
        trashResponse({
          path: "/allowed/project",
          dirs: [],
          files: firstDeleted
            ? [{ name: "second.txt", size: 8 }]
            : [
                { name: "first.txt", size: 7 },
                { name: "second.txt", size: 8 },
              ],
        }),
      );
    });
    controller.setWorkspaceItems("trash-workspace", [
      { name: "first.txt", path: "/allowed/project/first.txt", isDir: false },
      { name: "second.txt", path: "/allowed/project/second.txt", isDir: false },
    ]);
    const first = controller.deleteItem("/allowed/project/first.txt");
    const second = controller.deleteItem("/allowed/project/second.txt");
    const succeedFirst = async () => {
      firstDeleted = true;
      pending.get("/allowed/project/first.txt")(
        trashResponse({ root: "/allowed", trash: trashFixtureItem }),
      );
      expect(await first).toBe(true);
    };
    const failSecond = async () => {
      pending.get("/allowed/project/second.txt")(
        trashResponse({ error: "Second delete failed" }, 500),
      );
      expect(await second).toBe(false);
    };
    if (order === "success-first") {
      await succeedFirst();
      await failSecond();
    } else {
      await failSecond();
      await succeedFirst();
    }
    expect(browseCount).toBe(1);
    expect(
      controller
        .getWorkspaceItems("trash-workspace")
        .filter((item) => !item.isParent)
        .map((item) => item.name),
    ).toEqual(["second.txt"]);
    expect(controller.fileNotice).toEqual({
      error: true,
      message: "Second delete failed",
    });
  });
}

test("navigation away and back still invalidates an older successful delete", async () => {
  let complete;
  const calls = [];
  const controller = trashController((url) => {
    calls.push(url);
    return new Promise((resolve) => {
      complete = resolve;
    });
  });
  const pending = controller.deleteItem("/allowed/project/notes.txt");
  controller.setWorkspacePath("trash-workspace", "/allowed/other");
  controller.setWorkspacePath("trash-workspace", "/allowed/project");
  complete(trashResponse({ root: "/allowed", trash: trashFixtureItem }));
  expect(await pending).toBe(false);
  expect(calls).toHaveLength(1);
  expect(controller.fileNotice).toBeNull();
});

test("a completed restore still refreshes the current folder after closing Trash", async () => {
  let complete;
  let browseCount = 0;
  const controller = trashController((url) => {
    if (url.startsWith("/api/files/trash?"))
      return Promise.resolve(
        trashResponse({ root: "/allowed", items: [trashFixtureItem] }),
      );
    if (url === "/api/files/trash/restore")
      return new Promise((resolve) => {
        complete = resolve;
      });
    browseCount += 1;
    return Promise.resolve(
      trashResponse({
        path: "/allowed/project",
        dirs: [],
        files: [{ name: "notes.txt", size: 7 }],
      }),
    );
  });
  await controller.openTrash();
  const pending = controller.mutateTrashItem("restore", trashFixtureItem);
  controller.closeTrash();
  complete(trashResponse({ ok: true }));
  expect(await pending).toBe(true);
  expect(browseCount).toBe(1);
  expect(controller.trashDialog).toBeNull();
  expect(controller.fileNotice).toBeNull();
});

test("Trash rows show deletion and cleanup eligibility dates without a hard deletion deadline", () => {
  withFakeDocument(() => {
    document.body = makeNodeStub("body");
    const controller = trashController(async () => trashResponse({}));
    const state = {
      context: controller.fileContext(),
      root: "/allowed",
      items: [trashFixtureItem],
      dialog: makeNodeStub(),
      location: makeNodeStub(),
      statusEl: makeNodeStub(),
      errorEl: makeNodeStub(),
      listEl: makeNodeStub(),
      closeButton: makeNodeStub("button"),
      loading: false,
      message: "",
      error: "",
      busy: false,
    };
    controller.trashDialog = state;
    controller.renderTrashDialog(state);
    const detail = state.listEl.querySelectorAll(".file-trash-detail")[0];
    expect(detail.textContent).toContain(
      `Deleted ${new Date(trashFixtureItem.deletedAt).toLocaleString()}`,
    );
    expect(detail.textContent).toContain(
      `Eligible for cleanup from ${new Date(trashFixtureItem.expiresAt).toLocaleString()}`,
    );
    expect(detail.textContent).not.toContain("Deleted automatically");
  });
});

for (const operation of ["restore", "purge"]) {
  test(`reopening Trash during ${operation} blocks duplicates and refreshes after commit`, async () => {
    let finishMutation;
    let committed = false;
    let listCalls = 0;
    let mutationCalls = 0;
    const controller = trashController((url) => {
      if (url.startsWith("/api/files/trash?")) {
        listCalls += 1;
        return Promise.resolve(
          trashResponse({
            root: "/allowed",
            items: committed ? [] : [trashFixtureItem],
          }),
        );
      }
      if (url.startsWith("/api/files/trash/")) {
        mutationCalls += 1;
        return new Promise((resolve) => {
          finishMutation = resolve;
        });
      }
      return Promise.resolve(
        trashResponse({ path: "/allowed/project", dirs: [], files: [] }),
      );
    });
    await controller.openTrash();
    const firstState = controller.trashDialog;
    const pending = controller.mutateTrashItem(
      operation,
      trashFixtureItem,
      firstState,
    );
    controller.closeTrash();
    await controller.openTrash();
    const reopened = controller.trashDialog;
    expect(reopened).not.toBe(firstState);
    expect(reopened.items).toHaveLength(1);
    expect(
      await controller.mutateTrashItem("restore", trashFixtureItem, reopened),
    ).toBe(false);
    expect(
      await controller.mutateTrashItem("purge", trashFixtureItem, reopened),
    ).toBe(false);
    expect(mutationCalls).toBe(1);
    committed = true;
    finishMutation(trashResponse({ ok: true }));
    expect(await pending).toBe(true);
    expect(listCalls).toBe(3);
    expect(controller.trashDialog).toBe(reopened);
    expect(reopened.items).toEqual([]);
    expect(reopened.loading).toBe(false);
    expect(reopened.busy).toBe(false);
  });
}

test("a precommit Trash GET cannot overwrite the newer reconciliation response", async () => {
  let finishMutation;
  let finishOldList;
  let listCalls = 0;
  const controller = trashController((url) => {
    if (url.startsWith("/api/files/trash?")) {
      listCalls += 1;
      if (listCalls === 2)
        return new Promise((resolve) => {
          finishOldList = resolve;
        });
      return Promise.resolve(
        trashResponse({
          root: "/allowed",
          items: listCalls === 1 ? [trashFixtureItem] : [],
        }),
      );
    }
    return new Promise((resolve) => {
      finishMutation = resolve;
    });
  });
  await controller.openTrash();
  const pending = controller.mutateTrashItem("purge", trashFixtureItem);
  controller.closeTrash();
  const reopening = controller.openTrash();
  const reopened = controller.trashDialog;
  finishMutation(trashResponse({ ok: true }));
  expect(await pending).toBe(true);
  expect(reopened.items).toEqual([]);
  finishOldList(trashResponse({ root: "/allowed", items: [trashFixtureItem] }));
  expect(await reopening).toBe(false);
  expect(reopened.items).toEqual([]);
  expect(reopened.loading).toBe(false);
});

test("failed old mutation releases the item for retry from the reopened dialog", async () => {
  let finishMutation;
  let mutationCalls = 0;
  const controller = trashController((url) => {
    if (url.startsWith("/api/files/trash?"))
      return Promise.resolve(
        trashResponse({ root: "/allowed", items: [trashFixtureItem] }),
      );
    mutationCalls += 1;
    if (mutationCalls === 1)
      return new Promise((resolve) => {
        finishMutation = resolve;
      });
    return Promise.resolve(trashResponse({ ok: true }));
  });
  await controller.openTrash();
  const pending = controller.mutateTrashItem("purge", trashFixtureItem);
  controller.closeTrash();
  await controller.openTrash();
  finishMutation(trashResponse({ error: "Retry later" }, 503));
  expect(await pending).toBe(false);
  expect(await controller.mutateTrashItem("purge", trashFixtureItem)).toBe(
    true,
  );
  expect(mutationCalls).toBe(2);
  expect(controller.trashDialog.items).toEqual([]);
});

test("closing and disposing during post-mutation reconciliation cannot resurrect Trash", async () => {
  let finishMutation;
  let finishRefresh;
  let listCalls = 0;
  const controller = trashController((url) => {
    if (url.startsWith("/api/files/trash?")) {
      listCalls += 1;
      if (listCalls === 3)
        return new Promise((resolve) => {
          finishRefresh = resolve;
        });
      return Promise.resolve(
        trashResponse({ root: "/allowed", items: [trashFixtureItem] }),
      );
    }
    return new Promise((resolve) => {
      finishMutation = resolve;
    });
  });
  await controller.openTrash();
  const pending = controller.mutateTrashItem("purge", trashFixtureItem);
  controller.closeTrash();
  await controller.openTrash();
  finishMutation(trashResponse({ ok: true }));
  for (let turn = 0; turn < 6 && !finishRefresh; turn += 1)
    await Promise.resolve();
  expect(typeof finishRefresh).toBe("function");
  controller.dispose();
  finishRefresh(trashResponse({ root: "/allowed", items: [] }));
  expect(await pending).toBe(false);
  expect(controller.trashDialog).toBeNull();
});

test("Trash opened before a pending file deletion commits receives the new item", async () => {
  let complete;
  let deleted = false;
  let listCalls = 0;
  const controller = trashController((url, init) => {
    if (init?.method === "DELETE")
      return new Promise((resolve) => {
        complete = resolve;
      });
    if (url.startsWith("/api/files/trash?")) {
      listCalls += 1;
      return Promise.resolve(
        trashResponse({
          root: "/allowed",
          items: deleted ? [trashFixtureItem] : [],
        }),
      );
    }
    return Promise.resolve(
      trashResponse({ path: "/allowed/project", dirs: [], files: [] }),
    );
  });
  const pending = controller.deleteItem("/allowed/project/notes.txt");
  await controller.openTrash();
  const dialog = controller.trashDialog;
  expect(dialog.items).toEqual([]);
  deleted = true;
  complete(trashResponse({ root: "/allowed", trash: trashFixtureItem }));
  expect(await pending).toBe(true);
  expect(listCalls).toBe(2);
  expect(controller.trashDialog).toBe(dialog);
  expect(dialog.items.map((item) => item.id)).toEqual([trashFixtureItem.id]);
  expect(controller.fileNotice).toBeNull();
});

// --- icons, compact breadcrumbs, row layout ---

test("fileIconName maps folders and common file types to lucide icons", () => {
  expect(fileIconName({ name: "src", isDir: true })).toBe("folder");
  expect(fileIconName({ name: "..", isDir: true, isParent: true })).toBe(
    "folder-up",
  );
  expect(fileIconName({ name: "app.js" })).toBe("file-code");
  expect(fileIconName({ name: "server.TS" })).toBe("file-code");
  expect(fileIconName({ name: "package.json" })).toBe("file-json");
  expect(fileIconName({ name: "config.yaml" })).toBe("file-json");
  expect(fileIconName({ name: "README.md" })).toBe("file-text");
  expect(fileIconName({ name: "logo.svg" })).toBe("image");
  expect(fileIconName({ name: "release.tar.gz" })).toBe("archive");
  expect(fileIconName({ name: "deploy.sh" })).toBe("terminal");
  expect(fileIconName({ name: "Makefile" })).toBe("terminal");
  expect(fileIconName({ name: "Dockerfile" })).toBe("file-code");
  expect(fileIconName({ name: "LICENSE" })).toBe("file");
  expect(fileIconName({ name: ".bashrc" })).toBe("terminal");
  expect(fileIconName(null)).toBe("file");
});

test("compactBreadcrumbs keeps the root and the deepest crumbs", () => {
  const crumbs = breadcrumbSegments("/r/a/b/c/d", "/r");
  expect(compactBreadcrumbs(crumbs, 4).map((crumb) => crumb.label)).toEqual([
    "r",
    "…",
    "c",
    "d",
  ]);
  const hidden = compactBreadcrumbs(crumbs, 4)[1];
  expect(hidden.ellipsis).toBe(true);
  expect(hidden.path).toBe("/r/a/b");
  expect(compactBreadcrumbs(crumbs.slice(0, 3), 4)).toEqual(crumbs.slice(0, 3));
  expect(compactBreadcrumbs([], 4)).toEqual([]);
});

test("rows use a lucide icon and icon-only actions beside the filename", () => {
  withFakeDocument(() => {
    const controller = interactiveExplorer();
    controller.onOpenFile = () => {};
    controller.renderList();
    const row = controller.listEl.querySelectorAll(".file-item")[0];
    const icon = row.querySelectorAll(".file-icon")[0];
    expect(icon.attrs["aria-hidden"]).toBe("true");
    expect(icon.children[0].tagName).toBe("I");
    expect(icon.children[0].attrs["data-lucide"]).toBe("file-text");
    const name = row.querySelectorAll(".file-open")[0];
    expect(name.textContent).toBe("alpha.txt");
    const actions = row.querySelectorAll(".file-actions")[0];
    expect(row.children.indexOf(actions)).toBeGreaterThan(
      row.children.indexOf(name),
    );
    const buttons = actions.children;
    expect(buttons.map((button) => button.dataset.explorerAction)).toEqual([
      "edit",
      "download",
      "rename",
      "delete",
    ]);
    for (const button of buttons) {
      expect(button.textContent || "").toBe("");
      expect(button.children[0].tagName).toBe("I");
      expect(button.title).toBeTruthy();
    }
    expect(buttons[0].attrs["aria-label"]).toBe("Edit alpha.txt");
    expect(buttons[3].attrs["aria-label"]).toBe("Delete alpha.txt");
  });
});

test("deep breadcrumbs collapse their middle into one ellipsis", () => {
  withFakeDocument(() => {
    const controller = interactiveExplorer();
    controller.setWorkspacePath("keyboard-workspace", "/workspace/a/b/c/d");
    const buttons = controller.breadcrumbEl.querySelectorAll("button");
    expect(buttons.map((button) => button.textContent)).toEqual([
      "workspace",
      "c",
      "d",
    ]);
    const ellipsis = controller.breadcrumbEl.querySelectorAll(
      ".file-breadcrumb-ellipsis",
    );
    expect(ellipsis).toHaveLength(1);
    expect(ellipsis[0].title).toBe("/workspace/a/b");
  });
});

test("rows clone one cached lucide SVG per icon name instead of placeholders", () => {
  const hadWindow = "window" in globalThis;
  const previousWindow = globalThis.window;
  const built = [];
  let scans = 0;
  const node = (name) => [["path", { d: name }]];
  globalThis.window = {
    lucide: {
      icons: {
        FileText: node("file-text"),
        SquarePen: node("square-pen"),
        Download: node("download"),
        TextCursorInput: node("text-cursor-input"),
        Trash2: node("trash-2"),
      },
      createElement(iconNode, attrs) {
        built.push(attrs["data-lucide"]);
        const svg = makeNodeStub("svg");
        Object.assign(svg.attrs, attrs);
        svg.cloneNode = () => {
          const copy = makeNodeStub("svg");
          Object.assign(copy.attrs, attrs);
          copy.isClone = true;
          return copy;
        };
        return svg;
      },
      createIcons() {
        scans += 1;
      },
    },
  };
  try {
    withFakeDocument(() => {
      const controller = interactiveExplorer();
      controller.onOpenFile = () => {};
      controller.renderList();
      // Earlier lucide-less renders may have left placeholders pending; the
      // first render with lucide hydrates them once. After that, none.
      scans = 0;
      controller.renderList();
      const rows = controller.listEl.querySelectorAll(".file-item");
      expect(rows.length).toBe(2);
      for (const row of rows) {
        const icon = row.querySelectorAll(".file-icon")[0].children[0];
        expect(icon.tagName).toBe("SVG");
        expect(icon.isClone).toBe(true);
        expect(icon.attrs["data-lucide"]).toBe("file-text");
        expect(icon.attrs.class).toBe("lucide lucide-file-text");
        expect(icon.attrs["aria-hidden"]).toBe("true");
        const actions = row.querySelectorAll(".file-actions")[0].children;
        expect(actions.map((button) => button.children[0].tagName)).toEqual([
          "SVG",
          "SVG",
          "SVG",
          "SVG",
        ]);
      }
      // Each icon is built once, however many rows and re-renders use it.
      expect(built.sort()).toEqual(
        ["download", "file-text", "square-pen", "text-cursor-input", "trash-2"].sort(),
      );
      // Nothing was left as a placeholder, so no createIcons DOM scan ran.
      expect(scans).toBe(0);
    });
  } finally {
    if (hadWindow) globalThis.window = previousWindow;
    else delete globalThis.window;
  }
});

test("a Trash item in the error state shows its reason and offers only permanent deletion", () => {
  withFakeDocument(() => {
    document.body = makeNodeStub("body");
    const controller = trashController(async () => trashResponse({}));
    const broken = {
      ...trashFixtureItem,
      id: "trash_broken",
      status: "error",
      lastError: "trash_identity_changed",
    };
    const state = {
      context: controller.fileContext(),
      root: "/allowed",
      items: [broken],
      dialog: makeNodeStub(),
      location: makeNodeStub(),
      statusEl: makeNodeStub(),
      errorEl: makeNodeStub(),
      listEl: makeNodeStub(),
      closeButton: makeNodeStub("button"),
      loading: false,
      message: "",
      error: "",
      busy: false,
    };
    controller.trashDialog = state;
    controller.renderTrashDialog(state);
    const detail = state.listEl.querySelectorAll(".file-trash-detail")[0];
    expect(detail.textContent).toContain("Cannot be restored");
    expect(detail.textContent).toContain("trash_identity_changed");
    const actions = state.listEl
      .querySelectorAll("button")
      .map((button) => button.dataset.trashAction);
    expect(actions).toEqual(["purge"]);
  });
});

// Per-user isolation (plan slice I12): when GET /api/foundation/status lists
// uploads with a size limit, a file over it is explained at once through the
// explorer's own failure notice, and nothing is sent.
test("an upload over the limit the status lists is explained and not sent", async () => {
  const AccessDenied = require("./access-denied");
  const calls = [];
  const alerts = [];
  const controller = new FileExplorerController({
    fetchImpl: async (url) => {
      calls.push(String(url));
      return { ok: true, json: async () => ({ ok: true, path: "/r/a.txt", dirs: [] }) };
    },
    alertImpl: (message) => alerts.push(message),
  });
  const big = new File([new Uint8Array(3 * 1024 * 1024)], "big.bin");
  AccessDenied.setUnavailableSurfaces([
    { surface: "upload", reason: "os_isolation_pending", limitBytes: 2 * 1024 * 1024 },
  ]);
  try {
    expect(await controller.uploadFiles([big], "/r", "w1")).toBe(false);
    expect(calls).toEqual([]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/larger than 2 MB/);
  } finally {
    AccessDenied.setUnavailableSurfaces([]);
  }
  // Nothing listed (isolation off): the same file is sent as before.
  await controller.uploadFiles([big], "/r", "w1");
  expect(calls[0]).toStartWith("/api/files/upload?path=");
  expect(alerts).toHaveLength(1);
});

test("a ready Trash row that carries the reason of a failed restore shows it in a plain sentence", () => {
  const view = describeTrashItem({
    ...trashFixtureItem,
    status: "ready",
    lastError: "restore_not_found",
  });
  expect(view.broken).toBe(false);
  expect(view.reason).toContain("most often the folder it came from");
  expect(view.code).toBe("restore_not_found");
  expect(view.operations.map(([operation]) => operation)).toEqual([
    "restore",
    "purge",
  ]);
  // A row without a stored reason shows none.
  expect(describeTrashItem(trashFixtureItem).reason).toBeNull();
  expect(describeTrashItem(trashFixtureItem).code).toBeNull();
});

test("every reason code the Trash can show reads as a sentence, and the code stays beside it", () => {
  const codes = {
    ready: [
      "restore_collision",
      "restore_not_found",
      "restore_permission",
      "restore_io_error",
      "restore_failed",
      "purge_permission",
      "purge_io_error",
      "purge_not_found",
      "purge_failed",
      "purge_source_remained",
      "something_new",
    ],
    error: [
      "purge_permission",
      "purge_io_error",
      "purge_identity_changed",
      "trash_identity_changed",
      "trash_missing",
      "restored_identity_changed",
      "trash_collision",
      "source_identity_changed",
      "source_missing",
      "move_permission",
      "move_not_found",
      "move_io_error",
      "move_failed",
      "something_new",
    ],
  };
  for (const [status, list] of Object.entries(codes)) {
    for (const lastError of list) {
      const view = describeTrashItem({ ...trashFixtureItem, status, lastError });
      expect(view.code).toBe(lastError);
      expect(typeof view.reason).toBe("string");
      expect(view.reason).toMatch(/^[A-Z][^_]*\.$/);
    }
  }
  expect(
    describeTrashItem({
      ...trashFixtureItem,
      status: "error",
      lastError: "purge_permission",
    }).reason,
  ).toContain("read-only or belongs to another account");
  expect(
    describeTrashItem({ ...trashFixtureItem, status: "error", lastError: null })
      .reason,
  ).toBe("Cannot be restored. You can still delete it permanently.");
});

test("a Trash row whose file never moved says so and only closes its record", () => {
  for (const lastError of [
    "move_permission",
    "source_identity_changed",
    "source_missing",
    "trash_collision",
  ]) {
    const view = describeTrashItem({
      ...trashFixtureItem,
      status: "error",
      lastError,
    });
    expect(view.neverMoved).toBe(true);
    expect(view.reason).toStartWith("Not moved to Trash");
    expect(view.reason).not.toContain("restore");
    expect(view.operations).toEqual([["purge", "Remove from list"]]);
    expect(view.purgeConfirm).toContain("Nothing in your folders is touched.");
    expect(view.purgeDone).toBe("Record removed.");
  }
  const moved = describeTrashItem({
    ...trashFixtureItem,
    status: "error",
    lastError: "trash_identity_changed",
  });
  expect(moved.neverMoved).toBe(false);
  expect(moved.operations).toEqual([["purge", "Delete permanently"]]);
  expect(moved.purgeConfirm).toContain("This cannot be undone");
});

test("a failed restore reloads Trash so the row shows its stored reason, and the error stays", async () => {
  let restored = false;
  const controller = trashController(async (url) => {
    if (url.startsWith("/api/files/trash?"))
      return trashResponse({
        root: "/allowed",
        items: [
          restored
            ? { ...trashFixtureItem, lastError: "restore_not_found" }
            : trashFixtureItem,
        ],
      });
    if (url === "/api/files/trash/restore") {
      restored = true;
      return trashResponse(
        { error: "Trash operation failed", reason: "not_found" },
        404,
      );
    }
    return trashResponse({ path: "/allowed/project", dirs: [], files: [] });
  });
  await controller.openTrash();
  const state = controller.trashDialog;
  expect(
    await controller.mutateTrashItem("restore", state.items[0], state),
  ).toBe(false);
  expect(state.items).toHaveLength(1);
  expect(state.items[0].lastError).toBe("restore_not_found");
  expect(state.error).toBe("Trash operation failed");
  expect(state.busy).toBe(false);
  expect(state.loading).toBe(false);
});

test("the Trash dialog shows a ready row's stored reason with its code, and a never-moved row's own action", () => {
  withFakeDocument(() => {
    document.body = makeNodeStub("body");
    const controller = trashController(async () => trashResponse({}));
    const state = {
      context: controller.fileContext(),
      root: "/allowed",
      items: [
        { ...trashFixtureItem, id: "trash_ready_reason", lastError: "restore_not_found" },
        {
          ...trashFixtureItem,
          id: "trash_not_moved",
          status: "error",
          lastError: "move_permission",
        },
      ],
      dialog: makeNodeStub(),
      location: makeNodeStub(),
      statusEl: makeNodeStub(),
      errorEl: makeNodeStub(),
      listEl: makeNodeStub(),
      closeButton: makeNodeStub("button"),
      loading: false,
      message: "",
      error: "",
      busy: false,
    };
    controller.trashDialog = state;
    controller.renderTrashDialog(state);
    const [ready, notMoved] = state.listEl.children;
    const readyText = ready
      .querySelectorAll(".file-trash-detail")
      .map((entry) => entry.textContent);
    expect(readyText[0]).toStartWith("Deleted ");
    expect(readyText[1]).toContain("most often the folder it came from");
    expect(readyText[1]).toContain("(restore_not_found)");
    expect(
      ready.querySelectorAll("button").map((button) => button.textContent),
    ).toEqual(["Restore", "Delete permanently"]);
    const notMovedText = notMoved
      .querySelectorAll(".file-trash-detail")
      .map((entry) => entry.textContent);
    expect(notMovedText).toHaveLength(1);
    expect(notMovedText[0]).toStartWith("Not moved to Trash");
    expect(notMovedText[0]).toContain("(move_permission)");
    expect(
      notMoved.querySelectorAll("button").map((button) => [
        button.dataset.trashAction,
        button.textContent,
      ]),
    ).toEqual([["purge", "Remove from list"]]);
  });
});

test("removing a never-moved Trash record asks in its own words and reports it", async () => {
  const confirmations = [];
  const notMoved = {
    ...trashFixtureItem,
    status: "error",
    lastError: "source_identity_changed",
  };
  const controller = trashController(
    async (url) => {
      if (url.startsWith("/api/files/trash?"))
        return trashResponse({ root: "/allowed", items: [notMoved] });
      return trashResponse({ ok: true, item: { ...notMoved, status: "purged" } });
    },
    (message) => {
      confirmations.push(message);
      return true;
    },
  );
  await controller.openTrash();
  const state = controller.trashDialog;
  expect(await controller.mutateTrashItem("purge", notMoved, state)).toBe(true);
  expect(confirmations[0]).toContain("Nothing in your folders is touched.");
  expect(confirmations[0]).not.toContain("This cannot be undone");
  expect(state.message).toBe("Record removed.");
  expect(state.items).toEqual([]);
});

test("a move_not_found row, whose file can still be in its folder, does not say it is gone", () => {
  const view = describeTrashItem({
    ...trashFixtureItem,
    status: "error",
    lastError: "move_not_found",
  });
  expect(view.reason).not.toContain("no longer in its folder");
  expect(view.reason).toContain("Look for it in its folder");
  expect(view.operations).toEqual([["purge", "Remove from list"]]);
});

test("reasons that need their own words get them instead of the generic sentence", () => {
  const reasonOf = (status, lastError) =>
    describeTrashItem({ ...trashFixtureItem, status, lastError }).reason;
  expect(reasonOf("ready", "restore_identity_changed")).toContain(
    "changed while it was being put back",
  );
  expect(reasonOf("ready", "purge_isolation_busy")).toContain(
    "was busy, and nothing was deleted",
  );
  expect(reasonOf("ready", "purge_broker_unavailable")).toContain(
    "could not be reached, and nothing was deleted",
  );
  expect(reasonOf("error", "trash_missing")).toContain(
    "it may have been put back already",
  );
});

test("Remove from list keeps the neutral button style; Delete permanently stays red", () => {
  withFakeDocument(() => {
    document.body = makeNodeStub("body");
    const controller = trashController(async () => trashResponse({}));
    const state = {
      context: controller.fileContext(),
      root: "/allowed",
      items: [
        {
          ...trashFixtureItem,
          id: "trash_never_moved",
          status: "error",
          lastError: "move_permission",
        },
        {
          ...trashFixtureItem,
          id: "trash_changed",
          status: "error",
          lastError: "trash_identity_changed",
        },
      ],
      dialog: makeNodeStub(),
      location: makeNodeStub(),
      statusEl: makeNodeStub(),
      errorEl: makeNodeStub(),
      listEl: makeNodeStub(),
      closeButton: makeNodeStub("button"),
      loading: false,
      message: "",
      error: "",
      busy: false,
    };
    controller.trashDialog = state;
    controller.renderTrashDialog(state);
    const [neverMoved, changed] = state.listEl.children.map(
      (row) => row.querySelectorAll("button")[0],
    );
    expect(neverMoved.textContent).toBe("Remove from list");
    expect(neverMoved.className).toBe("btn");
    expect(changed.textContent).toBe("Delete permanently");
    expect(changed.className).toBe("btn danger");
  });
});

test("a failed restore shows its row's sentence above the list and in the Undo notice, or the generic line without one", async () => {
  const failedItem = {
    ...trashFixtureItem,
    status: "ready",
    lastError: "restore_not_found",
  };
  const sentence = describeTrashItem(failedItem).text;
  let answerItem = true;
  const controller = trashController(async (url, init) => {
    if (init?.method === "DELETE")
      return trashResponse({ root: "/allowed", trash: trashFixtureItem });
    if (url === "/api/files/trash/restore")
      return trashResponse(
        {
          error: "Trash operation failed",
          reason: "not_found",
          ...(answerItem ? { item: failedItem } : {}),
        },
        404,
      );
    if (url.startsWith("/api/files/trash?"))
      return trashResponse({ root: "/allowed", items: [failedItem] });
    return trashResponse({ path: "/allowed/project", dirs: [], files: [] });
  });
  await controller.deleteItem("/allowed/project/notes.txt");
  expect(await controller.undoDelete()).toBe(false);
  expect(controller.fileNotice.message).toBe(sentence);
  expect(sentence).toContain("(restore_not_found)");

  await controller.openTrash();
  const state = controller.trashDialog;
  expect(
    await controller.mutateTrashItem("restore", state.items[0], state),
  ).toBe(false);
  expect(state.error).toBe(sentence);

  answerItem = false;
  expect(
    await controller.mutateTrashItem("restore", state.items[0], state),
  ).toBe(false);
  expect(state.error).toBe("Trash operation failed");
  expect(trashFailureText({}, "Could not restore the Trash item.")).toBe(
    "Could not restore the Trash item.",
  );
});


// ── Audit item R6: an upload onto a taken name asks, never overwrites ───────

test("an upload answer decides: done, ask, retry with the remembered choice, skip, or fail", () => {
  const taken = { reason: "upload_exists", choices: ["keep_both", "replace"] };
  const folder = { reason: "upload_exists", existingKind: "dir", choices: ["keep_both"] };
  expect(uploadConflictStep(200, { ok: true })).toEqual({ action: "done" });
  expect(uploadConflictStep(409, taken)).toEqual({ action: "ask" });
  expect(uploadConflictStep(409, taken, "replace")).toEqual({ action: "retry", choice: "replace" });
  expect(uploadConflictStep(409, taken, "skip")).toEqual({ action: "skip" });
  // A remembered "replace" does not fit a folder: ask instead.
  expect(uploadConflictStep(409, folder, "replace")).toEqual({ action: "ask" });
  // A choice that was sent and met a taken name again: stop and say so.
  expect(uploadConflictStep(409, taken, null, "keep_both")).toEqual({ action: "fail" });
  expect(uploadConflictStep(409, folder, null, "replace")).toEqual({ action: "ask" });
  expect(uploadConflictStep(413, { error: "too large" })).toEqual({ action: "fail" });
});

test("the upload question names the file, offers the two choices and Cancel, and the checkbox only when more files follow", () => {
  const q = uploadConflictQuestion(
    { name: "notes.txt", choices: ["keep_both", "replace"] },
    2,
  );
  expect(q.title).toBe("This file already exists");
  expect(q.message).toBe('"notes.txt" is already in this folder.');
  expect(q.choices.map((c) => c.id)).toEqual(["replace", "keep_both"]);
  expect(q.choices.map((c) => c.label)).toEqual(["Replace, old one to Trash", "Keep both"]);
  expect(q.details.join(" ")).toContain('"notes (1).txt"');
  expect(q.details.join(" ")).toContain("goes to the Trash");
  expect(q.checkbox.label).toContain("other files in this upload");
  expect(uploadConflictQuestion({ name: "a.txt", choices: ["keep_both", "replace"] }, 0).checkbox).toBeNull();
  const folder = uploadConflictQuestion({ name: "build", existingKind: "dir", choices: ["keep_both"] });
  expect(folder.choices.map((c) => c.id)).toEqual(["keep_both"]);
});

test("the notice after an upload says what was renamed, replaced or left out", () => {
  expect(
    uploadOutcomeMessage([
      { name: "a.txt", savedAs: "a.txt", state: "new" },
      { name: "b.txt", savedAs: "b (1).txt", state: "kept_both" },
      { name: "c.txt", savedAs: "c.txt", state: "replaced" },
      { name: "d.txt", state: "skipped" },
    ]),
  ).toBe(
    '"b.txt" was saved as "b (1).txt". "c.txt" was replaced; the old one is in the Trash. Not uploaded, because the name is taken: "d.txt".',
  );
  expect(uploadOutcomeMessage([{ name: "a.txt", savedAs: "a.txt", state: "new" }])).toBe("");
});

function uploadServer(taken) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push(String(url));
    if (String(url).startsWith("/api/files/upload")) {
      const params = new URL(String(url), "http://x").searchParams;
      const name = opts.body.get("file").name;
      const choice = params.get("onExists");
      if (taken.has(name) && !choice)
        return {
          ok: false,
          status: 409,
          json: async () => ({ reason: "upload_exists", name, choices: ["keep_both", "replace"], error: "taken" }),
        };
      const savedAs = choice === "keep_both" ? name.replace(".", " (1).") : name;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, name: savedAs, ...(choice === "replace" ? { replaced: true } : {}) }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ dirs: [], files: [] }) };
  };
  return { calls, fetchImpl };
}

test("an upload asks once with 'the same for the rest' and sends that choice for every taken name", async () => {
  const { calls, fetchImpl } = uploadServer(new Set(["a.txt", "c.txt"]));
  const questions = [];
  const controller = new FileExplorerController({
    fetchImpl,
    alertImpl: (m) => {
      throw new Error(`unexpected alert: ${m}`);
    },
    choiceImpl: async (q) => {
      questions.push(q);
      return { choice: "keep_both", checked: true, value: "" };
    },
  });
  const files = [new File(["1"], "a.txt"), new File(["2"], "b.txt"), new File(["3"], "c.txt")];
  expect(await controller.uploadFiles(files, "/r", "w1")).toBe(true);
  expect(questions).toHaveLength(1);
  const uploads = calls.filter((u) => u.startsWith("/api/files/upload"));
  expect(uploads.map((u) => new URL(u, "http://x").searchParams.get("onExists"))).toEqual([
    null,
    "keep_both",
    null,
    null,
    "keep_both",
  ]);
  expect(controller.lastUploadOutcomes.map((o) => o.state)).toEqual(["kept_both", "new", "kept_both"]);
});

test("Cancel uploads nothing for that file and never sends a choice", async () => {
  const { calls, fetchImpl } = uploadServer(new Set(["a.txt"]));
  const controller = new FileExplorerController({
    fetchImpl,
    alertImpl: () => {},
    choiceImpl: async () => ({ choice: null, checked: false, value: "" }),
  });
  expect(await controller.uploadFiles([new File(["1"], "a.txt")], "/r", "w1")).toBe(true);
  const uploads = calls.filter((u) => u.startsWith("/api/files/upload"));
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).not.toContain("onExists");
  expect(controller.lastUploadOutcomes).toEqual([{ name: "a.txt", state: "skipped" }]);
});

test("Replace is sent only after the person picked it", async () => {
  const { calls, fetchImpl } = uploadServer(new Set(["a.txt"]));
  const controller = new FileExplorerController({
    fetchImpl,
    alertImpl: () => {},
    choiceImpl: async () => ({ choice: "replace", checked: false, value: "" }),
  });
  await controller.uploadFiles([new File(["1"], "a.txt")], "/r", "w1");
  const uploads = calls.filter((u) => u.startsWith("/api/files/upload"));
  expect(uploads.map((u) => new URL(u, "http://x").searchParams.get("onExists"))).toEqual([null, "replace"]);
  expect(controller.lastUploadOutcomes[0].state).toBe("replaced");
});


// M8: a refusal in the Files panel is one plain sentence, with the answer's
// status, never the route's bare words or a code.
test("a refused rename says why in plain words, not the route's bare words", async () => {
  const alerts = [];
  const fetchImpl = async (url) => {
    if (url.includes("/api/browse")) {
      return { ok: true, json: async () => ({ path: "/srv/project", dirs: [], files: [] }) };
    }
    return {
      ok: false,
      status: 409,
      json: async () => ({ error: "Failed to rename", reason: "exists" }),
    };
  };
  const controller = new FileExplorerController({
    viewport: { innerWidth: 1280 },
    fetchImpl,
    promptImpl: () => "taken.txt",
    alertImpl: (text) => alerts.push(text),
  });
  controller.openForWorkspace("ws-a", "/srv/project");
  controller.store.setWorkspacePath("ws-a", "/srv/project");
  const item = { path: "/srv/project/old.txt", name: "old.txt", isDir: false };
  expect(await controller.renameItem(item, "ws-a")).toBe(false);
  expect(alerts).toEqual(["A file or folder with that name already exists. Choose another name."]);
});

test("a busy server (429) on a new folder is explained by its status", async () => {
  const alerts = [];
  const fetchImpl = async (url) => {
    if (url.includes("/api/browse")) {
      return { ok: true, json: async () => ({ path: "/srv/project", dirs: [], files: [] }) };
    }
    return {
      ok: false,
      status: 429,
      json: async () => ({ error: "Failed to create directory", reason: "isolation_busy" }),
    };
  };
  const controller = new FileExplorerController({
    viewport: { innerWidth: 1280 },
    fetchImpl,
    promptImpl: () => "new-folder",
    alertImpl: (text) => alerts.push(text),
  });
  controller.openForWorkspace("ws-a", "/srv/project");
  controller.store.setWorkspacePath("ws-a", "/srv/project");
  expect(await controller.createFolder("/srv/project", "new-folder", "ws-a")).toBe(false);
  expect(alerts).toEqual([
    "The server is busy with too many requests right now. Wait a moment, then try again.",
  ]);
});


// --- Item: a file opened from the Files sheet opens in view (phone walk 2) ---
// app.js methods read out of the file and run against stand-ins, like the
// other app.js tests (see refusal-surfaces.test.js).
const APP_SOURCE = readFileSync(join(import.meta.dir, "app.js"), "utf8");

function appMethodSource(name) {
  const start = APP_SOURCE.search(new RegExp("\\n  (async )?" + name + "\\("));
  if (start < 0) throw new Error("no method " + name);
  const open = APP_SOURCE.indexOf(") {\n", start) + 2;
  let depth = 0;
  for (let i = open; i < APP_SOURCE.length; i++) {
    if (APP_SOURCE[i] === "{") depth++;
    else if (APP_SOURCE[i] === "}") {
      depth--;
      if (depth === 0) return APP_SOURCE.slice(start + 1, i + 1);
    }
  }
  throw new Error("unbalanced " + name);
}

function editorHost({ windowed, shown = true }) {
  const modal = {
    classList: { contains: () => false },
    parentElement: { classList: { contains: () => false } },
  };
  const globals = {
    document: { getElementById: (id) => (id === "file-editor-modal" ? modal : null) },
    window: {},
  };
  const names = [
    "openFileInEditor",
    "releaseSurfaceWindowContent",
    "closeFileExplorer",
    "getRightSurface",
  ];
  const body = "return ({\n" + names.map(appMethodSource).join(",\n") + "\n});";
  const methods = new Function(...Object.keys(globals), body)(
    ...Object.values(globals),
  );
  const host = Object.assign(methods, {
    opened: [],
    windows: [],
    fileExplorer: {
      isOpen: true,
      close() {
        this.isOpen = false;
      },
    },
    fileEditor: {
      open: async (path) => {
        host.opened.push(path);
        return shown;
      },
      close() {},
    },
    surfaceWindowManager: { close() {} },
    isWindowedSurfaces: () => windowed,
    openSurfaceWindow: async (id) => {
      host.windows.push(id);
      return { setTitle() {} };
    },
    syncSurfaceButtonState() {},
  });
  return host;
}

test("as sheets (phones), opening a file from Files closes the Files sheet so the editor is in view", async () => {
  const host = editorHost({ windowed: false });
  await host.openFileInEditor("/r/demo/README.md");
  expect(host.opened).toEqual(["/r/demo/README.md"]);
  expect(host.fileExplorer.isOpen).toBe(false);
});

test("as desktop windows, opening a file leaves the Files window open", async () => {
  const host = editorHost({ windowed: true });
  await host.openFileInEditor("/r/demo/README.md");
  expect(host.windows).toEqual(["editor"]);
  expect(host.fileExplorer.isOpen).toBe(true);
});

test("a file the editor did not show gets no window title and closes nothing", async () => {
  for (const windowed of [true, false]) {
    const host = editorHost({ windowed, shown: false });
    await host.openFileInEditor("/r/demo/README.md");
    expect(host.opened).toEqual(["/r/demo/README.md"]);
    expect(host.windows).toEqual([]);
    expect(host.fileExplorer.isOpen).toBe(true);
  }
});


// --- Item: the Files breadcrumb covers every folder Files can show (phone walk 8) ---
test("breadcrumbRootFor starts at the deepest allowed root that holds the path", () => {
  expect(breadcrumbRootFor("/r/demo/docs", ["/r"], "/r/demo/docs/deep")).toBe("/r");
  expect(breadcrumbRootFor("/r/demo", ["/other", "/r", "/r/demo"], null)).toBe("/r/demo");
  expect(breadcrumbRootFor("/r", ["/r/"], null)).toBe("/r/");
  // A sibling with the same prefix is not inside the root.
  expect(breadcrumbRootFor("/r2/x", ["/r"], null)).toBe("/r2/x");
  expect(breadcrumbRootFor("/r/x", ["/"], null)).toBe("/");
});

test("breadcrumbRootFor without known roots uses the first folder while inside it, else the path", () => {
  expect(breadcrumbRootFor("/w/a/b", null, "/w/a")).toBe("/w/a");
  expect(breadcrumbRootFor("/w", null, "/w/a")).toBe("/w");
  expect(breadcrumbRootFor("/w", [], "")).toBe("/w");
  expect(breadcrumbRootFor("", ["/w"], "/w")).toBe("");
});

test("the breadcrumb stays filled after going up out of the folder Files first opened in", () => {
  withFakeDocument(() => {
    document.body = makeNodeStub("body");
    const controller = new FileExplorerController();
    controller.breadcrumbEl = makeNodeStub();
    document.body.appendChild(controller.breadcrumbEl);
    controller.getAllowedRoots = () => ["/r"];
    controller.openForWorkspace("ws", "/r/demo/docs");
    controller.setWorkspacePath("ws", "/r/demo");
    controller.renderBreadcrumb();
    const labels = controller.breadcrumbEl
      .querySelectorAll("button")
      .map((button) => button.textContent);
    expect(labels).toEqual(["r", "demo"]);
  });
});
