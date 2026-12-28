import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import {
  detectEditorLanguage,
  isProbablyEditable,
  parseAutosaveMs,
  createAutosaveController,
  editorTitleText,
} from "./file-editor";

test("detectEditorLanguage maps common extensions", () => {
  expect(detectEditorLanguage("/a/app.js")).toBe("javascript");
  expect(detectEditorLanguage("/a/app.mjs")).toBe("javascript");
  expect(detectEditorLanguage("/a/server.ts")).toBe("javascript");
  expect(detectEditorLanguage("/a/comp.tsx")).toBe("javascript");
  expect(detectEditorLanguage("/a/data.json")).toBe("json");
  expect(detectEditorLanguage("/a/README.md")).toBe("markdown");
  expect(detectEditorLanguage("/a/tool.py")).toBe("python");
  expect(detectEditorLanguage("/a/index.html")).toBe("html");
  expect(detectEditorLanguage("/a/styles.css")).toBe("css");
});

test("detectEditorLanguage maps the D5 language additions", () => {
  expect(detectEditorLanguage("/a/config.yaml")).toBe("yaml");
  expect(detectEditorLanguage("/a/config.yml")).toBe("yaml");
  expect(detectEditorLanguage("/a/data.xml")).toBe("xml");
  expect(detectEditorLanguage("/a/icon.svg")).toBe("xml");
  expect(detectEditorLanguage("/a/query.sql")).toBe("sql");
  expect(detectEditorLanguage("/a/main.c")).toBe("cpp");
  expect(detectEditorLanguage("/a/header.h")).toBe("cpp");
  expect(detectEditorLanguage("/a/main.cpp")).toBe("cpp");
  expect(detectEditorLanguage("/a/header.hpp")).toBe("cpp");
  expect(detectEditorLanguage("/a/lib.rs")).toBe("rust");
  expect(detectEditorLanguage("/a/main.go")).toBe("go");
});

test("detectEditorLanguage returns null for unknown/none extensions", () => {
  expect(detectEditorLanguage("/a/Makefile")).toBe(null);
  expect(detectEditorLanguage("/a/script.sh")).toBe(null);
  expect(detectEditorLanguage("")).toBe(null);
});

test("isProbablyEditable rejects obvious binaries by extension", () => {
  expect(isProbablyEditable("notes.txt")).toBe(true);
  expect(isProbablyEditable("app.js")).toBe(true);
  expect(isProbablyEditable("Makefile")).toBe(true);
  expect(isProbablyEditable("photo.png")).toBe(false);
  expect(isProbablyEditable("archive.zip")).toBe(false);
  expect(isProbablyEditable("font.woff2")).toBe(false);
  expect(isProbablyEditable("doc.pdf")).toBe(false);
});

// ── Autosave: parseAutosaveMs ────────────────────────────────────────────

test("parseAutosaveMs turns the schema's select values into a debounce ms", () => {
  expect(parseAutosaveMs("off")).toBe(null);
  expect(parseAutosaveMs("1000")).toBe(1000);
  expect(parseAutosaveMs("5000")).toBe(5000);
});

test("parseAutosaveMs treats anything unrecognized as off", () => {
  expect(parseAutosaveMs(undefined)).toBe(null);
  expect(parseAutosaveMs(null)).toBe(null);
  expect(parseAutosaveMs("")).toBe(null);
  expect(parseAutosaveMs("bogus")).toBe(null);
  expect(parseAutosaveMs("0")).toBe(null);
  expect(parseAutosaveMs("-5")).toBe(null);
});

// ── Autosave: createAutosaveController ───────────────────────────────────
// Injectable scheduler (mirrors settings-store.test.js's fake scheduler) so
// the debounce/failure state machine is deterministically testable without
// real timers.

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
    get pendingCount() {
      return pending.filter((j) => !j.cancelled).length;
    },
  };
}

test("notifyChange is a no-op when autosave is off (intervalMs null)", () => {
  const scheduler = createFakeScheduler();
  let saveCalls = 0;
  const autosave = createAutosaveController({
    save: async () => {
      saveCalls += 1;
      return true;
    },
    intervalMs: null,
    schedule: scheduler.schedule,
    cancel: scheduler.cancel,
  });
  autosave.notifyChange();
  expect(scheduler.pendingCount).toBe(0);
  expect(saveCalls).toBe(0);
});

test("notifyChange schedules a debounced save that fires after the interval", async () => {
  const scheduler = createFakeScheduler();
  let saveCalls = 0;
  const autosave = createAutosaveController({
    save: async () => {
      saveCalls += 1;
      return true;
    },
    intervalMs: 1000,
    schedule: scheduler.schedule,
    cancel: scheduler.cancel,
  });
  autosave.notifyChange();
  expect(scheduler.pendingCount).toBe(1);
  await scheduler.runAll();
  expect(saveCalls).toBe(1);
  expect(autosave.failed).toBe(false);
});

test("repeated notifyChange calls debounce (cancel the previous timer)", async () => {
  const scheduler = createFakeScheduler();
  let saveCalls = 0;
  const autosave = createAutosaveController({
    save: async () => {
      saveCalls += 1;
      return true;
    },
    intervalMs: 1000,
    schedule: scheduler.schedule,
    cancel: scheduler.cancel,
  });
  autosave.notifyChange();
  autosave.notifyChange();
  autosave.notifyChange();
  // Only the LAST scheduled timer should still be live.
  expect(scheduler.pendingCount).toBe(1);
  await scheduler.runAll();
  expect(saveCalls).toBe(1);
});

test("a failed save (409 or otherwise) stops further autosaves until a manual save succeeds", async () => {
  const scheduler = createFakeScheduler();
  let saveCalls = 0;
  const autosave = createAutosaveController({
    save: async () => {
      saveCalls += 1;
      return false; // simulates a 409 / failed save
    },
    intervalMs: 1000,
    schedule: scheduler.schedule,
    cancel: scheduler.cancel,
  });
  autosave.notifyChange();
  await scheduler.runAll();
  expect(saveCalls).toBe(1);
  expect(autosave.failed).toBe(true);

  // Further edits must NOT schedule another autosave while failed.
  autosave.notifyChange();
  expect(scheduler.pendingCount).toBe(0);
  await scheduler.runAll();
  expect(saveCalls).toBe(1);

  // A manual save reported as successful re-arms autosave.
  autosave.notifySaved(true);
  expect(autosave.failed).toBe(false);
  autosave.notifyChange();
  expect(scheduler.pendingCount).toBe(1);
});

test("notifySaved(false) from a manual save also stops autosave", () => {
  const autosave = createAutosaveController({
    save: async () => true,
    intervalMs: 1000,
  });
  autosave.notifySaved(false);
  expect(autosave.failed).toBe(true);
});

