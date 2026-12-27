import { describe, expect, test } from "bun:test";
import {
  COMPOSE_HISTORY_ENTRY_MAX_CHARS,
  COMPOSE_IMAGES_MAX,
  COMPOSE_IMAGE_MAX_AGE_MS,
  COMPOSE_IMAGE_UPLOAD_TIMEOUT_MS,
  ComposeSheet,
  composeImageNotice,
  COMPOSE_HISTORY_MAX,
  COMPOSE_HISTORY_STORAGE_KEY,
  COMPOSE_SUBMIT_DELAY_MS,
  COMPOSE_SUBMIT_MAX_WAIT_MS,
  addToComposeHistory,
  clearComposeHistory,
  composeHistoryPreview,
  deliverComposePlan,
  loadComposeHistory,
  parseComposeHistory,
  planComposeSend,
  prepareComposeText,
  purgeLegacyComposeHistory,
  saveComposeHistory,
  scheduleDeferredSubmit,
} from "./compose-sheet.js";
import { checkImageForUpload, imagePasteText } from "./image-upload.js";

describe("prepareComposeText / planComposeSend", () => {
  test("normalises line endings and drops trailing whitespace", () => {
    expect(prepareComposeText("line one\r\nline two\rthree\n\n  ")).toBe(
      "line one\nline two\nthree",
    );
    expect(prepareComposeText("  keep leading indent")).toBe(
      "  keep leading indent",
    );
  });

  test("blank or non-string text sends nothing", () => {
    expect(prepareComposeText("   \n\t")).toBe("");
    expect(prepareComposeText(null)).toBe("");
    expect(planComposeSend("  \n")).toBeNull();
  });

  test("Send pastes the text and submits with a separate deferred Enter", () => {
    const plan = planComposeSend("fix the tests\n");
    expect(plan).toEqual({
      text: "fix the tests",
      submit: true,
      submitDelayMs: COMPOSE_SUBMIT_DELAY_MS,
    });
    // Never an inline terminator: the Enter is its own keystroke.
    expect(plan.text.endsWith("\n")).toBe(false);
    expect(plan.text.endsWith("\r")).toBe(false);
  });

  test("Insert without Enter pastes only", () => {
    expect(planComposeSend("draft", { submit: false })).toMatchObject({
      text: "draft",
      submit: false,
    });
  });

  test("the submit gap matches the server's verified 300 ms", () => {
    expect(COMPOSE_SUBMIT_DELAY_MS).toBe(300);
    expect(COMPOSE_SUBMIT_MAX_WAIT_MS).toBe(15000);
  });
});

describe("compose history", () => {
  test("newest first, re-sending moves an entry to the top", () => {
    let history = [];
    history = addToComposeHistory(history, "one");
    history = addToComposeHistory(history, "two");
    history = addToComposeHistory(history, "one\n");
    expect(history).toEqual(["one", "two"]);
  });

  test("keeps the last 20", () => {
    expect(COMPOSE_HISTORY_MAX).toBe(20);
    let history = [];
    for (let i = 0; i < 25; i++) history = addToComposeHistory(history, `m${i}`);
    expect(history).toHaveLength(20);
    expect(history[0]).toBe("m24");
    expect(history.at(-1)).toBe("m5");
  });

  test("skips blank and oversized messages", () => {
    expect(addToComposeHistory(["a"], "   ")).toEqual(["a"]);
    expect(
      addToComposeHistory(["a"], "x".repeat(COMPOSE_HISTORY_ENTRY_MAX_CHARS + 1)),
    ).toEqual(["a"]);
  });

  test("parse tolerates garbage", () => {
    expect(parseComposeHistory("not json")).toEqual([]);
    expect(parseComposeHistory('{"a":1}')).toEqual([]);
    expect(parseComposeHistory('["a", 3, null, "a", "  ", "b"]')).toEqual([
      "a",
      "b",
    ]);
    expect(parseComposeHistory(null)).toEqual([]);
  });

  test("load/save round-trip through storage and survive storage errors", () => {
    const store = new Map();
    const storage = {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, value),
    };
    expect(saveComposeHistory(storage, ["b", "a"], "tag-ann")).toBe(true);
    expect(JSON.parse(store.get(COMPOSE_HISTORY_STORAGE_KEY))).toEqual({
      owner: "tag-ann",
      items: ["b", "a"],
    });
    expect(loadComposeHistory(storage, "tag-ann")).toEqual(["b", "a"]);

    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(loadComposeHistory(broken, "tag-ann")).toEqual([]);
    expect(saveComposeHistory(broken, ["a"], "tag-ann")).toBe(false);
    expect(loadComposeHistory(null, "tag-ann")).toEqual([]);
  });

  test("preview is one line and clipped", () => {
    expect(composeHistoryPreview("a\n  b\tc")).toBe("a b c");
    const preview = composeHistoryPreview("y".repeat(200), 10);
    expect(Array.from(preview)).toHaveLength(10);
    expect(preview.endsWith("…")).toBe(true);
  });
});

