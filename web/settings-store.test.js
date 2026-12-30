import { expect, test } from "bun:test";

const { createSettingsStore } = require("./settings-store.js");

function createFakeScheduler() {
  const pending = [];
  return {
    schedule(fn, ms) {
      const id = pending.length;
      pending.push({ fn, ms, cancelled: false });
      return id;
    },
    cancel(id) {
      if (pending[id]) pending[id].cancelled = true;
    },
    async runAll() {
      while (pending.length) {
        const job = pending.shift();
        if (!job.cancelled) await job.fn();
      }
    },
  };
}

function createFakeStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

test("load populates settings from the API and get reads them", async () => {
  const store = createSettingsStore({
    fetchImpl: async () =>
      new Response(JSON.stringify({ settings: { "dock.height": 42 } }), {
        status: 200,
      }),
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
  });

  await store.load();
  expect(store.get("dock.height")).toBe(42);
  expect(store.get("missing.key", "fallback")).toBe("fallback");
});

test("set batches changes into one debounced PUT and updates cache immediately", async () => {
  const calls = [];
  const scheduler = createFakeScheduler();
  const store = createSettingsStore({
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options });
      if (options.method === "PUT") {
        return new Response(
          JSON.stringify({ settings: JSON.parse(options.body).settings }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ settings: {}, owner: "o1" }), { status: 200 });
    },
    storage: createFakeStorage(),
    scheduler,
  });

  await store.load();
  store.set("windows.layout", { files: { x: 1 } });
  store.set("dock.enabled", true);

  // cache reflects writes before any network flush
  expect(store.get("dock.enabled")).toBe(true);

  await scheduler.runAll();

  const puts = calls.filter((call) => call.options.method === "PUT");
  expect(puts.length).toBe(1);
  const body = JSON.parse(puts[0].options.body);
  expect(Object.keys(body.settings).sort()).toEqual([
    "dock.enabled",
    "windows.layout",
  ]);
});

test("API failure falls back to the local storage cache", async () => {
  const storage = createFakeStorage();
  storage.setItem(
    "deckterm.settings.cache.v1",
    JSON.stringify({ "dock.height": 30 }),
  );
  const scheduler = createFakeScheduler();
  const store = createSettingsStore({
    fetchImpl: async () => {
      throw new Error("network down");
    },
    storage,
    scheduler,
  });

  await store.load();
  expect(store.get("dock.height")).toBe(30);

  // sets still land in the local cache even though PUTs fail
  store.set("dock.height", 55);
  await scheduler.runAll();
  expect(store.get("dock.height")).toBe(55);
  expect(JSON.parse(storage.getItem("deckterm.settings.cache.v1"))).toEqual({
    "dock.height": 55,
  });
});

test("explicit flush rejects an HTTP failure and retains entries for retry", async () => {
  let fail = true;
  const requests = [];
  const store = createSettingsStore({
    fetchImpl: async (_url, options = {}) => {
      if (options.method !== "PUT")
        return new Response(JSON.stringify({ settings: {}, owner: "o1" }));
      requests.push(JSON.parse(options.body).settings);
      return new Response("no", { status: fail ? 503 : 200 });
    },
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
  });
  await store.load();
  store.set("terminal.scrollbackLimit", 10000);
  await expect(store.flush()).rejects.toThrow("HTTP 503");
  fail = false;
  await store.flush();
  expect(requests).toEqual([
    { "terminal.scrollbackLimit": 10000 },
    { "terminal.scrollbackLimit": 10000 },
  ]);
});

test("overlapping explicit flushes serialize and retain the newer value after an old failure", async () => {
  let release;
  let attempt = 0;
  const sent = [];
  const store = createSettingsStore({
    fetchImpl: async (_url, options = {}) => {
      if (options.method !== "PUT")
        return new Response(JSON.stringify({ settings: {}, owner: "o1" }));
      sent.push(JSON.parse(options.body).settings);
      if (attempt++ === 0) {
        await new Promise((resolve) => {
          release = resolve;
        });
        return new Response("no", { status: 500 });
      }
      return new Response("ok", { status: 200 });
    },
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
  });
  await store.load();
  store.set("git.autoFetchInterval", 30);
  const firstFlush = store.flush();
  store.set("git.autoFetchInterval", 0);
  const secondFlush = store.flush();
  // The second PUT cannot start until the old request has completed.
  expect(sent).toEqual([{ "git.autoFetchInterval": 30 }]);
  release();
  await expect(firstFlush).rejects.toThrow("HTTP 500");
  await secondFlush;
  // The retry has the later explicit zero, which wins over the failed 30.
  expect(sent).toEqual([
    { "git.autoFetchInterval": 30 },
    { "git.autoFetchInterval": 0 },
  ]);
});

test("an automatic scheduled flush serializes behind an explicit flush", async () => {
  const jobs = [];
  let release;
  let attempt = 0;
  const sent = [];
  const scheduler = {
    schedule(fn) {
      jobs.push(fn);
      return jobs.length - 1;
    },
    cancel() {},
  };
  const store = createSettingsStore({
    fetchImpl: async (_url, options = {}) => {
      if (options.method !== "PUT")
        return new Response(JSON.stringify({ settings: {}, owner: "o1" }));
      sent.push(JSON.parse(options.body).settings);
      if (attempt++ === 0) {
        await new Promise((resolve) => {
          release = resolve;
        });
      }
      return new Response("ok", { status: 200 });
    },
    storage: createFakeStorage(),
    scheduler,
  });
  await store.load();
  store.set("git.autoFetchInterval", 30);
  jobs.shift()();
  await Promise.resolve();
  store.set("git.autoFetchInterval", 0);
  const explicit = store.flush();
  expect(sent).toEqual([{ "git.autoFetchInterval": 30 }]);
  release();
  await explicit;
  expect(sent).toEqual([
    { "git.autoFetchInterval": 30 },
    { "git.autoFetchInterval": 0 },
  ]);
});

// --- refresh(key, merge) (Agents overview: attention.seen) -----------------

function createServerFake(initial = {}) {
  const server = { ...initial };
  const puts = [];
  const fetchImpl = async (url, options = {}) => {
    if (options.method === "PUT") {
      const body = JSON.parse(options.body).settings;
      puts.push(body);
      for (const [key, value] of Object.entries(body)) {
        if (value === null) delete server[key];
        else server[key] = value;
      }
    }
    return new Response(JSON.stringify({ settings: { ...server }, owner: "o1" }), {
      status: 200,
    });
  };
  return { server, puts, fetchImpl };
}

test("refresh takes the server value of one key when nothing is pending", async () => {
  const fake = createServerFake({ "attention.seen": { a: 1 }, other: 1 });
  const store = createSettingsStore({
    fetchImpl: fake.fetchImpl,
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
  });
  await store.load();
  fake.server["attention.seen"] = { a: 4 };
  fake.server.other = 2;
  expect(await store.refresh("attention.seen")).toEqual({ a: 4 });
  // Only the requested key is refreshed.
  expect(store.get("other")).toBe(1);
  delete fake.server["attention.seen"];
  expect(await store.refresh("attention.seen")).toBeUndefined();
});

test("refresh keeps a pending local write without a merge function", async () => {
  const fake = createServerFake({ key: "server-old" });
  const scheduler = createFakeScheduler();
  const store = createSettingsStore({
    fetchImpl: fake.fetchImpl,
    storage: createFakeStorage(),
    scheduler,
  });
  await store.load();
  store.set("key", "local-new");
  fake.server.key = "server-newer";
  expect(await store.refresh("key")).toBe("local-new");
  await scheduler.runAll();
  expect(fake.puts.at(-1)).toEqual({ key: "local-new" });
});