test("setIntervalMs(null) turns autosave off and cancels any pending timer", () => {
  const scheduler = createFakeScheduler();
  const autosave = createAutosaveController({
    save: async () => true,
    intervalMs: 1000,
    schedule: scheduler.schedule,
    cancel: scheduler.cancel,
  });
  autosave.notifyChange();
  expect(scheduler.pendingCount).toBe(1);
  autosave.setIntervalMs(null);
  expect(scheduler.pendingCount).toBe(0);
  expect(autosave.enabled).toBe(false);
  autosave.notifyChange();
  expect(scheduler.pendingCount).toBe(0);
});

test("dispose cancels any pending scheduled save", () => {
  const scheduler = createFakeScheduler();
  const autosave = createAutosaveController({
    save: async () => true,
    intervalMs: 1000,
    schedule: scheduler.schedule,
    cancel: scheduler.cancel,
  });
  autosave.notifyChange();
  expect(scheduler.pendingCount).toBe(1);
  autosave.dispose();
  expect(scheduler.pendingCount).toBe(0);
});


// ── Audit item R6: a save onto a file that changed on disk ──────────────────

const {
  saveConflictChoices,
  saveConflictRequest,
  suggestedCopyName,
  FileEditor,
  hasUnsavedEditorText,
} = require("./file-editor");

test("the conflict offers keep mine, use the disk version and save as a new file; without a disk version, no 'use disk'", () => {
  expect(saveConflictChoices({ exists: true }).map((c) => c.id)).toEqual([
    "save_as",
    "take_disk",
    "keep_mine",
  ]);
  expect(saveConflictChoices({ exists: true }).find((c) => c.id === "keep_mine").label).toBe(
    "Keep mine, disk version to Trash",
  );
  expect(saveConflictChoices({ exists: false }).map((c) => c.id)).toEqual(["save_as", "keep_mine"]);
});

test("each choice sends what keeps both contents safe", () => {
  const disk = { exists: true, content: "theirs", mtimeMs: 222 };
  expect(saveConflictRequest("keep_mine", { path: "/w/a.md", mine: "mine", disk })).toEqual({
    path: "/w/a.md",
    content: "mine",
    expectedMtimeMs: 222,
    diskVersionToTrash: true,
  });
  expect(
    saveConflictRequest("keep_mine", { path: "/w/a.md", mine: "mine", disk: { exists: false } }),
  ).toEqual({ path: "/w/a.md", content: "mine", createOnly: true });
  // With the size the disk version had, the server checks it too.
  expect(
    saveConflictRequest("keep_mine", {
      path: "/w/a.md",
      mine: "mine",
      disk: { exists: true, content: "theirs", mtimeMs: 222, size: 6 },
    }),
  ).toEqual({
    path: "/w/a.md",
    content: "mine",
    expectedMtimeMs: 222,
    expectedSize: 6,
    diskVersionToTrash: true,
  });
  expect(
    saveConflictRequest("save_as", { path: "/w/a.md", mine: "mine", disk, newPath: "/w/b.md" }),
  ).toEqual({ path: "/w/b.md", content: "mine", createOnly: true });
  expect(saveConflictRequest("take_disk", { path: "/w/a.md", mine: "mine", disk })).toBeNull();
  expect(suggestedCopyName("/w/story.md")).toBe("story (mine).md");
  expect(suggestedCopyName("/w/Makefile")).toBe("Makefile (mine)");
});

function conflictServer({ putAnswers = [] } = {}) {
  const puts = [];
  let disk = { content: "theirs", mtimeMs: 222 };
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === "PUT") {
      const body = JSON.parse(opts.body);
      puts.push(body);
      const answer = putAnswers.shift() || { status: 200, body: { ok: true, path: body.path, mtimeMs: 333 } };
      return { ok: answer.status === 200, status: answer.status, json: async () => answer.body };
    }
    return { ok: true, status: 200, json: async () => ({ ...disk }) };
  };
  return { puts, fetchImpl, setDisk: (d) => (disk = d) };
}

function editorWith(fetchImpl, answers) {
  const questions = [];
  const editor = new FileEditor({
    fetchImpl,
    alertImpl: (m) => {
      throw new Error(`unexpected alert: ${m}`);
    },
    confirmImpl: () => true,
    choiceImpl: async (q) => {
      questions.push(q);
      return answers.shift() || { choice: null, checked: false, value: "" };
    },
    notifyImpl: () => {},
  });
  editor.ensureModule = async () => null;
  return { editor, questions };
}

test("keep mine sends the disk version's time and asks the server to move it to the Trash first", async () => {
  const server = conflictServer({
    putAnswers: [{ status: 200, body: { ok: true, mtimeMs: 333, trashItemId: "trash_x" } }],
  });
  const { editor, questions } = editorWith(server.fetchImpl, [{ choice: "keep_mine" }]);
  const result = await editor.resolveSaveConflict("/w/a.md", "mine");
  expect(result).toEqual({ outcome: "saved", mtimeMs: 333, trashed: true });
  // Round 2: the page also sends the SHA-256 of the exact bytes it showed (here
  // computed in the page, because this fake server's read answer has none).
  expect(server.puts).toEqual([
    {
      path: "/w/a.md",
      content: "mine",
      expectedMtimeMs: 222,
      expectedSha256: new Bun.CryptoHasher("sha256").update("theirs").digest("hex"),
      diskVersionToTrash: true,
    },
  ]);
  expect(questions[0].title).toBe("The file changed on disk");
  expect(questions[0].testId).toBe("save-conflict-dialog");
});

test("if the disk changed again, the question comes back with the new disk version", async () => {
  const server = conflictServer({
    putAnswers: [
      { status: 409, body: { reason: "mtime_conflict", error: "changed" } },
      { status: 200, body: { ok: true, mtimeMs: 444, trashItemId: "trash_y" } },
    ],
  });
  const { editor, questions } = editorWith(server.fetchImpl, [{ choice: "keep_mine" }, { choice: "keep_mine" }]);
  const result = await editor.resolveSaveConflict("/w/a.md", "mine");
  expect(result.outcome).toBe("saved");
  expect(questions.map((q) => q.title)).toEqual([
    "The file changed on disk",
    "The file changed on disk again",
  ]);
});

test("use the disk version sends nothing; Cancel sends nothing and keeps mine unsaved", async () => {
  const server = conflictServer();
  const take = editorWith(server.fetchImpl, [{ choice: "take_disk" }]);
  expect(await take.editor.resolveSaveConflict("/w/a.md", "mine")).toEqual({
    outcome: "took_disk",
    content: "theirs",
    mtimeMs: 222,
  });
  const cancel = editorWith(server.fetchImpl, [{ choice: null }]);
  expect(await cancel.editor.resolveSaveConflict("/w/a.md", "mine")).toEqual({ outcome: "cancelled" });
  expect(server.puts).toEqual([]);
});