describe("scheduleDeferredSubmit", () => {
  function makeTimers() {
    const timers = { queue: [], now: 0 };
    timers.set = (fn, ms) => {
      const timer = { fn, at: timers.now + ms, cleared: false };
      timers.queue.push(timer);
      return timer;
    };
    timers.clear = (timer) => {
      timer.cleared = true;
    };
    timers.advance = (ms) => {
      const target = timers.now + ms;
      for (;;) {
        const next = timers.queue
          .filter((timer) => !timer.cleared && !timer.fired && timer.at <= target)
          .sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.now = next.at;
        next.fired = true;
        next.fn();
      }
      timers.now = target;
    };
    return timers;
  }

  function run({ readyAtStart, readyAt }) {
    const timers = makeTimers();
    const sent = [];
    let gaveUp = false;
    scheduleDeferredSubmit({
      readyAtStart,
      isReady: () => readyAt(timers.now),
      send: () => sent.push(timers.now),
      onGiveUp: () => {
        gaveUp = true;
      },
      setTimer: timers.set,
      clearTimer: timers.clear,
    });
    return { timers, sent, isGaveUp: () => gaveUp };
  }

  test("a paste sent directly is followed by Enter one delay later", () => {
    const { timers, sent } = run({ readyAtStart: true, readyAt: () => true });
    timers.advance(299);
    expect(sent).toEqual([]);
    timers.advance(1);
    expect(sent).toEqual([300]);
  });

  test("a queued paste: Enter waits a full delay after input became ready", () => {
    // Socket reconnects (queue flushed) at t=1000.
    const { timers, sent } = run({
      readyAtStart: false,
      readyAt: (now) => now >= 1000,
    });
    timers.advance(1200);
    // First ready tick (t=1200) only arms it; the Enter goes on the next.
    expect(sent).toEqual([]);
    timers.advance(300);
    expect(sent).toEqual([1500]);
    expect(sent[0] - 1000).toBeGreaterThanOrEqual(COMPOSE_SUBMIT_DELAY_MS);
  });

  test("readiness lost in between re-arms the wait", () => {
    const states = new Map([
      [300, false],
      [600, true],
      [900, false],
      [1200, true],
      [1500, true],
    ]);
    const { timers, sent } = run({
      readyAtStart: true,
      readyAt: (now) => states.get(now) ?? true,
    });
    timers.advance(1500);
    expect(sent).toEqual([1500]);
  });

  test("gives up when input never becomes ready", () => {
    const { timers, sent, isGaveUp } = run({
      readyAtStart: false,
      readyAt: () => false,
    });
    timers.advance(COMPOSE_SUBMIT_MAX_WAIT_MS + 1000);
    expect(sent).toEqual([]);
    expect(isGaveUp()).toBe(true);
  });

  test("cancel stops a pending Enter", () => {
    const timers = makeTimers();
    const sent = [];
    const handle = scheduleDeferredSubmit({
      readyAtStart: true,
      isReady: () => true,
      send: () => sent.push(timers.now),
      setTimer: timers.set,
      clearTimer: timers.clear,
    });
    handle.cancel();
    timers.advance(5000);
    expect(sent).toEqual([]);
  });
});

describe("deliverComposePlan", () => {
  function setup({ ready = true, pasteResult } = {}) {
    const calls = [];
    return {
      calls,
      args: {
        isReady: () => ready,
        paste: (text) => {
          calls.push(["paste", text]);
          return pasteResult;
        },
        scheduleSubmit: () => calls.push(["submit"]),
      },
    };
  }

  test("ready: pastes, then schedules the deferred Enter for Send", () => {
    const { calls, args } = setup();
    const result = deliverComposePlan({
      plan: planComposeSend("hello"),
      ...args,
    });
    expect(result).toEqual({ accepted: true });
    expect(calls).toEqual([["paste", "hello"], ["submit"]]);
  });

  test("Insert without Enter schedules no Enter", () => {
    const { calls, args } = setup();
    deliverComposePlan({
      plan: planComposeSend("hello", { submit: false }),
      ...args,
    });
    expect(calls).toEqual([["paste", "hello"]]);
  });

  test("not connected: nothing is pasted or submitted, the text is kept", () => {
    const { calls, args } = setup({ ready: false });
    // Larger than the 8 KB reconnect queue: queueing it would lose it.
    const big = "ž".repeat(5000);
    const result = deliverComposePlan({ plan: planComposeSend(big), ...args });
    expect(result).toEqual({ accepted: false, reason: "not-connected" });
    expect(calls).toEqual([]);
  });

  test("a paste the transport refused schedules no lone Enter", () => {
    const { calls, args } = setup({ pasteResult: false });
    const result = deliverComposePlan({
      plan: planComposeSend("hello"),
      ...args,
    });
    expect(result).toEqual({ accepted: false, reason: "refused" });
    expect(calls).toEqual([["paste", "hello"]]);
  });

  test("an empty plan is not accepted", () => {
    const { calls, args } = setup();
    expect(deliverComposePlan({ plan: null, ...args })).toEqual({
      accepted: false,
      reason: "empty",
    });
    expect(calls).toEqual([]);
  });

  test("a readiness probe that throws counts as not connected", () => {
    const { calls, args } = setup();
    const result = deliverComposePlan({
      plan: planComposeSend("hello"),
      ...args,
      isReady: () => {
        throw new Error("gone");
      },
    });
    expect(result).toEqual({ accepted: false, reason: "not-connected" });
    expect(calls).toEqual([]);
  });
});

describe("scheduleDeferredSubmit wall clock", () => {
  test("gives up by elapsed time even when throttled timers fire rarely", () => {
    let clock = 0;
    const pending = [];
    let gaveUp = false;
    const sent = [];
    scheduleDeferredSubmit({
      readyAtStart: false,
      isReady: () => false,
      send: () => sent.push(clock),
      onGiveUp: () => {
        gaveUp = true;
      },
      now: () => clock,
      setTimer: (fn) => {
        pending.push(fn);
        return pending.length;
      },
      clearTimer: () => {},
    });
    // A background tab: the first tick only runs 20 s later.
    clock = 20000;
    pending.shift()();
    expect(gaveUp).toBe(true);
    expect(pending.length).toBe(0);
    expect(sent).toEqual([]);
  });
});

