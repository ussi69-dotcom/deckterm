// Client for the person's settings at GET/PUT /api/settings (the server keys
// them by the signed-in person, or by the login where no person exists).
//
// THE INVARIANT (audit row M6, fix round 3): a change to a person-private key
// (the two lists: saved commands, recent folders) exists in this store only
// as queued steps, only while the store knows its owner, and only inside one
// "generation". A refusal (401 or 403 on any settings request) or an owner
// change ends the generation, and nothing from an older generation is sent,
// restored or put back into the cache. So a list is never sent as a whole
// value saved from earlier: every flush re-applies its steps to what the
// server holds at that moment.
//
// Reads are served from an in-memory cache populated by load(); writes update
// the cache synchronously and flush to the server in one debounced, batched
// PUT. Ordinary keys are mirrored into localStorage (so window layout survives
// an API outage or a legacy deploy without the endpoint). Values are opaque
// JSON owned by the caller; the server only enforces size limits and merge
// semantics (null deletes a key).
//
// The localStorage copy is shared by everyone who uses this browser, so it
// never holds the two lists: they are left out when the copy is written and
// when it is read. Beside the settings it holds the owner tag of the person
// it was made for (COPY_OWNER_FIELD), which is never a setting.
//
// The owner: every answer of /api/settings carries an opaque `owner` tag.
// Every successful answer goes through one check (load, the flush's read,
// refresh, the answer of a PUT): the first one that names an owner sets it, a
// different one stops the store. The tag is sent with every PUT, and no PUT
// goes out before an answer has named the owner: a flush without one first
// reads the settings, and a read that fails leaves the changes queued for the
// next try. A stopped store drops everything pending and queued, removes
// the lists from its cache, calls `onOwnerChanged` once, and every flush from
// then on rejects with an error whose code is "settings_owner_changed",
// without a request. One exception, the page's own: when it has just
// finished the first-owner setup (the same login now resolves to a person),
// it calls reidentify(), which drops everything pending, forgets the owner
// and the stop, and loads again.
//
// While the owner is unknown (the first load got no usable answer) a list
// change is not taken (set/setRebased return false). The store then tries the
// load again in the background (5 s, 15 s, 30 s, then every 60 s, at most 10
// tries); a try that succeeds checks the owner, takes the two lists (only
// them) into the cache and sends what waited, a refused try stops the retries.
//
// Until then the cache shows the browser's copy, if there is one, whoever is
// signed in. The answer that names the owner decides by one rule: what was
// changed before it is sent only when the browser's copy carries the same
// owner tag. Then everything stays. Otherwise (a copy made for another person,
// one that does not say for whom, or no copy) nobody can tell who made those
// changes: they are dropped, not sent, the cache becomes the server's
// settings, and `onCopyReplaced(keys)` is called once, so that the page shows
// the new values and can say that changes were not saved: `keys` names the
// settings whose unsent changes were dropped, an empty list when there were
// none (no call for the first load's own answer: the page reads after it).
//
// A first load that is refused (401 or 403, a turned-off account for example)
// holds every write back as well: nothing is sent until an answer names an
// owner, and a flush meanwhile rejects without a request.
//
// Lists from several tabs or devices: setRebased(key, value, rebase) queues
// `rebase(serverValue)`, a pure function that applies just this change. A
// flush that carries steps first reads the server, applies the steps to its
// values and sends them with `expect`: the list versions of that read. A list
// changed in between is refused (409 settings_changed); the flush reads and
// applies again, at most three attempts, then fails and keeps the steps for
// the next flush (a limit: three other writers would have to land in between).
//
// A full store: the server bounds what one owner holds in total and refuses a
// write that would grow past it (400 settings_full). That flush's changes are
// dropped, not kept for the next flush (sent again, they would be refused
// again and take every later change down with them): its ordinary values are
// not put back, its list steps leave the queue and the cached lists go back
// to the server's values. `onSettingsFull` is called once per refused flush,
// and the flush rejects with an error whose code is "settings_full".
//
// Any other refused write: the server answers 400 with a JSON body that has
// an `error` sentence (a value too large, a malformed list, a reserved key,
// too many keys). That refusal is final as well, so the flush's changes are
// dropped in the same way, `onWriteRefused(message)` is called once with the
// server's sentence (text, at most 200 characters) and the flush rejects with
// an error whose code is "settings_refused". A later change is saved as
// usual. A 400 without such a body (an answer of something in front of
// DeckTerm) is a failure like any other: the batch stays for the next flush.
//
// Every request ends after 20 s at the latest, the end of its answer included,
// and counts then as one that failed on the network. So a request that hangs
// holds the saves behind it no longer than that.
//
// The person's account is turned off (web/access-denied.js,
// callerAccountOff): the server refuses every request, so the store asks and
// sends nothing more. A change is shown by the page and otherwise dropped, also
// one that was waiting: set/setRebased return false, a flush resolves without a
// request, no notice is raised, and writesStopped is true. The page's one card
// or notice says why.