test("save mine as a new file never overwrites: a taken name is asked again", async () => {
  const server = conflictServer({
    putAnswers: [
      { status: 409, body: { error: "File already exists" } },
      { status: 200, body: { ok: true, path: "/w/b.md", mtimeMs: 555 } },
    ],
  });
  const { editor, questions } = editorWith(server.fetchImpl, [
    { choice: "save_as" },
    { choice: "save", value: "taken.md" },
    { choice: "save", value: "b.md" },
  ]);
  const result = await editor.resolveSaveConflict("/w/a.md", "mine");
  expect(result).toEqual({ outcome: "saved_as", newPath: "/w/b.md", content: "theirs", mtimeMs: 222 });
  expect(server.puts).toEqual([
    { path: "/w/taken.md", content: "mine", createOnly: true },
    { path: "/w/b.md", content: "mine", createOnly: true },
  ]);
  expect(questions[1].input.value).toBe("a (mine).md");
  expect(questions[2].message).toBe('"taken.md" already exists in this folder. Choose another name.');
});

test("a save question says that the file is gone only when the server says that it is not there", async () => {
  const { forbiddenRootDetail } = require("../backend/forbidden-root.ts");
  const refused = {
    error: "Forbidden path",
    reason: "no_matching_root",
    ...forbiddenRootDetail({ path: "/w/a.md", subject: "path", mayBeMissing: true }),
  };
  const ask = async (status, body) => {
    const alerts = [];
    const { editor, questions } = editorWith(async () => ({ ok: false, status, json: async () => body }), []);
    editor.alertImpl = (text) => alerts.push(text);
    expect(await editor.resolveSaveConflict("/w/a.md", "mine")).toEqual({ outcome: "cancelled" });
    return { alerts, asked: questions.map((q) => q.message) };
  };
  const gone = { alerts: [], asked: ['"a.md" was removed from disk after you opened it. Your version is still here.'] };
  expect(await ask(404, { error: "Cannot read file", reason: "not_found" })).toEqual(gone);
  expect(await ask(403, { ...refused, missing: true })).toEqual(gone);
  // A refusal is told as every other one, and nothing is asked.
  const stays = "Your version stays in the editor, unsaved.";
  expect(await ask(403, refused)).toEqual({ alerts: [`${refused.message} ${stays}`], asked: [] });
  expect(await ask(403, { ...refused, missing: "yes" })).toEqual({ alerts: [`${refused.message} ${stays}`], asked: [] });
  const off = await ask(403, { error: "DeckTerm account disabled", reason: "user_disabled" });
  expect(off).toEqual({ alerts: [expect.stringContaining("turned off")], asked: [] });
  expect(await ask(500, {})).toEqual({
    alerts: [`The version on disk could not be read. ${stays}`],
    asked: [],
  });
});

test("an outcome is applied to the open editor; Cancel leaves it unsaved", () => {
  const editor = new FileEditor({ fetchImpl: async () => ({}), alertImpl: () => {}, confirmImpl: () => true });
  let doc = "mine";
  const view = {
    state: { doc: { get length() { return doc.length; }, toString: () => doc } },
    dispatch: ({ changes }) => {
      doc = changes.insert;
    },
  };
  const current = { path: "/w/a.md", mtimeMs: 1 };
  const seen = { dirty: null, status: "" };
  const hooks = {
    view,
    current,
    setDirty: (d) => (seen.dirty = d),
    setStatus: (t) => (seen.status = t),
  };
  expect(editor.applyConflictResult({ outcome: "took_disk", content: "theirs", mtimeMs: 9 }, hooks)).toBe(true);
  expect([doc, current.mtimeMs, seen.dirty]).toEqual(["theirs", 9, false]);
  expect(editor.applyConflictResult({ outcome: "saved", mtimeMs: 10, trashed: true }, hooks)).toBe(true);
  expect(seen.status).toBe("Saved. The version from disk is in the Trash.");
  expect(editor.applyConflictResult({ outcome: "cancelled" }, hooks)).toBe(false);
  expect(seen.dirty).toBe(true);
});


test("keep mine sends the SHA-256 the server's read answer carries", async () => {
  const sha = "a".repeat(64);
  const puts = [];
  const editor = new FileEditor({
    fetchImpl: async (url, opts = {}) => {
      if (opts.method === "PUT") {
        puts.push(JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => ({ ok: true, mtimeMs: 3 }) };
      }
      return { ok: true, status: 200, json: async () => ({ content: "theirs", mtimeMs: 2, size: 6, sha256: sha }) };
    },
    alertImpl: () => {},
    confirmImpl: () => true,
    choiceImpl: async () => ({ choice: "keep_mine" }),
    notifyImpl: () => {},
  });
  editor.ensureModule = async () => null;
  await editor.resolveSaveConflict("/w/a.md", "mine");
  expect(puts).toEqual([
    {
      path: "/w/a.md",
      content: "mine",
      expectedMtimeMs: 2,
      expectedSize: 6,
      expectedSha256: sha,
      diskVersionToTrash: true,
    },
  ]);
});


// M8: the editor's refusals are plain sentences, also when the module runs
// on its own (no browser window).
test("opening a file the server refuses shows the refusal in plain words", async () => {
  const { FileEditor } = require("./file-editor");
  const alerts = [];
  const editor = new FileEditor({
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      json: async () => ({ error: "OS isolation denied", reason: "os_mapping_suspended", surface: "files" }),
    }),
    alertImpl: (text) => alerts.push(text),
  });
  expect(await editor.loadFile("/w/notes.txt")).toBe(null);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain("is suspended");
  expect(alerts[0]).toContain("Settings, Users");
  expect(alerts[0]).not.toContain("OS isolation denied");
});

test("editorFailureText: the refusal, then the server's words, then the fallback, never a code", () => {
  const { editorFailureText } = require("./file-editor");
  expect(editorFailureText({ error: "Cannot write file", reason: "permission" }, 403, "Save failed")).toContain(
    "not allowed",
  );
  expect(editorFailureText({ error: "Cannot read file", reason: "broker_unavailable" }, 503, "x")).toContain(
    "root helper",
  );
  expect(editorFailureText({}, 500, "Save failed")).toBe("Save failed");
  expect(editorFailureText({ error: "Too many concurrent file transfers" }, 429, "Save failed")).toContain(
    "Wait a moment",
  );
});

// Phone walk finding 17: the title is cut on the left with direction: rtl,
// which moved the path's leading "/" to the end. The path goes in as one
// left-to-right isolate, so it reads as it is.
test("editorTitleText keeps the path left-to-right inside the right-to-left title", () => {
  expect(editorTitleText("/r/demo/README.md")).toBe("\u2066/r/demo/README.md\u2069");
  expect(editorTitleText("")).toBe("\u2066\u2069");
  expect(editorTitleText(null)).toBe("\u2066\u2069");
});

