import { expect, test } from "bun:test";

const { createSettingsStore } = require("./settings-store.js");
const {
  createSettingsListStorage,
  importBrowserListsOnce,
  LEGACY_BROWSER_LIST_KEYS,
  normalizeSavedCommands,
  normalizeRecentFolders,
} = require("./person-lists.js");
const { createSavedCommandsStore } = require("./palette-providers.js");
const {
  loadRecentWorkspaceEntries,
  saveRecentWorkspaceEntries,
} = require("./navigation-surface.js");

// Audit row M6 in the page: saved commands and recent folders belong to the
// signed-in person (they live in the person's settings on the server), so two
// people who use one browser never see each other's lists, and the lists the
// browser held before go to exactly one person, once.

function createFakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    keys: () => [...map.keys()],
  };
}

function createFakeScheduler() {
  const pending = [];
  return {
    schedule(fn) {
      pending.push(fn);
      return pending.length - 1;
    },
    cancel(id) {
      pending[id] = null;
    },
  };
}

// One server holding each person's settings; fetchAs(person) is that
// person's signed-in browser session. owner is the server's opaque tag.
function createFakeServer() {
  const people = new Map();
  let down = false;
  const settingsOf = (who) => {
    if (!people.has(who)) people.set(who, {});
    return people.get(who);
  };
  return {
    settingsOf,
    setDown(value) {
      down = value;
    },
    fetchAs(who) {
      return async (url, options = {}) => {
        if (down) throw new Error("network down");
        const settings = settingsOf(who);
        if (options.method === "PUT") {
          const entries = JSON.parse(options.body).settings;
          for (const [key, value] of Object.entries(entries)) {
            if (value === null) delete settings[key];
            else settings[key] = value;
          }
        }
        return new Response(
          JSON.stringify({ settings: { ...settings }, owner: `tag-${who}` }),
          { status: 200 },
        );
      };
    },
  };
}

async function openTab({ server, who, browser, tab }) {
  const store = createSettingsStore({
    fetchImpl: server.fetchAs(who),
    storage: browser,
    tabStorage: tab,
    scheduler: createFakeScheduler(),
  });
  await store.load();
  await importBrowserListsOnce(browser, store);
  const lists = createSettingsListStorage(store);
  return {
    store,
    commands: createSavedCommandsStore(lists),
    recent: () => loadRecentWorkspaceEntries(lists),
    saveRecent: (entries) => saveRecentWorkspaceEntries(lists, entries),
  };
}

const LEGACY_COMMANDS = "deckterm-saved-commands";
const LEGACY_RECENT = "deckterm.recentWorkspaces.v1";

test("two people on one browser do not see each other's saved commands or recent folders", async () => {
  const server = createFakeServer();
  // What one shared browser held before this release.
  const browser = createFakeStorage({
    [LEGACY_COMMANDS]: JSON.stringify([{ name: "deploy", command: "git push" }]),
    [LEGACY_RECENT]: JSON.stringify([{ cwd: "/srv/a", label: "a", lastUsedAt: 1 }]),
  });

  // The first person to open DeckTerm in this browser gets the browser's lists.
  const ann = await openTab({ server, who: "ann", browser, tab: createFakeStorage() });
  expect(ann.commands.list()).toEqual([{ name: "deploy", command: "git push" }]);
  expect(ann.recent().map((entry) => entry.cwd)).toEqual(["/srv/a"]);
  expect(server.settingsOf("ann")["palette.savedCommands"]).toEqual([
    { name: "deploy", command: "git push" },
  ]);
  // ...and the browser no longer holds them for anybody else.
  expect(browser.getItem(LEGACY_COMMANDS)).toBeNull();
  expect(browser.getItem(LEGACY_RECENT)).toBeNull();

  // The second person on the same browser starts with empty lists.
  const ben = await openTab({ server, who: "ben", browser, tab: createFakeStorage() });
  expect(ben.commands.list()).toEqual([]);
  expect(ben.recent()).toEqual([]);
  expect(ben.commands.save("mine", "ls -la")).toBe(true);
  ben.saveRecent([{ cwd: "/srv/b", label: "b", lastUsedAt: 2 }]);
  await ben.store.flush();
  expect(server.settingsOf("ben")["palette.savedCommands"]).toEqual([
    { name: "mine", command: "ls -la" },
  ]);

  // The first person comes back: only their own lists.
  const annAgain = await openTab({ server, who: "ann", browser, tab: createFakeStorage() });
  expect(annAgain.commands.list()).toEqual([{ name: "deploy", command: "git push" }]);
  expect(annAgain.recent().map((entry) => entry.cwd)).toEqual(["/srv/a"]);
  // Nothing of either list is left in the browser outside the settings copy.
  expect(browser.getItem(LEGACY_COMMANDS)).toBeNull();
  expect(browser.getItem(LEGACY_RECENT)).toBeNull();
});