test("refresh merges with the given function and keeps the merge pending", async () => {
  const fake = createServerFake({ "attention.seen": { a: 1, b: 1 } });
  const scheduler = createFakeScheduler();
  const store = createSettingsStore({
    fetchImpl: fake.fetchImpl,
    storage: createFakeStorage(),
    scheduler,
  });
  await store.load();
  store.set("attention.seen", { a: 5, b: 1 });
  fake.server["attention.seen"] = { a: 2, b: 7, c: 3 };
  const max = (local, server) => {
    const out = { ...(local || {}) };
    for (const [id, seq] of Object.entries(server || {})) {
      out[id] = Math.max(out[id] || 0, seq);
    }
    return out;
  };
  expect(await store.refresh("attention.seen", max)).toEqual({
    a: 5,
    b: 7,
    c: 3,
  });
  await scheduler.runAll();
  expect(fake.puts.at(-1)).toEqual({
    "attention.seen": { a: 5, b: 7, c: 3 },
  });
});

test("refresh leaves the cache alone when the fetch fails", async () => {
  let fail = false;
  const store = createSettingsStore({
    fetchImpl: async () => {
      if (fail) throw new Error("offline");
      return new Response(JSON.stringify({ settings: { k: 1 } }), {
        status: 200,
      });
    },
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
  });
  await store.load();
  fail = true;
  expect(await store.refresh("k")).toBe(1);
});

// Audit row M6: the offline copy in local storage is shared by everyone who
// uses this browser. Its saved commands and recent folders are used only in
// a tab whose last answer from the server came for the same person.
test("the offline copy's saved commands and recent folders are left out in a tab of unknown person", async () => {
  const storage = createFakeStorage();
  storage.setItem(
    "deckterm.settings.cache.v1",
    JSON.stringify({
      "dock.height": 30,
      "palette.savedCommands": [{ name: "deploy", command: "git push" }],
      "workspace.recentFolders": [{ cwd: "/srv/a", label: "a", lastUsedAt: 1 }],
    }),
  );
  const store = createSettingsStore({
    fetchImpl: async () => {
      throw new Error("network down");
    },
    storage,
    tabStorage: createFakeStorage(),
    scheduler: createFakeScheduler(),
  });
  await store.load();
  expect(store.get("dock.height")).toBe(30);
  expect(store.get("palette.savedCommands")).toBeUndefined();
  expect(store.get("workspace.recentFolders")).toBeUndefined();
});

// Fix round 2: the browser's offline copy never holds the two lists, and the
// store keeps the owner tag in memory only.
const LIST = "palette.savedCommands";
const FOLDERS = "workspace.recentFolders";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

test("the browser copy never holds the lists, whatever is loaded or written", async () => {
  const storage = createFakeStorage();
  const store = createSettingsStore({
    fetchImpl: async () =>
      jsonResponse({
        settings: { "dock.height": 30, [LIST]: [{ name: "a", command: "x" }], [FOLDERS]: [] },
        owner: "tag-ann",
      }),
    storage,
    scheduler: createFakeScheduler(),
  });
  await store.load();
  expect(store.get(LIST)).toEqual([{ name: "a", command: "x" }]);
  const copy = () => JSON.parse(storage.getItem("deckterm.settings.cache.v1"));
  expect(copy()).toEqual({ "dock.height": 30, "deckterm.copyOwner": "tag-ann" });
  store.setRebased(LIST, [{ name: "b", command: "y" }], (list) => list);
  store.set(FOLDERS, [{ cwd: "/a", label: "a", lastUsedAt: 1 }]);
  store.set("dock.height", 31);
  expect(copy()).toEqual({ "dock.height": 31, "deckterm.copyOwner": "tag-ann" });
  expect(storage.getItem("deckterm.settings.cache.owner.v1")).toBeNull();
});

test("an old copy that holds the lists never yields them, even with matching tags", async () => {
  for (const fetchImpl of [
    async () => jsonResponse({}, 503),
    async () => {
      throw new Error("network down");
    },
  ]) {
    const storage = createFakeStorage();
    storage.setItem(
      "deckterm.settings.cache.v1",
      JSON.stringify({ "dock.height": 30, [LIST]: [{ name: "deploy", command: "git push" }] }),
    );
    storage.setItem("deckterm.settings.cache.owner.v1", "tag-ann");
    const tab = createFakeStorage();
    tab.setItem("deckterm.settings.owner.v1", "tag-ann");
    const store = createSettingsStore({ fetchImpl, storage, tabStorage: tab, scheduler: createFakeScheduler() });
    await store.load();
    expect(store.get("dock.height")).toBe(30);
    expect(store.get(LIST)).toBeUndefined();
    expect(store.owner).toBeNull();
  }
});

// A list change is not taken while the owner is unknown, and no PUT goes out
// either: after a failed load the read in front of the first PUT names it.
test("every PUT carries the owner the store read; after a failed load the read in front of the first PUT names it", async () => {
  const puts = [];
  let loadFails = false;
  const fetchImpl = async (url, options = {}) => {
    if ((options.method || "GET") === "PUT") {
      puts.push(JSON.parse(options.body));
      return jsonResponse({ settings: {}, owner: "tag-ann", versions: {} });
    }
    if (loadFails) throw new Error("network down");
    return jsonResponse({ settings: {}, owner: "tag-ann", versions: {} });
  };
  const store = createSettingsStore({ fetchImpl, storage: createFakeStorage(), scheduler: createFakeScheduler() });
  await store.load();
  expect(store.owner).toBe("tag-ann");
  store.set("dock.height", 1);
  await store.flush();
  expect(puts.at(-1).owner).toBe("tag-ann");

  loadFails = true;
  const own = createFakeStorage();
  own.setItem("deckterm.settings.cache.v1", JSON.stringify({ "deckterm.copyOwner": "tag-ann" }));
  const late = createSettingsStore({ fetchImpl, storage: own, scheduler: createFakeScheduler() });
  await late.load();
  expect(late.owner).toBeNull();
  loadFails = false;
  late.set("dock.height", 2);
  await late.flush();
  expect(puts.at(-1)).toEqual({ settings: { "dock.height": 2 }, owner: "tag-ann" });
  expect(late.owner).toBe("tag-ann");
  late.setRebased(LIST, [{ name: "a", command: "x" }], (list) => [...(list || []), { name: "a", command: "x" }]);
  await late.flush();
  expect(puts.at(-1).owner).toBe("tag-ann");
  expect(puts.at(-1).expect).toEqual({ [LIST]: null });
});

// Rewritten in fix round 3: the list change is taken (the owner is known
// from a first load) and a later refused load drops it.
test("a refused load (401 or 403) drops the queued list changes: nobody is signed in", async () => {
  for (const status of [401, 403]) {
    const requests = [];
    let refuse = false;
    const store = createSettingsStore({
      fetchImpl: async (url, options = {}) => {
        requests.push(options.method || "GET");
        if (refuse) return jsonResponse({}, status);
        return jsonResponse({ settings: {}, owner: "tag-ann", versions: {} });
      },
      storage: createFakeStorage(),
      scheduler: createFakeScheduler(),
    });
    await store.load();
    expect(store.setRebased(LIST, [{ name: "a", command: "x" }], (list) => [...(list || []), { name: "a", command: "x" }])).toBe(true);
    refuse = true;
    await store.load();
    expect(store.get(LIST)).toBeUndefined();
    requests.length = 0;
    await store.flush();
    expect(requests).toEqual([]);
  }
});