test("the editor modal sets its title through editorTitleText", () => {
  const src = readFileSync(new URL("./file-editor.js", import.meta.url), "utf8");
  expect(
    src.includes(
      'modal.querySelector(".file-editor-title").textContent = editorTitleText(',
    ),
  ).toBe(true);
});


// ── Saving while the person keeps typing, and opening another file ──────────

// The parts of CodeMirror the editor builds its view from. A view keeps its
// text in a string; type() replaces it and tells the update listeners, as an
// edit by the person does.
function fakeCodeMirror() {
  const ext = () => ({});
  class EditorView {
    static updateListener = { of: (listener) => ({ listener }) };
    constructor({ state }) {
      this.text = state.doc;
      this.listeners = state.extensions.flat().filter((e) => e?.listener).map((e) => e.listener);
      this.destroyed = false;
      const view = this;
      this.state = {
        doc: {
          get length() {
            return view.text.length;
          },
          toString: () => view.text,
        },
      };
    }
    type(text) {
      this.text = text;
      for (const listener of this.listeners) listener({ docChanged: true });
    }
    dispatch({ changes }) {
      this.type(changes.insert);
    }
    focus() {}
    requestMeasure() {}
    destroy() {
      this.destroyed = true;
    }
  }
  return {
    EditorView,
    EditorState: { create: (config) => config },
    keymap: { of: ext },
    highlightSelectionMatches: ext,
    markdown: ext,
    unifiedMergeView: ext,
  };
}

// An editor on a server whose save answers the test gives by hand: each entry
// of `puts` holds the request's body, answer(status, body), answerUnreadable()
// (a 200 whose body cannot be read) and fail(). `gate.slow` holds back the
// reading of single paths.
function handAnsweredEditor({ confirms = [], choices = [] } = {}) {
  const puts = [];
  const reads = [];
  const alerts = [];
  const questions = [];
  const conflictQuestions = [];
  const statuses = [];
  const notices = [];
  const gate = { read: null, readStatus: 200, slow: {} };
  const editor = new FileEditor({
    fetchImpl: async (url, opts = {}) => {
      if (opts.method === "PUT") {
        return new Promise((resolve, reject) => {
          puts.push({
            body: JSON.parse(opts.body),
            answer: (status, body) => resolve({ ok: status === 200, status, json: async () => body }),
            answerUnreadable: () =>
              resolve({
                ok: true,
                status: 200,
                json: async () => {
                  throw new SyntaxError("no JSON");
                },
              }),
            fail: () => reject(new Error("no connection")),
          });
        });
      }
      reads.push(url);
      if (!url.startsWith("/api/files/content")) return { ok: false, status: 404, json: async () => ({}) };
      if (gate.read) await gate.read;
      const path = new URL(url, "http://x").searchParams.get("path");
      if (gate.slow[path]) await gate.slow[path];
      const ok = gate.readStatus === 200;
      return {
        ok,
        status: gate.readStatus,
        json: async () => (ok ? { path, content: `text of ${path}`, mtimeMs: 100 } : { error: "Not found" }),
      };
    },
    alertImpl: (text) => alerts.push(text),
    confirmImpl: (text) => {
      questions.push({ text, viewDestroyed: editor.view?.destroyed });
      return confirms.shift() ?? true;
    },
    choiceImpl: async (q) => {
      conflictQuestions.push(q);
      const choice = choices.shift() || { choice: null };
      return typeof choice === "function" ? choice() : choice;
    },
    notifyImpl: (text) => notices.push(text),
  });
  const cm = fakeCodeMirror();
  editor.ensureModule = async () => cm;
  const parts = {};
  editor.modal = {
    classList: {
      add: (name) => name === "hidden" && (parts.hidden = true),
      remove: (name) => name === "hidden" && (parts.hidden = false),
      toggle() {},
    },
    querySelector: (selector) =>
      (parts[selector] ||= { textContent: "", replaceChildren() {}, classList: { toggle() {} } }),
  };
  editor.setStatus = (text) => statuses.push(text);
  return { editor, puts, reads, alerts, questions, conflictQuestions, statuses, notices, gate, parts };
}

const tabHost = () => ({ replaceChildren() {} });
const settle = () => new Promise((resolve) => setImmediate(resolve));

// The autosave timer of a mounted tab runs on the global timers.
async function withFakeTimers(run) {
  const scheduler = createFakeScheduler();
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.setTimeout = scheduler.schedule;
  globalThis.clearTimeout = scheduler.cancel;
  try {
    await run(scheduler);
  } finally {
    Object.assign(globalThis, real);
  }
}

test("tab: text typed while a save runs stays unsaved and autosave is armed again for it", async () => {
  await withFakeTimers(async (scheduler) => {
    const { editor, puts } = handAnsweredEditor();
    const handle = await editor.mountInto(tabHost(), "/w/a.md", { autosaveMs: 1000 });
    handle.view.type("one");
    const saving = handle.save();
    expect(puts[0].body).toEqual({ path: "/w/a.md", content: "one", expectedMtimeMs: 100 });
    handle.view.type("one two");
    puts[0].answer(200, { mtimeMs: 200 });
    expect(await saving).toBe(true);
    expect(handle.isDirty()).toBe(true);
    expect(scheduler.pendingCount).toBe(1);

    // The armed timer saves the newer text against the version just written.
    await scheduler.runAll();
    expect(puts.length).toBe(2);
    expect(puts[1].body).toEqual({ path: "/w/a.md", content: "one two", expectedMtimeMs: 200 });
    puts[1].answer(200, { mtimeMs: 300 });
    await settle();
    expect(handle.isDirty()).toBe(false);
    expect(scheduler.pendingCount).toBe(0);
  });
});

test("tab: a save of text that did not change clears the unsaved flag and stops autosave's timer", async () => {
  await withFakeTimers(async (scheduler) => {
    const { editor, puts } = handAnsweredEditor();
    const handle = await editor.mountInto(tabHost(), "/w/a.md", { autosaveMs: 1000 });
    handle.view.type("one");
    const saving = handle.save();
    puts[0].answer(200, { mtimeMs: 200 });
    expect(await saving).toBe(true);
    expect(handle.isDirty()).toBe(false);
    expect(scheduler.pendingCount).toBe(0);
  });
});