test("offline, the browser copy shows the lists only in a tab of the person they belong to", async () => {
  const server = createFakeServer();
  const browser = createFakeStorage();
  const annTab = createFakeStorage();
  const ann = await openTab({ server, who: "ann", browser, tab: annTab });
  ann.commands.save("deploy", "git push");
  ann.store.set("dock.height", 40);
  await ann.store.flush();

  server.setDown(true);
  // A new tab on the same browser while the server cannot be reached: we
  // cannot tell who is at the keyboard, so the lists are left out; ordinary
  // settings are used from the copy as before.
  const unknown = await openTab({ server, who: "ben", browser, tab: createFakeStorage() });
  expect(unknown.commands.list()).toEqual([]);
  expect(unknown.store.get("palette.savedCommands")).toBeUndefined();
  expect(unknown.store.get("dock.height")).toBe(40);

  // A list that tab writes is never offered to anybody offline later, not
  // even to the person whose tab last loaded from the server.
  unknown.commands.save("ben-secret", "echo hi");
  const annOffline = await openTab({ server, who: "ann", browser, tab: annTab });
  expect(annOffline.commands.list()).toEqual([]);
});

test("offline, the same person's tab keeps its lists", async () => {
  const server = createFakeServer();
  const browser = createFakeStorage();
  const annTab = createFakeStorage();
  const ann = await openTab({ server, who: "ann", browser, tab: annTab });
  ann.commands.save("deploy", "git push");
  await ann.store.flush();
  server.setDown(true);
  const reloaded = await openTab({ server, who: "ann", browser, tab: annTab });
  expect(reloaded.commands.list()).toEqual([{ name: "deploy", command: "git push" }]);
});

test("the import merges into the person's lists, keeps their own entry on a clash, and waits for the save", async () => {
  const server = createFakeServer();
  server.settingsOf("ann")["palette.savedCommands"] = [{ name: "deploy", command: "server copy" }];
  server.settingsOf("ann")["workspace.recentFolders"] = [
    { cwd: "/srv/a", label: "a", lastUsedAt: 50 },
  ];
  const browser = createFakeStorage({
    [LEGACY_COMMANDS]: JSON.stringify([
      { name: "deploy", command: "browser copy" },
      { name: "logs", command: "journalctl -f" },
    ]),
    [LEGACY_RECENT]: JSON.stringify([
      { cwd: "/srv/a", label: "a", lastUsedAt: 10 },
      { cwd: "/srv/c", label: "c", lastUsedAt: 20 },
    ]),
  });

  // A failed save keeps the browser's lists for the next try.
  const failing = createSettingsStore({
    fetchImpl: async (url, options = {}) => {
      if (options.method === "PUT") return new Response("{}", { status: 500 });
      return server.fetchAs("ann")(url, options);
    },
    storage: browser,
    tabStorage: createFakeStorage(),
    scheduler: createFakeScheduler(),
  });
  await failing.load();
  await importBrowserListsOnce(browser, failing);
  expect(browser.getItem(LEGACY_COMMANDS)).not.toBeNull();

  const ann = await openTab({ server, who: "ann", browser, tab: createFakeStorage() });
  expect(ann.commands.list()).toEqual([
    { name: "deploy", command: "server copy" },
    { name: "logs", command: "journalctl -f" },
  ]);
  expect(ann.recent().map((entry) => [entry.cwd, entry.lastUsedAt])).toEqual([
    ["/srv/a", 50],
    ["/srv/c", 20],
  ]);
  expect(browser.getItem(LEGACY_COMMANDS)).toBeNull();
  expect(LEGACY_BROWSER_LIST_KEYS).toEqual({
    [LEGACY_COMMANDS]: "palette.savedCommands",
    [LEGACY_RECENT]: "workspace.recentFolders",
  });
});

