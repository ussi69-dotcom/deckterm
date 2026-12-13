const { test, expect, describe } = require("bun:test");
const {
  SETTINGS_SCHEMA,
  searchSchema,
  categoriesOf,
  defaultsOf,
  coerceValue,
  schemaForDevice,
} = require("./settings-schema.js");
const {
  COMPLETION_SOUND_PATTERNS,
  COMPLETION_VOLUME_MULTIPLIERS,
  shouldPlayCompletionSound,
} = require("./notification-sounds.js");

const byKey = (key) => SETTINGS_SCHEMA.find((d) => d.key === key);

describe("SETTINGS_SCHEMA shape", () => {
  test("every entry has the required declarative fields", () => {
    const types = new Set(["toggle", "number", "select", "text"]);
    for (const def of SETTINGS_SCHEMA) {
      expect(typeof def.key).toBe("string");
      expect(def.key.length).toBeGreaterThan(0);
      expect(typeof def.category).toBe("string");
      expect(typeof def.label).toBe("string");
      expect(typeof def.description).toBe("string");
      expect(types.has(def.type)).toBe(true);
      expect(def).toHaveProperty("default");
      expect(typeof def.searchText).toBe("string");
      if (def.type === "select") {
        expect(Array.isArray(def.options)).toBe(true);
        expect(def.options.length).toBeGreaterThan(0);
        // default must be a valid option value
        const values = def.options.map((o) =>
          typeof o === "object" ? o.value : o,
        );
        expect(values).toContain(def.default);
      }
      if (def.type === "number") {
        expect(typeof def.min).toBe("number");
        expect(typeof def.max).toBe("number");
        expect(def.min).toBeLessThanOrEqual(def.max);
      }
    }
  });

  test("keys are unique", () => {
    const keys = SETTINGS_SCHEMA.map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("includes the 6 migrated canonical keys", () => {
    for (const key of [
      "terminal.fontSize",
      "terminal.wrapLines",
      "terminal.autoCopy",
      "terminal.extraKeysVisible",
      "tasks.view",
      "files.defaultCwd",
    ]) {
      expect(byKey(key)).toBeDefined();
    }
  });

  test("includes the design's new settings", () => {
    expect(byKey("git.diffMode")).toBeDefined();
    expect(byKey("terminal.scrollbackLimit")).toBeDefined();
    expect(byKey("files.defaultCwd")).toBeDefined();
    expect(byKey("windows.snapBehavior")).toBeDefined();
    expect(byKey("workspace.reconnectBehavior")).toBeDefined();
    expect(byKey("git.autoFetchInterval")).toBeDefined();
    expect(byKey("workspace.confirmDestructive")).toBeDefined();
    expect(byKey("appearance.accent")).toBeDefined();
  });

  test("editor.autosave defaults to off with a 1s/5s select", () => {
    const def = byKey("editor.autosave");
    expect(def).toBeDefined();
    expect(def.type).toBe("select");
    expect(def.default).toBe("off");
    const values = def.options.map((o) =>
      typeof o === "object" ? o.value : o,
    );
    expect(values).toEqual(["off", "1000", "5000"]);
  });

  test("terminal.renderer defaults to auto with an auto/default select", () => {
    const def = byKey("terminal.renderer");
    expect(def).toBeDefined();
    expect(def.type).toBe("select");
    expect(def.default).toBe("auto");
    const values = def.options.map((o) =>
      typeof o === "object" ? o.value : o,
    );
    expect(values).toEqual(["auto", "default"]);
  });

  test("window snapping defaults to grid to preserve historic corner snapping", () => {
    const def = byKey("windows.snapBehavior");
    expect(def.default).toBe("grid");
    expect(def.options.map((option) => option.value)).toEqual([
      "off",
      "edges",
      "grid",
    ]);
  });

  test("destructive confirmation is explicitly scoped to Git actions", () => {
    const def = byKey("workspace.confirmDestructive");
    expect(def.label).toBe("Confirm destructive Git actions");
    expect(def.description).toContain("Git file change");
    expect(def.description).toContain("Git stash");
    expect(def.default).toBe(true);
  });

  test("completion notifications expose mode, volume, push, and several sounds", () => {
    const mode = byKey("notifications.soundMode");
    const sound = byKey("notifications.sound");
    const volume = byKey("notifications.soundVolume");
    const push = byKey("notifications.pushEnabled");
    expect(mode.default).toBe("unfocused");
    expect(mode.options.map((option) => option.value)).toEqual([
      "always",
      "unfocused",
      "off",
    ]);
    expect(sound.options.map((option) => option.value)).toEqual([
      "chime",
      "ping",
      "bell",
      "pop",
    ]);
    expect(volume.default).toBe("loud");
    expect(volume.options.map((option) => option.value)).toEqual([
      "normal",
      "loud",
      "maximum",
    ]);
    expect(push.type).toBe("toggle");
    expect(push.deviceLocal).toBe(true);
  });
});

describe("extra keys bar visibility per device class", () => {
  test("desktop keeps terminal.extraKeysVisible (default hidden)", () => {
    const def = byKey("terminal.extraKeysVisible");
    expect(def.type).toBe("toggle");
    expect(def.default).toBe(false);
    expect(def.deviceClass).toBe("desktop");
  });

  test("touch has its own terminal.extraKeysVisibleTouch (default visible)", () => {
    const def = byKey("terminal.extraKeysVisibleTouch");
    expect(def).toBeDefined();
    expect(def.type).toBe("toggle");
    expect(def.default).toBe(true);
    expect(def.deviceClass).toBe("touch");
    expect(def.category).toBe("Terminal");
    expect(def.description).toMatch(/phone|tablet/i);
  });

  test("schemaForDevice keeps only the current device's extra-keys entry", () => {
    const desktopKeys = schemaForDevice(SETTINGS_SCHEMA, "desktop").map(
      (d) => d.key,
    );
    const touchKeys = schemaForDevice(SETTINGS_SCHEMA, "touch").map(
      (d) => d.key,
    );
    expect(desktopKeys).toContain("terminal.extraKeysVisible");
    expect(desktopKeys).not.toContain("terminal.extraKeysVisibleTouch");
    expect(touchKeys).toContain("terminal.extraKeysVisibleTouch");
    expect(touchKeys).not.toContain("terminal.extraKeysVisible");
  });

  test("schemaForDevice leaves every device-neutral entry in order", () => {
    const neutral = SETTINGS_SCHEMA.filter((d) => !d.deviceClass);
    for (const cls of ["desktop", "touch"]) {
      expect(
        schemaForDevice(SETTINGS_SCHEMA, cls).filter((d) => !d.deviceClass),
      ).toEqual(neutral);
    }
    // One extra-keys toggle per device: same length on both.
    expect(schemaForDevice(SETTINGS_SCHEMA, "desktop").length).toBe(
      schemaForDevice(SETTINGS_SCHEMA, "touch").length,
    );
  });

  test("the Agents overview has one toggle per device class, on by default", () => {
    const desktop = byKey("agents.panelVisible");
    const touch = byKey("agents.summaryVisibleTouch");
    for (const def of [desktop, touch]) {
      expect(def).toBeDefined();
      expect(def.type).toBe("toggle");
      expect(def.default).toBe(true);
      expect(def.category).toBe("Agents");
    }
    expect(desktop.deviceClass).toBe("desktop");
    expect(touch.deviceClass).toBe("touch");
    const desktopKeys = schemaForDevice(SETTINGS_SCHEMA, "desktop").map(
      (d) => d.key,
    );
    const touchKeys = schemaForDevice(SETTINGS_SCHEMA, "touch").map(
      (d) => d.key,
    );
    expect(desktopKeys).toContain("agents.panelVisible");
    expect(desktopKeys).not.toContain("agents.summaryVisibleTouch");
    expect(touchKeys).toContain("agents.summaryVisibleTouch");
    expect(touchKeys).not.toContain("agents.panelVisible");
  });

  test("schemaForDevice tolerates a missing schema", () => {
    expect(schemaForDevice(null, "touch")).toEqual([]);
  });
});

describe("categoriesOf", () => {
  test("returns ordered unique categories in the canonical order", () => {
    expect(categoriesOf(SETTINGS_SCHEMA)).toEqual([
      "Appearance",
      "Terminal",
      "Windows & Layout",
      "Agents",
      "Git",
      "Files",
      "Tasks",
      "Notifications",
      "Advanced",
    ]);
  });

  test("dedupes while preserving first-seen order", () => {
    const schema = [
      { category: "Terminal" },
      { category: "Git" },
      { category: "Terminal" },
      { category: "Appearance" },
    ];
    expect(categoriesOf(schema)).toEqual(["Terminal", "Git", "Appearance"]);
  });
});

describe("defaultsOf", () => {
  test("maps every key to its default", () => {
    const defaults = defaultsOf(SETTINGS_SCHEMA);
    expect(Object.keys(defaults).length).toBe(SETTINGS_SCHEMA.length);
    for (const def of SETTINGS_SCHEMA) {
      expect(defaults[def.key]).toEqual(def.default);
    }
  });
});

describe("searchSchema", () => {
  test("empty / whitespace query returns all entries", () => {
    expect(searchSchema(SETTINGS_SCHEMA, "")).toEqual(SETTINGS_SCHEMA);
    expect(searchSchema(SETTINGS_SCHEMA, "   ")).toEqual(SETTINGS_SCHEMA);
    expect(searchSchema(SETTINGS_SCHEMA, undefined)).toEqual(SETTINGS_SCHEMA);
  });

  test("matches on label case-insensitively", () => {
    const results = searchSchema(SETTINGS_SCHEMA, "FONT");
    expect(results.some((d) => d.key === "terminal.fontSize")).toBe(true);
  });

  test("matches on category", () => {
    const results = searchSchema(SETTINGS_SCHEMA, "git");
    expect(results.length).toBeGreaterThan(0);
    expect(
      results.every((d) =>
        /git/i.test(
          `${d.category} ${d.label} ${d.description} ${d.searchText}`,
        ),
      ),
    ).toBe(true);
  });

  test("matches on searchText synonyms", () => {
    const schema = [
      {
        key: "a.b",
        category: "Terminal",
        label: "Wrap lines",
        description: "Soft wrap",
        type: "toggle",
        default: true,
        searchText: "reflow truncate columns",
      },
    ];
    expect(searchSchema(schema, "reflow")).toHaveLength(1);
  });

  test("ranks a label match above a description-only match", () => {
    const schema = [
      {
        key: "desc.only",
        category: "Misc",
        label: "Zebra",
        description: "contains alpha keyword",
        type: "text",
        default: "",
        searchText: "",
      },
      {
        key: "label.match",
        category: "Misc",
        label: "Alpha widget",
        description: "nothing",
        type: "text",
        default: "",
        searchText: "",
      },
    ];
    const results = searchSchema(schema, "alpha");
    expect(results).toHaveLength(2);
    expect(results[0].key).toBe("label.match");
  });

  test("no match returns empty", () => {
    expect(searchSchema(SETTINGS_SCHEMA, "zzzznotathing")).toEqual([]);
  });
});

describe("coerceValue", () => {
  test("number coerces and clamps to [min, max]", () => {
    const def = { type: "number", default: 14, min: 8, max: 32 };
    expect(coerceValue(def, "20")).toBe(20);
    expect(coerceValue(def, 100)).toBe(32);
    expect(coerceValue(def, 2)).toBe(8);
    expect(coerceValue(def, 16)).toBe(16);
  });

  test("number falls back to default on non-numeric", () => {
    const def = { type: "number", default: 14, min: 8, max: 32 };
    expect(coerceValue(def, "abc")).toBe(14);
    expect(coerceValue(def, null)).toBe(14);
    expect(coerceValue(def, NaN)).toBe(14);
  });

  test("select validates against options, invalid → default", () => {
    const def = {
      type: "select",
      default: "split",
      options: [
        { value: "split", label: "Split" },
        { value: "inline", label: "Inline" },
      ],
    };
    expect(coerceValue(def, "inline")).toBe("inline");
    expect(coerceValue(def, "bogus")).toBe("split");
  });

  test("select supports plain string options", () => {
    const def = { type: "select", default: "a", options: ["a", "b", "c"] };
    expect(coerceValue(def, "c")).toBe("c");
    expect(coerceValue(def, "z")).toBe("a");
  });

  test("toggle coerces to boolean", () => {
    const def = { type: "toggle", default: false };
    expect(coerceValue(def, true)).toBe(true);
    expect(coerceValue(def, false)).toBe(false);
    expect(coerceValue(def, "true")).toBe(true);
    expect(coerceValue(def, "false")).toBe(false);
    expect(coerceValue(def, 0)).toBe(false);
    expect(coerceValue(def, 1)).toBe(true);
  });

  test("text coerces to string", () => {
    const def = { type: "text", default: "" };
    expect(coerceValue(def, "hello")).toBe("hello");
    expect(coerceValue(def, 42)).toBe("42");
    expect(coerceValue(def, null)).toBe("");
    expect(coerceValue(def, undefined)).toBe("");
  });

  test("real schema entries coerce sanely", () => {
    expect(coerceValue(byKey("terminal.fontSize"), "9999")).toBe(
      byKey("terminal.fontSize").max,
    );
    expect(coerceValue(byKey("terminal.wrapLines"), "true")).toBe(true);
    expect(coerceValue(byKey("git.diffMode"), "nope")).toBe(
      byKey("git.diffMode").default,
    );
  });
});

describe("completion sound policy", () => {
  test("distinguishes focused and unfocused pages", () => {
    expect(
      shouldPlayCompletionSound("off", {
        documentHidden: true,
        documentFocused: false,
      }),
    ).toBe(false);
    expect(
      shouldPlayCompletionSound("always", {
        documentHidden: false,
        documentFocused: true,
      }),
    ).toBe(true);
    expect(
      shouldPlayCompletionSound("unfocused", {
        documentHidden: false,
        documentFocused: true,
      }),
    ).toBe(false);
    expect(
      shouldPlayCompletionSound("unfocused", {
        documentHidden: true,
        documentFocused: true,
      }),
    ).toBe(true);
  });

  test("ships four non-empty synthesized sound patterns", () => {
    expect(Object.keys(COMPLETION_SOUND_PATTERNS)).toEqual([
      "chime",
      "ping",
      "bell",
      "pop",
    ]);
    for (const pattern of Object.values(COMPLETION_SOUND_PATTERNS)) {
      expect(pattern.length).toBeGreaterThan(0);
      expect(pattern.every((note) => note.frequency > 0)).toBe(true);
      expect(pattern.every((note) => note.duration > 0)).toBe(true);
    }
  });

  test("offers progressively louder capped volume multipliers", () => {
    expect(COMPLETION_VOLUME_MULTIPLIERS.normal).toBeGreaterThan(1);
    expect(COMPLETION_VOLUME_MULTIPLIERS.loud).toBeGreaterThan(
      COMPLETION_VOLUME_MULTIPLIERS.normal,
    );
    expect(COMPLETION_VOLUME_MULTIPLIERS.maximum).toBeGreaterThan(
      COMPLETION_VOLUME_MULTIPLIERS.loud,
    );
  });
});

describe("Accent setting", () => {
  test("orange migrates to blue: no orange option, and a stored orange reads blue", () => {
    const accent = byKey("appearance.accent");
    const values = accent.options.map((o) => (typeof o === "object" ? o.value : o));
    // Amber means only "needs you", so the Accent setting offers no orange.
    expect(values).toEqual(["blue", "green", "purple", "pink"]);
    expect(accent.default).toBe("blue");
    // A stored "orange" is no longer a valid value and reads as blue.
    expect(coerceValue(accent, "orange")).toBe("blue");
    // The migration step moves the stored value itself, with the real schema.
    const { migrateDeprecatedStoreSettings } = require("./settings-migration.js");
    const cache = { "appearance.accent": "orange" };
    const store = {
      has: (key) => Object.prototype.hasOwnProperty.call(cache, key),
      get: (key, fallback) =>
        Object.prototype.hasOwnProperty.call(cache, key) ? cache[key] : fallback,
      set: (key, value) => {
        cache[key] = value;
      },
    };
    migrateDeprecatedStoreSettings(store, SETTINGS_SCHEMA);
    expect(cache["appearance.accent"]).toBe("blue");
  });
});
