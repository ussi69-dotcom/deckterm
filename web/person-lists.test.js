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

// Fix round 2 (replaces the two round-0 offline tests): the browser copy never
// holds the lists, so no tab gets them while the server cannot be reached.
test("offline, no tab gets the lists from the browser copy; ordinary settings still come from it", async () => {
  const server = createFakeServer();
  const browser = createFakeStorage();
  const annTab = createFakeStorage();
  const ann = await openTab({ server, who: "ann", browser, tab: annTab });
  ann.commands.save("deploy", "git push");
  ann.store.set("dock.height", 40);
  await ann.store.flush();
  expect(browser.getItem("deckterm.settings.cache.v1")).not.toContain("deploy");

  server.setDown(true);
  for (const tab of [createFakeStorage(), annTab]) {
    const offline = await openTab({ server, who: "ann", browser, tab });
    expect(offline.commands.list()).toEqual([]);
    expect(offline.store.get("dock.height")).toBe(40);
  }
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
const { PERSON_LIST_BOUNDS, listsWritable, IMPORT_OWNER_KEY } = require("./person-lists.js");

// Runs the store's background retries one at a time (the debounce timer of
// 250 ms is never run here; tests flush by hand).
function createRecordingScheduler() {
  const jobs = [];
  return {
    jobs,
    schedule(fn, ms) {
      jobs.push({ fn, ms, cancelled: false });
      return jobs.length - 1;
    },
    cancel(id) {
      if (jobs[id]) jobs[id].cancelled = true;
    },
    retryDelays() {
      return jobs.filter((job) => job.ms >= 1000).map((job) => job.ms);
    },
    pendingRetry() {
      return jobs.find((job) => job.ms >= 1000 && !job.cancelled && !job.ran) || null;
    },
    async runNextRetry() {
      const job = this.pendingRetry();
      if (!job) return false;
      job.ran = true;
      await job.fn();
      // Let the retry's request settle.
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return true;
    },
  };
}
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
  let conflictPuts = 0;
  // One-shot answers: the next GET or PUT answers with this status instead.
  let nextGetStatus = 0;
  let nextPutStatus = 0;
  let heldPutAnswer = null;
  const settingsOf = (who) => {
    if (!people.has(who)) people.set(who, {});
    return people.get(who);
  };
  const versionsOf = (who) =>
    Object.fromEntries(
      ["palette.savedCommands", "workspace.recentFolders"]
        .filter((key) => key in settingsOf(who))
        .map((key) => [key, JSON.stringify(settingsOf(who)[key])]),
    );
  const answer = (who) =>
    new Response(
      JSON.stringify({
        settings: structuredClone(settingsOf(who)),
        owner: `tag-${who}`,
        versions: versionsOf(who),
      }),
      { status: 200 },
    );
  const refuse = (reason) => new Response(JSON.stringify({ error: reason, reason }), { status: 409 });
  return {
    settingsOf,
    requests,
    set failGets(value) {
      failGets = value;
    },
    set down(value) {
      down = value;
    },
    // The next n PUTs answer 409 settings_changed (another tab won the race).
    set conflictPuts(value) {
      conflictPuts = value;
    },
    holdNextGet() {
      heldGet = deferred();
      return heldGet;
    },
    refuseNextGet(status) {
      nextGetStatus = status;
    },
    refuseNextPut(status) {
      nextPutStatus = status;
    },
    // The next PUT is applied, then its answer waits for the gate.
    holdNextPutAnswer() {
      heldPutAnswer = { gate: deferred(), arrived: deferred() };
      return heldPutAnswer;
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
          if (nextPutStatus) {
            const status = nextPutStatus;
            nextPutStatus = 0;
            return new Response("{}", { status });
          }
          const body = JSON.parse(options.body);
          if (body.owner !== undefined && body.owner !== `tag-${who}`) {
            return refuse("settings_owner_changed");
          }
          if (conflictPuts > 0) {
            conflictPuts -= 1;
            return refuse("settings_changed");
          }
          const versions = versionsOf(who);
          for (const [key, expected] of Object.entries(body.expect || {})) {
            if ((versions[key] ?? null) !== expected) return refuse("settings_changed");
          }
          const entries = body.settings;
          const settings = settingsOf(who);
          for (const [key, value] of Object.entries(entries)) {
            if (value === null) delete settings[key];
            else settings[key] = structuredClone(value);
          }
          if (heldPutAnswer) {
            const held = heldPutAnswer;
            heldPutAnswer = null;
            held.arrived.resolve();
            await held.gate.promise;
          }
          return answer(who);
        }
        if (heldGet) {
          const held = heldGet;
          heldGet = null;
          await held.promise;
        }
        if (nextGetStatus) {
          const status = nextGetStatus;
          nextGetStatus = 0;
          return new Response("{}", { status });
        }
        if (failGets) return new Response("{}", { status: 503 });
        return answer(who);
      };
    },
  };
}

