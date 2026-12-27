// Compose sheet: write a message in a real multi-line text box, then send it
// to the active terminal.
//
// Typing a long prompt for an agent straight into xterm on a phone fights
// autocorrect, dictation and the tiny prompt line. This sheet gives a normal
// <textarea> (autocorrect, dictation and autocapitalize stay on) and two
// ways out:
//
// - Send: the text goes in as one paste (xterm adds bracketed-paste markers
//   when the running program asked for them), then a SEPARATE Enter follows
//   after a short pause. Agent TUIs (Claude Code) read text+newline arriving
//   together as a paste and insert the newline instead of submitting, so the
//   submit must be its own keystroke — the same two-phase deferred CR the
//   task-message delivery uses on the server (POINTER_SUBMIT_DELAY_MS).
// - Insert without Enter: the paste only, for editing before submitting.
//
// Both need a connected terminal: while it reconnects the message stays in
// the sheet (never parked in the small, short-lived reconnect queue, where it
// could be dropped after the sheet was cleared), and the Enter follows only a
// paste that actually went out.
//
// Photos: "Add photo" opens the device's picker (a phone offers its camera
// and its gallery). Each picture uploads at once through the route the
// desktop image paste uses (web/image-upload.js), and Send types each
// photo's saved path and a space, as that paste does, then the words, all
// in the one paste. A photo that fails is dropped with a notice and never
// holds the words back; one removed, or still in the sheet when it closes,
// is typed nowhere. At most COMPOSE_IMAGES_MAX per message. A big photo
// (over 3 MB or 3000 px) is first drawn smaller in the browser
// (web/image-shrink.js, wired in by app.js), so a phone camera's picture
// fits the route's 10 MB.
//
// The last 20 sent messages are kept for this browser tab only
// (sessionStorage — sends can include passwords or tokens typed on a phone);
// tapping one puts it back into the text box, and "Clear" forgets them. They
// belong to the person who wrote them: the list is stored with the settings
// owner tag, and is neither read nor written while the owner is unknown. An
// older persistent localStorage copy is deleted on first use. Pure parts are
// exported for Bun unit tests; app.js owns the glue (window.ComposeSheet).

const COMPOSE_HISTORY_STORAGE_KEY = "deckterm.compose.history.v1";
const COMPOSE_HISTORY_MAX = 20;
const COMPOSE_HISTORY_ENTRY_MAX_CHARS = 8000;
// Same gap the server uses between a task-message pointer and its Enter.
const COMPOSE_SUBMIT_DELAY_MS = 300;
// Matches the input queue's max age: input older than this is dropped, so
// an Enter waiting for a reconnect must give up by then too.
const COMPOSE_SUBMIT_MAX_WAIT_MS = 15000;
// Photos per message: enough for a before/after pair and a little more,
// few enough that a phone on a slow line is not uploading for minutes.
const COMPOSE_IMAGES_MAX = 4;
// The route removes saved images after an hour (CLIPBOARD_IMAGE_TTL_MS); a
// photo that waited in the sheet longer than this is dropped, so a path the
// sheet types still exists when the agent reads it.
const COMPOSE_IMAGE_MAX_AGE_MS = 50 * 60 * 1000;
// Photos upload one after another: the server runs at most two transfers
// per person (backend/services/transfers.ts) and answers more with 429.
// When it is busy anyway (a desktop upload at the same time), one photo
// waits this long and tries once more.
const COMPOSE_IMAGE_BUSY_RETRY_MS = 1500;
// A photo whose upload has had no answer for this long is given up with the
// plain "no connection" notice, and the next photo goes on: on a dead phone
// connection the request would otherwise never end and hold the queue and
// Send. Five minutes, because a legitimate upload can be slow: a 10 MB
// picture (the most the route takes) over a 300 kbit/s phone uplink needs
// about four and a half minutes. The server gives the image route six
// minutes in all (backend/services/transfers.ts), so this notice comes
// first. Only the sheet has this limit; the desktop paste shares the upload
// but sets none.
const COMPOSE_IMAGE_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;

/** Resolves when the signal is stopped; never without a signal. */
function whenAborted(signal) {
  return new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * Text as it should be pasted: CRLF/CR normalised to LF and trailing
 * whitespace removed (the deferred Enter is the only submit). Blank → "".
 */
function prepareComposeText(text) {
  if (typeof text !== "string") return "";
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\s+$/u, "");
  return normalized.trim() ? normalized : "";
}