test("the page keeps the lists inside the server's bounds before it writes them", () => {
  const long = "x".repeat(5000);
  const commands = normalizeSavedCommands([
    { name: "ok", command: "ls" },
    { name: "", command: "x" },
    { name: "too-long", command: long },
    { name: "ok", command: "duplicate name" },
    "junk",
    { name: "extra", command: "pwd", run: true },
  ]);
  // Sorted by name, as the palette store keeps them.
  expect(commands).toEqual([
    { name: "extra", command: "pwd" },
    { name: "ok", command: "ls" },
  ]);
  expect(normalizeSavedCommands("not a list")).toEqual([]);
  const many = Array.from({ length: 300 }, (_, i) => ({
    name: `n${String(i).padStart(3, "0")}`,
    command: "y".repeat(150),
  }));
  const bounded = normalizeSavedCommands(many);
  expect(bounded.length).toBeLessThanOrEqual(100);
  expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(16 * 1024);

  const folders = normalizeRecentFolders([
    { cwd: "/a", label: "a", lastUsedAt: 1, extra: true },
    { cwd: "relative", label: "r", lastUsedAt: 2 },
    { cwd: "/b", label: "b", lastUsedAt: Number.NaN },
    ...Array.from({ length: 20 }, (_, i) => ({ cwd: `/f${i}`, label: "f", lastUsedAt: 100 + i })),
  ]);
  expect(folders.length).toBe(10);
  expect(folders[0]).toEqual({ cwd: "/f19", label: "f", lastUsedAt: 119 });
  expect(folders.every((entry) => Object.keys(entry).length === 3)).toBe(true);
});

// ── Fix round 1: several tabs and devices of one person ─────────────────────
//
// Each tab holds the lists it loaded. A tab must send only its own change, on
// top of the server's list as it is at the moment of the save, never its whole
// old copy. One server, shared by every tab below; each tab has its own store.

const {
  PERSON_LIST_LIMITS,
  SETTINGS_MAX_VALUE_BYTES,
} = require("../backend/services/person-settings.ts");
const { PERSON_LIST_BOUNDS } = require("./person-lists.js");
const { SAVED_COMMANDS_LIMITS } = require("./palette-providers.js");

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createSyncServer() {
  const people = new Map();
  const requests = [];
  let failGets = false;
  let down = false;
  let heldGet = null;
  let heldPut = null;
  const settingsOf = (who) => {
    if (!people.has(who)) people.set(who, {});
    return people.get(who);
  };
  const answer = (who) =>
    new Response(
      JSON.stringify({ settings: structuredClone(settingsOf(who)), owner: `tag-${who}` }),
      { status: 200 },
    );
  return {
    settingsOf,
    requests,
    set failGets(value) {
      failGets = value;
    },
    set down(value) {
      down = value;
    },
    holdNextGet() {
      heldGet = deferred();
      return heldGet;
    },
    holdNextPut() {
      heldPut = { gate: deferred(), arrived: deferred() };
      return heldPut;
    },
    // whoFn: who this browser session is signed in as, asked per request.
    fetchFor(whoFn) {
      return async (url, options = {}) => {
        const method = options.method || "GET";
        requests.push(method);
        if (down) throw new Error("network down");
        const who = whoFn();
        if (method === "PUT") {
          if (heldPut) {
            const held = heldPut;
            heldPut = null;
            held.arrived.resolve();
            await held.gate.promise;
          }
          const entries = JSON.parse(options.body).settings;
          const settings = settingsOf(who);
          for (const [key, value] of Object.entries(entries)) {
            if (value === null) delete settings[key];
            else settings[key] = structuredClone(value);
          }
          return answer(who);
        }
        if (heldGet) {
          const held = heldGet;
          heldGet = null;
          await held.promise;
        }
        if (failGets) return new Response("{}", { status: 503 });
        return answer(who);
      };
    },
  };
}

function syncTab(server, who, { browser = createFakeStorage(), tab = createFakeStorage(), whoFn = null } = {}) {
  const store = createSettingsStore({
    fetchImpl: server.fetchFor(whoFn || (() => who)),
    storage: browser,
    tabStorage: tab,
    scheduler: createFakeScheduler(),
  });
  const lists = createSettingsListStorage(store);
  return {
    store,
    browser,
    commands: createSavedCommandsStore(lists),
    recent: () => loadRecentWorkspaceEntries(lists),
    saveRecent: (entries) => saveRecentWorkspaceEntries(lists, entries),
  };
}

