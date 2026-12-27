const { test, expect } = require("bun:test");
const {
  migrateLegacySettings,
  migrateDeprecatedStoreSettings,
  removeLegacySettings,
  LEGACY_KEY_MAP,
} = require("./settings-migration.js");
const SettingsMigration = require("./settings-migration.js");
const { createSettingsStore } = require("./settings-store.js");

// Minimal schema covering every canonical target so coerceValue resolves types.
const SCHEMA = [
  {
    key: "terminal.fontSize",
    type: "number",
    default: 14,
    min: 8,
    max: 32,
  },
  { key: "terminal.wrapLines", type: "toggle", default: true },
  { key: "terminal.autoCopy", type: "toggle", default: false },
  { key: "terminal.extraKeysVisible", type: "toggle", default: false },
  {
    key: "tasks.view",
    type: "select",
    default: "list",
    options: [
      { value: "list", label: "List" },
      { value: "board", label: "Board" },
    ],
  },
  { key: "files.defaultCwd", type: "text", default: "" },
  {
    key: "git.diffMode",
    type: "select",
    default: "split",
    options: ["split", "inline"],
  },
];

// In-memory storage emulating localStorage (string values only).
function fakeStorage(initial = {}) {
  const data = { ...initial };
  return {
    getItem(k) {
      return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null;
    },
    setItem(k, v) {
      data[k] = String(v);
    },
    removeItem(k) {
      delete data[k];
    },
    _data: data,
  };
}

// In-memory store emulating settingsStore get/set with presence semantics.
function fakeStore(initial = {}) {
  const cache = { ...initial };
  return {
    has(key) {
      return Object.prototype.hasOwnProperty.call(cache, key);
    },
    get(key, fallback) {
      return Object.prototype.hasOwnProperty.call(cache, key)
        ? cache[key]
        : fallback;
    },
    set(key, value) {
      cache[key] = value;
    },
    _cache: cache,
  };
}

test("migrates each legacy key to its canonical key with coercion", () => {
  const storage = fakeStorage({
    "opencode-font-size": "20",
    "opencode-wrap-lines": "1",
    autoCopyEnabled: "true",
    extraKeysVisible: "false",
    "deckterm-task-view": "board",
    "opencode-web-dir": "/home/deploy/project",
  });
  const store = fakeStore();

  const result = migrateLegacySettings(storage, store, SCHEMA);

  expect(store.get("terminal.fontSize")).toBe(20);
  expect(store.get("terminal.wrapLines")).toBe(true);
  expect(store.get("terminal.autoCopy")).toBe(true);
  expect(store.get("terminal.extraKeysVisible")).toBe(false);
  expect(store.get("tasks.view")).toBe("board");
  expect(store.get("files.defaultCwd")).toBe("/home/deploy/project");
  expect(result.migrated.sort()).toEqual(
    [
      "terminal.fontSize",
      "terminal.wrapLines",
      "terminal.autoCopy",
      "terminal.extraKeysVisible",
      "tasks.view",
      "files.defaultCwd",
    ].sort(),
  );
});

test("presence not truthiness: a falsy legacy value still migrates", () => {
  // "0" font size, autoCopy "false", wrap "0", empty cwd are all valid.
  const storage = fakeStorage({
    autoCopyEnabled: "false",
    "opencode-wrap-lines": "0",
    "opencode-web-dir": "",
  });
  const store = fakeStore();

  migrateLegacySettings(storage, store, SCHEMA);

  expect(store.has("terminal.autoCopy")).toBe(true);
  expect(store.get("terminal.autoCopy")).toBe(false);
  expect(store.has("terminal.wrapLines")).toBe(true);
  expect(store.get("terminal.wrapLines")).toBe(false);
  // Empty-string cwd is a present legacy value and must migrate.
  expect(store.has("files.defaultCwd")).toBe(true);
  expect(store.get("files.defaultCwd")).toBe("");
});

