// Saved commands and recent folders belong to the signed-in person, not to
// the browser (audit row M6; design docs/plans/2026-12-12-one-identity-key-design.md).
//
// Both lists live in the person's settings on the server (keys
// "palette.savedCommands" and "workspace.recentFolders", through the settings
// store of web/settings-store.js). The modules that manage the lists
// (createSavedCommandsStore in palette-providers.js, the recent-workspace
// helpers in navigation-surface.js) read and write a storage object;
// createSettingsListStorage gives them one that maps their old local storage
// key names onto those two settings keys.
//
// importBrowserListsOnce moves what the browser held before this change into
// the signed-in person's lists, once: it runs only when the settings store
// knows whose settings it holds (a successful load), merges, saves, and only
// after the save succeeded removes the old local storage keys, so the
// browser's lists go to one person only (whoever opens DeckTerm first in this
// browser). A save that met another person rejects, so nothing is removed
// then. Saved commands the bounds refuse are not dropped silently: they are
// kept aside under NOT_IMPORTED_COMMANDS_KEY (never read by the page again)
// and counted in the result.
//
// Several tabs or devices of one person: every write sends only its change.
// setItem compares the list it is given with the list the store holds and
// queues, with the store's setRebased, a function that applies exactly that
// change to the server's list at the moment of the save: saved commands by
// name (added or changed entries, removed names), recent folders by folder
// (added or changed entries, removed folders; a folder that only fell off the
// end of a full list is not a removal; an empty list over a non-empty one is
// "clear all"). On a name or folder that two tabs both changed, the later
// save wins; everything else either tab did is kept.
//
// Bounds: the server refuses a list beyond these (validatePersonListSetting in
// backend/services/person-settings.ts); the normalizers below keep every list
// the page writes inside them, so one bad entry never blocks a settings save.

const LEGACY_BROWSER_LIST_KEYS = Object.freeze({
  "deckterm-saved-commands": "palette.savedCommands",
  "deckterm.recentWorkspaces.v1": "workspace.recentFolders",
});

// Where the import keeps the saved commands it could not import.
const NOT_IMPORTED_COMMANDS_KEY = "deckterm-saved-commands.not-imported.v1";

const PERSON_LIST_BOUNDS = Object.freeze({
  savedCommands: 100,
  commandNameLength: 120,
  commandLength: 2000,
  recentFolders: 10,
  folderPathLength: 4096,
  folderLabelLength: 4096,
  valueBytes: 16 * 1024,
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function fitBytes(list) {
  const next = [...list];
  while (next.length && JSON.stringify(next).length > PERSON_LIST_BOUNDS.valueBytes) {
    next.pop();
  }
  return next;
}

// Valid {name, command} entries only, first of each name kept, sorted by name
// as the palette store keeps them, within the count and size bounds.
function normalizeSavedCommands(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of value) {
    if (!isPlainObject(entry)) continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const command = typeof entry.command === "string" ? entry.command.trim() : "";
    if (!name || name.length > PERSON_LIST_BOUNDS.commandNameLength) continue;
    if (!command || command.length > PERSON_LIST_BOUNDS.commandLength) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, command });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return fitBytes(out.slice(0, PERSON_LIST_BOUNDS.savedCommands));
}