describe("compose history privacy", () => {
  function memoryStorage(initial = {}) {
    const store = new Map(Object.entries(initial));
    return {
      store,
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    };
  }

  test("Clear removes every saved message", () => {
    const storage = memoryStorage();
    saveComposeHistory(storage, ["sudo password", "b"], "tag-ann");
    expect(clearComposeHistory(storage)).toBe(true);
    expect(storage.store.has(COMPOSE_HISTORY_STORAGE_KEY)).toBe(false);
    expect(loadComposeHistory(storage, "tag-ann")).toEqual([]);
  });

  test("the history belongs to the person who wrote it: another or an unknown person gets nothing", () => {
    const storage = memoryStorage();
    saveComposeHistory(storage, ["ann's message"], "tag-ann");
    expect(loadComposeHistory(storage, "tag-ann")).toEqual(["ann's message"]);
    for (const owner of ["tag-ben", null, undefined, ""]) {
      expect(loadComposeHistory(storage, owner)).toEqual([]);
    }
    // While nobody is known nothing is stored, and what is there stays.
    expect(saveComposeHistory(storage, ["whose?"], null)).toBe(false);
    expect(loadComposeHistory(storage, "tag-ann")).toEqual(["ann's message"]);
    // The next person's first message replaces the list, it does not join it.
    expect(saveComposeHistory(storage, ["ben's message"], "tag-ben")).toBe(true);
    expect(loadComposeHistory(storage, "tag-ben")).toEqual(["ben's message"]);
    expect(loadComposeHistory(storage, "tag-ann")).toEqual([]);
  });

  test("a list stored without a person is nobody's", () => {
    const storage = memoryStorage({
      [COMPOSE_HISTORY_STORAGE_KEY]: JSON.stringify(["from an earlier version"]),
    });
    expect(loadComposeHistory(storage, "tag-ann")).toEqual([]);
    expect(loadComposeHistory(storage, null)).toEqual([]);
  });

  test("the sheet asks who is signed in each time it reads or saves", async () => {
    const storage = memoryStorage();
    let owner = null;
    const sheet = new ComposeSheet({
      document: null,
      storage,
      historyOwner: () => owner,
      onSend: () => true,
      imageUpload: null,
    });
    sheet.syncButtons = () => {};
    sheet.clearImages = () => {};
    sheet.els = { input: { value: "" } };
    const send = async (text) => {
      sheet.els.input.value = text;
      expect(await sheet.submit({ submit: true })).toBe(true);
    };
    await send("before anybody is known");
    expect(storage.store.has(COMPOSE_HISTORY_STORAGE_KEY)).toBe(false);
    expect(sheet.history).toEqual([]);
    saveComposeHistory(storage, ["older"], "tag-ann");
    owner = "tag-ann";
    await send("newer");
    expect(loadComposeHistory(storage, "tag-ann")).toEqual(["newer", "older"]);
    owner = "tag-ben";
    await send("mine");
    expect(sheet.history).toEqual(["mine"]);
    expect(loadComposeHistory(storage, "tag-ben")).toEqual(["mine"]);
  });

  test("the old persistent localStorage copy is deleted, not carried over", () => {
    const legacy = memoryStorage({
      [COMPOSE_HISTORY_STORAGE_KEY]: JSON.stringify(["api-key-123"]),
      other: "kept",
    });
    expect(purgeLegacyComposeHistory(legacy)).toBe(true);
    expect(legacy.store.has(COMPOSE_HISTORY_STORAGE_KEY)).toBe(false);
    expect(legacy.store.get("other")).toBe("kept");
  });

  test("clear/purge survive missing or throwing storage", () => {
    const broken = {
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(clearComposeHistory(broken)).toBe(false);
    expect(purgeLegacyComposeHistory(broken)).toBe(false);
    expect(clearComposeHistory(null)).toBe(false);
    expect(purgeLegacyComposeHistory(undefined)).toBe(false);
  });
});

// --- Photos (the Compose sheet's "Add photo") --------------------------------

describe("planComposeSend with photos", () => {
  test("each photo's text first, then the person's words, as one message", () => {
    const plan = planComposeSend("what is wrong here?\n", {
      imageTexts: ["/h/a.png ", "/h/b.jpg "],
    });
    expect(plan).toEqual({
      text: "/h/a.png /h/b.jpg what is wrong here?",
      submit: true,
      submitDelayMs: COMPOSE_SUBMIT_DELAY_MS,
    });
  });

  test("photos alone are a message; no trailing space before the Enter", () => {
    expect(planComposeSend("  ", { imageTexts: ["/h/a.png "] })?.text).toBe("/h/a.png");
  });

  test("Insert without Enter carries the photos too", () => {
    expect(
      planComposeSend("x", { submit: false, imageTexts: ["/h/a.png "] }),
    ).toMatchObject({ text: "/h/a.png x", submit: false });
  });

  test("no words and no photos is still nothing", () => {
    expect(planComposeSend("", { imageTexts: [] })).toBeNull();
    expect(planComposeSend("", { imageTexts: ["", null] })).toBeNull();
  });

  test("at most four photos per message", () => {
    expect(COMPOSE_IMAGES_MAX).toBe(4);
  });
});

describe("composeImageNotice: a failed photo in plain words", () => {
  test("too large, not a picture, refused, offline, too many", () => {
    const large = composeImageNotice({ reason: "too-large", name: "IMG_1.jpg" });
    expect(large.kind).toBe("error");
    expect(large.title).toBe("Photo too large");
    expect(large.body).toContain("10 MB");
    expect(large.body).toContain("IMG_1.jpg");

    const notImage = composeImageNotice({ reason: "not-image", name: "notes.pdf" });
    expect(notImage.title).toBe("Not a picture DeckTerm can send");
    expect(notImage.body).toContain("PNG, JPEG, GIF or WebP");

    const refused = composeImageNotice({
      reason: "refused",
      message: "Your home folder is not one of the folders you were given.",
    });
    expect(refused.title).toBe("Photo not uploaded");
    expect(refused.body).toContain("Your home folder is not one of the folders");

    const offline = composeImageNotice({ reason: "offline" });
    expect(offline.title).toBe("Photo not uploaded: no connection");
    expect(offline.body).toContain("message is still here");

    const many = composeImageNotice({ reason: "too-many" });
    expect(many.title).toBe("At most 4 photos per message");
  });
});

// A small stand-in for the page, enough for the sheet's own DOM.
function fakeDocument() {
  const doc = { body: null, activeElement: null };
  const make = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      children: [],
      parentNode: null,
      attributes: {},
      dataset: {},
      listeners: {},
      hidden: false,
      disabled: false,
      value: "",
      textContent: "",
      files: [],
      clicks: 0,
      setAttribute(name, value) {
        this.attributes[name] = String(value);
      },
      getAttribute(name) {
        return name in this.attributes ? this.attributes[name] : null;
      },
      removeAttribute(name) {
        delete this.attributes[name];
      },
      addEventListener(type, fn) {
        (this.listeners[type] ||= []).push(fn);
      },
      dispatch(type, extra = {}) {
        const event = {
          type,
          target: this,
          stopPropagation() {},
          preventDefault() {},
          ...extra,
        };
        for (let node = this; node; node = node.parentNode) {
          for (const fn of node.listeners[type] || []) fn(event);
        }
      },
      click() {
        this.clicks += 1;
        if (!this.disabled) this.dispatch("click");
      },
      append(...nodes) {
        for (const node of nodes) this.appendChild(node);
      },
      appendChild(node) {
        node.parentNode?.children.splice(node.parentNode.children.indexOf(node), 1);
        node.parentNode = this;
        this.children.push(node);
        return node;
      },
      replaceChildren(...nodes) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
      },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
        this.parentNode = null;
      },
      contains(node) {
        for (let n = node; n; n = n.parentNode) if (n === this) return true;
        return false;
      },
      closest(selector) {
        for (let n = this; n; n = n.parentNode) if (matches(n, selector)) return n;
        return null;
      },
      focus() {
        doc.activeElement = this;
      },
      blur() {
        if (doc.activeElement === this) doc.activeElement = null;
      },
      setSelectionRange() {},
      get isConnected() {
        return doc.body.contains(this);
      },
    };
    const classes = new Set();
    el.classList = {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
    };
    Object.defineProperty(el, "className", {
      get: () => [...classes].join(" "),
      set: (value) => {
        classes.clear();
        String(value).split(/\s+/).filter(Boolean).forEach((n) => classes.add(n));
      },
    });
    return el;
  };
  const matches = (el, selector) => {
    if (selector.startsWith(".")) return el.classList.contains(selector.slice(1));
    const attr = /^\[data-([a-z-]+)\]$/.exec(selector);
    if (attr) {
      const key = attr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return key in el.dataset;
    }
    return el.tagName === selector.toUpperCase();
  };
  doc.createElement = make;
  doc.createElementNS = (_ns, tag) => make(tag);
  doc.getElementById = () => null;
  doc.body = make("body");
  doc.findAll = (selector, root = doc.body) => {
    const out = [];
    const walk = (n) => {
      if (matches(n, selector)) out.push(n);
      n.children.forEach(walk);
    };
    walk(root);
    return out;
  };
  doc.find = (selector, root) => doc.findAll(selector, root)[0] || null;
  return doc;
}