test("does not overwrite a canonical value already present in the store (even if falsy)", () => {
  const storage = fakeStorage({
    "opencode-font-size": "20",
    autoCopyEnabled: "true",
  });
  // Store already holds canonical values, including a falsy one.
  const store = fakeStore({
    "terminal.fontSize": 11,
    "terminal.autoCopy": false,
  });

  const result = migrateLegacySettings(storage, store, SCHEMA);

  expect(store.get("terminal.fontSize")).toBe(11);
  expect(store.get("terminal.autoCopy")).toBe(false);
  expect(result.migrated).toEqual([]);
});

test("absent legacy keys are skipped", () => {
  const storage = fakeStorage({ "opencode-font-size": "16" });
  const store = fakeStore();

  const result = migrateLegacySettings(storage, store, SCHEMA);

  expect(result.migrated).toEqual(["terminal.fontSize"]);
  expect(store.has("terminal.wrapLines")).toBe(false);
  expect(store.has("files.defaultCwd")).toBe(false);
});

test("idempotent: a store flagged migratedV1 is a no-op", () => {
  const storage = fakeStorage({ "opencode-font-size": "20" });
  const store = fakeStore({ "settings.migratedV1": true });

  const result = migrateLegacySettings(storage, store, SCHEMA);

  expect(result.migrated).toEqual([]);
  expect(result.alreadyMigrated).toBe(true);
  expect(store.has("terminal.fontSize")).toBe(false);
});

test("does NOT set the migratedV1 flag itself (caller owns flush-then-flag)", () => {
  const storage = fakeStorage({ "opencode-font-size": "20" });
  const store = fakeStore();

  migrateLegacySettings(storage, store, SCHEMA);

  expect(store.has("settings.migratedV1")).toBe(false);
});

test("numeric coercion clamps out-of-range legacy values to the schema range", () => {
  const storage = fakeStorage({ "opencode-font-size": "999" });
  const store = fakeStore();

  migrateLegacySettings(storage, store, SCHEMA);

  expect(store.get("terminal.fontSize")).toBe(32);
});

test("LEGACY_KEY_MAP exposes the six documented mappings", () => {
  expect(LEGACY_KEY_MAP).toEqual({
    "opencode-font-size": "terminal.fontSize",
    "opencode-wrap-lines": "terminal.wrapLines",
    autoCopyEnabled: "terminal.autoCopy",
    extraKeysVisible: "terminal.extraKeysVisible",
    "deckterm-task-view": "tasks.view",
    "opencode-web-dir": "files.defaultCwd",
  });
});

test("moves the old git.diffLayout choice to canonical git.diffMode", () => {
  const store = fakeStore({ "git.diffLayout": "inline" });
  const result = migrateDeprecatedStoreSettings(store, SCHEMA);
  expect(result.migrated).toEqual(["git.diffMode"]);
  expect(store.get("git.diffMode")).toBe("inline");
  expect(store.get("git.diffLayout")).toBeNull();
});

test("orange migrates to blue: a stored orange accent becomes blue, other accents stay", () => {
  const store = fakeStore({ "appearance.accent": "orange" });
  const result = migrateDeprecatedStoreSettings(store, SCHEMA);
  expect(store.get("appearance.accent")).toBe("blue");
  expect(result.migrated).toContain("appearance.accent");
  // A second load finds nothing to move.
  expect(migrateDeprecatedStoreSettings(store, SCHEMA).migrated).toEqual([]);
  for (const accent of ["blue", "green", "purple", "pink"]) {
    const kept = fakeStore({ "appearance.accent": accent });
    expect(migrateDeprecatedStoreSettings(kept, SCHEMA).migrated).not.toContain("appearance.accent");
    expect(kept.get("appearance.accent")).toBe(accent);
  }
  // No accent stored: nothing is written.
  const empty = fakeStore();
  migrateDeprecatedStoreSettings(empty, SCHEMA);
  expect(empty.has("appearance.accent")).toBe(false);
});