// Valid {cwd, label, lastUsedAt} entries only, newest first, one per folder,
// within the count and size bounds.
function normalizeRecentFolders(value) {
  if (!Array.isArray(value)) return [];
  const byCwd = new Map();
  for (const entry of value) {
    if (!isPlainObject(entry)) continue;
    const cwd = typeof entry.cwd === "string" ? entry.cwd.trim() : "";
    if (!cwd.startsWith("/") || cwd.length > PERSON_LIST_BOUNDS.folderPathLength) continue;
    const lastUsedAt = Number(entry.lastUsedAt);
    if (typeof entry.lastUsedAt !== "number" || !Number.isFinite(lastUsedAt)) continue;
    const rawLabel = typeof entry.label === "string" ? entry.label.trim() : "";
    const label = (rawLabel || cwd).slice(0, PERSON_LIST_BOUNDS.folderLabelLength);
    const previous = byCwd.get(cwd);
    if (!previous || previous.lastUsedAt < lastUsedAt) {
      byCwd.set(cwd, { cwd, label, lastUsedAt });
    }
  }
  const out = [...byCwd.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  return fitBytes(out.slice(0, PERSON_LIST_BOUNDS.recentFolders));
}

function normalizeListValue(settingsKey, value) {
  return settingsKey === "palette.savedCommands"
    ? normalizeSavedCommands(value)
    : normalizeRecentFolders(value);
}

const PERSON_SAVED_COMMANDS_SETTING = "palette.savedCommands";

function sameEntry(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// The change from `before` to `after` as a function over any list, or null
// when nothing changed.
function listChange(settingsKey, before, after) {
  const byName = settingsKey === PERSON_SAVED_COMMANDS_SETTING;
  const idOf = (entry) => (byName ? entry.name : entry.cwd);
  const normalize = (value) => normalizeListValue(settingsKey, value);
  const old = normalize(before);
  const next = normalize(after);
  // Recent folders only: an empty list over a non-empty one is "clear all".
  // Saved commands have no such action; removing the last command a tab knows
  // is a removal of that one name (the server may hold commands saved elsewhere).
  if (!byName && old.length > 0 && next.length === 0) return () => [];
  const oldById = new Map(old.map((entry) => [idOf(entry), entry]));
  const nextIds = new Set(next.map(idOf));
  const upserts = next.filter(
    (entry) => !oldById.has(idOf(entry)) || !sameEntry(oldById.get(idOf(entry)), entry),
  );
  // A recent folder missing from a full list only fell off its end.
  const atCap = !byName && next.length >= PERSON_LIST_BOUNDS.recentFolders;
  const removals = atCap
    ? []
    : old.map(idOf).filter((id) => !nextIds.has(id));
  if (!upserts.length && !removals.length) return null;
  const removed = new Set(removals);
  const replaced = new Set(upserts.map(idOf));
  return (server) => {
    const base = normalize(server).filter(
      (entry) => !removed.has(idOf(entry)) && !replaced.has(idOf(entry)),
    );
    return normalize(byName ? [...base, ...upserts] : [...upserts, ...base]);
  };
}

// Writes one list through the store: only the change, when the store can
// rebase (a store from an older cached script cannot: whole value then).
function writeList(store, settingsKey, value, rebase) {
  if (typeof store.setRebased === "function") {
    store.setRebased(settingsKey, value, rebase);
  } else {
    store.set(settingsKey, value);
  }
}

// A storage object (getItem / setItem / removeItem) over the settings store
// for the two old local storage key names; any other name reads as absent and
// is never written.
function createSettingsListStorage(store) {
  return {
    getItem(name) {
      const settingsKey = LEGACY_BROWSER_LIST_KEYS[name];
      if (!settingsKey || !store) return null;
      const value = store.get(settingsKey, undefined);
      return value === undefined || value === null ? null : JSON.stringify(value);
    },
    setItem(name, raw) {
      const settingsKey = LEGACY_BROWSER_LIST_KEYS[name];
      if (!settingsKey || !store) return;
      let parsed;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        return;
      }
      const next = normalizeListValue(settingsKey, parsed);
      const change = listChange(settingsKey, store.get(settingsKey, undefined), next);
      if (!change) return;
      writeList(store, settingsKey, next, change);
    },
    removeItem(name) {
      const settingsKey = LEGACY_BROWSER_LIST_KEYS[name];
      if (!settingsKey || !store) return;
      writeList(store, settingsKey, null, () => null);
    },
  };
}

function readLegacy(storage, name) {
  try {
    return storage.getItem(name);
  } catch {
    return null;
  }
}

// The person's own entries win: on a name (or folder) both lists hold, the
// person's entry is kept.
function mergeLists(settingsKey, own, imported) {
  if (settingsKey === "palette.savedCommands") {
    const mine = normalizeSavedCommands(own);
    const names = new Set(mine.map((entry) => entry.name));
    const added = normalizeSavedCommands(imported).filter(
      (entry) => !names.has(entry.name),
    );
    return normalizeSavedCommands([...mine, ...added]);
  }
  const mine = normalizeRecentFolders(own);
  const folders = new Set(mine.map((entry) => entry.cwd));
  const added = normalizeRecentFolders(imported).filter(
    (entry) => !folders.has(entry.cwd),
  );
  return normalizeRecentFolders([...mine, ...added]);
}

// The browser's old saved commands as entries with a name and a command
// (trimmed), whatever their length; anything else is not a command at all.
function legacyCommandEntries(parsed) {
  if (!Array.isArray(parsed)) return [];
  const out = [];
  for (const entry of parsed) {
    if (!isPlainObject(entry)) continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const command = typeof entry.command === "string" ? entry.command.trim() : "";
    if (name && command) out.push({ name, command });
  }
  return out;
}

function keepAside(storage, entries) {
  if (!entries.length) return;
  let previous = [];
  try {
    const parsed = JSON.parse(storage.getItem(NOT_IMPORTED_COMMANDS_KEY) || "[]");
    if (Array.isArray(parsed)) previous = parsed;
  } catch {
    previous = [];
  }
  const names = new Set(entries.map((entry) => entry.name));
  const kept = [...previous.filter((entry) => !names.has(entry?.name)), ...entries];
  try {
    storage.setItem(NOT_IMPORTED_COMMANDS_KEY, JSON.stringify(kept));
  } catch {
    // Quota: the count in the result still tells the person.
  }
}

// One-time import of the browser's old lists into the signed-in person's
// settings. Resolves to { imported: old key names imported and removed,
// notImported: how many saved commands were kept aside, waiting: true when
// the store does not know its owner yet }. A failed save removes nothing,
// and the next page load tries again.
async function importBrowserListsOnce(storage, store) {
  const result = { imported: [], notImported: 0, waiting: false };
  if (!storage || !store) return result;
  // Only for a known person: after a failed load the store does not know
  // whose settings it holds, and the import waits for the next page load.
  if (!store.owner) {
    result.waiting = true;
    return result;
  }
  const found = [];
  let legacyCommands = [];
  for (const [name, settingsKey] of Object.entries(LEGACY_BROWSER_LIST_KEYS)) {
    const raw = readLegacy(storage, name);
    if (raw === null || raw === undefined) continue;
    found.push(name);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue; // unreadable: nothing to import, the key is removed below
    }
    if (settingsKey === "palette.savedCommands") legacyCommands = legacyCommandEntries(parsed);
    const own = store.get(settingsKey, undefined);
    const merged = mergeLists(settingsKey, own, parsed);
    if (JSON.stringify(merged) !== JSON.stringify(own ?? [])) {
      // Merged into the server's list as it is when the save happens (it
      // may hold entries this page never loaded), the person's entry winning.
      writeList(store, settingsKey, merged, (server) =>
        mergeLists(settingsKey, server, parsed),
      );
    }
  }
  if (!found.length) return result;
  try {
    await store.flush();
  } catch {
    return result;
  }
  // The flush resolved: everything pending was saved for this store's owner
  // (an owner change rejects). What the saved list does not hold by name was
  // refused by the bounds or cut by the count or size limit.
  const saved = new Set(
    normalizeSavedCommands(store.get("palette.savedCommands", [])).map((entry) => entry.name),
  );
  const left = legacyCommands.filter((entry) => !saved.has(entry.name));
  keepAside(storage, left);
  for (const name of found) {
    try {
      storage.removeItem(name);
    } catch {
      // A key that cannot be removed is imported again (merged, no duplicates).
    }
  }
  result.imported = found;
  result.notImported = left.length;
  return result;
}

const PersonLists = {
  LEGACY_BROWSER_LIST_KEYS,
  NOT_IMPORTED_COMMANDS_KEY,
  PERSON_LIST_BOUNDS,
  normalizeSavedCommands,
  normalizeRecentFolders,
  createSettingsListStorage,
  importBrowserListsOnce,
};

if (typeof window !== "undefined") {
  window.PersonLists = PersonLists;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = PersonLists;
}