function photo(name = "shot.png", { type = "image/png", size = 2048 } = {}) {
  return { name, type, size };
}

// A sheet with a controllable upload: each upload waits until the test
// settles it with done(path) or fail(reason, message).
function makeSheet({ prepareImage = null, uploadImage = null } = {}) {
  const doc = fakeDocument();
  const sent = [];
  const notices = [];
  const uploads = [];
  const urls = { created: [], revoked: [] };
  const storage = new Map();
  const sheet = new ComposeSheet({
    document: doc,
    mount: doc.body,
    storage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, value),
    },
    historyOwner: () => "tag-ann",
    onSend: (plan) => {
      sent.push(plan);
      return true;
    },
    notify: (notice) => notices.push(notice),
    prepareImage,
    imageUpload: {
      checkImageForUpload,
      imagePasteText,
      uploadImage: uploadImage || ((file, options = {}) =>
        new Promise((resolve, reject) => {
          const signal = options.signal || null;
          // Like fetch: a stopped request ends with an error at once.
          signal?.addEventListener("abort", () => {
            const error = new Error("The upload was stopped.");
            error.reason = "aborted";
            reject(error);
          });
          uploads.push({
            file,
            signal,
            done: (path) => resolve({ path, filename: path.split("/").pop(), size: 1 }),
            fail: (reason, message = "Upload failed") => {
              const error = new Error(message);
              error.reason = reason;
              reject(error);
            },
          });
        })),
    },
    objectUrls: {
      create: (file) => {
        const url = `blob:${file.name}`;
        urls.created.push(url);
        return url;
      },
      revoke: (url) => urls.revoked.push(url),
    },
  });
  sheet.open({ targetLabel: "~/projects" });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { doc, sheet, sent, notices, uploads, urls, storage, tick };
}