test("tab: text discarded by closing the tab during a save is not sent afterwards", async () => {
  await withFakeTimers(async (scheduler) => {
    const { editor, puts } = handAnsweredEditor();
    const handle = await editor.mountInto(tabHost(), "/w/a.md", { autosaveMs: 1000 });
    handle.view.type("one");
    const saving = handle.save();
    handle.view.type("one two");
    handle.save();
    const sentBeforeClose = puts.length;
    handle.destroy();
    for (const put of puts) put.answer(200, { mtimeMs: 200 });
    await saving;
    await settle();
    expect(scheduler.pendingCount).toBe(0);
    expect(puts.length).toBe(sentBeforeClose);
  });
});

test("modal: text typed while a save runs stays unsaved and the status says so", async () => {
  const { editor, puts, statuses } = handAnsweredEditor();
  await editor.open("/w/a.md");
  editor.view.type("one");
  const saving = editor.save();
  editor.view.type("one two");
  puts[0].answer(200, { mtimeMs: 200 });
  const ok = await saving;
  expect(editor.dirty).toBe(true);
  expect(statuses.at(-1)).toBe("Saved. Newer text is not saved yet.");
  expect(ok).toBe(true);

  editor.save();
  expect(puts[1].body).toEqual({ path: "/w/a.md", content: "one two", expectedMtimeMs: 200 });
});

test("modal: a save of text that did not change clears the unsaved flag and says Saved", async () => {
  const { editor, puts, statuses } = handAnsweredEditor();
  await editor.open("/w/a.md");
  editor.view.type("one");
  const saving = editor.save();
  puts[0].answer(200, { mtimeMs: 200 });
  await saving;
  expect(editor.dirty).toBe(false);
  expect(statuses.at(-1)).toBe("Saved ✓");
});

// Leaving the page: the browser asks only while an editor holds unsaved text.
test("hasUnsavedEditorText is false when nothing is unsaved", () => {
  const clean = { isDirty: () => false };
  expect(hasUnsavedEditorText(false, [])).toBe(false);
  expect(hasUnsavedEditorText(false, new Map([["a", clean]]).values())).toBe(false);
  // Before the first editor or tab exists there is nothing to ask.
  expect(hasUnsavedEditorText(undefined, undefined)).toBe(false);
});

test("hasUnsavedEditorText is true for unsaved text in the modal or in one tab among saved ones", () => {
  const clean = { isDirty: () => false };
  expect(hasUnsavedEditorText(true, [clean])).toBe(true);
  expect(hasUnsavedEditorText(false, [clean, { isDirty: () => true }, clean])).toBe(true);
});

test("hasUnsavedEditorText ignores tabs that cannot hold unsaved text", () => {
  expect(hasUnsavedEditorText(false, [{ refresh() {} }, null])).toBe(false);
  expect(hasUnsavedEditorText(false, [{ refresh() {} }, { isDirty: () => true }])).toBe(true);
});

// The same rules hold for both editors: a save function, the view and the flag.
const savingEditors = {
  tab: async (fake) => {
    const handle = await fake.editor.mountInto(tabHost(), "/w/a.md");
    return { view: handle.view, save: () => handle.save(), dirty: () => handle.isDirty() };
  },
  modal: async (fake) => {
    await fake.editor.open("/w/a.md");
    return { view: fake.editor.view, save: () => fake.editor.save(), dirty: () => fake.editor.dirty };
  },
};

for (const [name, openEditor] of Object.entries(savingEditors)) {
  test(`${name}: a second save during a save sends nothing when the text is the same`, async () => {
    const fake = handAnsweredEditor();
    const { view, save, dirty } = await openEditor(fake);
    view.type("one");
    const both = [save(), save()];
    await settle();
    expect(fake.puts.length).toBe(1);
    fake.puts[0].answer(200, { mtimeMs: 200 });
    expect(await Promise.all(both)).toEqual([true, true]);
    expect(fake.puts.length).toBe(1);
    expect(dirty()).toBe(false);
  });

  test(`${name}: a second save during a save sends the newer text once, with the new time`, async () => {
    const fake = handAnsweredEditor();
    const { view, save, dirty } = await openEditor(fake);
    view.type("one");
    const all = [save()];
    view.type("one two");
    all.push(save(), save());
    await settle();
    expect(fake.puts.length).toBe(1);
    fake.puts[0].answer(200, { mtimeMs: 200 });
    await settle();
    expect(fake.puts.length).toBe(2);
    expect(fake.puts[1].body).toEqual({ path: "/w/a.md", content: "one two", expectedMtimeMs: 200 });
    fake.puts[1].answer(200, { mtimeMs: 300 });
    expect(await Promise.all(all)).toEqual([true, true, true]);
    expect(fake.puts.length).toBe(2);
    expect(dirty()).toBe(false);
  });

  test(`${name}: every caller gets the outcome of the last request`, async () => {
    const fake = handAnsweredEditor();
    const { view, save, dirty } = await openEditor(fake);
    view.type("one");
    const both = [save()];
    view.type("one two");
    both.push(save());
    await settle();
    expect(fake.puts.length).toBe(1);
    fake.puts[0].answer(200, { mtimeMs: 200 });
    await settle();
    fake.puts[1].answer(500, { error: "Disk full" });
    expect(await Promise.all(both)).toEqual([false, false]);
    expect(dirty()).toBe(true);
  });

  for (const how of ["refused", "lost"]) {
    test(`${name}: after a ${how} save nothing is sent by itself, and a later save sends again`, async () => {
      const fake = handAnsweredEditor();
      const { view, save, dirty } = await openEditor(fake);
      view.type("one");
      const both = [save()];
      view.type("one two");
      both.push(save());
      await settle();
      expect(fake.puts.length).toBe(1);
      if (how === "refused") fake.puts[0].answer(500, { error: "Disk full" });
      else fake.puts[0].fail();
      expect(await Promise.all(both)).toEqual([false, false]);
      expect(fake.alerts.length).toBe(1);
      expect(fake.puts.length).toBe(1);
      expect(dirty()).toBe(true);

      const later = save();
      expect(fake.puts.length).toBe(2);
      expect(fake.puts[1].body).toEqual({ path: "/w/a.md", content: "one two", expectedMtimeMs: 100 });
      fake.puts[1].answer(200, { mtimeMs: 200 });
      expect(await later).toBe(true);
      expect(dirty()).toBe(false);
    });
  }

  test(`${name}: a save asked for during the changed-on-disk question does not ask it twice`, async () => {
    const fake = handAnsweredEditor({ choices: [{ choice: null }] });
    const { view, save, dirty } = await openEditor(fake);
    view.type("one");
    const both = [save(), save()];
    await settle();
    expect(fake.puts.length).toBe(1);
    fake.puts[0].answer(409, { reason: "mtime_conflict" });
    expect(await Promise.all(both)).toEqual([false, false]);
    expect(fake.conflictQuestions.length).toBe(1);
    expect(fake.puts.length).toBe(1);
    expect(dirty()).toBe(true);
  });

  test(`${name}: newer text saved during the changed-on-disk question goes out after "keep mine"`, async () => {
    let editor;
    let second;
    const fake = handAnsweredEditor({
      choices: [
        () => {
          editor.view.type("one two");
          second = editor.save();
          return { choice: "keep_mine" };
        },
      ],
    });
    editor = await openEditor(fake);
    editor.view.type("one");
    const first = editor.save();
    fake.puts[0].answer(409, { reason: "mtime_conflict" });
    while (fake.puts.length < 2) await settle();
    expect(fake.puts[1].body).toMatchObject({ content: "one", diskVersionToTrash: true });
    fake.puts[1].answer(200, { mtimeMs: 200 });
    await settle();
    expect(fake.puts[2].body).toEqual({ path: "/w/a.md", content: "one two", expectedMtimeMs: 200 });
    fake.puts[2].answer(500, { error: "Disk full" });
    expect(await Promise.all([first, second])).toEqual([false, false]);
    expect(editor.dirty()).toBe(true);
  });

  // A save of "one" that is refused; "one two" is typed while the version on
  // disk is being read, so before the question is shown.
  const refusedSaveThenTyping = async (fake) => {
    const { view, save, dirty } = await openEditor(fake);
    view.type("one");
    const saving = save();
    let release;
    fake.gate.read = new Promise((resolve) => (release = resolve));
    fake.puts[0].answer(409, { reason: "mtime_conflict" });
    await settle();
    expect(fake.conflictQuestions.length).toBe(0);
    view.type("one two");
    release();
    while (fake.puts.length < 2) await settle();
    return { view, saving, dirty };
  };

  test(`${name}: "keep mine" writes text typed just before the changed-on-disk question`, async () => {
    const fake = handAnsweredEditor({ choices: [{ choice: "keep_mine" }] });
    const { saving, dirty } = await refusedSaveThenTyping(fake);
    expect(fake.puts[1].body).toMatchObject({ content: "one two", diskVersionToTrash: true });
    fake.puts[1].answer(200, { mtimeMs: 200 });
    expect(await saving).toBe(true);
    expect(dirty()).toBe(false);
  });

  test(`${name}: "save as a new file" writes text typed just before the changed-on-disk question`, async () => {
    const fake = handAnsweredEditor({
      choices: [{ choice: "save_as" }, { choice: "save", value: "b.md" }],
    });
    const { view, saving, dirty } = await refusedSaveThenTyping(fake);
    expect(fake.puts[1].body).toEqual({ path: "/w/b.md", content: "one two", createOnly: true });
    fake.puts[1].answer(200, { path: "/w/b.md", mtimeMs: 200 });
    expect(await saving).toBe(true);
    expect(view.text).toBe("text of /w/a.md");
    expect(dirty()).toBe(false);
  });

  test(`${name}: when the question comes back, it works on the text the editor holds then`, async () => {
    const fake = handAnsweredEditor({ choices: [{ choice: "keep_mine" }, { choice: "keep_mine" }] });
    const { view, saving, dirty } = await refusedSaveThenTyping(fake);
    view.type("one two three");
    fake.puts[1].answer(409, { reason: "mtime_conflict" });
    while (fake.puts.length < 3) await settle();
    expect(fake.puts[2].body.content).toBe("one two three");
    fake.puts[2].answer(200, { mtimeMs: 200 });
    expect(await saving).toBe(true);
    expect(dirty()).toBe(false);
  });
}