// A fake server for one person with versions and a held PUT.
function versionedServer(initial = {}) {
  const settings = { ...initial };
  const puts = [];
  let held = null;
  const answer = () =>
    jsonResponse({
      settings: structuredClone(settings),
      owner: "tag-ann",
      versions: Object.fromEntries(
        [LIST, FOLDERS].filter((k) => k in settings).map((k) => [k, JSON.stringify(settings[k])]),
      ),
    });
  return {
    settings,
    puts,
    holdNextPut() {
      held = { arrived: null, gate: null };
      held.arrived = new Promise((r) => (held.arrive = r));
      held.gate = new Promise((r) => (held.release = r));
      return held;
    },
    fetchImpl: async (url, options = {}) => {
      if ((options.method || "GET") !== "PUT") return answer();
      const body = JSON.parse(options.body);
      puts.push(body);
      if (held) {
        const h = held;
        held = null;
        h.arrive();
        await h.gate;
      }
      for (const [k, v] of Object.entries(body.settings)) {
        if (v === null) delete settings[k];
        else settings[k] = v;
      }
      return answer();
    },
  };
}

test("the same change function queued again during a flush is not taken out with its first enqueue", async () => {
  const server = versionedServer({ [LIST]: [] });
  const store = createSettingsStore({ fetchImpl: server.fetchImpl, storage: createFakeStorage(), scheduler: createFakeScheduler() });
  await store.load();
  const addX = (list) => [...(list || []), { name: `x${(list || []).length}`, command: "x" }];
  store.setRebased(LIST, addX([]), addX);
  const held = server.holdNextPut();
  const flushing = store.flush();
  await held.arrived;
  store.setRebased(LIST, [{ name: "stale", command: "copy" }], addX);
  held.release();
  await flushing;
  await store.flush();
  expect(server.settings[LIST].map((e) => e.name)).toEqual(["x0", "x1"]);
});

test("a whole-value set() pending under a later change is kept as the first step", async () => {
  const server = versionedServer({ [LIST]: [{ name: "a", command: "x" }, { name: "b", command: "y" }] });
  const store = createSettingsStore({ fetchImpl: server.fetchImpl, storage: createFakeStorage(), scheduler: createFakeScheduler() });
  await store.load();
  store.set(LIST, null);
  const addC = (list) => [...(list || []), { name: "c", command: "z" }];
  store.setRebased(LIST, addC([]), addC);
  await store.flush();
  expect(server.settings[LIST]).toEqual([{ name: "c", command: "z" }]);
});

// The first-owner setup happens in a living tab: before it the server names
// the login as the settings owner, after it the person. The page then calls
// reidentify() (web/app.js onBootstrapFinished), or its next write would be
// refused as another person's and the store would stop on the first screen.
function createSetupServer() {
  const accounts = {
    "tag-login": { "dock.height": 7 },
    "tag-person": { "dock.height": 7, [LIST]: [{ name: "kept", command: "x" }] },
  };
  const state = { who: "tag-login", puts: [] };
  const fetchImpl = async (url, options = {}) => {
    const who = state.who;
    if ((options.method || "GET") === "PUT") {
      const body = JSON.parse(options.body);
      state.puts.push({ who, body });
      if (body.owner && body.owner !== who) {
        return jsonResponse({ reason: "settings_owner_changed" }, 409);
      }
      Object.assign(accounts[who], body.settings);
    }
    return jsonResponse({ settings: { ...accounts[who] }, owner: who, versions: {} });
  };
  return { accounts, state, fetchImpl };
}

test("after the first-owner setup the page reidentifies: the new owner is taken and writes go on", async () => {
  const server = createSetupServer();
  let notices = 0;
  const store = createSettingsStore({
    fetchImpl: server.fetchImpl,
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
    onOwnerChanged: () => {
      notices += 1;
    },
  });
  await store.load();
  expect(store.owner).toBe("tag-login");
  server.state.who = "tag-person"; // setup finished: the same login is a person now
  expect(await store.reidentify()).toBe(true);
  expect(store.owner).toBe("tag-person");
  expect(store.ownerChanged).toBe(false);
  expect(store.get(LIST)).toEqual([{ name: "kept", command: "x" }]);
  expect(store.set("dock.height", 9)).toBe(true);
  await store.flush();
  expect(server.state.puts.at(-1).body.owner).toBe("tag-person");
  expect(server.accounts["tag-person"]["dock.height"]).toBe(9);
  expect(notices).toBe(0);
});

test("reidentify drops what was pending and restarts a store that had stopped", async () => {
  const server = createSetupServer();
  const store = createSettingsStore({
    fetchImpl: server.fetchImpl,
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
  });
  await store.load();
  server.state.who = "tag-person";
  // A write that went out between the setup and the page's call: refused, the store stops.
  store.set("dock.height", 8);
  await store.flush().catch(() => {});
  expect(store.ownerChanged).toBe(true);
  expect(server.accounts["tag-person"]["dock.height"]).toBe(7);
  expect(await store.reidentify()).toBe(true);
  expect(store.ownerChanged).toBe(false);
  expect(store.owner).toBe("tag-person");
  // Nothing from before is sent now.
  const putsBefore = server.state.puts.length;
  await store.flush();
  expect(server.state.puts.length).toBe(putsBefore);
  expect(store.get("dock.height")).toBe(7);
  expect(store.set("dock.height", 5)).toBe(true);
  await store.flush();
  expect(server.accounts["tag-person"]["dock.height"]).toBe(5);
});

test("a write refused because the store is full is dropped, not sent again, and the page is told once", async () => {
  const puts = [];
  let full = true;
  const notices = [];
  const scheduler = createFakeScheduler();
  const server = { "palette.savedCommands": [{ name: "a", command: "x" }] };
  const store = createSettingsStore({
    fetchImpl: async (_url, options = {}) => {
      if (options.method !== "PUT") {
        return new Response(JSON.stringify({ settings: { ...server }, owner: "o1", versions: {} }));
      }
      const body = JSON.parse(options.body);
      puts.push(body.settings);
      if (full) {
        return new Response(
          JSON.stringify({ error: "settings store full", reason: "settings_full" }),
          { status: 400 },
        );
      }
      Object.assign(server, body.settings);
      return new Response(JSON.stringify({ settings: { ...server }, owner: "o1" }));
    },
    storage: createFakeStorage(),
    scheduler,
    onSettingsFull: () => notices.push("full"),
  });
  await store.load();
  store.set("dock.height", 40);
  expect(
    store.setRebased(
      "palette.savedCommands",
      [{ name: "a", command: "x" }, { name: "b", command: "y" }],
      (list) => [...(list || []), { name: "b", command: "y" }],
    ),
  ).toBe(true);

  const error = await store.flush().then(() => null, (e) => e);
  expect(error?.code).toBe("settings_full");
  expect(notices).toEqual(["full"]);
  expect(puts).toHaveLength(1);
  // The refused list change is gone from the page's copy too.
  expect(store.get("palette.savedCommands")).toEqual([{ name: "a", command: "x" }]);

  // Nothing is retried on its own, and the next change goes alone.
  await scheduler.runAll();
  expect(puts).toHaveLength(1);
  full = false;
  store.set("dock.enabled", true);
  await scheduler.runAll();
  expect(puts).toEqual([
    {
      "dock.height": 40,
      "palette.savedCommands": [{ name: "a", command: "x" }, { name: "b", command: "y" }],
    },
    { "dock.enabled": true },
  ]);
  expect(notices).toEqual(["full"]);
  expect(server["palette.savedCommands"]).toEqual([{ name: "a", command: "x" }]);
});