const names = (list) => (list || []).map((entry) => entry.name);
const cmd = (name, command = `run ${name}`) => ({ name, command });
const folder = (cwd, lastUsedAt) => ({ cwd, label: cwd.slice(1), lastUsedAt });

function rememberFolder(t, cwd, lastUsedAt) {
  const next = [folder(cwd, lastUsedAt), ...t.recent().filter((e) => e.cwd !== cwd)];
  t.saveRecent(next);
}

test("1: two tabs each add a different command and the server keeps both", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("base")];
  const a = syncTab(server, "ann");
  const b = syncTab(server, "ann");
  await a.store.load();
  await b.store.load();
  expect(a.commands.save("x", "run x")).toBe(true);
  expect(b.commands.save("y", "run y")).toBe(true);
  await a.store.flush();
  await b.store.flush();
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["base", "x", "y"]);
});

test("2: a removal in one tab stays removed while a stale tab adds another", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("gone"), cmd("keep")];
  const a = syncTab(server, "ann");
  const b = syncTab(server, "ann");
  await a.store.load();
  await b.store.load();
  a.commands.remove("gone");
  await a.store.flush();
  b.commands.save("new", "run new");
  await b.store.flush();
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["keep", "new"]);
});

test("3: both tabs change one name: the later write wins for it, nothing else moves", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("other", "o"), cmd("same", "v0")];
  const a = syncTab(server, "ann");
  const b = syncTab(server, "ann");
  await a.store.load();
  await b.store.load();
  a.commands.save("same", "from a");
  a.commands.save("other", "changed by a");
  b.commands.save("same", "from b");
  await a.store.flush();
  await b.store.flush();
  // b never saw a's change to "other": it must not undo it.
  expect(server.settingsOf("ann")["palette.savedCommands"]).toEqual([
    cmd("other", "changed by a"),
    cmd("same", "from b"),
  ]);
});

test("4: after a failed first load, a saved command does not wipe the server's list", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("old1"), cmd("old2")];
  const t = syncTab(server, "ann");
  server.down = true;
  await t.store.load();
  expect(t.commands.list()).toEqual([]);
  server.down = false;
  t.commands.save("new", "run new");
  await t.store.flush();
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["new", "old1", "old2"]);
});

test("5: recent folders from two tabs at the cap keep both new folders; a folder that only fell off one tab's end is not deleted", async () => {
  const server = createSyncServer();
  const ten = Array.from({ length: 10 }, (_, i) => folder(`/f${i}`, i));
  server.settingsOf("ann")["workspace.recentFolders"] = ten;
  const a = syncTab(server, "ann");
  const b = syncTab(server, "ann");
  await a.store.load();
  await b.store.load();
  rememberFolder(a, "/a", 100);
  rememberFolder(b, "/b", 101);
  await a.store.flush();
  await b.store.flush();
  const stored = server.settingsOf("ann")["workspace.recentFolders"];
  expect(stored.length).toBe(10);
  expect(stored.slice(0, 2).map((e) => e.cwd)).toEqual(["/b", "/a"]);
  expect(stored.map((e) => e.lastUsedAt)).toEqual([...stored.map((e) => e.lastUsedAt)].sort((x, y) => y - x));

  // Another device cleared the list and then used /f0 again: the server list
  // has room. Tab c still holds the old ten; adding /c pushes /f0 off c's end,
  // which is not a removal, so /f0 stays on the server.
  const c = syncTab(server, "ann");
  await c.store.load();
  server.settingsOf("ann")["workspace.recentFolders"] = [folder("/f0", 200)];
  rememberFolder(c, "/c", 150);
  await c.store.flush();
  expect(server.settingsOf("ann")["workspace.recentFolders"].map((e) => e.cwd)).toEqual(["/f0", "/c"]);
});

test("6: a write made before load() finishes is kept and wipes nothing", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("old")];
  const t = syncTab(server, "ann");
  const held = server.holdNextGet();
  const loading = t.store.load();
  expect(t.commands.save("early", "run early")).toBe(true);
  held.resolve();
  await loading;
  expect(names(t.commands.list())).toEqual(["early", "old"]);
  await t.store.flush();
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["early", "old"]);
});

test("7: when the flush cannot read the server first, nothing is sent; the next flush sends the change on the fresh list", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("old")];
  const t = syncTab(server, "ann");
  await t.store.load();
  t.commands.save("x", "run x");
  server.failGets = true;
  server.requests.length = 0;
  await expect(t.store.flush()).rejects.toThrow();
  expect(server.requests).not.toContain("PUT");
  server.settingsOf("ann")["palette.savedCommands"].push(cmd("y"));
  server.failGets = false;
  await t.store.flush();
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["old", "x", "y"]);
});