// "Save mine as a new file" while the person types on: the request for the new
// file is answered by hand. The file itself is still on disk, or was removed.
for (const [name, openEditor] of Object.entries(savingEditors)) {
  for (const removed of [false, true]) {
    const where = removed ? "removed from disk" : "still on disk";
    const saveAsNewFile = async () => {
      const fake = handAnsweredEditor({
        choices: [{ choice: "save_as" }, { choice: "save", value: "b.md" }],
      });
      const { view, save, dirty } = await openEditor(fake);
      if (removed) fake.gate.readStatus = 404;
      view.type("one");
      const saving = save();
      fake.puts[0].answer(409, { reason: "mtime_conflict" });
      while (fake.puts.length < 2) await settle();
      expect(fake.puts[1].body).toEqual({ path: "/w/b.md", content: "one", createOnly: true });
      const answer = () => {
        fake.puts[1].answer(200, { path: "/w/b.md", mtimeMs: 200 });
        return saving;
      };
      const said = () => (name === "tab" ? fake.notices : fake.statuses).at(-1);
      return { fake, view, save, dirty, answer, said };
    };

    test(`${name}: text typed while "save as a new file" runs stays in the editor, unsaved (file ${where})`, async () => {
      const { fake, view, save, dirty, answer, said } = await saveAsNewFile();
      view.type("one two");
      expect(await answer()).toBe(false);
      expect(view.text).toBe("one two");
      expect(dirty()).toBe(true);
      expect(said()).toBe(
        'Your version was saved as "b.md" without the newest text, which is still in this editor, unsaved.',
      );
      // The next save is checked against the version opened first, so the
      // server refuses it and the question comes back.
      save();
      expect(fake.puts[2].body).toEqual({ path: "/w/a.md", content: "one two", expectedMtimeMs: 100 });
    });

    test(`${name}: "save as a new file" with no newer text leaves nothing unsaved (file ${where})`, async () => {
      const { view, dirty, answer, said } = await saveAsNewFile();
      expect(await answer()).toBe(true);
      expect(view.text).toBe(removed ? "one" : "text of /w/a.md");
      expect(dirty()).toBe(false);
      expect(said()).toBe(
        removed
          ? 'Your version was saved as "b.md".'
          : 'Your version was saved as "b.md". This editor now shows the file from disk.',
      );
    });
  }
}

test("tab: autosave stays stopped after \"save as a new file\" left newer text in the editor", async () => {
  await withFakeTimers(async (scheduler) => {
    const { editor, puts } = handAnsweredEditor({
      choices: [{ choice: "save_as" }, { choice: "save", value: "b.md" }],
    });
    const handle = await editor.mountInto(tabHost(), "/w/a.md", { autosaveMs: 1000 });
    handle.view.type("one");
    const saving = handle.save();
    puts[0].answer(409, { reason: "mtime_conflict" });
    while (puts.length < 2) await settle();
    handle.view.type("one two");
    puts[1].answer(200, { path: "/w/b.md", mtimeMs: 200 });
    await saving;
    handle.view.type("one two three");
    await scheduler.runAll();
    expect(puts.length).toBe(2);
    expect(handle.isDirty()).toBe(true);
  });
});