test("a write DeckTerm refuses with an error sentence is dropped, not sent again, and the page is told once", async () => {
  const puts = [];
  let refuse = true;
  const full = [];
  const refused = [];
  const scheduler = createFakeScheduler();
  const server = { "palette.savedCommands": [{ name: "a", command: "x" }] };
  const store = createSettingsStore({
    fetchImpl: async (_url, options = {}) => {
      if (options.method !== "PUT") {
        return new Response(JSON.stringify({ settings: { ...server }, owner: "o1", versions: {} }));
      }
      const body = JSON.parse(options.body);
      puts.push(body.settings);
      if (refuse) {
        return new Response(
          JSON.stringify({ error: "settings value too large: dock.height" }),
          { status: 400 },
        );
      }
      Object.assign(server, body.settings);
      return new Response(JSON.stringify({ settings: { ...server }, owner: "o1" }));
    },
    storage: createFakeStorage(),
    scheduler,
    onSettingsFull: () => full.push("full"),
    onWriteRefused: (message) => refused.push(message),
  });
  await store.load();
  store.set("dock.height", 40);
  expect(
    store.setRebased(
      "palette.savedCommands",
      [{ name: "a", command: "x" }, { name: "b", command: "y" }],
      (list) => [...(list || []), { name: "b", command: "y" }],
    ),
  ).toBe(true);

  const error = await store.flush().then(() => null, (e) => e);
  expect(error?.code).toBe("settings_refused");
  expect(refused).toEqual(["settings value too large: dock.height"]);
  expect(full).toEqual([]);
  expect(puts).toHaveLength(1);
  // The refused list change is gone from the page's copy too.
  expect(store.get("palette.savedCommands")).toEqual([{ name: "a", command: "x" }]);

  // Nothing is retried on its own, and the next change goes alone and is saved.
  await scheduler.runAll();
  expect(puts).toHaveLength(1);
  refuse = false;
  store.set("dock.enabled", true);
  await scheduler.runAll();
  expect(puts).toEqual([
    {
      "dock.height": 40,
      "palette.savedCommands": [{ name: "a", command: "x" }, { name: "b", command: "y" }],
    },
    { "dock.enabled": true },
  ]);
  expect(server["dock.enabled"]).toBe(true);
  expect(server["dock.height"]).toBeUndefined();
  expect(refused).toHaveLength(1);
});

test("the server's sentence handed to the page is text of at most 200 characters", async () => {
  const refused = [];
  const store = createSettingsStore({
    fetchImpl: async (_url, options = {}) => {
      if (options.method !== "PUT") return new Response(JSON.stringify({ settings: {}, owner: "o1" }));
      return new Response(JSON.stringify({ error: "x".repeat(500) }), { status: 400 });
    },
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
    onWriteRefused: (message) => refused.push(message),
  });
  await store.load();
  store.set("dock.height", 40);
  await expect(store.flush()).rejects.toMatchObject({ code: "settings_refused" });
  expect(refused).toEqual(["x".repeat(200)]);
});

test("a 400 without DeckTerm's error body is no refusal: no notice, and the values stay for the next try as before", async () => {
  const puts = [];
  const notices = [];
  const store = createSettingsStore({
    fetchImpl: async (_url, options = {}) => {
      if (options.method !== "PUT") return new Response(JSON.stringify({ settings: {}, owner: "o1" }));
      puts.push(JSON.parse(options.body).settings);
      if (puts.length === 1) return new Response("<html>Bad Request</html>", { status: 400 });
      return new Response(JSON.stringify({ message: "not ours" }), { status: 400 });
    },
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
    onSettingsFull: () => notices.push("full"),
    onWriteRefused: () => notices.push("refused"),
  });
  await store.load();
  store.set("dock.height", 40);
  await expect(store.flush()).rejects.toThrow("HTTP 400");
  store.set("dock.enabled", true);
  await expect(store.flush()).rejects.toThrow("HTTP 400");
  expect(puts).toEqual([{ "dock.height": 40 }, { "dock.height": 40, "dock.enabled": true }]);
  expect(notices).toEqual([]);
});

// The person's account is turned off (web/access-denied.js, callerAccountOff):
// the server refuses every write, so the store sends none, keeps none for
// later and says nothing; the page's one card or notice says it.
const { setCallerAccountOff } = require("./access-denied.js");

function accountStore({ answer, lists = false, copy = null } = {}) {
  const calls = [];
  const notices = [];
  const scheduler = createFakeScheduler();
  const storage = createFakeStorage();
  if (copy) storage.setItem("deckterm.settings.cache.v1", JSON.stringify(copy));
  const store = createSettingsStore({
    fetchImpl: async (url, options = {}) => {
      calls.push(options.method || "GET");
      if (answer) return answer(options);
      return new Response(
        JSON.stringify({ settings: lists ? { "palette.savedCommands": [] } : {}, owner: "o1", versions: {} }),
        { status: 200 },
      );
    },
    storage,
    scheduler,
    onOwnerChanged: () => notices.push("owner"),
    onSettingsFull: () => notices.push("full"),
    onWriteRefused: () => notices.push("refused"),
  });
  return { store, calls, notices, scheduler, storage };
}

test("a turned-off account: no setting is sent, none is kept, and no caller sees an error", async () => {
  const { store, calls, notices, scheduler, storage } = accountStore({ lists: true });
  await store.load();
  // One change waits for its PUT when the page learns of the account.
  store.set("dock.height", 40);
  const addX = (list) => [...(list || []), { name: "x", command: "y" }];
  store.setRebased("palette.savedCommands", addX([]), addX);
  const copy = storage.getItem("deckterm.settings.cache.v1");
  calls.length = 0;
  expect(store.writesStopped).toBe(false);
  setCallerAccountOff(true);
  try {
    expect(store.writesStopped).toBe(true);
    await scheduler.runAll();
    // The page shows a later change, and that is all.
    expect(store.set("dock.enabled", true)).toBe(false);
    expect(store.setRebased("dock.order", ["a"], () => ["a"])).toBe(false);
    expect(store.set("workspace.recentFolders", [])).toBe(false);
    expect(store.get("dock.enabled")).toBe(true);
    expect(await store.flush()).toBeUndefined();
    await scheduler.runAll();
    expect(storage.getItem("deckterm.settings.cache.v1")).toBe(copy);
  } finally {
    setCallerAccountOff(false);
  }
  // Nothing was put aside for a later flush.
  await store.flush();
  await scheduler.runAll();
  expect(calls).toEqual([]);
  expect(notices).toEqual([]);
});

test("a refused first load (401 or 403): writes wait until an answer names whose settings they are, and go only over that person's own copy", async () => {
  for (const [status, own] of [[401, true], [403, true], [401, false], [403, false]]) {
    let refuse = true;
    const { store, calls, notices, scheduler } = accountStore({
      copy: own ? { "deckterm.copyOwner": "o1" } : null,
      answer: () =>
        refuse
          ? new Response("{}", { status })
          : new Response(JSON.stringify({ settings: {}, owner: "o1", versions: {} }), { status: 200 }),
    });
    await store.load();
    calls.length = 0;
    expect(store.set("dock.height", 40)).toBe(true);
    await scheduler.runAll();
    await expect(store.flush()).rejects.toThrow("refused");
    expect([status, calls, notices]).toEqual([status, [], []]);
    expect(store.get("dock.height")).toBe(40);
    // The page reads again when it comes back into view, and is let in.
    refuse = false;
    await store.refresh("attention.seen");
    await store.flush();
    expect(calls).toEqual(own ? ["GET", "PUT"] : ["GET"]);
    expect(store.get("dock.height")).toBe(own ? 40 : undefined);
  }
});

