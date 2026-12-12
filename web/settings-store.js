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
// The localStorage copy is shared by everyone who uses this browser, so it
// never holds the person-private keys (saved commands, recent folders): they
// are left out when the copy is written and when it is read. After a failed
// load the lists are absent until a flush or a reload brings them.
//
// The owner: every server answer carries an opaque `owner` tag. The store
// keeps the tag of its successful load (or, after a failed load, of the
// first successful read a flush makes) in memory only, and sends it with
// every PUT. When an answer names another owner (someone else signed in on
// this browser since), the store drops everything this tab has pending and
// queued, removes the lists from its cache, calls `onOwnerChanged` once, and
// every flush from then on rejects with an error whose code is
// "settings_owner_changed", without a request.
//
// Several tabs or devices of one person each hold their own copy. For a key
// whose value is a list that more than one tab edits, the caller uses
// setRebased(key, value, rebase): `rebase(serverValue)` applies only this one
// change to a fresh server value. A flush that carries such a key (or a
// person-private key) first reads the server; the value it sends is the queue
// of changes applied in order to what the server holds now, with `expect`:
// the list versions of that read. If another tab saved in between, the server
// answers 409 settings_changed and the flush reads and applies again (at most
// three attempts, then it fails and keeps everything queued). If the read
// fails, nothing is sent and everything stays queued.

const SETTINGS_CACHE_STORAGE_KEY = "deckterm.settings.cache.v1";
const PERSON_PRIVATE_SETTINGS_KEYS = Object.freeze([
  "palette.savedCommands",
  "workspace.recentFolders",
]);
const SETTINGS_FLUSH_DEBOUNCE_MS = 250;
const SETTINGS_CONFLICT_ATTEMPTS = 3;
const SETTINGS_OWNER_CHANGED = "settings_owner_changed";

function isPersonPrivateSetting(key) {
  return PERSON_PRIVATE_SETTINGS_KEYS.includes(key);
}

function settingsOwnerChangedError() {
  const error = new Error(
    "This browser is now signed in as someone else; reload the page to go on.",
  );
  error.code = SETTINGS_OWNER_CHANGED;
  return error;
}