// A save of "one" is refused, the question is shown, the text changes, and only
// then "keep mine" is picked: "one" is written, "one two" is newer.
async function keepMineWithNewerText(fake, { view, save }) {
  view.type("one");
  const saving = save();
  fake.puts[0].answer(409, { reason: "mtime_conflict" });
  while (!fake.conflictQuestions.length) await settle();
  view.type("one two");
  fake.pick({ choice: "keep_mine" });
  while (fake.puts.length < 2) await settle();
  expect(fake.puts[1].body.content).toBe("one");
  fake.puts[1].answer(200, { mtimeMs: 200, trashItemId: "trash_x" });
  expect(await saving).toBe(true);
}

function editorWithHeldQuestion() {
  let pick;
  const held = new Promise((resolve) => (pick = resolve));
  return Object.assign(handAnsweredEditor({ choices: [() => held] }), { pick });
}

test("tab: text newer than what \"keep mine\" wrote stays unsaved and autosave is armed for it", async () => {
  await withFakeTimers(async (scheduler) => {
    const fake = editorWithHeldQuestion();
    const handle = await fake.editor.mountInto(tabHost(), "/w/a.md", { autosaveMs: 1000 });
    await keepMineWithNewerText(fake, handle);
    expect(handle.isDirty()).toBe(true);
    expect(scheduler.pendingCount).toBe(1);
    await scheduler.runAll();
    expect(fake.puts[2].body).toEqual({ path: "/w/a.md", content: "one two", expectedMtimeMs: 200 });
    fake.puts[2].answer(200, { mtimeMs: 300 });
    await settle();
    expect(handle.isDirty()).toBe(false);
    expect(fake.puts.length).toBe(3);
  });
});

test("modal: text newer than what \"keep mine\" wrote stays unsaved and the status says so", async () => {
  const fake = editorWithHeldQuestion();
  await fake.editor.open("/w/a.md");
  await keepMineWithNewerText(fake, { view: fake.editor.view, save: () => fake.editor.save() });
  expect(fake.editor.dirty).toBe(true);
  expect(fake.statuses.at(-1)).toBe("Saved. Newer text is not saved yet.");
  fake.editor.save();
  expect(fake.puts[2].body).toEqual({ path: "/w/a.md", content: "one two", expectedMtimeMs: 200 });
});

test("tab: autosave's timer firing during a manual save waits for it", async () => {
  await withFakeTimers(async (scheduler) => {
    const { editor, puts, conflictQuestions } = handAnsweredEditor();
    const handle = await editor.mountInto(tabHost(), "/w/a.md", { autosaveMs: 1000 });
    handle.view.type("one");
    handle.save();
    handle.view.type("one two");
    await scheduler.runAll();
    expect(puts.length).toBe(1);
    puts[0].answer(200, { mtimeMs: 200 });
    await settle();
    expect(puts.length).toBe(2);
    expect(puts[1].body.expectedMtimeMs).toBe(200);
    puts[1].answer(200, { mtimeMs: 300 });
    await settle();
    expect(conflictQuestions).toEqual([]);
    expect(handle.isDirty()).toBe(false);
    expect(scheduler.pendingCount).toBe(0);
  });
});

test("modal: a save answered after another file was opened leaves that file's state alone", async () => {
  const { editor, puts, alerts } = handAnsweredEditor({ confirms: [true] });
  await editor.open("/w/a.md");
  editor.view.type("one");
  const first = editor.save();
  await editor.open("/w/b.md");
  editor.view.type("text for b");
  const second = editor.save();
  await settle();
  expect(puts.length).toBe(1);
  puts[0].answer(200, { mtimeMs: 200 });
  await settle();
  expect(editor.current).toEqual({ path: "/w/b.md", mtimeMs: 100 });
  expect(editor.dirty).toBe(true);
  // The save asked for the new file goes out once the old one is answered.
  expect(puts[1].body).toEqual({ path: "/w/b.md", content: "text for b", expectedMtimeMs: 100 });
  puts[1].answer(200, { mtimeMs: 300 });
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(editor.dirty).toBe(false);
  expect(alerts).toEqual([]);
});

test("opening another file over unsaved text asks first; No changes nothing", async () => {
  const { editor, questions, reads, parts } = handAnsweredEditor({ confirms: [false] });
  await editor.open("/w/a.md");
  editor.view.type("mine");
  const view = editor.view;
  const readsBefore = reads.length;
  expect(await editor.open("/w/b.md")).toBe(false);
  expect(questions.map((q) => q.text)).toEqual(["Discard unsaved changes?"]);
  expect(reads.length).toBe(readsBefore);
  expect(editor.view).toBe(view);
  expect(view.destroyed).toBe(false);
  expect(view.text).toBe("mine");
  expect(editor.dirty).toBe(true);
  expect(editor.current.path).toBe("/w/a.md");
  expect(parts[".file-editor-title"].textContent).toBe(editorTitleText("/w/a.md"));
});

test("opening another file over unsaved text asks once; Yes shows the new file", async () => {
  const { editor, questions } = handAnsweredEditor({ confirms: [true] });
  await editor.open("/w/a.md");
  editor.view.type("mine");
  const old = editor.view;
  expect(await editor.open("/w/b.md")).toBe(true);
  expect(questions.length).toBe(1);
  expect(old.destroyed).toBe(true);
  expect(editor.view.text).toBe("text of /w/b.md");
  expect(editor.current.path).toBe("/w/b.md");
  expect(editor.dirty).toBe(false);
});

test("opening a file with nothing unsaved asks nothing; a file that does not load is reported as not shown", async () => {
  const { editor, questions, gate, alerts } = handAnsweredEditor();
  expect(await editor.open("/w/a.md")).toBe(true);
  expect(await editor.open("/w/b.md")).toBe(true);
  gate.readStatus = 404;
  expect(await editor.open("/w/c.md")).toBe(false);
  expect(alerts.length).toBe(1);
  expect(editor.current.path).toBe("/w/b.md");
  expect(questions).toEqual([]);
});

test("text typed while the other file loads is asked about before the old view goes", async () => {
  for (const yes of [false, true]) {
    const { editor, questions, gate } = handAnsweredEditor({ confirms: [yes] });
    await editor.open("/w/a.md");
    const old = editor.view;
    let release;
    gate.read = new Promise((resolve) => (release = resolve));
    const opening = editor.open("/w/b.md");
    old.type("mine");
    release();
    expect(await opening).toBe(yes);
    expect(questions).toEqual([{ text: "Discard unsaved changes?", viewDestroyed: false }]);
    expect(old.destroyed).toBe(yes);
    expect(editor.current.path).toBe(yes ? "/w/b.md" : "/w/a.md");
    expect(editor.dirty).toBe(!yes);
  }
});

// Holds back the reading of `path`; the returned function lets it go on.
function holdRead(fake, path) {
  let release;
  fake.gate.slow[path] = new Promise((resolve) => (release = resolve));
  return release;
}