test("a turned-off account: a flush that is reading the lists sends no PUT after it", async () => {
  const { store, calls } = accountStore({ lists: true });
  await store.load();
  const addX = (list) => [...(list || []), { name: "x", command: "y" }];
  store.setRebased("palette.savedCommands", addX([]), addX);
  calls.length = 0;
  try {
    const flushing = store.flush();
    setCallerAccountOff(true);
    expect(await flushing).toBeUndefined();
  } finally {
    setCallerAccountOff(false);
  }
  await store.flush();
  expect(calls).toEqual(["GET"]);
});

test("a turned-off account: a first load without an answer is not tried again, and a refresh asks nothing", async () => {
  const { store, calls, scheduler } = accountStore({
    answer: () => {
      throw new TypeError("network down");
    },
  });
  await store.load();
  calls.length = 0;
  setCallerAccountOff(true);
  try {
    await scheduler.runAll();
    expect(await store.refresh("attention.seen")).toBeUndefined();
    expect(calls).toEqual([]);
  } finally {
    setCallerAccountOff(false);
  }
});

// Requests that never end. fetchImpl behaves as the browser's fetch: it gives
// up when its signal does. `hang`: "answer" (none comes) or "body" (its text
// never ends). passLimit() lets the time limit of every open request pass.
function hangingServer() {
  const server = { hang: null, asked: [], limits: [], settings: {} };
  server.fetchImpl = async (_url, options = {}) => {
    const method = options.method || "GET";
    server.asked.push(method);
    const never = () =>
      new Promise((_resolve, reject) =>
        options.signal?.addEventListener("abort", () => reject(options.signal.reason)),
      );
    if (server.hang === "answer") return never();
    if (server.hang === "body") return { ok: true, status: 200, json: never };
    if (method === "PUT") Object.assign(server.settings, JSON.parse(options.body).settings);
    return jsonResponse({ settings: { ...server.settings }, owner: "o1", versions: {} });
  };
  server.passLimit = () => {
    for (const { controller } of server.limits.splice(0))
      controller.abort(new DOMException("too late", "TimeoutError"));
  };
  return server;
}

// Runs with a stand-in for AbortSignal.timeout, so that no test waits.
async function withRequestLimits(server, run) {
  const real = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    const controller = new AbortController();
    server.limits.push({ ms, controller });
    return controller.signal;
  };
  try {
    await run();
  } finally {
    AbortSignal.timeout = real;
  }
}
const within = (promise) => Promise.race([promise, Bun.sleep(500).then(() => "still waiting")]);

test("a save that gets no answer ends after 20 s as one that failed on the network, and the later ones go out", async () => {
  const server = hangingServer();
  await withRequestLimits(server, async () => {
    const store = createSettingsStore({
      fetchImpl: server.fetchImpl,
      storage: createFakeStorage(),
      scheduler: createFakeScheduler(),
    });
    await store.load();
    server.limits.length = 0;
    server.hang = "answer";
    store.set("dock.height", 40);
    const first = store.flush().then(() => "saved", () => "failed");
    store.set("dock.enabled", true);
    const second = store.flush().then(() => "saved", () => "failed");
    await Bun.sleep(0);
    expect(server.limits.map(({ ms }) => ms)).toEqual([20000]);
    server.hang = null;
    server.passLimit();
    expect([await within(first), await within(second)]).toEqual(["failed", "saved"]);
    expect(server.settings).toEqual({ "dock.height": 40, "dock.enabled": true });
    // The read in front of a list change, whose answer begins and never ends.
    const add = (list) => [...(list || []), { name: "a", command: "x" }];
    store.setRebased(LIST, add([]), add);
    server.asked.length = 0;
    server.hang = "body";
    const read = store.flush().then(() => "saved", () => "failed");
    await Bun.sleep(0);
    server.hang = null;
    server.passLimit();
    expect(await within(read)).toBe("failed");
    expect(server.asked).toEqual(["GET"]);
    await store.flush();
    expect(server.settings[LIST]).toEqual([{ name: "a", command: "x" }]);
  });
});

test("a first load that gets no answer ends after 20 s: the browser's copy is shown and the load is tried again", async () => {
  for (const hang of ["answer", "body"]) {
    const server = hangingServer();
    await withRequestLimits(server, async () => {
      const storage = createFakeStorage();
      storage.setItem("deckterm.settings.cache.v1", JSON.stringify({ "dock.height": 30, "deckterm.copyOwner": "o1" }));
      const waits = [];
      const store = createSettingsStore({
        fetchImpl: server.fetchImpl,
        storage,
        scheduler: { schedule: (_fn, ms) => waits.push(ms), cancel() {} },
      });
      server.hang = hang;
      const load = store.load().then(() => "ended");
      await Bun.sleep(0);
      expect(server.limits.map(({ ms }) => ms)).toEqual([20000]);
      server.passLimit();
      expect([hang, await within(load)]).toEqual([hang, "ended"]);
      expect([store.get("dock.height"), store.owner, waits]).toEqual([30, null, [5000]]);
    });
  }
});

test("a refused first load, then reidentify: no save goes out before its own answer names the owner", async () => {
  const asked = [];
  const held = [];
  let refuse = true;
  const store = createSettingsStore({
    fetchImpl: async (_url, options = {}) => {
      asked.push(options.method || "GET");
      if (refuse) return jsonResponse({}, 403);
      if (options.method !== "PUT") await new Promise((resolve) => held.push(resolve));
      return jsonResponse({ settings: {}, owner: "o1", versions: {} });
    },
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
  });
  await store.load();
  refuse = false;
  asked.length = 0;
  const again = store.reidentify();
  await Bun.sleep(0);
  store.set("dock.height", 40);
  const flush = store.flush().catch(() => {});
  await Bun.sleep(0);
  // The flush only reads: whose settings these are is not known yet.
  expect([asked, store.owner]).toEqual([["GET", "GET"], null]);
  for (const answer of held) answer();
  await flush;
  expect(await again).toBe(true);
  // Made before the owner was named: dropped, not sent.
  expect(asked).toEqual(["GET", "GET"]);
  store.set("dock.height", 50);
  await store.flush();
  expect(asked).toEqual(["GET", "GET", "PUT"]);
});

// A first load without an answer. The browser's copy is shown meanwhile, and
// it may be another person's: it carries the owner tag of the person it was
// made for, nothing is written before an answer names who is signed in, and
// what was changed on top of somebody else's copy is dropped.
const COPY_KEY = "deckterm.settings.cache.v1";
const COPY_OWNER = "deckterm.copyOwner";