function syncTab(server, who, { browser = createFakeStorage(), tab = createFakeStorage(), whoFn = null, scheduler = createFakeScheduler() } = {}) {
  const store = createSettingsStore({
    fetchImpl: server.fetchFor(whoFn || (() => who)),
    storage: browser,
    tabStorage: tab,
    scheduler,
    onOwnerChanged: () => {
      ownerChanges.count += 1;
    },
  });
  const ownerChanges = { count: 0 };
  const lists = createSettingsListStorage(store);
  return {
    store,
    browser,
    ownerChanges,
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

// Rewritten in fix round 3: a list change is not taken while the owner is
// unknown; once the page has reached the server, a save keeps the server's list.
test("4: after a failed first load a saved command is not taken; after the background retry it keeps the server's list", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("old1"), cmd("old2")];
  const scheduler = createRecordingScheduler();
  const t = syncTab(server, "ann", { scheduler });
  server.down = true;
  await t.store.load();
  expect(t.commands.list()).toEqual([]);
  expect(listsWritable(t.store)).toBe(false);
  t.commands.save("lost", "run lost");
  expect(t.commands.list()).toEqual([]);
  server.down = false;
  await scheduler.runNextRetry();
  expect(listsWritable(t.store)).toBe(true);
  expect(names(t.commands.list())).toEqual(["old1", "old2"]);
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

// Rewritten in fix round 3: before the load has answered, the owner is
// unknown, so the write is not taken; after it, writes are.
test("6: a list write made before load() answers is not taken and wipes nothing", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("old")];
  const t = syncTab(server, "ann");
  const held = server.holdNextGet();
  const loading = t.store.load();
  t.commands.save("early", "run early");
  held.resolve();
  await loading;
  expect(names(t.commands.list())).toEqual(["old"]);
  t.commands.save("later", "run later");
  await t.store.flush();
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["later", "old"]);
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

// Rewritten in fix round 2: the tab now stops for good instead of taking the
// other person's lists.
test("9: a stale tab after another person signed in writes nothing into that account, any key, and stops", async () => {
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
  const error = await t.store.flush().then(() => null, (e) => e);
  expect(error?.code).toBe("settings_owner_changed");
  expect(server.settingsOf("ben")).toEqual({ "palette.savedCommands": [cmd("ben-cmd")] });
  expect(server.settingsOf("ann")["palette.savedCommands"]).toEqual([cmd("ann-cmd")]);
  expect(t.commands.list()).toEqual([]);
  expect(t.ownerChanges.count).toBe(1);
  // Every later flush rejects the same way without a request.
  server.requests.length = 0;
  t.store.set("dock.height", 41);
  const again = await t.store.flush().then(() => null, (e) => e);
  expect(again?.code).toBe("settings_owner_changed");
  expect(server.requests).toEqual([]);
  expect(t.ownerChanges.count).toBe(1);
});

test("9b: a PUT the server refuses as another owner's also stops the tab", async () => {
  const server = createSyncServer();
  let signedIn = "ann";
  const t = syncTab(server, "ann", { whoFn: () => signedIn });
  await t.store.load();
  t.store.set("dock.height", 40); // no list: the flush does not read first
  signedIn = "ben";
  const error = await t.store.flush().then(() => null, (e) => e);
  expect(error?.code).toBe("settings_owner_changed");
  expect(server.settingsOf("ben")).toEqual({});
  expect(t.ownerChanges.count).toBe(1);
});

test("9c: a later load that answers for another person stops the tab", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("ann-cmd")];
  let signedIn = "ann";
  const t = syncTab(server, "ann", { whoFn: () => signedIn });
  await t.store.load();
  t.commands.save("pending", "run pending");
  signedIn = "ben";
  await t.store.load();
  expect(t.ownerChanges.count).toBe(1);
  expect(t.commands.list()).toEqual([]);
  const error = await t.store.flush().then(() => null, (e) => e);
  expect(error?.code).toBe("settings_owner_changed");
  expect(server.settingsOf("ben")).toEqual({});
});