function createSettingsStore({
  fetchImpl = typeof fetch === "function" ? fetch.bind(globalThis) : null,
  storage = typeof localStorage !== "undefined" ? localStorage : null,
  scheduler = null,
  debounceMs = SETTINGS_FLUSH_DEBOUNCE_MS,
  onOwnerChanged = null,
} = {}) {
  const schedule = scheduler
    ? scheduler.schedule.bind(scheduler)
    : (fn, ms) => setTimeout(fn, ms);
  const cancel = scheduler
    ? scheduler.cancel.bind(scheduler)
    : (id) => clearTimeout(id);

  let cache = {};
  let pending = {};
  // key -> [{ rebase }], oldest first, not yet saved on the server. Each
  // enqueue is its own object, so the same function queued twice is two steps.
  let queue = {};
  let flushHandle = null;
  let flushInFlight = null;
  let loaded = false;
  // The owner tag this store works for (memory only), and whether an answer
  // named another one.
  let owner = null;
  let ownerChanged = false;

  // A failed request must not discard its snapshot: values written while it
  // was in flight already live in `pending`, and therefore win on merge.
  function requeue(entries) {
    if (ownerChanged) return;
    pending = { ...entries, ...pending };
  }

  function withoutPrivate(values) {
    const out = { ...values };
    for (const key of PERSON_PRIVATE_SETTINGS_KEYS) delete out[key];
    return out;
  }

  function readStorageCache() {
    if (!storage) return null;
    try {
      const raw = storage.getItem(SETTINGS_CACHE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? withoutPrivate(parsed)
        : null;
    } catch {
      return null;
    }
  }

  function writeStorageCache() {
    if (!storage) return;
    try {
      storage.setItem(SETTINGS_CACHE_STORAGE_KEY, JSON.stringify(withoutPrivate(cache)));
    } catch {
      // Quota or privacy-mode failures must never break the caller.
    }
  }

  function hasQueue(key) {
    return Array.isArray(queue[key]) && queue[key].length > 0;
  }

  function applySteps(steps, base) {
    let value = base;
    for (const step of steps) value = step.rebase(value);
    return value;
  }

  function putInCache(key, value) {
    if (value === null || value === undefined) delete cache[key];
    else cache[key] = value;
  }

  // Changes queued with setRebased before a load are applied to the loaded
  // value (and stay pending, so the next flush sends them).
  function reapplyQueuedChanges() {
    for (const key of Object.keys(queue)) {
      if (!hasQueue(key)) continue;
      const value = applySteps(queue[key], get(key));
      putInCache(key, value);
      pending[key] = value ?? null;
    }
  }

  function dropListChanges() {
    for (const key of PERSON_PRIVATE_SETTINGS_KEYS) {
      delete queue[key];
      delete pending[key];
      delete cache[key];
    }
  }

  // Another person is signed in on this browser now: nothing of this tab may
  // reach their account, now or later.
  function markOwnerChanged() {
    if (ownerChanged) return;
    ownerChanged = true;
    pending = {};
    queue = {};
    for (const key of PERSON_PRIVATE_SETTINGS_KEYS) delete cache[key];
    if (flushHandle !== null) {
      cancel(flushHandle);
      flushHandle = null;
    }
    if (typeof onOwnerChanged === "function") {
      try {
        onOwnerChanged();
      } catch {
        // The page's notice must never break the store.
      }
    }
  }

  // Takes the owner tag of an answer. False when it names another owner
  // than the one this store works for (the store is then stopped).
  function acceptOwner(answerOwner) {
    if (typeof answerOwner !== "string" || !answerOwner) return true;
    if (owner === null) {
      owner = answerOwner;
      return true;
    }
    if (answerOwner === owner) return true;
    markOwnerChanged();
    return false;
  }

  async function load() {
    let refused = false;
    if (fetchImpl) {
      try {
        const res = await fetchImpl("/api/settings");
        if (res && !res.ok) {
          const status = Number(res.status) || 0;
          refused = status === 401 || status === 403;
        }
        if (res && res.ok) {
          const body = await res.json();
          if (
            body &&
            body.settings &&
            typeof body.settings === "object" &&
            !Array.isArray(body.settings)
          ) {
            if (!acceptOwner(body.owner)) {
              loaded = true;
              writeStorageCache();
              return cache;
            }
            cache = { ...body.settings };
            reapplyQueuedChanges();
            loaded = true;
            writeStorageCache();
            return cache;
          }
        }
      } catch {
        // No answer: fall through to the local cache below.
      }
    }
    // A refused load: nobody is signed in, so this tab's list changes have
    // nobody to go to.
    if (refused) dropListChanges();
    const fallback = readStorageCache();
    if (fallback) cache = { ...fallback };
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
    const versions =
      body.versions && typeof body.versions === "object" && !Array.isArray(body.versions)
        ? body.versions
        : null;
    return { settings, owner: body.owner, versions };
  }

  async function refusalReason(response) {
    try {
      const body = await response.json();
      return body && typeof body.reason === "string" ? body.reason : "";
    } catch {
      return "";
    }
  }

  async function performFlush() {
    if (ownerChanged) throw settingsOwnerChangedError();
    const queued = pending;
    pending = {};
    if (Object.keys(queued).length === 0) return;
    if (!fetchImpl) {
      requeue(queued);
      throw new Error("Settings sync is unavailable");
    }
    // The queue steps this flush applies, per key.
    const applied = {};
    for (const key of Object.keys(queued)) {
      if (hasQueue(key)) applied[key] = queue[key].slice();
    }
    const needsServer =
      Object.keys(applied).length > 0 ||
      Object.keys(queued).some(isPersonPrivateSetting);
    let entries = queued;
    try {
      for (let attempt = 1; ; attempt += 1) {
        entries = { ...queued };
        let expectVersions = null;
        if (needsServer) {
          const server = await readServerForFlush();
          if (!acceptOwner(server.owner)) throw settingsOwnerChangedError();
          for (const key of Object.keys(applied)) {
            entries[key] = applySteps(applied[key], server.settings[key]) ?? null;
          }
          if (server.versions) {
            expectVersions = {};
            for (const key of Object.keys(entries)) {
              if (isPersonPrivateSetting(key)) {
                expectVersions[key] =
                  typeof server.versions[key] === "string" ? server.versions[key] : null;
              }
            }
          }
        }
        const body = { settings: entries };
        if (owner) body.owner = owner;
        if (expectVersions && Object.keys(expectVersions).length) body.expect = expectVersions;
        const response = await fetchImpl("/api/settings", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (response?.ok) break;
        if (response?.status === 409) {
          const reason = await refusalReason(response);
          if (reason === SETTINGS_OWNER_CHANGED) {
            markOwnerChanged();
            throw settingsOwnerChangedError();
          }
          if (
            reason === "settings_changed" &&
            needsServer &&
            attempt < SETTINGS_CONFLICT_ATTEMPTS
          ) {
            continue;
          }
        }
        throw new Error(`Settings sync failed: HTTP ${response?.status || 0}`);
      }
    } catch (error) {
      requeue(queued);
      throw error;
    }
    // Saved: the applied steps leave the queue. Steps queued while this flush
    // was in flight are applied on top of the value just saved; they stay
    // pending for the next flush. A key with nothing newer takes the saved
    // value, so this tab now shows the merged list.
    for (const key of Object.keys(applied)) {
      const done = applied[key];
      const remaining = (queue[key] || []).filter((step) => !done.includes(step));
      if (remaining.length) queue[key] = remaining;
      else delete queue[key];
      const saved = entries[key];
      if (remaining.length) {
        const value = applySteps(remaining, saved);
        putInCache(key, value);
        pending[key] = value ?? null;
      } else if (!Object.prototype.hasOwnProperty.call(pending, key)) {
        putInCache(key, saved);
      }
    }
    if (Object.keys(applied).length) writeStorageCache();
  }

  function flush() {
    if (flushHandle !== null) {
      cancel(flushHandle);
      flushHandle = null;
    }
    if (ownerChanged) return Promise.reject(settingsOwnerChangedError());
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
    delete queue[key];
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
    const steps = (queue[key] ||= []);
    // A whole value set() and not yet sent stays the first step, so a delete
    // followed by an add within the debounce keeps the delete.
    if (!steps.length && Object.prototype.hasOwnProperty.call(pending, key)) {
      const whole = pending[key];
      steps.push({ rebase: () => whole });
    }
    steps.push({ rebase });
    write(key, value);
  }

  function write(key, value) {
    putInCache(key, value);
    if (ownerChanged) return; // nothing of this tab is sent any more
    pending[key] = value === undefined ? null : value;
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
    /** The owner tag this store works for, or null before it read one. */
    get owner() {
      return owner;
    },
    /** True once an answer named another owner; nothing is sent any more. */
    get ownerChanged() {
      return ownerChanged;
    },
  };
}

const SettingsStore = {
  createSettingsStore,
  SETTINGS_CACHE_STORAGE_KEY,
  PERSON_PRIVATE_SETTINGS_KEYS,
  SETTINGS_OWNER_CHANGED,
};

if (typeof window !== "undefined") {
  window.SettingsStore = SettingsStore;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = SettingsStore;
}