/**
 * What a Send / Insert does: null when there is nothing to send, else the
 * paste text and whether a deferred Enter follows. `imageTexts` are what
 * each uploaded photo types (its path and a space); they come first, the
 * way a pasted image's path lands before what is typed after it.
 */
function planComposeSend(text, { submit = true, imageTexts = [] } = {}) {
  const prepared = prepareComposeText(text);
  const images = (Array.isArray(imageTexts) ? imageTexts : [])
    .filter((item) => typeof item === "string" && item.trim())
    .join("");
  // Photos alone: no trailing space before the Enter.
  const full = prepared ? images + prepared : images.replace(/\s+$/u, "");
  if (!full) return null;
  return {
    text: full,
    submit: Boolean(submit),
    submitDelayMs: COMPOSE_SUBMIT_DELAY_MS,
  };
}

/**
 * A photo that could not be added, as a toast (web/toast-service.js):
 * { key, kind, title, body }. `reason` comes from web/image-upload.js
 * ("too-large", "not-image", "empty", "offline", "refused") or is
 * "too-many".
 */
function composeImageNotice({ reason, name = "", message = "" } = {}) {
  const which = (fallback) => (name ? `"${name}"` : fallback);
  const notice = (kind, title, body) => ({
    key: `compose-photo:${reason || "refused"}`,
    kind,
    title,
    body,
  });
  switch (reason) {
    case "too-many":
      return notice(
        "warning",
        `At most ${COMPOSE_IMAGES_MAX} photos per message`,
        "Send these first, or remove one to add another.",
      );
    case "too-large":
      return notice(
        "error",
        "Photo too large",
        `${which("This picture")} is larger than 10 MB, the most one upload can be. A screenshot or a smaller photo fits.`,
      );
    case "not-image":
      return notice(
        "error",
        "Not a picture DeckTerm can send",
        `${which("This file")} is not a PNG, JPEG, GIF or WebP picture.`,
      );
    case "expired":
      return notice(
        "warning",
        "Photo too old to send",
        `${which("A photo")} waited in the sheet for almost an hour, and DeckTerm removes uploads after one. Add it again.`,
      );
    case "offline":
      return notice(
        "error",
        "Photo not uploaded: no connection",
        "Add it again once DeckTerm is reachable. Your message is still here.",
      );
    default:
      return notice(
        "error",
        "Photo not uploaded",
        message || "DeckTerm did not take the picture. Your message is still here.",
      );
  }
}

function parseComposeHistory(raw) {
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set();
  const out = [];
  for (const item of parsed) {
    if (typeof item !== "string") continue;
    const text = prepareComposeText(item);
    if (!text || text.length > COMPOSE_HISTORY_ENTRY_MAX_CHARS) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= COMPOSE_HISTORY_MAX) break;
  }
  return out;
}

/** Newest first; re-sending a message moves it to the top. */
function addToComposeHistory(history, text, max = COMPOSE_HISTORY_MAX) {
  const list = parseComposeHistory(history);
  const entry = prepareComposeText(text);
  if (!entry || entry.length > COMPOSE_HISTORY_ENTRY_MAX_CHARS) return list;
  return [entry, ...list.filter((item) => item !== entry)].slice(
    0,
    Math.max(1, max),
  );
}

/**
 * `owner`: the settings owner tag (web/settings-store.js) of the person who
 * is signed in. Nothing for an unknown owner, for a list another person wrote
 * and for one stored without an owner.
 */
function loadComposeHistory(storage, owner) {
  if (!owner) return [];
  try {
    const stored = JSON.parse(
      storage?.getItem?.(COMPOSE_HISTORY_STORAGE_KEY) ?? "null",
    );
    return stored?.owner === owner ? parseComposeHistory(stored.items) : [];
  } catch {
    return [];
  }
}

/** False, and nothing stored, while the owner is unknown. */
function saveComposeHistory(storage, history, owner) {
  if (!owner) return false;
  try {
    storage?.setItem?.(
      COMPOSE_HISTORY_STORAGE_KEY,
      JSON.stringify({ owner, items: parseComposeHistory(history) }),
    );
    return true;
  } catch {
    return false;
  }
}