test("text changed after Yes, while the other file loads, is asked about again", async () => {
  for (const yes of [false, true]) {
    const fake = handAnsweredEditor({ confirms: [true, yes] });
    const { editor, questions } = fake;
    await editor.open("/w/a.md");
    const old = editor.view;
    old.type("mine");
    const release = holdRead(fake, "/w/b.md");
    const opening = editor.open("/w/b.md");
    old.type("mine and more");
    release();
    expect(await opening).toBe(yes);
    expect(questions).toEqual([
      { text: "Discard unsaved changes?", viewDestroyed: false },
      { text: "Discard unsaved changes?", viewDestroyed: false },
    ]);
    expect(old.destroyed).toBe(yes);
    expect(old.text).toBe("mine and more");
    expect(editor.current.path).toBe(yes ? "/w/b.md" : "/w/a.md");
    expect(editor.dirty).toBe(!yes);
  }
});

test("text not changed after Yes is asked about only once, also when the other file loads slowly", async () => {
  const fake = handAnsweredEditor({ confirms: [true] });
  const { editor, questions } = fake;
  await editor.open("/w/a.md");
  editor.view.type("mine");
  const release = holdRead(fake, "/w/b.md");
  const opening = editor.open("/w/b.md");
  await settle();
  release();
  expect(await opening).toBe(true);
  expect(questions.length).toBe(1);
  expect(editor.current.path).toBe("/w/b.md");
});

test("a file saved after Yes and typed into again is asked about again", async () => {
  const fake = handAnsweredEditor({ confirms: [true, false] });
  const { editor, questions, puts } = fake;
  await editor.open("/w/a.md");
  editor.view.type("mine");
  const release = holdRead(fake, "/w/b.md");
  const opening = editor.open("/w/b.md");
  const saving = editor.save();
  puts[0].answer(200, { mtimeMs: 200 });
  await saving;
  expect(editor.dirty).toBe(false);
  editor.view.type("mine, second part");
  release();
  expect(await opening).toBe(false);
  expect(questions.length).toBe(2);
  expect(editor.view.text).toBe("mine, second part");
  expect(editor.dirty).toBe(true);
});

test("a slow open does not replace the file a newer open shows", async () => {
  const fake = handAnsweredEditor();
  const { editor, questions, parts } = fake;
  await editor.open("/w/a.md");
  const release = holdRead(fake, "/w/b.md");
  const slow = editor.open("/w/b.md");
  expect(await editor.open("/w/c.md")).toBe(true);
  const shown = editor.view;
  shown.type("typed into c");
  release();
  expect(await slow).toBe(false);
  expect(editor.view).toBe(shown);
  expect(shown.destroyed).toBe(false);
  expect(editor.current.path).toBe("/w/c.md");
  expect(editor.dirty).toBe(true);
  expect(parts[".file-editor-title"].textContent).toBe(editorTitleText("/w/c.md"));
  expect(questions).toEqual([]);
});

test("a newer open that the person declined still cancels the older one", async () => {
  const fake = handAnsweredEditor({ confirms: [false] });
  const { editor, questions } = fake;
  await editor.open("/w/a.md");
  const release = holdRead(fake, "/w/b.md");
  const slow = editor.open("/w/b.md");
  editor.view.type("mine");
  expect(await editor.open("/w/c.md")).toBe(false);
  release();
  expect(await slow).toBe(false);
  expect(questions.length).toBe(1);
  expect(editor.view.text).toBe("mine");
  expect(editor.dirty).toBe(true);
});

test("a file that loads after the editor was closed does not show the window again", async () => {
  const fake = handAnsweredEditor();
  const { editor, parts } = fake;
  await editor.open("/w/a.md");
  expect(parts.hidden).toBe(false);
  const release = holdRead(fake, "/w/b.md");
  const opening = editor.open("/w/b.md");
  editor.close();
  release();
  expect(await opening).toBe(false);
  expect(parts.hidden).toBe(true);
  expect(editor.view).toBe(null);
  expect(editor.current).toBe(null);
});

test("a close() that closes nothing does not cancel the file that is loading", async () => {
  // The person answered No to closing: the open file stays, and the pending one
  // goes on as if close() had not been asked for.
  const kept = handAnsweredEditor({ confirms: [false, true] });
  await kept.editor.open("/w/a.md");
  const releaseKept = holdRead(kept, "/w/b.md");
  const opening = kept.editor.open("/w/b.md");
  kept.editor.view.type("mine");
  kept.editor.close();
  releaseKept();
  expect(await opening).toBe(true);
  expect(kept.questions.length).toBe(2);
  expect(kept.editor.current.path).toBe("/w/b.md");

  // No file was open: the page also calls close() when a narrow window changes
  // its size, and the first file must still appear.
  const first = handAnsweredEditor();
  const releaseFirst = holdRead(first, "/w/a.md");
  const openingFirst = first.editor.open("/w/a.md");
  first.editor.close();
  releaseFirst();
  expect(await openingFirst).toBe(true);
  expect(first.editor.current.path).toBe("/w/a.md");
});

for (const [name, openEditor] of Object.entries(savingEditors)) {
  test(`${name}: after a save whose answer cannot be read, the next save still sends the old file time`, async () => {
    const fake = handAnsweredEditor();
    const { view, save, dirty } = await openEditor(fake);
    view.type("one");
    const saving = save();
    fake.puts[0].answerUnreadable();
    expect(await saving).toBe(true);
    expect(dirty()).toBe(false);
    view.type("one two");
    save();
    expect(fake.puts[1].body).toEqual({ path: "/w/a.md", content: "one two", expectedMtimeMs: 100 });
  });

  test(`${name}: after a "keep mine" whose answer cannot be read, the next save still sends the old file time`, async () => {
    const fake = handAnsweredEditor({ choices: [{ choice: "keep_mine" }] });
    const { view, save } = await openEditor(fake);
    view.type("one");
    const saving = save();
    fake.puts[0].answer(409, { reason: "mtime_conflict" });
    while (fake.puts.length < 2) await settle();
    fake.puts[1].answerUnreadable();
    expect(await saving).toBe(true);
    view.type("one two");
    save();
    expect(fake.puts[2].body).toEqual({ path: "/w/a.md", content: "one two", expectedMtimeMs: 100 });
  });
}

test("a conflict outcome without a file time leaves the old time in place", async () => {
  const { editor } = handAnsweredEditor();
  await editor.open("/w/a.md");
  const { view, current } = editor;
  const hooks = { view, current, setDirty() {}, setStatus() {} };
  for (const result of [
    { outcome: "saved" },
    { outcome: "took_disk", content: "theirs" },
    { outcome: "saved_as", newPath: "/w/b.md", content: "theirs" },
  ]) {
    expect(editor.applyConflictResult(result, hooks)).toBe(true);
    expect(current.mtimeMs).toBe(100);
  }
});