// One browser and one server. `down` fails every request; `who` is signed in.
function sharedBrowser({ who = "ann", copy = null } = {}) {
  const storage = createFakeStorage();
  if (copy) storage.setItem(COPY_KEY, JSON.stringify(copy));
  const server = { who, down: true, people: {}, requests: [], puts: [] };
  const mine = () => (server.people[server.who] ||= {});
  const jobs = [];
  const replaced = [];
  // What the store said was dropped, per replacement.
  const dropped = [];
  const ownerChanges = [];
  const open = () => {
    const store = createSettingsStore({
      storage,
      scheduler: {
        schedule: (fn, ms) => jobs.push({ fn, ms }),
        cancel: (id) => {
          if (jobs[id - 1]) jobs[id - 1].fn = null;
        },
      },
      onCopyReplaced: (keys) => {
        replaced.push(store.owner);
        dropped.push(keys);
      },
      onOwnerChanged: () => ownerChanges.push(store.owner),
      fetchImpl: async (_url, options = {}) => {
        const method = options.method || "GET";
        server.requests.push(method);
        if (server.down) return jsonResponse({}, 503);
        if (method === "PUT") {
          const body = JSON.parse(options.body);
          server.puts.push({ who: server.who, ...body });
          if (body.owner && body.owner !== `tag-${server.who}`) {
            return jsonResponse({ reason: "settings_owner_changed" }, 409);
          }
          Object.assign(mine(), body.settings);
        }
        return jsonResponse({ settings: structuredClone(mine()), owner: `tag-${server.who}`, versions: {} });
      },
    });
    return store;
  };
  const runJobs = async (wanted) => {
    for (const job of jobs.filter((entry) => entry.fn && wanted(entry.ms))) {
      const { fn } = job;
      job.fn = null;
      await fn();
      await Bun.sleep(0); // the debounced flush is not awaited by its timer
    }
  };
  return {
    storage,
    server,
    replaced,
    dropped,
    ownerChanges,
    open,
    copy: () => JSON.parse(storage.getItem(COPY_KEY)),
    runRetry: () => runJobs((ms) => ms >= 1000),
    runDebounce: () => runJobs((ms) => ms < 1000),
  };
}

const ANN_TABS = { schemaVersion: 1, tabs: [{ type: "file", ref: "/work/ann/plan.md" }], activeKey: null };

test("the browser copy remembers whose it is; the tag is no setting", async () => {
  const browser = sharedBrowser();
  browser.server.down = false;
  browser.server.people.ann = { "dock.height": 7, "files.defaultCwd": "/work/ann", "layout.editorTabs": ANN_TABS };
  const store = browser.open();
  await store.load();
  // The same keys as before, and the tag beside them.
  expect(browser.copy()).toEqual({ ...browser.server.people.ann, [COPY_OWNER]: "tag-ann" });
  browser.server.down = true;
  const offline = browser.open();
  await offline.load();
  expect(offline.get("files.defaultCwd")).toBe("/work/ann");
  expect(offline.get("layout.editorTabs")).toEqual(ANN_TABS);
  expect(offline.get(COPY_OWNER)).toBeUndefined();
  offline.set("dock.height", 8);
  expect(browser.copy()).toEqual({ ...browser.server.people.ann, "dock.height": 8, [COPY_OWNER]: "tag-ann" });
});

test("the same person after a failed first load: only what they changed is sent, with the tag, and nothing else of theirs is overwritten", async () => {
  for (const named of ["flush", "retry", "refresh"]) {
    const browser = sharedBrowser({
      copy: { "dock.height": 7, "files.defaultCwd": "/work/old", "layout.editorTabs": ANN_TABS, [COPY_OWNER]: "tag-ann" },
    });
    // Another device saved a newer folder and newer tabs meanwhile.
    const newer = { "dock.height": 7, "files.defaultCwd": "/work/new", "layout.editorTabs": { ...ANN_TABS, tabs: [] } };
    browser.server.people.ann = { ...newer };
    const store = browser.open();
    await store.load();
    // Their own copy is shown meanwhile.
    expect(store.get("files.defaultCwd")).toBe("/work/old");
    expect(store.set("dock.height", 40)).toBe(true);
    await expect(store.flush()).rejects.toThrow("HTTP 503");
    expect(browser.server.requests).toEqual(["GET", "GET"]);
    browser.server.down = false;
    if (named === "retry") await browser.runRetry();
    if (named === "refresh") await store.refresh("attention.seen");
    if (named === "flush") await store.flush();
    // After a retry the change goes out by itself.
    if (named === "retry") {
      await browser.runDebounce();
      expect(browser.server.puts).toHaveLength(1);
    }
    await store.flush();
    expect(browser.server.puts).toEqual([{ who: "ann", settings: { "dock.height": 40 }, owner: "tag-ann" }]);
    expect(browser.server.people.ann).toEqual({ ...newer, "dock.height": 40 });
    expect(store.get("dock.height")).toBe(40);
    expect(browser.replaced).toEqual([]);
  }
});

test("a change that waits as a step goes out after the retry that got its answer, with the tag", async () => {
  const browser = sharedBrowser({ copy: { [COPY_OWNER]: "tag-ann" } });
  const store = browser.open();
  await store.load();
  expect(store.setRebased("layout.order", ["a"], (order) => [...(order || []), "a"])).toBe(true);
  await expect(store.flush()).rejects.toThrow("HTTP 503");
  browser.server.down = false;
  browser.server.people.ann = { "layout.order": ["b"] };
  await browser.runRetry();
  await browser.runDebounce();
  expect(browser.server.puts).toEqual([{ who: "ann", settings: { "layout.order": ["b", "a"] }, owner: "tag-ann" }]);
});

test("another person after a failed first load: the copy gives way to their settings and what was changed on top of it is dropped", async () => {
  for (const tag of ["tag-ann", null]) {
    for (const named of ["flush", "debounce", "retry", "refresh", "load"]) {
      const browser = sharedBrowser({
        who: "ben",
        copy: { "files.defaultCwd": "/work/ann", "layout.editorTabs": ANN_TABS, ...(tag ? { [COPY_OWNER]: tag } : {}) },
      });
      browser.server.people.ben = { "dock.height": 3, [LIST]: [{ name: "mine", command: "ls" }], "attention.seen": { b: 1 } };
      const before = structuredClone(browser.server.people.ben);
      const store = browser.open();
      await store.load();
      store.set("dock.height", 40);
      store.set("files.defaultCwd", store.get("files.defaultCwd"));
      store.setRebased("layout.order", ["a"], () => ["a"]);
      browser.server.down = false;
      if (named === "flush") await store.flush();
      if (named === "debounce") await browser.runDebounce();
      if (named === "retry") await browser.runRetry();
      if (named === "load") await store.load();
      if (named === "refresh") {
        const pageHeld = { "ann-session": 9 };
        expect(await store.refresh("attention.seen", (local, remote) => ({ ...local, ...remote, ...pageHeld }))).toEqual({ b: 1 });
      }
      expect([named, browser.server.puts, browser.server.people.ben]).toEqual([named, [], before]);
      expect(store.owner).toBe("tag-ben");
      expect(store.ownerChanged).toBe(false);
      expect(store.get("dock.height")).toBe(3);
      expect(store.get("files.defaultCwd")).toBeUndefined();
      expect(store.get("layout.editorTabs")).toBeUndefined();
      expect(store.get("layout.order")).toBeUndefined();
      expect(store.get(LIST)).toEqual(before[LIST]);
      expect(browser.copy()).toEqual({ "dock.height": 3, "attention.seen": { b: 1 }, [COPY_OWNER]: "tag-ben" });
      expect(browser.replaced).toEqual(["tag-ben"]);
      expect(browser.ownerChanges).toEqual([]);
      // From now on it is an ordinary page of theirs.
      store.set("dock.height", 5);
      await store.flush();
      expect(browser.server.puts).toEqual([{ who: "ben", settings: { "dock.height": 5 }, owner: "tag-ben" }]);
    }
  }
});

