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