// Rewritten in fix round 2: the import waits for a page load that knows its
// owner, then merges without wiping.
test("10: the browser-list import waits after a failed load, and later merges without wiping", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("server-cmd")];
  const browser = createFakeStorage({
    "deckterm-saved-commands": JSON.stringify([cmd("browser-cmd")]),
  });
  const t = syncTab(server, "ann", { browser });
  server.down = true;
  await t.store.load();
  server.down = false;
  server.requests.length = 0;
  const waited = await importBrowserListsOnce(browser, t.store);
  expect(waited.imported).toEqual([]);
  expect(server.requests).toEqual([]);
  expect(browser.getItem("deckterm-saved-commands")).not.toBeNull();

  const next = syncTab(server, "ann", { browser });
  await next.store.load();
  const done = await importBrowserListsOnce(browser, next.store);
  expect(done.imported).toEqual(["deckterm-saved-commands"]);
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

// ── Fix round 2: the server's check, retries, the import ────────────────────

test("the true two-tab race: both read [X], A saves, B's PUT is refused, B re-reads and the server ends with all three", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("X")];
  const a = syncTab(server, "ann");
  const b = syncTab(server, "ann");
  await a.store.load();
  await b.store.load();
  a.commands.save("A", "run A");
  b.commands.save("B", "run B");
  const held = server.holdNextPut();
  const bFlush = b.store.flush();
  await held.arrived.promise; // B has read [X] and sent its PUT
  await a.store.flush(); // A reads [X] and saves [A, X]
  held.gate.resolve();
  await bFlush;
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["A", "B", "X"]);
  expect(server.requests.filter((m) => m === "PUT").length).toBe(3);
});

test("three conflicts in a row fail the flush and keep the change queued for the next one", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("old")];
  const t = syncTab(server, "ann");
  await t.store.load();
  t.commands.save("x", "run x");
  server.conflictPuts = 3;
  server.requests.length = 0;
  await expect(t.store.flush()).rejects.toThrow();
  expect(server.requests.filter((m) => m === "PUT").length).toBe(3);
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["old"]);
  server.settingsOf("ann")["palette.savedCommands"].push(cmd("y"));
  await t.store.flush();
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["old", "x", "y"]);
});

test("the import keeps the browser's lists when its save met another person", async () => {
  const server = createSyncServer();
  const browser = createFakeStorage({
    "deckterm-saved-commands": JSON.stringify([cmd("browser-cmd")]),
  });
  let signedIn = "ann";
  const t = syncTab(server, "ann", { browser, whoFn: () => signedIn });
  await t.store.load();
  signedIn = "ben";
  const result = await importBrowserListsOnce(browser, t.store);
  expect(result.imported).toEqual([]);
  expect(browser.getItem("deckterm-saved-commands")).not.toBeNull();
  expect(server.settingsOf("ben")).toEqual({});
});

test("the import keeps aside and counts the saved commands it could not import", async () => {
  const server = createSyncServer();
  const many = Array.from({ length: 99 }, (_, i) => cmd(`s${String(i).padStart(2, "0")}`, "ls"));
  server.settingsOf("ann")["palette.savedCommands"] = many;
  const browser = createFakeStorage({
    "deckterm-saved-commands": JSON.stringify([
      cmd("fits", "ls"),
      cmd("n".repeat(121), "ls"),
      cmd("long", "x".repeat(2001)),
      cmd("zz-cut", "ls"),
    ]),
  });
  const t = syncTab(server, "ann", { browser });
  await t.store.load();
  const result = await importBrowserListsOnce(browser, t.store);
  expect(result.notImported).toBe(3);
  const stored = names(server.settingsOf("ann")["palette.savedCommands"]);
  expect(stored.length).toBe(100);
  expect(stored).toContain("fits");
  const aside = JSON.parse(browser.getItem("deckterm-saved-commands.not-imported.v1"));
  expect(aside.map((entry) => entry.name).sort()).toEqual(["long", "n".repeat(121), "zz-cut"].sort());
  expect(browser.getItem("deckterm-saved-commands")).toBeNull();
});