describe("Compose sheet: Add photo", () => {
  test("one icon button with a name opens the picker for pictures", () => {
    const { doc, sheet } = makeSheet();
    const button = doc.find(".compose-sheet-photo");
    expect(button).not.toBeNull();
    expect(button.tagName).toBe("BUTTON");
    expect(button.type).toBe("button");
    expect(button.getAttribute("aria-label")).toBe("Add photo");
    const input = doc.find(".compose-sheet-file");
    expect(input.type).toBe("file");
    expect(input.multiple).toBe(true);
    expect(input.hidden).toBe(true);
    // The route's four kinds: a phone offers its camera and its gallery.
    expect(input.accept).toBe("image/png,image/jpeg,image/gif,image/webp");
    button.click();
    expect(input.clicks).toBe(1);
    expect(sheet.els.photo).toBe(button);
  });

  test("a chosen picture uploads at once and shows a thumbnail with progress", async () => {
    const { doc, sheet, uploads, tick } = makeSheet();
    const input = doc.find(".compose-sheet-file");
    input.files = [photo("screen.png")];
    input.dispatch("change");
    expect(uploads).toHaveLength(1);
    expect(uploads[0].file.name).toBe("screen.png");
    // The picker is emptied, so the same picture can be chosen again.
    expect(input.value).toBe("");

    const tray = doc.find(".compose-sheet-images");
    expect(tray.hidden).toBe(false);
    const item = doc.find(".compose-sheet-image");
    expect(item.classList.contains("is-uploading")).toBe(true);
    expect(doc.find(".compose-sheet-image-thumb", item).src).toBe("blob:screen.png");
    expect(doc.find(".compose-sheet-image-progress", item).getAttribute("role")).toBe(
      "progressbar",
    );
    // Nothing to send until the upload is done.
    expect(sheet.els.send.disabled).toBe(true);

    uploads[0].done("/home/demo/.deckterm-clipboard/clipboard-1-a.png");
    await tick();
    expect(item.classList.contains("is-uploading")).toBe(false);
    expect(doc.find(".compose-sheet-image-progress", item)).toBeNull();
    const remove = doc.find(".compose-sheet-image-remove", item);
    expect(remove.getAttribute("aria-label")).toBe("Remove photo 1");
    expect(sheet.els.send.disabled).toBe(false);
  });

  test("Send types each photo's path, then the text, as one message", async () => {
    const { sheet, sent, uploads, urls, storage, tick } = makeSheet();
    sheet.addImages([photo("a.png"), photo("b.jpg", { type: "image/jpeg" })]);
    uploads[0].done("/h/a.png");
    await tick();
    uploads[1].done("/h/b.jpg");
    await tick();
    sheet.els.input.value = "why does this fail?";
    sheet.syncButtons();
    sheet.els.send.click();
    await tick();
    expect(sent).toEqual([
      { text: "/h/a.png /h/b.jpg why does this fail?", submit: true, submitDelayMs: 300 },
    ]);
    // Sent: the tray empties, its previews are freed, the sheet closes, and
    // only the person's words go into the recent list (never a path).
    expect(sheet.images).toEqual([]);
    expect(urls.revoked.sort()).toEqual(["blob:a.png", "blob:b.jpg"]);
    expect(sheet.isOpen).toBe(false);
    expect(JSON.parse(storage.get(COMPOSE_HISTORY_STORAGE_KEY)).items).toEqual([
      "why does this fail?",
    ]);
  });

  test("a photo removed before Send is not in the message", async () => {
    const { doc, sheet, sent, uploads, urls, tick } = makeSheet();
    sheet.addImages([photo("a.png"), photo("b.png")]);
    uploads[0].done("/h/a.png");
    await tick();
    uploads[1].done("/h/b.png");
    await tick();
    doc.findAll(".compose-sheet-image-remove")[0].click();
    expect(urls.revoked).toEqual(["blob:a.png"]);
    expect(doc.findAll(".compose-sheet-image")).toHaveLength(1);
    sheet.els.send.click();
    await tick();
    expect(sent.map((plan) => plan.text)).toEqual(["/h/b.png"]);
  });

  test("a photo removed while it uploads never joins the message", async () => {
    const { doc, sheet, sent, uploads, tick } = makeSheet();
    sheet.addImages([photo("a.png")]);
    doc.find(".compose-sheet-image-remove").click();
    uploads[0].done("/h/a.png");
    await tick();
    expect(sheet.images).toEqual([]);
    sheet.els.input.value = "only words";
    sheet.syncButtons();
    sheet.els.send.click();
    await tick();
    expect(sent.map((plan) => plan.text)).toEqual(["only words"]);
  });

  test("closing without Send types nothing; the photos wait like the text", async () => {
    const { sheet, sent, uploads, tick } = makeSheet();
    sheet.addImages([photo("a.png")]);
    uploads[0].done("/h/a.png");
    await tick();
    sheet.els.input.value = "draft";
    sheet.close();
    await tick();
    expect(sent).toEqual([]);
    sheet.open({ targetLabel: "~/projects" });
    expect(sheet.images.map((image) => image.path)).toEqual(["/h/a.png"]);
  });

  test("at most four photos: a fifth is not uploaded and the sheet says why", () => {
    const { sheet, uploads, notices } = makeSheet();
    sheet.addImages([1, 2, 3, 4, 5].map((n) => photo(`p${n}.png`)));
    expect(sheet.images).toHaveLength(4);
    // One upload at a time (the server allows a person two at once).
    expect(uploads).toHaveLength(1);
    expect(notices.map((n) => n.title)).toEqual(["At most 4 photos per message"]);
    expect(sheet.els.photo.disabled).toBe(true);
  });

  test("too large or not a picture: nothing is uploaded and the text still sends", async () => {
    const { sheet, sent, uploads, notices, tick } = makeSheet();
    sheet.addImages([
      photo("huge.png", { size: 11 * 1024 * 1024 }),
      photo("notes.pdf", { type: "application/pdf" }),
    ]);
    expect(uploads).toHaveLength(0);
    expect(sheet.images).toHaveLength(0);
    expect(notices.map((n) => n.title)).toEqual([
      "Photo too large",
      "Not a picture DeckTerm can send",
    ]);
    sheet.els.input.value = "hello";
    sheet.syncButtons();
    sheet.els.send.click();
    await tick();
    expect(sent.map((plan) => plan.text)).toEqual(["hello"]);
  });

  test("a refused or offline upload drops the photo, says why, never blocks Send", async () => {
    const { sheet, sent, uploads, notices, urls, tick } = makeSheet();
    sheet.addImages([photo("a.png"), photo("b.png")]);
    sheet.els.input.value = "words";
    sheet.syncButtons();
    uploads[0].fail("refused", "Your home folder is not one of the folders you were given.");
    await tick();
    uploads[1].fail("offline", "No connection to DeckTerm.");
    await tick();
    expect(sheet.images).toEqual([]);
    expect(urls.revoked.sort()).toEqual(["blob:a.png", "blob:b.png"]);
    expect(notices.map((n) => n.title)).toEqual([
      "Photo not uploaded",
      "Photo not uploaded: no connection",
    ]);
    expect(notices[0].body).toContain("Your home folder");
    expect(sheet.els.send.disabled).toBe(false);
    sheet.els.send.click();
    await tick();
    expect(sent.map((plan) => plan.text)).toEqual(["words"]);
  });

  test("a message the terminal did not take keeps its photos", async () => {
    const { sheet, uploads, tick } = makeSheet();
    sheet.onSend = () => false;
    sheet.addImages([photo("a.png")]);
    uploads[0].done("/h/a.png");
    await tick();
    expect(await sheet.submit({ submit: true })).toBe(false);
    expect(sheet.images.map((image) => image.path)).toEqual(["/h/a.png"]);
  });
});