const SETTINGS_CACHE_STORAGE_KEY = "deckterm.settings.cache.v1";
// In the browser's copy: the owner tag of the person it was made for.
const COPY_OWNER_FIELD = "deckterm.copyOwner";
const PERSON_PRIVATE_SETTINGS_KEYS = Object.freeze([
  "palette.savedCommands",
  "workspace.recentFolders",
]);
const SETTINGS_FLUSH_DEBOUNCE_MS = 250;
const SETTINGS_CONFLICT_ATTEMPTS = 3;
const SETTINGS_REQUEST_LIMIT_MS = 20000;
const SETTINGS_OWNER_CHANGED = "settings_owner_changed";
const SETTINGS_FULL = "settings_full";
const SETTINGS_REFUSED = "settings_refused";
// The longest server sentence handed to onWriteRefused.
const SETTINGS_REFUSED_MESSAGE_MAX = 200;
// The background load tries after a first load without a usable answer.
const SETTINGS_RETRY_DELAYS_MS = Object.freeze([
  5000, 15000, 30000, 60000, 60000, 60000, 60000, 60000, 60000, 60000,
]);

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

function settingsFullError() {
  const error = new Error("Your settings are full, so this change was not saved.");
  error.code = SETTINGS_FULL;
  return error;
}

function settingsRefusedError(message) {
  const error = new Error("The server refused this settings change, so it was not saved.");
  error.code = SETTINGS_REFUSED;
  error.serverMessage = message;
  return error;
}

function isSettingsRefusal(status) {
  return status === 401 || status === 403;
}

// The page's one flag for a person whose account is turned off; false where
// the module cannot be resolved.
function settingsAccountOff() {
  if (typeof window !== "undefined" && window.AccessDenied) {
    return Boolean(window.AccessDenied.callerAccountOff?.());
  }
  if (typeof require !== "undefined") {
    try {
      return Boolean(require("./access-denied").callerAccountOff());
    } catch {
      // fall through
    }
  }
  return false;
}