test("requires an explicit auto-fetch re-enable after the formerly inert value", () => {
  const store = fakeStore({
    "git.autoFetchInterval": 60,
    "workspace.confirmDestructive": false,
    "terminal.scrollbackLimit": 2000,
  });
  const result = migrateDeprecatedStoreSettings(store, SCHEMA);
  expect(result.migrated).toContain("git.autoFetchInterval");
  expect(result.migrated).toContain("workspace.confirmDestructive");
  expect(result.migrated).toContain("terminal.scrollbackLimit");
  expect(store.get("git.autoFetchInterval")).toBe(0);
  expect(store.get("workspace.confirmDestructive")).toBe(true);
  expect(store.get("terminal.scrollbackLimit")).toBe(10000);
  expect(store.get("settings.effectiveControlsV1")).toBe(true);
  expect(result.activationMarked).toBe(true);
});

test("effective-control safety migration is one-time and retains safe historic values", () => {
  const store = fakeStore({
    "git.autoFetchInterval": 0,
    "workspace.confirmDestructive": true,
    "terminal.scrollbackLimit": 15000,
  });
  const first = migrateDeprecatedStoreSettings(store, SCHEMA);
  expect(first.migrated).toEqual([]);
  expect(first.activationMarked).toBe(true);
  // A later deliberate lower scrollback/disabled confirmation must be kept.
  store.set("terminal.scrollbackLimit", 2000);
  store.set("workspace.confirmDestructive", false);
  const second = migrateDeprecatedStoreSettings(store, SCHEMA);
  expect(second.migrated).toEqual([]);
  expect(second.activationMarked).toBe(false);
  expect(store.get("terminal.scrollbackLimit")).toBe(2000);
  expect(store.get("workspace.confirmDestructive")).toBe(false);
});

// The page's part (web/app.js runSettingsMigration), over the real store.
const OLD_KEYS = {
  "opencode-font-size": "20",
  "opencode-web-dir": "/work/ann",
};

// One browser and the server's settings per person. visit(who) is a page load
// as that person; failGet and failPut make the server answer 503.
function sharedBrowser(old = OLD_KEYS) {
  const storage = fakeStorage({ ...old, other: "kept" });
  const people = {};
  const puts = [];
  // `prepare` gets the loaded store and `as(name)`, which signs another
  // person in; `failReread` fails every read after the page's first.
  const visit = async (who, { failGet = false, failPut = false, failReread = false, prepare = null } = {}) => {
    let reads = 0;
    const as = (name) => {
      who = name;
      people[who] ||= {};
    };
    as(who);
    const store = createSettingsStore({
      storage,
      scheduler: { schedule: () => 1, cancel() {} },
      fetchImpl: async (_url, options = {}) => {
        const put = options.method === "PUT";
        if (!put) reads += 1;
        const mine = people[who];
        if (put ? failPut : failGet || (failReread && reads > 1)) return new Response("{}", { status: 503 });
        if (put) {
          puts.push(who);
          Object.assign(mine, JSON.parse(options.body).settings);
        }
        return new Response(JSON.stringify({ settings: { ...mine }, owner: `tag-${who}` }));
      },
    });
    const app = await Bun.file(new URL("./app.js", import.meta.url)).text();
    const start = app.indexOf("  async runSettingsMigration() {");
    const source = app.slice(start, app.indexOf("\n  }\n", start) + 4);
    const page = new Function("window", "localStorage", `return ({\n${source}\n});`)(
      { SettingsMigration, SettingsSchema: { SETTINGS_SCHEMA: SCHEMA } },
      storage,
    );
    page.settingsStore = store;
    await store.load();
    prepare?.(store, as);
    await page.runSettingsMigration();
    return store;
  };
  const oldKeys = () => Object.keys(LEGACY_KEY_MAP).filter((key) => storage.getItem(key) !== null);
  return { storage, people, puts, visit, oldKeys };
}