describe("Compose sheet: a photo older than the route keeps it", () => {
  test("a photo past its age is dropped on open and before Send, with a notice", async () => {
    let clock = 1_000_000;
    const { sheet, sent, uploads, notices, urls, tick } = makeSheet();
    sheet.now = () => clock;
    sheet.addImages([photo("a.png"), photo("b.png")]);
    uploads[0].done("/h/a.png");
    await tick();
    clock += 30 * 60 * 1000;
    uploads[1].done("/h/b.png");
    await tick();
    sheet.close();
    // The route removes saved images after an hour; the sheet gives up a
    // little earlier, so a path it types still exists.
    expect(COMPOSE_IMAGE_MAX_AGE_MS).toBe(50 * 60 * 1000);
    clock += 25 * 60 * 1000;
    sheet.open({ targetLabel: "~/projects" });
    expect(sheet.images.map((image) => image.path)).toEqual(["/h/b.png"]);
    expect(urls.revoked).toEqual(["blob:a.png"]);
    expect(notices.map((n) => n.title)).toEqual(["Photo too old to send"]);
    clock += 26 * 60 * 1000;
    sheet.els.input.value = "still here";
    sheet.syncButtons();
    sheet.els.send.click();
    await tick();
    expect(sent.map((plan) => plan.text)).toEqual(["still here"]);
  });
});