function createSettingsStore({
  fetchImpl = typeof fetch === "function" ? fetch.bind(globalThis) : null,
  storage = typeof localStorage !== "undefined" ? localStorage : null,
  scheduler = null,
  debounceMs = SETTINGS_FLUSH_DEBOUNCE_MS,
  onOwnerChanged = null,
  onCopyReplaced = null,
  onSettingsFull = null,
  onWriteRefused = null,
} = {}) {
  const schedule = scheduler
    ? scheduler.schedule.bind(scheduler)
    : (fn, ms) => setTimeout(fn, ms);
  const cancel = scheduler
    ? scheduler.cancel.bind(scheduler)
    : (id) => clearTimeout(id);

  let cache = {};
  // Whole values of ordinary keys not yet sent. Never a person-private key.
  let pending = {};
  // key -> [{ rebase }], oldest first, not yet saved on the server. Each
  // enqueue is its own object, so the same function queued twice is two steps.
  // A key is either in `pending` or has steps, never both.
  let queue = {};
  let flushHandle = null;
  let flushInFlight = null;
  let loaded = false;
  let owner = null;
  // While no answer has named an owner: the owner tag of the browser's copy,
  // null when there is no copy or it does not say.
  let copyOwner = readStorageCache()?.owner ?? null;
  // The first load was refused, and no answer has named an owner since.
  let loadRefused = false;
  let ownerChanged = false;
  // Raised by every drop of list changes and by an owner change.
  let generation = 0;
  let retryHandle = null;
  let retryCount = 0;
  let retriesStopped = false;

  // A failed request must not discard its ordinary values: values written
  // while it was in flight already live in `pending` and win. A
  // person-private key is never put back (its steps never left the queue).
  function requeue(entries) {
    if (ownerChanged || settingsAccountOff()) return;
    for (const [key, value] of Object.entries(entries)) {
      if (isPersonPrivateSetting(key)) continue;
      if (Object.prototype.hasOwnProperty.call(pending, key) || hasQueue(key)) continue;
      pending[key] = value;
    }
  }

  function withoutPrivate(values) {
    const out = { ...values };
    for (const key of PERSON_PRIVATE_SETTINGS_KEYS) delete out[key];
    delete out[COPY_OWNER_FIELD];
    return out;
  }

  // The browser's copy: { settings, owner }, owner null when it names none.
  function readStorageCache() {
    if (!storage) return null;
    try {
      const raw = storage.getItem(SETTINGS_CACHE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return { settings: withoutPrivate(parsed), owner: parsed[COPY_OWNER_FIELD] || null };
    } catch {
      return null;
    }
  }

  // Not before the first load has ended: until then the cache holds next to
  // nothing, and the copy may be needed.
  function writeStorageCache() {
    if (!storage || !loaded) return;
    const copy = withoutPrivate(cache);
    const tag = owner ?? copyOwner;
    if (tag) copy[COPY_OWNER_FIELD] = tag;
    try {
      storage.setItem(SETTINGS_CACHE_STORAGE_KEY, JSON.stringify(copy));
    } catch {
      // Quota or privacy-mode failures must never break the caller.
    }
  }

  function hasQueue(key) {
    return Array.isArray(queue[key]) && queue[key].length > 0;
  }

  function unsentKeys() {
    return [...Object.keys(pending), ...Object.keys(queue).filter(hasQueue)];
  }

  function hasUnsent() {
    return unsentKeys().length > 0;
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

  // Steps queued before a load are applied to the loaded value.
  function reapplyQueuedChanges() {
    for (const key of Object.keys(queue)) {
      if (hasQueue(key)) putInCache(key, applySteps(queue[key], get(key)));
    }
  }

  // Ends the generation of list changes: steps, pending values and cached
  // values of the two lists go.
  function dropListChanges() {
    generation += 1;
    for (const key of PERSON_PRIVATE_SETTINGS_KEYS) {
      delete queue[key];
      delete pending[key];
      delete cache[key];
    }
  }

  // Every change that was not sent yet goes; the cache keeps what the page
  // shows.
  function dropUnsent() {
    pending = {};
    queue = {};
  }

  function stopRetries() {
    retriesStopped = true;
    if (retryHandle !== null) {
      cancel(retryHandle);
      retryHandle = null;
    }
  }

  // Another person is signed in on this browser now: nothing of this tab may
  // reach their account, now or later.
  function markOwnerChanged() {
    if (ownerChanged) return;
    ownerChanged = true;
    generation += 1;
    pending = {};
    queue = {};
    for (const key of PERSON_PRIVATE_SETTINGS_KEYS) delete cache[key];
    if (flushHandle !== null) {
      cancel(flushHandle);
      flushHandle = null;
    }
    stopRetries();
    if (typeof onOwnerChanged === "function") {
      try {
        onOwnerChanged();
      } catch {
        // The page's notice must never break the store.
      }
    }
  }

  // The first answer that names an owner decides about what was shown and
  // changed so far (see the header); `settings` are that answer's.
  function settleCopy(settings) {
    const same = copyOwner === owner;
    copyOwner = null;
    const dropped = same ? [] : unsentKeys();
    if (!same) {
      generation += 1;
      dropUnsent();
      cache = { ...settings };
    }
    writeStorageCache();
    if (hasUnsent()) scheduleFlush();
    if (same || !loaded || typeof onCopyReplaced !== "function") return;
    try {
      onCopyReplaced(dropped);
    } catch {
      // The page's part must never break the store.
    }
  }

  // The owner check every successful answer goes through. False when the
  // store is (now) stopped. `settings`: the answer's, for a read.
  function acceptOwner(answerOwner, settings) {
    if (ownerChanged) return false;
    if (typeof answerOwner !== "string" || !answerOwner) return true;
    if (owner === null) {
      owner = answerOwner;
      loadRefused = false;
      settleCopy(settings);
      return true;
    }
    if (answerOwner === owner) return true;
    markOwnerChanged();
    return false;
  }

  // Every request of the store goes through here (see the header: the limit).
  function requestSettings(options = {}) {
    return fetchImpl("/api/settings", {
      ...options,
      signal: AbortSignal.timeout?.(SETTINGS_REQUEST_LIMIT_MS),
    });
  }

  // GET /api/settings: { status, body } with a body only for a usable answer
  // (one with a settings object). Throws when there is no answer. For a
  // turned-off account it is the refusal the server would give, unasked.
  async function readSettingsAnswer() {
    if (settingsAccountOff()) return { status: 403, body: null };
    const res = await requestSettings();
    const status = Number(res?.status) || 0;
    if (!res || !res.ok) return { status, body: null };
    try {
      const body = await res.json();
      if (
        body &&
        body.settings &&
        typeof body.settings === "object" &&
        !Array.isArray(body.settings)
      ) {
        return { status, body };
      }
    } catch {
      // An unreadable answer is not usable.
    }
    return { status, body: null };
  }

  function scheduleRetry() {
    if (retriesStopped || ownerChanged || retryHandle !== null) return;
    if (retryCount >= SETTINGS_RETRY_DELAYS_MS.length) return;
    const delay = SETTINGS_RETRY_DELAYS_MS[retryCount];
    retryCount += 1;
    retryHandle = schedule(() => {
      retryHandle = null;
      return retryLoad();
    }, delay);
  }

  // An answer after a first load without one: it takes the two lists (only
  // them) into the cache; ordinary keys may hold local changes made meanwhile
  // and stay as they are. False when the store is (now) stopped.
  function acceptLateAnswer({ owner: answerOwner, settings }) {
    if (!acceptOwner(answerOwner, settings)) return false;
    for (const key of PERSON_PRIVATE_SETTINGS_KEYS) {
      const server = settings[key];
      putInCache(key, hasQueue(key) ? applySteps(queue[key], server) : server);
    }
    return true;
  }

  // The read in front of the first write: it names whose settings these are.
  async function learnOwner() {
    const { status, body } = await readSettingsAnswer();
    if (settingsAccountOff()) return;
    if (isSettingsRefusal(status)) {
      dropListChanges();
      throw new Error(`Settings sync refused: HTTP ${status}`);
    }
    if (!body) throw new Error(`Settings sync failed: HTTP ${status}`);
    if (!acceptLateAnswer(body)) throw settingsOwnerChangedError();
    if (owner === null) throw new Error("Settings sync failed: the answer names no owner");
    stopRetries();
  }

  // A background try after a first load without a usable answer.
  async function retryLoad() {
    if (retriesStopped || ownerChanged || !fetchImpl) return;
    let answer;
    try {
      answer = await readSettingsAnswer();
    } catch {
      scheduleRetry();
      return;
    }
    if (isSettingsRefusal(answer.status)) {
      dropListChanges();
      stopRetries();
      return;
    }
    if (!answer.body) {
      scheduleRetry();
      return;
    }
    stopRetries();
    if (!acceptLateAnswer(answer.body)) return;
    loaded = true;
  }

  async function load() {
    let answer = null;
    if (fetchImpl) {
      try {
        answer = await readSettingsAnswer();
      } catch {
        answer = null; // no answer: the local copy below
      }
    }
    if (answer && answer.body) {
      stopRetries();
      if (!acceptOwner(answer.body.owner, answer.body.settings)) {
        loaded = true;
        writeStorageCache();
        return cache;
      }
      copyOwner = null;
      cache = { ...answer.body.settings };
      reapplyQueuedChanges();
      loaded = true;
      writeStorageCache();
      return cache;
    }
    const refused = Boolean(answer) && isSettingsRefusal(answer.status);
    // A refused load: nobody is signed in, so this tab's list changes have
    // nobody to go to.
    if (refused) {
      loadRefused = owner === null;
      dropListChanges();
      stopRetries();
    }
    const fallback = readStorageCache();
    if (owner === null) {
      const tag = fallback?.owner ?? null;
      // The copy is another one now: the changes were not made over it.
      if (tag !== copyOwner) dropUnsent();
      copyOwner = tag;
    }
    // Once the owner is known, a copy made for somebody else stays out.
    if (fallback && (owner === null || fallback.owner === owner)) {
      cache = fallback.settings;
      for (const [key, value] of Object.entries(pending)) putInCache(key, value);
    }
    reapplyQueuedChanges();
    loaded = true;
    if (!refused && owner === null) scheduleRetry();
    return cache;
  }

  function get(key, fallback = undefined) {
    return Object.prototype.hasOwnProperty.call(cache, key)
      ? cache[key]
      : fallback;
  }

  async function refusalReason(response) {
    const body = await refusalBody(response);
    return body && typeof body.reason === "string" ? body.reason : "";
  }

  // The JSON body of a refused answer, or null when it is not a JSON object.
  async function refusalBody(response) {
    try {
      const body = await response.json();
      return body && typeof body === "object" && !Array.isArray(body) ? body : null;
    } catch {
      return null;
    }
  }

  async function answerOwnerOf(response) {
    try {
      const body = await response.json();
      return body && typeof body.owner === "string" ? body.owner : null;
    } catch {
      return null;
    }
  }

  // The list keys of `steps` leave this flush when the generation moved.
  function forgetOldGenerationLists(gen, steps, entries) {
    if (generation === gen) return;
    for (const key of PERSON_PRIVATE_SETTINGS_KEYS) {
      delete steps[key];
      delete entries[key];
    }
  }

  // A flush refused for good (a full store or another 400 of DeckTerm): its
  // list steps leave the queue (steps queued while it was in flight stay) and
  // the cached list goes back to the server's value with those later steps on
  // top. Its ordinary values are simply not put back.
  function dropRefusedSteps(gen, steps, serverSettings) {
    if (ownerChanged) return;
    for (const key of Object.keys(steps)) {
      if (isPersonPrivateSetting(key) && generation !== gen) continue;
      const done = steps[key];
      const remaining = (queue[key] || []).filter((step) => !done.includes(step));
      if (remaining.length) queue[key] = remaining;
      else delete queue[key];
      if (Object.prototype.hasOwnProperty.call(pending, key)) continue;
      putInCache(key, applySteps(remaining, serverSettings[key]));
    }
    if (Object.keys(steps).length) writeStorageCache();
  }

  function notifySettingsFull() {
    if (typeof onSettingsFull !== "function") return;
    try {
      onSettingsFull();
    } catch {
      // The page's notice must never break the store.
    }
  }

  function notifyWriteRefused(message) {
    if (typeof onWriteRefused !== "function") return;
    try {
      onWriteRefused(message);
    } catch {
      // The page's notice must never break the store.
    }
  }

  async function performFlush() {
    if (ownerChanged) throw settingsOwnerChangedError();
    if (owner === null && fetchImpl && hasUnsent()) {
      await learnOwner();
      if (settingsAccountOff()) {
        dropUnsent();
        return;
      }
    }
    const gen = generation;
    const plain = {};
    for (const [key, value] of Object.entries(pending)) {
      if (!isPersonPrivateSetting(key)) plain[key] = value;
    }
    pending = {};
    // The steps this flush applies, per key (a snapshot: steps queued while
    // it is in flight stay for the next flush).
    const steps = {};
    for (const key of Object.keys(queue)) {
      if (hasQueue(key)) steps[key] = queue[key].slice();
    }
    if (!Object.keys(plain).length && !Object.keys(steps).length) return;
    if (!fetchImpl) {
      requeue(plain);
      throw new Error("Settings sync is unavailable");
    }
    let entries = {};
    // The server's values of the listed keys at the flush's last read.
    let serverSettings = {};
    try {
      for (let attempt = 1; ; attempt += 1) {
        entries = { ...plain };
        let expectVersions = null;
        if (Object.keys(steps).length) {
          const read = await readSettingsAnswer();
          // The page learned meanwhile that the account is turned off.
          if (settingsAccountOff()) {
            dropUnsent();
            return;
          }
          if (isSettingsRefusal(read.status)) {
            dropListChanges();
            throw new Error(`Settings sync refused: HTTP ${read.status}`);
          }
          if (!read.body) throw new Error(`Settings sync failed: HTTP ${read.status}`);
          if (!acceptOwner(read.body.owner)) throw settingsOwnerChangedError();
          serverSettings = read.body.settings;
          forgetOldGenerationLists(gen, steps, entries);
          for (const key of Object.keys(steps)) {
            entries[key] = applySteps(steps[key], read.body.settings[key]) ?? null;
          }
          const versions = read.body.versions;
          if (versions && typeof versions === "object" && !Array.isArray(versions)) {
            expectVersions = {};
            for (const key of Object.keys(entries)) {
              if (isPersonPrivateSetting(key)) {
                expectVersions[key] = typeof versions[key] === "string" ? versions[key] : null;
              }
            }
          }
        }
        if (!Object.keys(entries).length) return;
        const body = { settings: entries, owner };
        if (expectVersions && Object.keys(expectVersions).length) body.expect = expectVersions;
        const response = await requestSettings({
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        forgetOldGenerationLists(gen, steps, {});
        if (response?.ok) {
          if (!acceptOwner(await answerOwnerOf(response))) throw settingsOwnerChangedError();
          break;
        }
        const status = Number(response?.status) || 0;
        if (isSettingsRefusal(status)) {
          dropListChanges();
          throw new Error(`Settings sync refused: HTTP ${status}`);
        }
        if (status === 400) {
          // DeckTerm's own refusal is a JSON body with an error sentence;
          // sent again, the same batch would be refused again.
          const refusal = await refusalBody(response);
          if (refusal?.reason === SETTINGS_FULL) throw settingsFullError();
          if (refusal && typeof refusal.error === "string") {
            throw settingsRefusedError(
              String(refusal.error).slice(0, SETTINGS_REFUSED_MESSAGE_MAX),
            );
          }
        }
        if (status === 409) {
          const reason = await refusalReason(response);
          if (reason === SETTINGS_OWNER_CHANGED) {
            markOwnerChanged();
            throw settingsOwnerChangedError();
          }
          if (
            reason === "settings_changed" &&
            Object.keys(steps).length &&
            attempt < SETTINGS_CONFLICT_ATTEMPTS
          ) {
            continue;
          }
        }
        throw new Error(`Settings sync failed: HTTP ${status}`);
      }
    } catch (error) {
      if (error?.code === SETTINGS_FULL) {
        dropRefusedSteps(gen, steps, serverSettings);
        notifySettingsFull();
      } else if (error?.code === SETTINGS_REFUSED) {
        dropRefusedSteps(gen, steps, serverSettings);
        notifyWriteRefused(error.serverMessage);
      } else {
        requeue(plain);
      }
      throw error;
    }
    if (ownerChanged) return;
    // Saved: the applied steps leave the queue; steps queued while this
    // flush was in flight are applied on top of the saved value and stay
    // queued for the next flush. Nothing of an older generation comes back.
    let anyRemaining = false;
    for (const key of Object.keys(steps)) {
      if (isPersonPrivateSetting(key) && generation !== gen) continue;
      const done = steps[key];
      const remaining = (queue[key] || []).filter((step) => !done.includes(step));
      if (remaining.length) {
        queue[key] = remaining;
        anyRemaining = true;
      } else {
        delete queue[key];
      }
      if (Object.prototype.hasOwnProperty.call(pending, key)) continue;
      putInCache(key, remaining.length ? applySteps(remaining, entries[key]) : entries[key]);
    }
    if (Object.keys(steps).length) writeStorageCache();
    if (anyRemaining) scheduleFlush();
  }

  function flush() {
    if (flushHandle !== null) {
      cancel(flushHandle);
      flushHandle = null;
    }
    if (settingsAccountOff()) {
      dropUnsent();
      return Promise.resolve();
    }
    if (ownerChanged) return Promise.reject(settingsOwnerChangedError());
    if (loadRefused) return Promise.reject(new Error("Settings sync refused: whose settings is not known"));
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

  function scheduleFlush() {
    if (flushHandle !== null || ownerChanged) return;
    flushHandle = schedule(() => {
      flushHandle = null;
      // A background persistence failure remains queued for the next write
      // or explicit flush; never create an unhandled async rejection.
      void flush().catch(() => {});
    }, debounceMs);
  }

  // A person-private key: one queued step, only while the owner is known.
  function queueListStep(key, value, rebase) {
    if (ownerChanged) {
      putInCache(key, value); // the page shows it; nothing is ever sent
      return false;
    }
    if (owner === null) return false;
    putInCache(key, value);
    if (settingsAccountOff()) return false;
    (queue[key] ||= []).push({ rebase });
    scheduleFlush();
    return true;
  }

  // A whole-value write. For a person-private key it is one queued step that
  // replaces the value. True when the change was taken.
  function set(key, value) {
    if (typeof key !== "string" || !key) return false;
    if (isPersonPrivateSetting(key)) {
      const whole = value === undefined ? null : value;
      return queueListStep(key, value, () => whole);
    }
    putInCache(key, value);
    if (ownerChanged || settingsAccountOff()) return false;
    delete queue[key];
    pending[key] = value === undefined ? null : value;
    writeStorageCache();
    scheduleFlush();
    return true;
  }

  // Like set(), and queues `rebase`, a pure function (serverValue) => value
  // that applies just this change to a fresh server value (see the header).
  // True when the change was taken.
  function setRebased(key, value, rebase) {
    if (typeof key !== "string" || !key) return false;
    if (typeof rebase !== "function") return set(key, value);
    if (isPersonPrivateSetting(key)) return queueListStep(key, value, rebase);
    putInCache(key, value);
    if (ownerChanged || settingsAccountOff()) return false;
    const steps = (queue[key] ||= []);
    // A whole value set() and not yet sent becomes the first step.
    if (!steps.length && Object.prototype.hasOwnProperty.call(pending, key)) {
      const whole = pending[key];
      steps.push({ rebase: () => whole });
      delete pending[key];
    }
    steps.push({ rebase });
    writeStorageCache();
    scheduleFlush();
    return true;
  }

  // Refetch the server copy of one key and fold it into the cache without
  // dropping a pending local write. `merge(local, server)` decides the value
  // (attention.seen merges by max); without it a pending local value wins,
  // otherwise the server value is taken. A merged value that differs from a
  // pending one replaces it in the next PUT. Resolves to the new cached value
  // (undefined when absent); a failed fetch leaves the cache untouched. The
  // answer goes through the owner check; a stopped store asks nothing.
  async function refresh(key, merge = null) {
    if (typeof key !== "string" || !key || !fetchImpl || ownerChanged) return get(key);
    // An in-flight PUT may hold this key; read after it lands.
    if (flushInFlight) await flushInFlight.catch(() => {});
    if (ownerChanged) return get(key);
    const gen = generation;
    let answer;
    try {
      answer = await readSettingsAnswer();
    } catch {
      return get(key);
    }
    if (isSettingsRefusal(answer.status)) {
      dropListChanges();
      return get(key);
    }
    if (!answer.body) return get(key);
    if (!acceptOwner(answer.body.owner, answer.body.settings)) return get(key);
    // The copy was replaced: what the caller would merge belongs to it.
    if (generation !== gen) return get(key);
    const settings = answer.body.settings;
    const server = Object.prototype.hasOwnProperty.call(settings, key)
      ? settings[key]
      : undefined;
    if (isPersonPrivateSetting(key) || hasQueue(key)) {
      putInCache(key, hasQueue(key) ? applySteps(queue[key], server) : server);
      writeStorageCache();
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

  // The page itself just changed who this browser is: it finished the
  // first-owner setup, so the same login now resolves to a person and the
  // server names a new owner. Only the page may say so (web/app.js
  // onBootstrapFinished). Everything pending and queued is dropped, the owner
  // and a stop are forgotten, and the settings are loaded again for whoever
  // the server names now, so nothing written under the old owner is sent.
  // Resolves true when an owner is known afterwards.
  async function reidentify() {
    if (flushHandle !== null) {
      cancel(flushHandle);
      flushHandle = null;
    }
    if (flushInFlight) await flushInFlight.catch(() => {});
    generation += 1;
    pending = {};
    queue = {};
    for (const key of PERSON_PRIVATE_SETTINGS_KEYS) delete cache[key];
    owner = null;
    copyOwner = null;
    loaded = false;
    loadRefused = false;
    ownerChanged = false;
    if (retryHandle !== null) {
      cancel(retryHandle);
      retryHandle = null;
    }
    retriesStopped = false;
    retryCount = 0;
    await load();
    return owner !== null;
  }

  return {
    load,
    get,
    set,
    setRebased,
    flush,
    refresh,
    reidentify,
    get isLoaded() {
      return loaded;
    },
    /** The owner tag this store works for, or null before an answer named one. */
    get owner() {
      return owner;
    },
    /** True once an answer named another owner; nothing is sent any more. */
    get ownerChanged() {
      return ownerChanged;
    },
    /** True while the person's account is turned off: no change is saved. */
    get writesStopped() {
      return settingsAccountOff();
    },
  };
}

const SettingsStore = {
  createSettingsStore,
  SETTINGS_CACHE_STORAGE_KEY,
  PERSON_PRIVATE_SETTINGS_KEYS,
  SETTINGS_OWNER_CHANGED,
  SETTINGS_FULL,
  SETTINGS_REFUSED,
  SETTINGS_RETRY_DELAYS_MS,
};

if (typeof window !== "undefined") {
  window.SettingsStore = SettingsStore;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = SettingsStore;
}