test("removeLegacySettings removes the old keys and nothing else, and survives a broken storage", () => {
  const storage = fakeStorage({ ...OLD_KEYS, other: "kept" });
  removeLegacySettings(storage);
  expect(storage._data).toEqual({ other: "kept" });
  removeLegacySettings(null);
  removeLegacySettings({
    removeItem() {
      throw new Error("denied");
    },
  });
});

test("the browser's old settings go to one person: once saved they are removed", async () => {
  const browser = sharedBrowser();
  await browser.visit("ann");
  expect(browser.people.ann).toMatchObject({
    "terminal.fontSize": 20,
    "files.defaultCwd": "/work/ann",
    "settings.migratedV1": true,
  });
  expect(browser.oldKeys()).toEqual([]);
  expect(browser.storage.getItem("other")).toBe("kept");
  const ben = await browser.visit("ben");
  expect(ben.get("files.defaultCwd")).toBeUndefined();
  expect(browser.people.ben).not.toHaveProperty("files.defaultCwd");
  expect(browser.people.ben).not.toHaveProperty("terminal.fontSize");
});

test("a person whose settings were moved before: the old keys are removed, not read", async () => {
  const browser = sharedBrowser();
  browser.people.ann = { "settings.migratedV1": true, "settings.effectiveControlsV1": true };
  await browser.visit("ann");
  expect(browser.oldKeys()).toEqual([]);
  expect(browser.puts).toEqual([]);
  expect(browser.people.ann).not.toHaveProperty("files.defaultCwd");
});

test("while no answer has named the person nothing is moved and nothing is written", async () => {
  const browser = sharedBrowser();
  const store = await browser.visit("ann", { failGet: true });
  await store.flush().catch(() => {});
  expect(browser.puts).toEqual([]);
  expect(store.get("files.defaultCwd")).toBeUndefined();
  expect(browser.oldKeys()).toHaveLength(2);
  // The next page load that reaches the server moves them.
  await browser.visit("ann");
  expect(browser.people.ann["files.defaultCwd"]).toBe("/work/ann");
  expect(browser.oldKeys()).toEqual([]);
});

test("a save that failed keeps the old keys for the next page load", async () => {
  const browser = sharedBrowser();
  await browser.visit("ann", { failPut: true });
  expect(browser.oldKeys()).toHaveLength(2);
});

test("the old keys go only when the server confirms the move for the person it started with", async () => {
  // The flush resolved, but nothing was saved.
  const unsaved = sharedBrowser();
  await unsaved.visit("ann", {
    prepare: (store) => {
      store.flush = async () => {};
    },
  });
  expect(unsaved.puts).toEqual([]);
  expect(unsaved.oldKeys()).toHaveLength(2);
  // It was saved, but the server does not answer the question.
  const unanswered = sharedBrowser();
  await unanswered.visit("ann", { failReread: true });
  expect(unanswered.people.ann["settings.migratedV1"]).toBe(true);
  expect(unanswered.oldKeys()).toHaveLength(2);
  // Meanwhile the store works for somebody whose settings were moved before.
  const other = sharedBrowser();
  other.people.ben = { "settings.migratedV1": true };
  await other.visit("ann", {
    prepare: (store, as) => {
      store.flush = async () => {
        as("ben");
        await store.reidentify();
      };
    },
  });
  expect(other.oldKeys()).toHaveLength(2);
});

test("a turned-off account's page keeps the old keys: nothing was saved", async () => {
  const { setCallerAccountOff } = require("./access-denied.js");
  const browser = sharedBrowser();
  setCallerAccountOff(true);
  try {
    await browser.visit("ann");
  } finally {
    setCallerAccountOff(false);
  }
  expect(browser.puts).toEqual([]);
  expect(browser.oldKeys()).toHaveLength(2);
});