describe("Compose sheet: a big photo is drawn smaller before it uploads", () => {
  const MB = 1024 * 1024;
  const shrunk = { name: "IMG_1.jpg", type: "image/jpeg", size: 2 * MB };

  test("the prepared copy is what uploads; the thumbnail shows the chosen picture", async () => {
    const seen = [];
    const { sheet, uploads, notices, urls, tick } = makeSheet({
      prepareImage: async (file) => {
        seen.push(file.name);
        return shrunk;
      },
    });
    sheet.addImages([photo("IMG_1.JPG", { type: "image/jpeg", size: 12 * MB })]);
    // While it is drawn and uploaded the photo shows as uploading.
    expect(sheet.images[0].status).toBe("uploading");
    expect(sheet.els.send.disabled).toBe(true);
    await tick();
    expect(seen).toEqual(["IMG_1.JPG"]);
    expect(uploads.map((u) => u.file)).toEqual([shrunk]);
    expect(urls.created).toEqual(["blob:IMG_1.JPG"]);
    expect(notices).toEqual([]);
    uploads[0].done("/h/IMG_1.jpg");
    await tick();
    expect(sheet.images[0].path).toBe("/h/IMG_1.jpg");
  });

  test("a screenshot the shrinker leaves alone uploads as the same file", async () => {
    const shot = photo("shot.png", { size: 200_000 });
    const { sheet, uploads, tick } = makeSheet({ prepareImage: async (file) => file });
    sheet.addImages([shot]);
    await tick();
    expect(uploads[0].file).toBe(shot);
  });

  test("shrinking failed and the original fits: the original uploads", async () => {
    const original = photo("a.png", { size: 6 * MB });
    const { sheet, uploads, tick } = makeSheet({
      prepareImage: async () => {
        throw new Error("no canvas");
      },
    });
    sheet.addImages([original]);
    await tick();
    expect(uploads.map((u) => u.file)).toEqual([original]);
  });

  test("shrinking failed and the original is over 10 MB: the plain notice, the words still send", async () => {
    const { sheet, sent, uploads, notices, urls, tick } = makeSheet({
      prepareImage: async (file) => file,
    });
    sheet.addImages([photo("huge.jpg", { type: "image/jpeg", size: 14 * MB })]);
    await tick();
    expect(uploads).toHaveLength(0);
    expect(sheet.images).toEqual([]);
    expect(urls.revoked).toEqual(["blob:huge.jpg"]);
    expect(notices.map((n) => n.title)).toEqual(["Photo too large"]);
    expect(notices[0].body).toContain("huge.jpg");
    sheet.els.input.value = "words";
    sheet.syncButtons();
    sheet.els.send.click();
    await tick();
    expect(sent.map((plan) => plan.text)).toEqual(["words"]);
  });

  test("a file that is not a picture is refused at once, never handed to the shrinker", () => {
    let called = 0;
    const { sheet, notices } = makeSheet({
      prepareImage: async (file) => {
        called += 1;
        return file;
      },
    });
    sheet.addImages([photo("notes.pdf", { type: "application/pdf" })]);
    expect(called).toBe(0);
    expect(notices.map((n) => n.title)).toEqual(["Not a picture DeckTerm can send"]);
  });

  test("removed while it was being drawn: nothing uploads", async () => {
    let finish;
    const { doc, sheet, uploads, tick } = makeSheet({
      prepareImage: () => new Promise((resolve) => (finish = resolve)),
    });
    sheet.addImages([photo("a.jpg", { type: "image/jpeg", size: 12 * MB })]);
    doc.find(".compose-sheet-image-remove").click();
    finish(shrunk);
    await tick();
    expect(uploads).toHaveLength(0);
  });
});

describe("Compose sheet: photos upload one after another", () => {
  // The server lets one person run two transfers at a time and answers a
  // third with 429 (backend/services/transfers.ts, TransferBudget).
  function serverLikeUpload({ busyFirst = 0 } = {}) {
    const state = { running: 0, most: 0, calls: [], busy: busyFirst };
    state.upload = async (file) => {
      state.calls.push(file.name);
      if (state.busy > 0) {
        state.busy -= 1;
        const error = new Error("Too many concurrent file transfers");
        error.reason = "refused";
        error.status = 429;
        throw error;
      }
      if (state.running >= 2) {
        const error = new Error("Too many concurrent file transfers");
        error.reason = "refused";
        error.status = 429;
        throw error;
      }
      state.running += 1;
      state.most = Math.max(state.most, state.running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      state.running -= 1;
      return { path: `/h/${file.name}`, filename: file.name, size: 1 };
    };
    return state;
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 120));

  test("four photos chosen at once all arrive, in the order chosen", async () => {
    const server = serverLikeUpload();
    const { sheet, sent, notices, tick } = makeSheet({ uploadImage: server.upload });
    sheet.wait = async () => {};
    sheet.addImages(["a", "b", "c", "d"].map((n) => photo(`${n}.png`)));
    expect(sheet.images.every((image) => image.status === "uploading")).toBe(true);
    await settle();
    expect(notices).toEqual([]);
    expect(sheet.images.map((image) => image.path)).toEqual([
      "/h/a.png",
      "/h/b.png",
      "/h/c.png",
      "/h/d.png",
    ]);
    expect(server.most).toBe(1);
    sheet.els.send.click();
    await tick();
    expect(sent.map((plan) => plan.text)).toEqual(["/h/a.png /h/b.png /h/c.png /h/d.png"]);
  });

  test("busy (429, the desktop is uploading too): wait a moment, try once more", async () => {
    const server = serverLikeUpload({ busyFirst: 1 });
    const { sheet, notices } = makeSheet({ uploadImage: server.upload });
    const waits = [];
    sheet.wait = async (ms) => {
      waits.push(ms);
    };
    sheet.addImages([photo("a.png")]);
    await settle();
    expect(server.calls).toEqual(["a.png", "a.png"]);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(0);
    expect(notices).toEqual([]);
    expect(sheet.images.map((image) => image.path)).toEqual(["/h/a.png"]);
  });

  test("still busy after the second try: the plain notice, and the next photo goes on", async () => {
    const server = serverLikeUpload({ busyFirst: 2 });
    const { sheet, notices } = makeSheet({ uploadImage: server.upload });
    sheet.wait = async () => {};
    sheet.addImages([photo("a.png"), photo("b.png")]);
    await settle();
    expect(server.calls).toEqual(["a.png", "a.png", "b.png"]);
    expect(notices.map((n) => n.title)).toEqual(["Photo not uploaded"]);
    expect(sheet.images.map((image) => image.path)).toEqual(["/h/b.png"]);
  });

  test("a waiting photo that is removed leaves the queue", async () => {
    const { doc, sheet, uploads, tick } = makeSheet();
    sheet.addImages([photo("a.png"), photo("b.png"), photo("c.png")]);
    expect(uploads.map((u) => u.file.name)).toEqual(["a.png"]);
    doc.findAll(".compose-sheet-image-remove")[1].click();
    uploads[0].done("/h/a.png");
    await tick();
    expect(uploads.map((u) => u.file.name)).toEqual(["a.png", "c.png"]);
  });

  test("closing the sheet stops what has not started; opening it goes on", async () => {
    const { sheet, uploads, tick } = makeSheet();
    sheet.addImages([photo("a.png"), photo("b.png")]);
    sheet.close();
    uploads[0].done("/h/a.png");
    await tick();
    expect(uploads).toHaveLength(1);
    expect(sheet.images[1].status).toBe("uploading");
    sheet.open({ targetLabel: "~/projects" });
    await tick();
    expect(uploads.map((u) => u.file.name)).toEqual(["a.png", "b.png"]);
  });
});