// ── Fix round 3: one generation of list changes, the owner on every answer ──
// Each test replays one sequence of the outside re-check of round 2.

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("R1: a refresh that answers for a person sets the owner; a later write after another sign-in stops the tab", async () => {
  const server = createSyncServer();
  let signedIn = "ann";
  const t = syncTab(server, "ann", { whoFn: () => signedIn });
  server.down = true;
  await t.store.load();
  server.down = false;
  await t.store.refresh("attention.seen", (local, remote) => ({ ...(remote || {}), ...(local || {}) }));
  expect(t.store.owner).toBe("tag-ann");
  signedIn = "ben";
  t.store.set("attention.seen", { a: 1 });
  const error = await t.store.flush().then(() => null, (e) => e);
  expect(error?.code).toBe("settings_owner_changed");
  expect(server.settingsOf("ben")).toEqual({});
});

test("R1b: refresh on a stopped store returns the cached value and asks nothing", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["dock.height"] = 7;
  let signedIn = "ann";
  const t = syncTab(server, "ann", { whoFn: () => signedIn });
  await t.store.load();
  signedIn = "ben";
  await t.store.load();
  expect(t.store.ownerChanged).toBe(true);
  server.requests.length = 0;
  expect(await t.store.refresh("dock.height")).toBe(7);
  expect(server.requests).toEqual([]);
});

test("R3: after a failed first load, a refused read and another sign-in, nothing of the first person reaches the second", async () => {
  const server = createSyncServer();
  let signedIn = "ann";
  const t = syncTab(server, "ann", { whoFn: () => signedIn });
  server.down = true;
  await t.store.load();
  server.down = false;
  t.commands.save("ann-secret", "echo ann");
  server.refuseNextGet(401);
  await t.store.flush().catch(() => {});
  signedIn = "ben";
  await t.store.flush().catch(() => {});
  expect(server.settingsOf("ben")["palette.savedCommands"]).toBeUndefined();
});

test("B: a 401 or 403 on the flush's read, on a PUT or on refresh drops the queued list change", async () => {
  for (const where of ["read", "put", "refresh"]) {
    for (const status of [401, 403]) {
      const server = createSyncServer();
      server.settingsOf("ann")["palette.savedCommands"] = [cmd("X")];
      const t = syncTab(server, "ann");
      await t.store.load();
      t.commands.save("Y", "run Y");
      if (where === "read") server.refuseNextGet(status);
      if (where === "put") server.refuseNextPut(status);
      if (where === "refresh") {
        server.refuseNextGet(status);
        await t.store.refresh("dock.height");
      } else {
        await expect(t.store.flush()).rejects.toThrow();
      }
      expect(names(t.commands.list())).toEqual([]);
      await t.store.flush().catch(() => {});
      expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["X"]);
    }
  }
});

// This browser's copy of ann's settings.
const annsCopy = () =>
  createFakeStorage({ "deckterm.settings.cache.v1": JSON.stringify({ "deckterm.copyOwner": "tag-ann" }) });

test("C: while the owner is unknown a list change is refused: nothing queued, nothing cached", async () => {
  const server = createSyncServer();
  const t = syncTab(server, "ann", { browser: annsCopy() });
  server.down = true;
  await t.store.load();
  server.down = false;
  expect(t.store.owner).toBeNull();
  expect(listsWritable(t.store)).toBe(false);
  expect(t.store.setRebased("palette.savedCommands", [cmd("a")], (list) => list)).toBe(false);
  expect(t.store.set("workspace.recentFolders", [folder("/a", 1)])).toBe(false);
  expect(t.store.get("palette.savedCommands")).toBeUndefined();
  expect(t.store.get("workspace.recentFolders")).toBeUndefined();
  expect(t.store.set("dock.height", 3)).toBe(true);
  server.requests.length = 0;
  await t.store.flush();
  expect(server.settingsOf("ann")).toEqual({ "dock.height": 3 });
});