function removeStorageKey(storage) {
  try {
    if (typeof storage?.removeItem !== "function") return false;
    storage.removeItem(COMPOSE_HISTORY_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/** Forget every saved message ("Clear" in the sheet). */
function clearComposeHistory(storage) {
  return removeStorageKey(storage);
}

/**
 * Delete the history an earlier version kept in persistent localStorage
 * (deliberately not carried over: it may hold secrets).
 */
function purgeLegacyComposeHistory(legacyStorage) {
  return removeStorageKey(legacyStorage);
}

/** One-line preview of a history entry. */
function composeHistoryPreview(text, maxChars = 90) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > maxChars
    ? `${chars.slice(0, maxChars - 1).join("")}…`
    : flat;
}

/**
 * The deferred Enter. Sends `send()` once the terminal input has been ready
 * (socket open, nothing queued) for at least one full delay — so the Enter
 * never lands in the same burst as the paste, including when the paste sat in
 * the reconnect queue and was flushed just now. Gives up after maxWaitMs
 * (the queued paste itself would have been dropped by then).
 *
 * `readyAtStart`: whether the paste went out directly (input was ready when
 * it was sent). Returns { cancel() }.
 */
function scheduleDeferredSubmit({
  isReady,
  send,
  readyAtStart = false,
  delayMs = COMPOSE_SUBMIT_DELAY_MS,
  maxWaitMs = COMPOSE_SUBMIT_MAX_WAIT_MS,
  onGiveUp = null,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
}) {
  let previousReady = Boolean(readyAtStart);
  let ticked = 0;
  const startedAt = now();
  let handle = null;
  let finished = false;

  const tick = () => {
    handle = null;
    if (finished) return;
    ticked += delayMs;
    // Background tabs throttle timers, so count real elapsed time too.
    const waited = Math.max(ticked, now() - startedAt);
    let ready = false;
    try {
      ready = Boolean(isReady());
    } catch {
      ready = false;
    }
    if (ready && previousReady) {
      finished = true;
      send();
      return;
    }
    if (waited >= maxWaitMs) {
      finished = true;
      onGiveUp?.();
      return;
    }
    previousReady = ready;
    handle = setTimer(tick, delayMs);
  };

  handle = setTimer(tick, delayMs);
  return {
    cancel() {
      finished = true;
      if (handle !== null) clearTimer(handle);
      handle = null;
    },
  };
}

/**
 * Hand a Send / Insert plan to the terminal without ever losing the text.
 * Only input that goes straight out is accepted (socket open, nothing
 * queued): the reconnect queue is small (8 KB) and short-lived (15 s), so a
 * message parked there could be dropped after the sheet already cleared it,
 * and its deferred Enter would then submit an empty line. When not accepted,
 * nothing is pasted or submitted and the caller keeps the text in the sheet.
 * The deferred Enter is scheduled only after an accepted paste.
 *
 * `paste(text)` may return false when the transport refused it.
 * Returns { accepted: true } or { accepted: false, reason }.
 */
function deliverComposePlan({ plan, isReady, paste, scheduleSubmit = null }) {
  if (!plan || typeof plan.text !== "string" || !plan.text) {
    return { accepted: false, reason: "empty" };
  }
  let ready = false;
  try {
    ready = Boolean(isReady?.());
  } catch {
    ready = false;
  }
  if (!ready) return { accepted: false, reason: "not-connected" };
  if (paste(plan.text) === false) return { accepted: false, reason: "refused" };
  if (plan.submit) scheduleSubmit?.();
  return { accepted: true };
}

// --- DOM (browser only) -------------------------------------------------------

class ComposeSheet {
  constructor({
    document: doc,
    storage = null,
    legacyStorage = null,
    // () => the settings owner tag of the person signed in, or null.
    historyOwner = null,
    onSend,
    onClose = null,
    mount = null,
    intro = "",
    // Photos: the shared upload (web/image-upload.js), where a failed photo
    // is announced (app.js notify, the toast service) and how a thumbnail
    // gets its preview address. Without an upload the button is not shown.
    imageUpload = globalThis.ImageUpload || null,
    // Draws a big photo smaller before it uploads (web/image-shrink.js);
    // resolves the file to upload. None: every photo goes as chosen.
    prepareImage = null,
    notify = null,
    objectUrls = {
      create: (file) => globalThis.URL?.createObjectURL?.(file) || "",
      revoke: (url) => {
        if (url) globalThis.URL?.revokeObjectURL?.(url);
      },
    },
  }) {
    this.doc = doc;
    this.imageUpload = imageUpload;
    this.prepareImage = typeof prepareImage === "function" ? prepareImage : null;
    this.notify = notify;
    this.objectUrls = objectUrls;
    // { id, file, url, status: "uploading" | "ready", path, el }, in order.
    this.images = [];
    this.nextImageId = 1;
    this.now = () => Date.now();
    this.wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // The upload time limit's clock (tests use a stand-in).
    this.setTimer = (fn, ms) => setTimeout(fn, ms);
    this.clearTimer = (timer) => clearTimeout(timer);
    // The photo whose upload is running; the others wait their turn.
    this.activeUpload = null;
    // Optional one-line "what is this for" under the header.
    this.intro = typeof intro === "string" ? intro.trim() : "";
    this.storage = storage;
    this.historyOwner = () => historyOwner?.() || null;
    this.onSend = onSend;
    this.onClose = onClose;
    this.mount = mount;
    this.root = null;
    if (legacyStorage && legacyStorage !== storage) {
      purgeLegacyComposeHistory(legacyStorage);
    }
    this.history = loadComposeHistory(storage, this.historyOwner());
  }

  get isOpen() {
    return Boolean(this.root && !this.root.classList.contains("hidden"));
  }

  build() {
    if (this.root?.isConnected) return this.root;
    const doc = this.doc;
    const root = doc.createElement("div");
    root.id = "compose-sheet";
    root.className = "compose-sheet hidden";

    const backdrop = doc.createElement("div");
    backdrop.className = "compose-sheet-backdrop";
    backdrop.addEventListener("click", () => this.close());

    const panel = doc.createElement("div");
    panel.className = "compose-sheet-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-labelledby", "compose-sheet-title");

    const header = doc.createElement("div");
    header.className = "compose-sheet-header";
    const heading = doc.createElement("div");
    heading.className = "compose-sheet-heading";
    const title = doc.createElement("h2");
    title.id = "compose-sheet-title";
    title.textContent = "Compose";
    const target = doc.createElement("span");
    target.className = "compose-sheet-target";
    heading.append(title, target);
    const close = doc.createElement("button");
    close.type = "button";
    close.className = "compose-sheet-close";
    close.setAttribute("aria-label", "Close compose");
    close.title = "Close (Esc)";
    close.textContent = "×";
    close.addEventListener("click", () => this.close());
    header.append(heading, close);

    const input = doc.createElement("textarea");
    input.id = "compose-sheet-input";
    input.className = "compose-sheet-input";
    input.rows = 4;
    input.placeholder = "Write a message…";
    input.setAttribute("aria-label", "Message");
    // Leave the phone's writing aids on (xterm's own input turns them off).
    input.setAttribute("autocomplete", "on");
    input.setAttribute("autocorrect", "on");
    input.setAttribute("autocapitalize", "sentences");
    input.setAttribute("spellcheck", "true");
    input.setAttribute("enterkeyhint", "enter");
    input.addEventListener("input", () => this.syncButtons());

    const images = doc.createElement("ul");
    images.className = "compose-sheet-images";
    images.setAttribute("aria-label", "Photos to send");
    images.hidden = true;

    const actions = doc.createElement("div");
    actions.className = "compose-sheet-actions";
    // The picker itself stays hidden; the icon button opens it. The route's
    // four kinds (not image/*): a phone still offers its camera and gallery,
    // and an iPhone hands over a JPEG instead of a HEIC the route refuses.
    const fileInput = doc.createElement("input");
    fileInput.type = "file";
    fileInput.className = "compose-sheet-file";
    fileInput.accept = (this.imageUpload?.IMAGE_UPLOAD_TYPES || [
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
    ]).join(",");
    fileInput.multiple = true;
    fileInput.hidden = true;
    fileInput.tabIndex = -1;
    fileInput.setAttribute("aria-hidden", "true");
    fileInput.addEventListener("change", () => {
      const files = Array.from(fileInput.files || []);
      // Emptied, so choosing the same picture again fires a change.
      fileInput.value = "";
      this.addImages(files);
      input.focus({ preventScroll: true });
    });
    const photo = doc.createElement("button");
    photo.type = "button";
    photo.className = "compose-sheet-photo";
    photo.setAttribute("aria-label", "Add photo");
    photo.title =
      globalThis.FeatureGuide?.describeAction?.("compose-photo") || "Add photo";
    photo.appendChild(this.buildPhotoIcon());
    photo.addEventListener("click", () => fileInput.click());
    if (!this.imageUpload) photo.hidden = true;
    const hint = doc.createElement("span");
    hint.className = "compose-sheet-hint";
    hint.textContent = "Ctrl+Enter to send";
    const insert = doc.createElement("button");
    insert.type = "button";
    insert.className = "compose-sheet-btn compose-sheet-insert";
    insert.textContent = "Insert without Enter";
    insert.addEventListener("click", () => void this.submit({ submit: false }));
    const send = doc.createElement("button");
    send.type = "button";
    send.className = "compose-sheet-btn compose-sheet-btn-primary compose-sheet-send";
    send.textContent = "Send";
    send.addEventListener("click", () => void this.submit({ submit: true }));
    actions.append(photo, fileInput, hint, insert, send);

    const historySection = doc.createElement("section");
    historySection.className = "compose-sheet-history";
    historySection.setAttribute("aria-labelledby", "compose-sheet-history-title");
    const historyHeader = doc.createElement("div");
    historyHeader.className = "compose-sheet-history-header";
    const historyTitle = doc.createElement("h3");
    historyTitle.id = "compose-sheet-history-title";
    historyTitle.textContent = "Recent";
    const clearHistory = doc.createElement("button");
    clearHistory.type = "button";
    clearHistory.className = "compose-sheet-history-clear";
    clearHistory.textContent = "Clear";
    clearHistory.title = "Forget recent messages";
    clearHistory.setAttribute("aria-label", "Clear recent messages");
    clearHistory.addEventListener("click", () => {
      this.clearHistory();
      input.focus({ preventScroll: true });
    });
    historyHeader.append(historyTitle, clearHistory);
    const list = doc.createElement("ul");
    list.className = "compose-sheet-history-list";
    list.addEventListener("click", (event) => {
      const item = event.target.closest?.("[data-history-index]");
      if (!item) return;
      const text = this.history[Number(item.dataset.historyIndex)];
      if (typeof text !== "string") return;
      input.value = text;
      this.syncButtons();
      input.focus({ preventScroll: true });
      const end = input.value.length;
      input.setSelectionRange?.(end, end);
    });
    historySection.append(historyHeader, list);

    if (this.intro) {
      const intro = doc.createElement("p");
      intro.className = "compose-sheet-intro";
      intro.textContent = this.intro;
      panel.append(header, intro, input, images, actions, historySection);
    } else {
      panel.append(header, input, images, actions, historySection);
    }
    root.append(backdrop, panel);
    root.addEventListener("keydown", (event) => this.onKeyDown(event));

    const host =
      (typeof this.mount === "function" ? this.mount() : this.mount) ||
      doc.getElementById("app") ||
      doc.body;
    host.appendChild(root);

    this.root = root;
    this.els = {
      input,
      insert,
      send,
      target,
      list,
      historySection,
      images,
      photo,
      fileInput,
    };
    this.renderImages();
    return root;
  }

  // A picture frame with a sun and a hill, drawn in the text colour.
  buildPhotoIcon() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = this.doc.createElementNS(ns, "svg");
    for (const [name, value] of Object.entries({
      viewBox: "0 0 24 24",
      width: "20",
      height: "20",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.8",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
      focusable: "false",
    })) {
      svg.setAttribute(name, value);
    }
    const shapes = [
      ["rect", { x: "3", y: "5", width: "18", height: "14", rx: "2" }],
      ["circle", { cx: "8.5", cy: "10", r: "1.6" }],
      ["path", { d: "M21 15.5l-4.5-4.5L7 19" }],
    ];
    for (const [tag, attrs] of shapes) {
      const shape = this.doc.createElementNS(ns, tag);
      for (const [name, value] of Object.entries(attrs)) {
        shape.setAttribute(name, value);
      }
      svg.appendChild(shape);
    }
    return svg;
  }

  /**
   * Add chosen pictures: each one the route would take uploads at once;
   * the others, and any past COMPOSE_IMAGES_MAX, are announced and left out.
   */
  addImages(files) {
    if (!this.imageUpload) return;
    this.build();
    let tooMany = false;
    for (const file of Array.from(files || [])) {
      if (this.images.length >= COMPOSE_IMAGES_MAX) {
        tooMany = true;
        break;
      }
      const problem = this.imageUpload.checkImageForUpload(file);
      // Too large may still fit once drawn smaller: that is decided after
      // the shrinker has had its go (uploadEntry).
      if (problem && !(problem.reason === "too-large" && this.prepareImage)) {
        this.announceImageProblem({
          reason: problem.reason,
          name: file?.name,
          message: problem.message,
        });
        continue;
      }
      const entry = {
        id: this.nextImageId++,
        file,
        url: this.objectUrls?.create?.(file) || "",
        status: "uploading",
        path: null,
        el: null,
      };
      this.images.push(entry);
    }
    if (tooMany) this.announceImageProblem({ reason: "too-many" });
    this.renderImages();
    this.syncButtons();
    this.pumpUploads();
  }

  /**
   * Start the next waiting photo when none is uploading. Waiting photos show
   * as uploading; a removed one has left this.images and is skipped; while
   * the sheet is closed nothing new starts (open() goes on).
   */
  pumpUploads() {
    if (this.activeUpload || !this.isOpen) return;
    const next = this.images.find(
      (image) => image.status === "uploading" && !image.started,
    );
    if (!next) return;
    next.started = true;
    // Removing the photo (dropImage) or the time limit (uploadOnce) stops
    // its request through this, and the queue goes on at once.
    next.controller =
      typeof AbortController === "function" ? new AbortController() : null;
    this.activeUpload = next;
    void this.uploadEntry(next).finally(() => {
      if (this.activeUpload === next) this.activeUpload = null;
      this.pumpUploads();
    });
  }

  async uploadOnce(file, entry) {
    const signal = entry.controller?.signal || null;
    const timer = this.setTimer(() => {
      entry.timedOut = true;
      entry.controller?.abort();
    }, COMPOSE_IMAGE_UPLOAD_TIMEOUT_MS);
    try {
      // Raced with the stop, so the queue never depends on the request
      // honouring it.
      return await Promise.race([
        this.imageUpload.uploadImage(file, { signal }).then(
          (result) => ({ result }),
          (failure) => ({ failure }),
        ),
        whenAborted(signal).then(() => ({ failure: { reason: "aborted" } })),
      ]);
    } finally {
      this.clearTimer(timer);
    }
  }

  async uploadEntry(entry) {
    // A big photo is drawn smaller first; if that fails the original goes
    // when it fits, as before shrinking existed. The thumbnail keeps the
    // chosen picture either way.
    let upload = entry.file;
    if (this.prepareImage) {
      try {
        upload = (await this.prepareImage(entry.file)) || entry.file;
      } catch {
        upload = entry.file;
      }
      if (!this.images.includes(entry)) return;
      const problem = this.imageUpload.checkImageForUpload(upload);
      if (problem) {
        this.dropImage(entry);
        this.announceImageProblem({
          reason: problem.reason,
          name: entry.file?.name,
          message: problem.message,
        });
        this.renderImages();
        this.syncButtons();
        return;
      }
    }
    let { result, failure } = await this.uploadOnce(upload, entry);
    if (failure?.status === 429 && this.images.includes(entry)) {
      // Removing the photo ends the wait too.
      await Promise.race([
        this.wait(COMPOSE_IMAGE_BUSY_RETRY_MS),
        whenAborted(entry.controller?.signal),
      ]);
      if (!this.images.includes(entry)) return;
      ({ result, failure } = await this.uploadOnce(upload, entry));
    }
    // Removed (or sent without it) meanwhile: its request was stopped, no
    // notice is due, and a copy the route saved anyway is left to its own
    // one-hour clean-up; nothing types its path.
    if (!this.images.includes(entry)) return;
    // No answer within the limit: said the way a lost connection is.
    if (entry.timedOut) failure = { reason: "offline" };
    if (failure || typeof result?.path !== "string") {
      this.dropImage(entry);
      this.announceImageProblem({
        reason: failure?.reason || "refused",
        name: entry.file?.name,
        message: failure?.message,
      });
    } else {
      entry.status = "ready";
      entry.path = result.path;
      entry.readyAt = this.now();
    }
    this.renderImages();
    this.syncButtons();
  }

  announceImageProblem(details) {
    const notice = composeImageNotice(details);
    if (typeof this.notify === "function") this.notify(notice);
    else console.warn(`${notice.title}: ${notice.body}`);
  }

  dropImage(entry) {
    const index = this.images.indexOf(entry);
    if (index >= 0) this.images.splice(index, 1);
    // A photo that is gone needs no request: stop one still running.
    entry.controller?.abort();
    this.objectUrls?.revoke?.(entry.url);
  }

  /** Drop ready photos the route may already have removed (see COMPOSE_IMAGE_MAX_AGE_MS). */
  dropExpiredImages() {
    const now = this.now();
    const expired = this.images.filter(
      (image) =>
        image.status === "ready" && now - image.readyAt > COMPOSE_IMAGE_MAX_AGE_MS,
    );
    if (!expired.length) return;
    for (const entry of expired) this.dropImage(entry);
    this.announceImageProblem({
      reason: "expired",
      name: expired.length === 1 ? expired[0].file?.name : "",
    });
    this.renderImages();
    this.syncButtons();
  }

  removeImage(id) {
    const entry = this.images.find((image) => image.id === id);
    if (!entry) return;
    this.dropImage(entry);
    this.renderImages();
    this.syncButtons();
    this.els?.input?.focus({ preventScroll: true });
  }

  clearImages() {
    for (const entry of this.images.splice(0)) {
      entry.controller?.abort();
      this.objectUrls?.revoke?.(entry.url);
    }
    this.renderImages();
  }

  renderImages() {
    if (!this.els?.images) return;
    const doc = this.doc;
    const items = this.images.map((entry, index) => {
      const n = index + 1;
      if (!entry.el) {
        const li = doc.createElement("li");
        li.className = "compose-sheet-image";
        li.dataset.imageId = String(entry.id);
        const thumb = doc.createElement("img");
        thumb.className = "compose-sheet-image-thumb";
        thumb.src = entry.url;
        const remove = doc.createElement("button");
        remove.type = "button";
        remove.className = "compose-sheet-image-remove";
        remove.textContent = "×";
        remove.addEventListener("click", () => this.removeImage(entry.id));
        li.append(thumb, remove);
        entry.el = li;
        entry.parts = { thumb, remove, progress: null };
      }
      const { thumb, remove } = entry.parts;
      const uploading = entry.status === "uploading";
      entry.el.classList.toggle("is-uploading", uploading);
      thumb.alt = `Photo ${n}`;
      remove.setAttribute("aria-label", `Remove photo ${n}`);
      if (uploading && !entry.parts.progress) {
        // fetch reports no upload progress, so the bar runs until the
        // answer comes; the thumbnail under it shows which photo it is.
        const progress = doc.createElement("span");
        progress.className = "compose-sheet-image-progress";
        progress.setAttribute("role", "progressbar");
        entry.el.appendChild(progress);
        entry.parts.progress = progress;
      } else if (!uploading && entry.parts.progress) {
        entry.parts.progress.remove();
        entry.parts.progress = null;
      }
      entry.parts.progress?.setAttribute("aria-label", `Uploading photo ${n}`);
      return entry.el;
    });
    this.els.images.replaceChildren(...items);
    this.els.images.hidden = items.length === 0;
  }

  onKeyDown(event) {
    // Keys typed here belong to the text box: keep the app's document-level
    // shortcuts (Ctrl+Z tile undo, Ctrl+W close terminal, …) from seeing them.
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.close();
      return;
    }
    if (
      event.key === "Enter" &&
      (event.ctrlKey || event.metaKey) &&
      !event.isComposing
    ) {
      event.preventDefault();
      event.stopPropagation();
      void this.submit({ submit: true });
    }
  }

  open({ targetLabel = "", text = null } = {}) {
    this.build();
    this.history = loadComposeHistory(this.storage, this.historyOwner());
    this.renderHistory();
    this.els.target.textContent = targetLabel ? `to ${targetLabel}` : "";
    if (typeof text === "string") this.els.input.value = text;
    this.dropExpiredImages();
    this.syncButtons();
    this.root.classList.remove("hidden");
    this.root.setAttribute("aria-hidden", "false");
    // Photos that waited while the sheet was closed go on now.
    this.pumpUploads();
    // Focus synchronously inside the user gesture so iOS opens the keyboard;
    // preventScroll keeps iOS from panning the page to the text box.
    this.els.input.focus({ preventScroll: true });
  }

  close({ restoreFocus = true } = {}) {
    if (!this.isOpen) return;
    this.root.classList.add("hidden");
    this.root.setAttribute("aria-hidden", "true");
    if (this.doc.activeElement && this.root.contains(this.doc.activeElement)) {
      this.doc.activeElement.blur?.();
    }
    this.onClose?.({ restoreFocus });
  }

  syncButtons() {
    if (!this.els) return;
    const uploading = this.images.some((image) => image.status === "uploading");
    const ready = this.images.some((image) => image.status === "ready");
    const empty = !prepareComposeText(this.els.input.value) && !ready;
    // While a photo uploads, Send waits for it (a few seconds); a photo
    // that fails leaves the tray, so it never holds the words back.
    this.els.send.disabled = empty || uploading;
    this.els.insert.disabled = empty || uploading;
    if (this.els.photo) {
      this.els.photo.disabled = this.images.length >= COMPOSE_IMAGES_MAX;
    }
  }

  renderHistory() {
    const { list, historySection } = this.els;
    historySection.hidden = this.history.length === 0;
    list.replaceChildren(
      ...this.history.map((text, index) => {
        const li = this.doc.createElement("li");
        const button = this.doc.createElement("button");
        button.type = "button";
        button.className = "compose-sheet-history-item";
        button.dataset.historyIndex = String(index);
        button.title = text;
        button.textContent = composeHistoryPreview(text);
        li.appendChild(button);
        return li;
      }),
    );
  }

  clearHistory() {
    this.history = [];
    clearComposeHistory(this.storage);
    if (this.els) this.renderHistory();
  }

  async submit({ submit }) {
    if (this.images.some((image) => image.status === "uploading")) return false;
    this.dropExpiredImages();
    const words = this.els?.input?.value;
    const plan = planComposeSend(words, {
      submit,
      imageTexts: this.images
        .filter((image) => image.status === "ready")
        .map((image) => this.imageUpload.imagePasteText(image.path)),
    });
    if (!plan) return false;
    let ok = false;
    try {
      ok = Boolean(await this.onSend?.(plan));
    } catch (err) {
      console.warn("Compose send failed:", err);
      ok = false;
    }
    if (!ok) return false;
    // Only the person's words: a photo's path is gone within the hour.
    const owner = this.historyOwner();
    saveComposeHistory(
      this.storage,
      addToComposeHistory(loadComposeHistory(this.storage, owner), words),
      owner,
    );
    this.history = loadComposeHistory(this.storage, owner);
    this.els.input.value = "";
    this.clearImages();
    this.syncButtons();
    this.close();
    return true;
  }
}

const ComposeSheetApi = {
  COMPOSE_HISTORY_STORAGE_KEY,
  COMPOSE_HISTORY_MAX,
  COMPOSE_HISTORY_ENTRY_MAX_CHARS,
  COMPOSE_SUBMIT_DELAY_MS,
  COMPOSE_SUBMIT_MAX_WAIT_MS,
  COMPOSE_IMAGES_MAX,
  COMPOSE_IMAGE_MAX_AGE_MS,
  COMPOSE_IMAGE_BUSY_RETRY_MS,
  COMPOSE_IMAGE_UPLOAD_TIMEOUT_MS,
  prepareComposeText,
  composeImageNotice,
  planComposeSend,
  parseComposeHistory,
  addToComposeHistory,
  loadComposeHistory,
  saveComposeHistory,
  clearComposeHistory,
  composeHistoryPreview,
  purgeLegacyComposeHistory,
  deliverComposePlan,
  scheduleDeferredSubmit,
  ComposeSheet,
};

if (typeof window !== "undefined") {
  window.ComposeSheet = ComposeSheetApi;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = ComposeSheetApi;
}
