// Client for the person's settings at GET/PUT /api/settings (the server keys
// them by the signed-in person, or by the login where no person exists).
//
// Reads are served from an in-memory cache populated once by load(); writes
// update the cache synchronously, mirror into localStorage (so window layout
// survives an API outage or a legacy deploy without the endpoint), and flush
// to the server in one debounced, batched PUT. Values are opaque JSON owned
// by the caller; the server only enforces size limits and merge semantics
// (null deletes a key).
//
// The localStorage copy is shared by everyone who uses this browser. Each
// server answer carries an opaque `owner` tag; the copy records whose it is
// (SETTINGS_CACHE_OWNER_STORAGE_KEY) and the tab remembers the tag of its own
// last answer (SETTINGS_TAB_OWNER_STORAGE_KEY, session storage). When the
// server cannot be reached, the person-private keys (saved commands, recent
// folders) are taken from the copy only if both tags are present and equal;
// otherwise they are left out and the copy's tag is dropped, so whatever this
// tab writes offline is never offered to anybody offline later. A load the
// server refused (401 or 403) means this browser is not signed in as that
// person now: the lists stay out and both tags are dropped.
//
// Several tabs or devices of one person each hold their own copy. For a key
// whose value is a list that more than one tab edits, the caller uses
// setRebased(key, value, rebase): `rebase(serverValue)` applies only this one
// change to a fresh server value. A flush that carries such a key (or a
// person-private key) first reads the server; the value it sends is the queue
// of changes applied in order to what the server holds now, so one tab never
// sends back its whole old copy over another tab's changes. If that read
// fails, nothing is sent and everything stays queued. If it answers for
// another person than this tab's last answer (someone else signed in on this
// browser), this tab's queued and pending person-private values are dropped
// and the server's values are taken instead.

const SETTINGS_CACHE_STORAGE_KEY = "deckterm.settings.cache.v1";
const SETTINGS_CACHE_OWNER_STORAGE_KEY = "deckterm.settings.cache.owner.v1";
const SETTINGS_TAB_OWNER_STORAGE_KEY = "deckterm.settings.owner.v1";
const PERSON_PRIVATE_SETTINGS_KEYS = Object.freeze([
  "palette.savedCommands",
  "workspace.recentFolders",
]);
const SETTINGS_FLUSH_DEBOUNCE_MS = 250;