test("a replaced copy tells the page which changes were dropped, once, and says so when there were none", async () => {
  for (const copy of [null, { "files.defaultCwd": "/work/ann", [COPY_OWNER]: "tag-ann" }]) {
    for (const changed of [true, false]) {
      const browser = sharedBrowser({ who: "ben", copy });
      const store = browser.open();
      await store.load();
      if (changed) {
        store.set("dock.height", 40);
        store.setRebased("layout.order", ["a"], () => ["a"]);
      }
      browser.server.down = false;
      await browser.runRetry();
      await store.refresh("attention.seen");
      await store.load();
      expect(browser.dropped).toEqual([changed ? ["dock.height", "layout.order"] : []]);
    }
  }
});

test("without a copy in the browser nobody knows who made the changes before the first answer: they are dropped", async () => {
  for (const named of ["flush", "retry", "refresh", "load"]) {
    const browser = sharedBrowser();
    browser.server.people.ann = { "dock.height": 3 };
    const store = browser.open();
    await store.load();
    store.set("dock.height", 40);
    store.setRebased("layout.order", ["a"], () => ["a"]);
    // Whose this copy is was never known.
    expect(browser.copy()).toEqual({ "dock.height": 40, "layout.order": ["a"] });
    browser.server.down = false;
    if (named === "flush") await store.flush();
    if (named === "retry") await browser.runRetry();
    if (named === "refresh") await store.refresh("attention.seen");
    if (named === "load") await store.load();
    await browser.runDebounce();
    expect([named, browser.server.puts]).toEqual([named, []]);
    expect(store.get("dock.height")).toBe(3);
    expect(store.get("layout.order")).toBeUndefined();
    expect(browser.replaced).toEqual(["tag-ann"]);
    expect(browser.copy()).toEqual({ "dock.height": 3, [COPY_OWNER]: "tag-ann" });
    store.set("dock.height", 41);
    await store.flush();
    expect(browser.server.puts).toEqual([{ who: "ann", settings: { "dock.height": 41 }, owner: "tag-ann" }]);
  }
});

test("a change made while the first load is on its way follows the same rule", async () => {
  for (const tag of ["tag-ann", "tag-ben", null]) {
    const browser = sharedBrowser({ copy: tag ? { [COPY_OWNER]: tag } : null });
    browser.server.down = false;
    browser.server.people.ann = { "dock.height": 3 };
    const store = browser.open();
    const loading = store.load();
    store.set("dock.height", 40);
    await loading;
    await browser.runDebounce();
    expect([tag, browser.server.puts.map((put) => put.settings)]).toEqual([tag, tag === "tag-ann" ? [{ "dock.height": 40 }] : []]);
    // The page has read nothing before this answer.
    expect(browser.replaced).toEqual([]);
  }
});

test("a change made over one person's copy does not pass to the person whose copy a later load finds", async () => {
  const browser = sharedBrowser({ who: "ben", copy: { [COPY_OWNER]: "tag-ann" } });
  const store = browser.open();
  await store.load();
  store.set("dock.height", 40);
  // Another tab saved the next person's copy meanwhile.
  browser.storage.setItem(COPY_KEY, JSON.stringify({ [COPY_OWNER]: "tag-ben" }));
  await store.load();
  browser.server.down = false;
  await store.flush();
  await browser.runRetry();
  await browser.runDebounce();
  expect(browser.server.puts).toEqual([]);
});

test("a first load that answers takes the server's settings, whoever the copy belongs to, and the page is told nothing", async () => {
  const browser = sharedBrowser({ who: "ben", copy: { "files.defaultCwd": "/work/ann", [COPY_OWNER]: "tag-ann" } });
  browser.server.down = false;
  browser.server.people.ben = { "dock.height": 3 };
  const store = browser.open();
  await store.load();
  expect(store.get("files.defaultCwd")).toBeUndefined();
  expect(store.get("dock.height")).toBe(3);
  expect(browser.replaced).toEqual([]);
  expect(browser.copy()).toEqual({ "dock.height": 3, [COPY_OWNER]: "tag-ben" });
});

test("a later load without an answer never brings another person's copy into the page", async () => {
  const browser = sharedBrowser();
  browser.server.down = false;
  browser.server.people.ann = { "dock.height": 7 };
  const store = browser.open();
  await store.load();
  browser.storage.setItem(COPY_KEY, JSON.stringify({ "files.defaultCwd": "/work/ben", [COPY_OWNER]: "tag-ben" }));
  browser.server.down = true;
  await store.load();
  expect(store.get("files.defaultCwd")).toBeUndefined();
  expect(store.get("dock.height")).toBe(7);
});

test("a change made before the first load has ended leaves the browser's copy as it is", async () => {
  const browser = sharedBrowser({ copy: { "files.defaultCwd": "/work/ann", [COPY_OWNER]: "tag-ann" } });
  const store = browser.open();
  store.set("dock.height", 40);
  expect(browser.copy()).toEqual({ "files.defaultCwd": "/work/ann", [COPY_OWNER]: "tag-ann" });
  await store.load();
  expect(store.get("files.defaultCwd")).toBe("/work/ann");
  expect(store.get("dock.height")).toBe(40);
  browser.server.down = false;
  await store.flush();
  expect(browser.server.puts).toEqual([{ who: "ann", settings: { "dock.height": 40 }, owner: "tag-ann" }]);
});

test("an answer that names no owner lets nothing out; a change made under it is dropped once one is named", async () => {
  const requests = [];
  let owner;
  const store = createSettingsStore({
    fetchImpl: async (_url, options = {}) => {
      requests.push(options.method || "GET");
      return jsonResponse({ settings: {}, owner });
    },
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
  });
  await store.load();
  store.set("dock.height", 40);
  await expect(store.flush()).rejects.toThrow("names no owner");
  expect(requests).toEqual(["GET", "GET"]);
  owner = "tag-ann";
  await store.flush();
  expect(requests).toEqual(["GET", "GET", "GET"]);
  expect(store.get("dock.height")).toBeUndefined();
  store.set("dock.height", 41);
  await store.flush();
  expect(requests).toEqual(["GET", "GET", "GET", "PUT"]);
});

test("a refused read in front of a write sends nothing and keeps the change", async () => {
  let status = 503;
  const puts = [];
  const storage = createFakeStorage();
  storage.setItem(COPY_KEY, JSON.stringify({ [COPY_OWNER]: "tag-ann" }));
  const store = createSettingsStore({
    fetchImpl: async (_url, options = {}) => {
      if (options.method === "PUT") puts.push(JSON.parse(options.body));
      return jsonResponse({ settings: {}, owner: "tag-ann", versions: {} }, status);
    },
    storage,
    scheduler: createFakeScheduler(),
  });
  await store.load();
  store.set("dock.height", 40);
  status = 401;
  await expect(store.flush()).rejects.toThrow("refused");
  expect(puts).toEqual([]);
  status = 200;
  await store.flush();
  expect(puts).toEqual([{ settings: { "dock.height": 40 }, owner: "tag-ann" }]);
});