test("C: after a first load without an answer the store retries at 5, 15, 30 then 60 seconds, ten times at most", async () => {
  const server = createSyncServer();
  const scheduler = createRecordingScheduler();
  const t = syncTab(server, "ann", { scheduler });
  server.down = true;
  await t.store.load();
  while (await scheduler.runNextRetry()) {}
  expect(scheduler.retryDelays()).toEqual([5000, 15000, 30000, 60000, 60000, 60000, 60000, 60000, 60000, 60000]);
  expect(t.store.owner).toBeNull();
});

test("C: a retry that succeeds takes only the two lists into the cache and checks the owner; a refused one stops the retries", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("old")];
  server.settingsOf("ann")["dock.height"] = 1;
  const scheduler = createRecordingScheduler();
  const t = syncTab(server, "ann", { scheduler, browser: annsCopy() });
  server.down = true;
  await t.store.load();
  t.store.set("dock.height", 5);
  await scheduler.runNextRetry(); // still down
  server.down = false;
  await scheduler.runNextRetry();
  expect(t.store.owner).toBe("tag-ann");
  expect(names(t.commands.list())).toEqual(["old"]);
  expect(t.store.get("dock.height")).toBe(5);
  expect(scheduler.pendingRetry()).toBeNull();

  const refusedScheduler = createRecordingScheduler();
  const r = syncTab(server, "ann", { scheduler: refusedScheduler });
  server.down = true;
  await r.store.load();
  server.down = false;
  server.refuseNextGet(401);
  await refusedScheduler.runNextRetry();
  expect(refusedScheduler.pendingRetry()).toBeNull();
  expect(r.store.owner).toBeNull();
});

test("D (new P1): a list change dropped by a refused load is never sent later as a whole list over another tab's change", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("X")];
  const t = syncTab(server, "ann");
  await t.store.load();
  t.commands.save("Y", "run Y");
  const held = server.holdNextPut();
  const flushing = t.store.flush();
  await held.arrived.promise; // the flush holds [X, Y] and its step
  server.refuseNextGet(403);
  await t.store.load(); // a concurrent load is refused: the list change is dropped
  server.refuseNextPut(500);
  held.gate.resolve(); // the held PUT fails
  await flushing.catch(() => {});
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("X"), cmd("Z")]; // another tab saves
  await t.store.flush().catch(() => {});
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["X", "Z"]);
});

test("D: a PUT that succeeds after the owner changed puts no list back into the cache", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("X")];
  let signedIn = "ann";
  const t = syncTab(server, "ann", { whoFn: () => signedIn });
  await t.store.load();
  t.commands.save("Y", "run Y");
  const held = server.holdNextPutAnswer();
  const flushing = t.store.flush();
  await held.arrived.promise; // saved for ann, answer on its way
  signedIn = "ben";
  await t.store.load(); // answers for ben: the store stops
  held.gate.resolve();
  await flushing.catch(() => {});
  await settle();
  expect(t.store.get("palette.savedCommands")).toBeUndefined();
});

test("D: on a stopped store a list write changes only the cache and is never sent", async () => {
  const server = createSyncServer();
  let signedIn = "ann";
  const t = syncTab(server, "ann", { whoFn: () => signedIn });
  await t.store.load();
  signedIn = "ben";
  await t.store.load();
  expect(t.store.setRebased("palette.savedCommands", [cmd("a")], (list) => list)).toBe(false);
  expect(t.store.get("palette.savedCommands")).toEqual([cmd("a")]);
  server.requests.length = 0;
  await t.store.flush().catch(() => {});
  expect(server.requests).toEqual([]);
});