function createSettingsStore({
  fetchImpl = typeof fetch === "function" ? fetch.bind(globalThis) : null,
  storage = typeof localStorage !== "undefined" ? localStorage : null,
  tabStorage = typeof sessionStorage !== "undefined" ? sessionStorage : null,
  scheduler = null,
  debounceMs = SETTINGS_FLUSH_DEBOUNCE_MS,
} = {}) {
  const schedule = scheduler
    ? scheduler.schedule.bind(scheduler)
    : (fn, ms) => setTimeout(fn, ms);
  const cancel = scheduler
    ? scheduler.cancel.bind(scheduler)
    : (id) => clearTimeout(id);

  let cache = {};
  let pending = {};
  // key -> [rebase functions], oldest first, not yet saved on the server.
  let rebases = {};
  let flushHandle = null;
  let flushInFlight = null;
  let loaded = false;

  // A failed request must not discard its snapshot: values written while it
  // was in flight already live in `pending`, and therefore win on merge.
  function requeue(entries) {
    pending = { ...entries, ...pending };
  }

  function readStorageCache() {
    if (!storage) return null;
    try {
      const raw = storage.getItem(SETTINGS_CACHE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : null;
    } catch {
      return null;
    }
  }

  function writeStorageCache() {
    if (!storage) return;
    try {
      storage.setItem(SETTINGS_CACHE_STORAGE_KEY, JSON.stringify(cache));
    } catch {
      // Quota or privacy-mode failures must never break the caller.
    }
  }

  function readTag(where, key) {
    if (!where) return null;
    try {
      const value = where.getItem(key);
      return typeof value === "string" && value ? value : null;
    } catch {
      return null;
    }
  }

  function writeTag(where, key, value) {
    if (!where) return;
    try {
      if (value) where.setItem(key, value);
      else where.removeItem(key);
    } catch {
      // A tag that cannot be stored only means the lists stay out offline.
    }
  }

  function applyRebases(key, base) {
    let value = base;
    for (const rebase of rebases[key] || []) value = rebase(value);
    return value;
  }

  function hasRebases(key) {
    return Array.isArray(rebases[key]) && rebases[key].length > 0;
  }

  // Changes queued with setRebased before a successful load are applied to
  // the loaded value (and stay pending, so the next flush sends them).
  function reapplyQueuedChanges() {
    for (const key of Object.keys(rebases)) {
      if (!hasRebases(key)) continue;
      const value = applyRebases(key, get(key));
      if (value === null || value === undefined) delete cache[key];
      else cache[key] = value;
      pending[key] = value ?? null;
    }
  }

  async function load() {
    // Only a request that got no answer, or a 5xx, may take the
    // person-private keys from the copy (under the tag rule below).
    let mayUsePrivate = true;
    let refused = false;
    if (fetchImpl) {
      try {
        const res = await fetchImpl("/api/settings");
        if (res && !res.ok) {
          const status = Number(res.status) || 0;
          refused = status === 401 || status === 403;
          mayUsePrivate = status >= 500;
        }
        if (res && res.ok) {
          const body = await res.json();
          if (
            body &&
            body.settings &&
            typeof body.settings === "object" &&
            !Array.isArray(body.settings)
          ) {
            const owner =
              typeof body.owner === "string" && body.owner ? body.owner : null;
            cache = { ...body.settings };
            reapplyQueuedChanges();
            loaded = true;
            writeStorageCache();
            writeTag(storage, SETTINGS_CACHE_OWNER_STORAGE_KEY, owner);
            writeTag(tabStorage, SETTINGS_TAB_OWNER_STORAGE_KEY, owner);
            return cache;
          }
          // An answer without a settings object: not this person's lists.
          mayUsePrivate = false;
        }
      } catch {
        // No answer: fall through to the local cache below.
      }
    }
    if (refused) {
      writeTag(storage, SETTINGS_CACHE_OWNER_STORAGE_KEY, null);
      writeTag(tabStorage, SETTINGS_TAB_OWNER_STORAGE_KEY, null);
    }
    const fallback = readStorageCache();
    if (fallback) {
      cache = { ...fallback };
      const copyOwner = readTag(storage, SETTINGS_CACHE_OWNER_STORAGE_KEY);
      const tabOwner = readTag(tabStorage, SETTINGS_TAB_OWNER_STORAGE_KEY);
      if (!mayUsePrivate || !copyOwner || copyOwner !== tabOwner) {
        for (const key of PERSON_PRIVATE_SETTINGS_KEYS) delete cache[key];
        writeTag(storage, SETTINGS_CACHE_OWNER_STORAGE_KEY, null);
        writeStorageCache();
      }
    }
    reapplyQueuedChanges();
    loaded = true;
    return cache;
  }

  function get(key, fallback = undefined) {
    return Object.prototype.hasOwnProperty.call(cache, key)
      ? cache[key]
      : fallback;
  }

  // Reads the server before a flush that carries a rebased or
  // person-private key. Throws when there is no usable answer.
  async function readServerForFlush() {
    const res = await fetchImpl("/api/settings");
    if (!res || !res.ok) {
      throw new Error(`Settings sync failed: HTTP ${res?.status || 0}`);
    }
    const body = await res.json();
    const settings = body && body.settings;
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new Error("Settings sync failed: no settings in the answer");
    }
    const owner = typeof body.owner === "string" && body.owner ? body.owner : null;
    return { settings, owner };
  }

  async function performFlush() {
    const queued = pending;
    pending = {};
    if (Object.keys(queued).length === 0) return;
    if (!fetchImpl) {
      requeue(queued);
      throw new Error("Settings sync is unavailable");
    }
    // What goes back to `pending` if this flush fails.
    const retry = { ...queued };
    const entries = { ...queued };
    // The rebase functions this flush applies, per key.
    const applied = {};
    for (const key of Object.keys(entries)) {
      if (hasRebases(key)) applied[key] = rebases[key].slice();
    }
    const needsServer =
      Object.keys(applied).length > 0 ||
      PERSON_PRIVATE_SETTINGS_KEYS.some((key) =>
        Object.prototype.hasOwnProperty.call(entries, key),
      );
    try {
      if (needsServer) {
        const server = await readServerForFlush();
        const tabOwner = readTag(tabStorage, SETTINGS_TAB_OWNER_STORAGE_KEY);
        if (server.owner && tabOwner && server.owner !== tabOwner) {
          // Someone else is signed in on this browser now: none of this
          // tab's person-private values may reach their account.
          for (const key of PERSON_PRIVATE_SETTINGS_KEYS) {
            delete entries[key];
            delete retry[key];
            delete applied[key];
            delete pending[key];
            delete rebases[key];
            if (Object.prototype.hasOwnProperty.call(server.settings, key)) {
              cache[key] = server.settings[key];
            } else {
              delete cache[key];
            }
          }
          writeTag(storage, SETTINGS_CACHE_OWNER_STORAGE_KEY, server.owner);
          writeTag(tabStorage, SETTINGS_TAB_OWNER_STORAGE_KEY, server.owner);
          writeStorageCache();
        }
        for (const key of Object.keys(applied)) {
          let value = server.settings[key];
          for (const rebase of applied[key]) value = rebase(value);
          entries[key] = value ?? null;
        }
      }
      if (Object.keys(entries).length === 0) return;
      const response = await fetchImpl("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: entries }),
      });
      if (!response?.ok) {
        throw new Error(`Settings sync failed: HTTP ${response?.status || 0}`);
      }
    } catch (error) {
      requeue(retry);
      throw error;
    }
    // Saved: the applied changes leave the queue. Changes queued while this
    // flush was in flight are applied on top of the value just saved; they
    // stay pending for the next flush. A key with nothing newer takes the
    // saved value, so this tab now shows the merged list.
    for (const key of Object.keys(applied)) {
      const done = applied[key];
      const remaining = (rebases[key] || []).filter((fn) => !done.includes(fn));
      if (remaining.length) rebases[key] = remaining;
      else delete rebases[key];
      const saved = entries[key];
      if (remaining.length) {
        let value = saved;
        for (const rebase of remaining) value = rebase(value);
        if (value === null || value === undefined) delete cache[key];
        else cache[key] = value;
        pending[key] = value ?? null;
      } else if (!Object.prototype.hasOwnProperty.call(pending, key)) {
        if (saved === null || saved === undefined) delete cache[key];
        else cache[key] = saved;
      }
    }
    if (Object.keys(applied).length) writeStorageCache();
  }

  function flush() {
    if (flushHandle !== null) {
      cancel(flushHandle);
      flushHandle = null;
    }
    // Server merges are not revisioned. Serialize every PUT so an earlier
    // request cannot complete after a newer write and restore stale values.
    if (flushInFlight) {
      return flushInFlight.catch(() => {}).then(() => flush());
    }
    const attempt = performFlush();
    flushInFlight = attempt;
    return attempt.finally(() => {
      if (flushInFlight === attempt) flushInFlight = null;
    });
  }

  function set(key, value) {
    if (typeof key !== "string" || !key) return;
    // A whole-value overwrite: queued changes of this key no longer apply.
    delete rebases[key];
    write(key, value);
  }

  // Like set(), and queues `rebase`, a pure function (serverValue) => value
  // that applies just this change to a fresh server value (see the header).
  function setRebased(key, value, rebase) {
    if (typeof key !== "string" || !key) return;
    if (typeof rebase !== "function") {
      set(key, value);
      return;
    }
    (rebases[key] ||= []).push(rebase);
    write(key, value);
  }

  function write(key, value) {
    if (value === null || value === undefined) {
      delete cache[key];
      pending[key] = null;
    } else {
      cache[key] = value;
      pending[key] = value;
    }
    writeStorageCache();
    if (flushHandle === null) {
      flushHandle = schedule(() => {
        flushHandle = null;
        // A background persistence failure remains queued for the next write
        // or explicit flush; never create an unhandled async rejection.
        void flush().catch(() => {});
      }, debounceMs);
    }
  }

  // Refetch the server copy of one key and fold it into the cache without
  // dropping a pending local write. `merge(local, server)` decides the value
  // (attention.seen merges by max); without it a pending local value wins,
  // otherwise the server value is taken. A merged value that differs from a
  // pending one replaces it in the next PUT. Resolves to the new cached value
  // (undefined when absent); a failed fetch leaves the cache untouched.
  async function refresh(key, merge = null) {
    if (typeof key !== "string" || !key || !fetchImpl) return get(key);
    // An in-flight PUT may hold this key; read after it lands.
    if (flushInFlight) await flushInFlight.catch(() => {});
    let server;
    try {
      const res = await fetchImpl("/api/settings");
      if (!res || !res.ok) return get(key);
      const body = await res.json();
      const settings = body && body.settings;
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
        return get(key);
      }
      server = Object.prototype.hasOwnProperty.call(settings, key)
        ? settings[key]
        : undefined;
    } catch {
      return get(key);
    }
    const hasPending = Object.prototype.hasOwnProperty.call(pending, key);
    const local = get(key);
    let next;
    if (typeof merge === "function") next = merge(local, server);
    else next = hasPending ? local : server;
    if (next === undefined || next === null) {
      if (!hasPending) delete cache[key];
    } else {
      cache[key] = next;
      if (hasPending && pending[key] !== null) pending[key] = next;
    }
    writeStorageCache();
    return get(key);
  }

  return {
    load,
    get,
    set,
    setRebased,
    flush,
    refresh,
    get isLoaded() {
      return loaded;
    },
  };
}

const SettingsStore = {
  createSettingsStore,
  SETTINGS_CACHE_STORAGE_KEY,
  SETTINGS_CACHE_OWNER_STORAGE_KEY,
  SETTINGS_TAB_OWNER_STORAGE_KEY,
  PERSON_PRIVATE_SETTINGS_KEYS,
};

if (typeof window !== "undefined") {
  window.SettingsStore = SettingsStore;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = SettingsStore;
}