test("8: a write made while a flush is in flight is kept and sent next, on top of what that flush saved", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("old")];
  const t = syncTab(server, "ann");
  await t.store.load();
  t.commands.save("first", "run first");
  const held = server.holdNextPut();
  const flushing = t.store.flush();
  await held.arrived.promise;
  t.commands.save("second", "run second");
  held.gate.resolve();
  await flushing;
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["first", "old"]);
  expect(names(t.commands.list())).toEqual(["first", "old", "second"]);
  // Another device adds a command before the next flush: it is kept.
  server.settingsOf("ann")["palette.savedCommands"].push(cmd("elsewhere"));
  await t.store.flush();
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["elsewhere", "first", "old", "second"]);
});

test("9: a stale tab after another person signed in on the browser writes none of its lists into that person's account", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("ann-cmd")];
  server.settingsOf("ben")["palette.savedCommands"] = [cmd("ben-cmd")];
  let signedIn = "ann";
  const t = syncTab(server, "ann", { whoFn: () => signedIn });
  await t.store.load();
  expect(names(t.commands.list())).toEqual(["ann-cmd"]);
  signedIn = "ben";
  t.commands.save("leak", "secret of ann");
  t.store.set("dock.height", 40);
  await t.store.flush();
  expect(server.settingsOf("ben")["palette.savedCommands"]).toEqual([cmd("ben-cmd")]);
  expect(names(t.commands.list())).toEqual(["ben-cmd"]);
  expect(server.settingsOf("ann")["palette.savedCommands"]).toEqual([cmd("ann-cmd")]);
});

test("10: the browser-list import after a failed load does not wipe the server list", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("server-cmd")];
  const browser = createFakeStorage({
    "deckterm-saved-commands": JSON.stringify([cmd("browser-cmd")]),
  });
  const t = syncTab(server, "ann", { browser });
  server.down = true;
  await t.store.load();
  server.down = false;
  await importBrowserListsOnce(browser, t.store);
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["browser-cmd", "server-cmd"]);
  expect(browser.getItem("deckterm-saved-commands")).toBeNull();
});

test("11: removing the only command a stale tab knows removes that command, not the ones another tab added", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("only")];
  const a = syncTab(server, "ann");
  const b = syncTab(server, "ann");
  await a.store.load();
  await b.store.load();
  a.commands.save("later", "run later");
  a.commands.save("more", "run more");
  await a.store.flush();
  // Tab b still knows one command; removing it leaves b's own list empty.
  b.commands.remove("only");
  await b.store.flush();
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["later", "more"]);
  expect(names(b.commands.list())).toEqual(["later", "more"]);
});

test("the list bounds are the same on the server, in person-lists.js and in the palette store", () => {
  expect(PERSON_LIST_BOUNDS.savedCommands).toBe(PERSON_LIST_LIMITS.savedCommands);
  expect(PERSON_LIST_BOUNDS.commandNameLength).toBe(PERSON_LIST_LIMITS.commandNameLength);
  expect(PERSON_LIST_BOUNDS.commandLength).toBe(PERSON_LIST_LIMITS.commandLength);
  expect(PERSON_LIST_BOUNDS.recentFolders).toBe(PERSON_LIST_LIMITS.recentFolders);
  expect(PERSON_LIST_BOUNDS.folderPathLength).toBe(PERSON_LIST_LIMITS.folderPathLength);
  expect(PERSON_LIST_BOUNDS.folderLabelLength).toBe(PERSON_LIST_LIMITS.folderLabelLength);
  expect(PERSON_LIST_BOUNDS.valueBytes).toBe(SETTINGS_MAX_VALUE_BYTES);
  expect(SAVED_COMMANDS_LIMITS.count).toBe(PERSON_LIST_LIMITS.savedCommands);
  expect(SAVED_COMMANDS_LIMITS.nameLength).toBe(PERSON_LIST_LIMITS.commandNameLength);
  expect(SAVED_COMMANDS_LIMITS.commandLength).toBe(PERSON_LIST_LIMITS.commandLength);
  expect(SAVED_COMMANDS_LIMITS.totalBytes).toBe(SETTINGS_MAX_VALUE_BYTES);
});
