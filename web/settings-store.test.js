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
      return new Response(JSON.stringify({ settings: {} }), { status: 200 });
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
        return new Response(JSON.stringify({ settings: {} }));
      requests.push(JSON.parse(options.body).settings);
      return new Response("no", { status: fail ? 503 : 200 });
    },
    storage: createFakeStorage(),
    scheduler: createFakeScheduler(),
  });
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
        return new Response(JSON.stringify({ settings: {} }));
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
    return new Response(JSON.stringify({ settings: { ...server } }), {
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
  expect(copy()).toEqual({ "dock.height": 30 });
  store.setRebased(LIST, [{ name: "b", command: "y" }], (list) => list);
  store.set(FOLDERS, [{ cwd: "/a", label: "a", lastUsedAt: 1 }]);
  store.set("dock.height", 31);
  expect(copy()).toEqual({ "dock.height": 31 });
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

// Rewritten in fix round 3: a list change is no longer taken while the
// owner is unknown, so a failed load learns the owner from the first answer
// that names it (here the answer of a PUT of an ordinary setting).
test("every PUT carries the owner the store read; a failed load learns it from the next answer", async () => {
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
  const late = createSettingsStore({ fetchImpl, storage: createFakeStorage(), scheduler: createFakeScheduler() });
  await late.load();
  expect(late.owner).toBeNull();
  loadFails = false;
  late.set("dock.height", 2);
  await late.flush();
  expect(puts.at(-1).owner).toBeUndefined();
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
      if (options.method !== "PUT") return new Response(JSON.stringify({ settings: {} }));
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
      if (options.method !== "PUT") return new Response(JSON.stringify({ settings: {} }));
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

function accountStore({ answer, lists = false } = {}) {
  const calls = [];
  const notices = [];
  const scheduler = createFakeScheduler();
  const storage = createFakeStorage();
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

test("a refused first load (401 or 403): writes wait until an answer names whose settings they are", async () => {
  for (const status of [401, 403]) {
    let refuse = true;
    const { store, calls, notices, scheduler } = accountStore({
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
    expect(calls).toEqual(["GET", "PUT"]);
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