test("E (point 5): while one person's import is being saved, a page of another person on the same browser imports nothing", async () => {
  const server = createSyncServer();
  const browser = createFakeStorage({
    "deckterm-saved-commands": JSON.stringify([cmd("browser-cmd")]),
  });
  const ann = syncTab(server, "ann", { browser });
  const ben = syncTab(server, "ben", { browser });
  await ann.store.load();
  await ben.store.load();
  const held = server.holdNextPutAnswer();
  const annImport = importBrowserListsOnce(browser, ann.store);
  await held.arrived.promise; // saved for ann, the old key is not removed yet
  const benResult = await importBrowserListsOnce(browser, ben.store);
  expect(benResult.imported).toEqual([]);
  expect(server.settingsOf("ben")["palette.savedCommands"]).toBeUndefined();
  held.gate.resolve();
  const annResult = await annImport;
  expect(annResult.imported).toEqual(["deckterm-saved-commands"]);
  expect(browser.getItem("deckterm-saved-commands")).toBeNull();
  expect(browser.getItem(IMPORT_OWNER_KEY)).toBeNull();
});

test("E (point 6): when the kept-aside commands cannot be stored, the old key stays and nothing claims they were kept", async () => {
  const server = createSyncServer();
  const browser = createFakeStorage({
    "deckterm-saved-commands": JSON.stringify([cmd("ok"), cmd("long", "x".repeat(2001))]),
  });
  const realSet = browser.setItem;
  browser.setItem = (key, value) => {
    if (key === "deckterm-saved-commands.not-imported.v1") throw new Error("quota");
    return realSet(key, value);
  };
  const t = syncTab(server, "ann", { browser });
  await t.store.load();
  const result = await importBrowserListsOnce(browser, t.store);
  expect(result.keptAside).toBe(false);
  expect(browser.getItem("deckterm-saved-commands")).not.toBeNull();
  expect(names(server.settingsOf("ann")["palette.savedCommands"])).toEqual(["ok"]);
});

test("E (point 6): a legacy command the bounds refuse is kept aside even when its name is already saved", async () => {
  const server = createSyncServer();
  server.settingsOf("ann")["palette.savedCommands"] = [cmd("deploy", "git push")];
  const browser = createFakeStorage({
    "deckterm-saved-commands": JSON.stringify([cmd("deploy", "y".repeat(2001))]),
  });
  const t = syncTab(server, "ann", { browser });
  await t.store.load();
  const result = await importBrowserListsOnce(browser, t.store);
  expect(result.notImported).toBe(1);
  expect(result.keptAside).toBe(true);
  const aside = JSON.parse(browser.getItem("deckterm-saved-commands.not-imported.v1"));
  expect(aside).toEqual([cmd("deploy", "y".repeat(2001))]);
});

test("a turned-off account: the browser's old lists stay where they are until a page can save them", async () => {
  const { setCallerAccountOff } = require("./access-denied.js");
  const server = createFakeServer();
  const old = {
    [LEGACY_COMMANDS]: JSON.stringify([{ name: "deploy", command: "git push" }]),
    [LEGACY_RECENT]: JSON.stringify([{ cwd: "/srv/a", label: "a", lastUsedAt: 1 }]),
  };
  const open = async (browser) => {
    const store = createSettingsStore({
      fetchImpl: server.fetchAs("ann"),
      storage: createFakeStorage(),
      scheduler: createFakeScheduler(),
    });
    await store.load();
    return { store, run: () => importBrowserListsOnce(browser, store) };
  };
  const browser = createFakeStorage(old);
  // The page knows before the import starts, or learns it while it saves.
  const before = await open(browser);
  const during = await open(browser);
  try {
    setCallerAccountOff(true);
    expect(listsWritable(before.store)).toBe(false);
    expect((await before.run()).imported).toEqual([]);
    setCallerAccountOff(false);
    const importing = during.run();
    setCallerAccountOff(true);
    expect((await importing).imported).toEqual([]);
  } finally {
    setCallerAccountOff(false);
  }
  expect(browser.getItem(LEGACY_COMMANDS)).toBe(old[LEGACY_COMMANDS]);
  expect(browser.getItem(LEGACY_RECENT)).toBe(old[LEGACY_RECENT]);
  expect(server.settingsOf("ann")).toEqual({});
  // The account is on again: the next page load moves them.
  expect((await (await open(browser)).run()).imported.sort()).toEqual([LEGACY_COMMANDS, LEGACY_RECENT].sort());
  expect(server.settingsOf("ann")["palette.savedCommands"]).toEqual([{ name: "deploy", command: "git push" }]);
});