// The page's part (web/app.js): restoring is not a change, and what the page
// still holds of a replaced copy goes.
test("restoring the editor tabs writes nothing, also when no tab could be opened again", async () => {
  const EditorTabs = require("./editor-tabs.js");
  const { page, sets } = await editorTabsPage(EditorTabs, { "layout.editorTabs": ANN_TABS });
  page.canReopenTab = async () => false; // the server refuses every one
  await page.restoreEditorTabs();
  expect(page.editorTabs.model.state.tabs).toEqual([]);
  page.canReopenTab = async () => true;
  await page.restoreEditorTabs();
  expect(page.editorTabs.model.state.tabs.map((tab) => tab.ref)).toEqual(["/work/ann/plan.md"]);
  expect(sets).toEqual([]);
  // What the person opens is a change.
  page.editorTabs.model.open(EditorTabs.makeFileTab("/work/ann/new.md", { preview: false }));
  expect(sets.map(([key]) => key)).toEqual(["layout.editorTabs"]);
});

test("the layout's version stamp and its empty tab list are written only over settings whose owner is known", async () => {
  const app = await Bun.file(new URL("./app.js", import.meta.url)).text();
  expect(app.match(/IdeShell\.migrateLayoutState\(/g)).toHaveLength(1);
  expect(app).toMatch(/if \(this\.settingsStore\?\.owner\)\s+window\.IdeShell\.migrateLayoutState\(this\.settingsStore\);/);
});

test("a replaced copy: the page takes the person's folder, tabs and seen marks, and keeps only a tab with unsaved changes", async () => {
  const EditorTabs = require("./editor-tabs.js");
  const settings = { "layout.editorTabs": ANN_TABS };
  const { page, sets } = await editorTabsPage(EditorTabs, settings);
  await page.restoreEditorTabs();
  page.editorTabs.model.open(EditorTabs.makeFileTab("/work/shared/draft.md", { preview: false }));
  page.editorTabHandles.set("file:/work/shared/draft.md", { isDirty: () => true });
  sets.length = 0;
  // A restore of the old copy is still asking the server when it is replaced.
  let letGo;
  page.canReopenTab = () => new Promise((resolve) => (letGo = resolve));
  const late = page.restoreEditorTabs();
  page.canReopenTab = async () => true;
  settings["layout.editorTabs"] = { ...ANN_TABS, tabs: [{ type: "file", ref: "/work/ben/notes.md" }] };
  page._attentionSeen = { "ann-session": 9 };
  page.showReplacedSettings();
  letGo(true);
  await late;
  await Bun.sleep(0);
  expect(page.editorTabs.model.state.tabs.map((tab) => tab.ref)).toEqual(["/work/ben/notes.md", "/work/shared/draft.md"]);
  expect(page.steps).toEqual([["folder", ""], "settings applied, quiet", "launcher", "settings list", "layout"]);
  expect(page._attentionSeen).toBeNull();
  expect(page.notificationSettingsInitialized).toBe(true);
  expect(sets).toEqual([]);
});

test("a replaced copy: the person reads once that changes were not saved, and nothing when none of theirs was dropped", async () => {
  const { page } = await editorTabsPage(require("./editor-tabs.js"), {});
  page.showReplacedSettings([]);
  // The page itself marks what was looked at: no change that anybody misses.
  page.showReplacedSettings(["attention.seen"]);
  expect(page.notices).toEqual([]);
  page.showReplacedSettings(["attention.seen", "dock.height"]);
  expect(page.notices).toHaveLength(1);
  expect(page.notices[0]).toMatchObject({
    key: "settings-replaced",
    kind: "warning",
    body: "Your settings were read from the server just now, and changes made before that were not saved.",
  });
  const app = await Bun.file(new URL("./app.js", import.meta.url)).text();
  expect(app).toContain("onCopyReplaced: (dropped) => this.showReplacedSettings(dropped),");
});

test("a replaced copy that ends the IDE mode: a restore still asking the server puts nothing back", async () => {
  const EditorTabs = require("./editor-tabs.js");
  const { page, sets } = await editorTabsPage(EditorTabs, { "layout.editorTabs": ANN_TABS });
  let letGo;
  page.canReopenTab = () => new Promise((resolve) => (letGo = resolve));
  const late = page.restoreEditorTabs();
  page.ideShell.applyMode = () => (page.isIdeModeActive = () => false);
  page.showReplacedSettings();
  letGo(true);
  await late;
  expect(page.editorTabs.model.state.tabs).toEqual([]);
  expect(sets).toEqual([]);
});

test("no saved tab comes back while the person's account is turned off, Settings included, and the server is not asked", async () => {
  const EditorTabs = require("./editor-tabs.js");
  const { setCallerAccountOff } = require("./access-denied");
  const saved = { ...ANN_TABS, tabs: [{ type: "settings", ref: "global" }, ...ANN_TABS.tabs] };
  const { page, sets } = await editorTabsPage(EditorTabs, { "layout.editorTabs": saved });
  const open = () => page.editorTabs.model.state.tabs.map((tab) => tab.type);
  const asked = [];
  let letGo;
  page.canReopenTab = (tab) => {
    asked.push(tab.type);
    return new Promise((resolve) => (letGo = resolve));
  };
  try {
    // The page learns of the account while the tabs are being looked at.
    const late = page.restoreEditorTabs();
    await Bun.sleep(0);
    setCallerAccountOff(true);
    page.canReopenTab = async (tab) => void asked.push(tab.type);
    letGo(true);
    await Promise.race([late, Bun.sleep(50)]);
    expect(open()).toEqual([]);
    // It knew before.
    asked.length = 0;
    await page.restoreEditorTabs();
    expect([asked, open()]).toEqual([[], []]);
    // Nothing is saved as closed.
    expect(sets).toEqual([]);
  } finally {
    setCallerAccountOff(false);
  }
  page.canReopenTab = async () => true;
  await page.restoreEditorTabs();
  expect(open()).toEqual(["settings", "file"]);
});

// The editor-tab methods of app.js over the real model and a plain store.
async function editorTabsPage(EditorTabs, settings) {
  const app = await Bun.file(new URL("./app.js", import.meta.url)).text();
  const method = (name) => {
    const start = app.search(new RegExp("\\n  (async )?" + name + "\\(.*\\) \\{\\n"));
    if (start < 0) throw new Error("no method " + name);
    return app.slice(start, app.indexOf("\n  }\n", start) + 4);
  };
  const sets = [];
  // The controller without its page: the model and the app's hook.
  class EditorTabsController {
    constructor({ onChange }) {
      this.model = new EditorTabs.EditorTabsModel();
      this.model.onChange = onChange;
    }
    restoreState(state) {
      this.model.setState(state);
    }
  }
  const names = ["initEditorTabs", "restoreEditorTabs", "setRestoredEditorTabs", "showReplacedSettings"];
  const page = new Function("window", "document", `return new (class {${names.map(method).join("\n")}})();`)(
    { EditorTabs: { ...EditorTabs, EditorTabsController }, AccessDenied: require("./access-denied") },
    {},
  );
  page.settingsStore = { get: (key, fallback) => settings[key] ?? fallback, set: (...args) => sets.push(args) };
  page.isIdeModeActive = () => true;
  page.canReopenTab = async () => true;
  page.steps = [];
  page.notices = [];
  page.notify = (notice) => page.notices.push(notice);
  page.terminals = new Map();
  page.setDirectoryValue = (value, { persist }) => page.steps.push(persist ? "SAVED" : ["folder", value]);
  page.settingsRuntime = {
    applyAll: () => page.steps.push(`settings applied, ${page.notificationSettingsInitialized ? "with sounds" : "quiet"}`),
  };
  page.refreshWorkspaceLauncher = async () => page.steps.push("launcher");
  page.settingsManager = { renderList: () => page.steps.push("settings list") };
  page.ideShell = { applyMode: () => page.steps.push("layout") };
  page.initEditorTabs();
  return { page, sets };
}