describe("Compose sheet: a removed or silent upload never holds the queue", () => {
  test("removing the photo that is uploading stops its request; the next one starts and Send comes back", async () => {
    const { doc, sheet, uploads, tick } = makeSheet();
    sheet.addImages([photo("a.png"), photo("b.png")]);
    sheet.els.input.value = "words";
    sheet.syncButtons();
    expect(uploads.map((u) => u.file.name)).toEqual(["a.png"]);
    doc.findAll(".compose-sheet-image-remove")[0].click();
    await tick();
    expect(uploads[0].signal?.aborted).toBe(true);
    expect(uploads.map((u) => u.file.name)).toEqual(["a.png", "b.png"]);
    uploads[1].done("/h/b.png");
    await tick();
    expect(sheet.els.send.disabled).toBe(false);
  });

  test("the queue goes on even when a request ignores the stop", async () => {
    const started = [];
    const { doc, sheet, tick } = makeSheet({
      uploadImage: (file) => {
        started.push(file.name);
        return new Promise(() => {});
      },
    });
    sheet.addImages([photo("a.png"), photo("b.png")]);
    doc.findAll(".compose-sheet-image-remove")[0].click();
    await tick();
    expect(started).toEqual(["a.png", "b.png"]);
  });

  test("removing a photo that waits after a busy answer (429) ends the wait; it is not tried again", async () => {
    const calls = [];
    let waited = 0;
    const { doc, sheet, uploads, notices, tick } = makeSheet({
      uploadImage: async (file) => {
        calls.push(file.name);
        if (file.name === "a.png") {
          const error = new Error("Too many concurrent file transfers");
          error.reason = "refused";
          error.status = 429;
          throw error;
        }
        return { path: `/h/${file.name}`, filename: file.name, size: 1 };
      },
    });
    // The 1.5 s wait never ends by itself here.
    sheet.wait = () => {
      waited += 1;
      return new Promise(() => {});
    };
    sheet.addImages([photo("a.png"), photo("b.png")]);
    await tick();
    expect(waited).toBe(1);
    doc.findAll(".compose-sheet-image-remove")[0].click();
    await tick();
    await tick();
    expect(calls).toEqual(["a.png", "b.png"]);
    expect(notices).toEqual([]);
    expect(sheet.images.map((image) => image.path)).toEqual(["/h/b.png"]);
    expect(uploads).toEqual([]);
  });

  test("an upload with no answer for minutes ends with the no-connection notice; the next photo goes on", async () => {
    const { sheet, uploads, notices, urls, tick } = makeSheet();
    const timers = [];
    sheet.setTimer = (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    };
    sheet.clearTimer = (timer) => {
      if (timer) timer.cleared = true;
    };
    sheet.addImages([photo("a.png"), photo("b.png")]);
    await tick();
    // Generous: a 10 MB photo on a slow phone uplink takes minutes.
    expect(COMPOSE_IMAGE_UPLOAD_TIMEOUT_MS).toBeGreaterThanOrEqual(2 * 60 * 1000);
    const live = timers.filter((t) => !t.cleared);
    expect(live.map((t) => t.ms)).toEqual([COMPOSE_IMAGE_UPLOAD_TIMEOUT_MS]);
    live[0].fn();
    await tick();
    expect(uploads[0].signal?.aborted).toBe(true);
    expect(notices.map((n) => n.title)).toEqual(["Photo not uploaded: no connection"]);
    expect(urls.revoked).toEqual(["blob:a.png"]);
    expect(uploads.map((u) => u.file.name)).toEqual(["a.png", "b.png"]);
    uploads[1].done("/h/b.png");
    await tick();
    // An answer in time clears its own limit.
    expect(timers.every((t) => t.cleared || t === live[0])).toBe(true);
    expect(sheet.images.map((image) => image.path)).toEqual(["/h/b.png"]);
  });

  test("a removed photo gets no failed notice and its preview address is freed", async () => {
    const { doc, sheet, uploads, notices, urls, tick } = makeSheet();
    sheet.addImages([photo("a.png")]);
    doc.find(".compose-sheet-image-remove").click();
    await tick();
    // The stand-in rejected (as fetch does when stopped): no notice.
    expect(uploads[0].signal?.aborted).toBe(true);
    expect(notices).toEqual([]);
    expect(urls.revoked).toEqual(["blob:a.png"]);
    expect(sheet.images).toEqual([]);
  });

  test("sending clears the tray and stops nothing that is still needed", async () => {
    const { sheet, uploads, sent, tick } = makeSheet();
    sheet.addImages([photo("a.png")]);
    uploads[0].done("/h/a.png");
    await tick();
    sheet.els.send.click();
    await tick();
    expect(sent.map((plan) => plan.text)).toEqual(["/h/a.png"]);
    expect(sheet.activeUpload).toBeNull();
  });
});
