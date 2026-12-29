// In-browser file editor (backlog #6 MVP, design:
// docs/plans/2026-06-12-file-editor-design.md). Pure helpers are exported for
// bun tests; the FileEditor class owns the modal DOM and lazily imports the
// vendored CodeMirror 6 bundle (web/vendor/codemirror.js) on first open.
// Content flows through GET/PUT /api/files/content — saves are atomic on the
// backend and guarded by expectedMtimeMs so concurrent edits 409 instead of
// clobbering.

const EDITOR_LANGUAGES = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "javascript",
  tsx: "javascript",
  json: "json",
  md: "markdown",
  markdown: "markdown",
  py: "python",
  html: "html",
  htm: "html",
  css: "css",
  yaml: "yaml",
  yml: "yaml",
  xml: "xml",
  svg: "xml",
  sql: "sql",
  c: "cpp",
  h: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  rs: "rust",
  go: "go",
};

const BINARY_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "ico",
  "pdf",
  "zip",
  "gz",
  "tar",
  "bz2",
  "xz",
  "7z",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "mp3",
  "mp4",
  "mov",
  "avi",
  "wasm",
  "so",
  "dylib",
  "exe",
  "bin",
  "sqlite",
  "db",
]);

function fileExtension(path) {
  const name =
    String(path || "")
      .split("/")
      .pop() || "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot + 1).toLowerCase();
}

function detectEditorLanguage(path) {
  return EDITOR_LANGUAGES[fileExtension(path)] || null;
}

function isProbablyEditable(path) {
  return !BINARY_EXTENSIONS.has(fileExtension(path));
}

// Decides whether the editor should show a change gutter vs HEAD. Returns the
// HEAD content string when the file is tracked and `git show` succeeded, else
// null (untracked file, not-a-repo, show error, or a non-string body). null
// means "do not add the merge/change-gutter extension" — the editor stays a
// plain editor with no false change bars.
function headOriginalFor(showResponse, isTracked) {
  if (!isTracked) return null;
  if (!showResponse || !showResponse.ok) return null;
  if (typeof showResponse.content !== "string") return null;
  return showResponse.content;
}

// The editor title is cut on the left (CSS direction: rtl, so the file name
// stays in view). In right-to-left text a path's leading "/" would move to
// the end ("dir/README.md/"), so the path goes in as one left-to-right
// isolate (U+2066 ... U+2069): it reads as it is and is still cut on the left.
function editorTitleText(path) {
  return `\u2066${String(path || "")}\u2069`;
}

// Autosave setting values are the raw settings-schema strings ("off", "1000",
// "5000") — this is the one place that turns that into a debounce interval.
// Any other value (missing, unrecognized, non-numeric) is treated as "off" so
// a bad/legacy stored value can never spin up silent background saves.
function parseAutosaveMs(rawValue) {
  if (rawValue === "off" || rawValue === null || rawValue === undefined) {
    return null;
  }
  const n = Number(rawValue);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Debounced-save engine for one editor tab. Pure/DOM-free and driven entirely
// through the injected `save` + `schedule`/`cancel` (mirrors the injectable
// scheduler in settings-store.js so both are deterministically unit-testable
// without real timers).
//
// Contract (plan §3 CRITICAL INVARIANTS):
//   - notifyChange() is a no-op whenever autosave is off (intervalMs is
//     null/0) OR the last save attempt failed — a file that failed its last
//     save is NEVER autosaved again until a manual save succeeds.
//   - The scheduled save always goes through the SAME `save` callback the
//     caller wires to the tab-handle's save() (expectedMtimeMs optimistic
//     locking + 409 conflict UI are whatever that function already does —
//     this controller only decides WHEN to call it, never how).
//   - notifySaved(ok) lets a save triggered from anywhere (manual Ctrl+S,
//     click, or this controller's own timer) update the failed state, so a
//     successful manual save always re-arms autosave.
function createAutosaveController({
  save,
  intervalMs = null,
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (id) => clearTimeout(id),
} = {}) {
  let timer = null;
  let failed = false;

  function isEnabled() {
    return Number.isFinite(intervalMs) && intervalMs > 0;
  }

  function stop() {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  }

  async function run() {
    timer = null;
    if (failed || typeof save !== "function") return;
    const ok = await save();
    failed = !ok;
  }

  function notifyChange() {
    if (!isEnabled() || failed) return;
    stop();
    timer = schedule(() => {
      void run();
    }, intervalMs);
  }

  // Called after ANY save of this tab resolves (autosave-triggered or
  // manual) so both paths share the same failed/armed state.
  function notifySaved(ok) {
    failed = !ok;
    if (ok) stop();
  }

  function setIntervalMs(next) {
    intervalMs = next;
    if (!isEnabled()) stop();
  }

  function dispose() {
    stop();
  }

  return {
    notifyChange,
    notifySaved,
    setIntervalMs,
    dispose,
    get failed() {
      return failed;
    },
    get enabled() {
      return isEnabled();
    },
  };
}

// At most one save request at a time for one editor. A second request sent
// while the first runs would carry the file time from before the first one, and
// the server would refuse it as a change by somebody else. So a save asked for
// while one runs only leaves a mark: when the running one ends and
// `needsAnother(ok)` says there is something newer to send, one more goes out.
// Every caller gets the outcome of the last request.
function createSingleSave({ send, needsAnother }) {
  let running = null;
  let askedAgain = false;

  async function run() {
    try {
      let ok;
      do {
        askedAgain = false;
        ok = await send();
      } while (askedAgain && needsAnother(ok));
      return ok;
    } finally {
      running = null;
    }
  }

  return function save() {
    if (running) askedAgain = true;
    else running = run();
    return running;
  };
}

// Does an editor hold text that leaving the page would lose? `modalDirty` is
// the modal's unsaved flag; `tabHandles` are the handles of the open tabs, some
// of which (a diff, the task board) have no isDirty and never count.
function hasUnsavedEditorText(modalDirty, tabHandles) {
  if (modalDirty) return true;
  for (const handle of tabHandles || []) {
    if (typeof handle?.isDirty === "function" && handle.isDirty()) return true;
  }
  return false;
}

// ── Save onto a file that changed on disk (audit item R6) ────────────────────
// A save carries the time of the version the editor opened (expectedMtimeMs);
// the server refuses it (409) when the file changed since. The editor then
// shows both versions side by side (the Git panel's merge view) and offers:
//   keep_mine  the disk version goes to the Trash first, then mine is saved
//              (PUT with diskVersionToTrash and the disk version's time);
//   take_disk  the editor takes the disk version; mine is discarded only
//              after this explicit click;
//   save_as    mine is saved as a new file beside it (never overwriting).
// Cancel leaves everything as it is: mine stays in the editor, unsaved.

// The choices for a conflict. `disk` is { exists, content, mtimeMs }.
function saveConflictChoices(disk) {
  if (disk && disk.exists)
    return [
      { id: "save_as", label: "Save mine as a new file" },
      { id: "take_disk", label: "Use the disk version" },
      { id: "keep_mine", label: "Keep mine, disk version to Trash", primary: true },
    ];
  return [
    { id: "save_as", label: "Save mine as a new file" },
    { id: "keep_mine", label: "Save mine again here", primary: true },
  ];
}

// The SHA-256 (lower-case hex) of the exact bytes of the disk version the page
// shows. The server's read answer carries it (computed over the bytes it
// read); an older server does not, and then the page computes it over the
// UTF-8 bytes of the text, which are exact because the server only serves
// text that survives that round trip. null when neither is possible.
async function diskVersionSha256(readAnswer) {
  if (
    readAnswer &&
    typeof readAnswer.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(readAnswer.sha256)
  )
    return readAnswer.sha256;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof readAnswer?.content !== "string") return null;
  try {
    const digest = await subtle.digest(
      "SHA-256",
      new TextEncoder().encode(readAnswer.content),
    );
    return Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  } catch {
    return null;
  }
}

// The PUT /api/files/content body for a choice, or null when nothing is sent.
function saveConflictRequest(choice, { path, mine, disk, newPath } = {}) {
  if (choice === "keep_mine") {
    // The server moves the disk version into the Trash and saves only if
    // what it moved has this time (and size, when known).
    if (disk && disk.exists)
      return {
        path,
        content: mine,
        expectedMtimeMs: disk.mtimeMs,
        ...(Number.isFinite(disk.size) ? { expectedSize: disk.size } : {}),
        ...(typeof disk.sha256 === "string"
          ? { expectedSha256: disk.sha256 }
          : {}),
        diskVersionToTrash: true,
      };
    return { path, content: mine, createOnly: true };
  }
  if (choice === "save_as" && newPath)
    return { path: newPath, content: mine, createOnly: true };
  return null;
}

// "/w/story.md" -> "story (mine).md": the name offered for "Save mine as a
// new file".
function suggestedCopyName(path) {
  const name = String(path || "").split("/").pop() || "file";
  const dot = name.lastIndexOf(".");
  return dot <= 0
    ? `${name} (mine)`
    : `${name.slice(0, dot)} (mine)${name.slice(dot)}`;
}

// The path of `name` in the folder of `path`.
function siblingPath(path, name) {
  const slash = String(path || "").lastIndexOf("/");
  return `${slash > 0 ? path.slice(0, slash) : ""}/${name}`;
}

// The refusals in plain words (web/access-denied.js): a browser global, or
// CommonJS under bun so the editor stays testable on its own.
function editorAccessDenied() {
  if (typeof window !== "undefined" && window.AccessDenied) {
    return window.AccessDenied;
  }
  if (typeof require !== "undefined") {
    try {
      return require("./access-denied");
    } catch {
      return null;
    }
  }
  return null;
}

// What the editor says when the server refuses to open or save a file: the
// refusal in plain words, otherwise the server's words, otherwise `fallback`.
function editorFailureText(payload, status, fallback) {
  const accessDenied = editorAccessDenied();
  if (typeof accessDenied?.refusalText === "function") {
    return accessDenied.refusalText(payload, { status, fallback });
  }
  return accessDenied?.describeAccessDenied?.(payload)?.text || payload?.error || fallback;
}

// Take the file time from an answer into the open file, only when the answer
// has one (its body may not have been readable). Without a time the next save
// would carry no check at all; with the old one the server refuses that save
// as changed on disk, and the person is asked.
function takeFileTime(current, mtimeMs) {
  if (Number.isFinite(mtimeMs)) current.mtimeMs = mtimeMs;
}

// The modal's status after a save when more was typed than was written.
const NEWER_TEXT_STATUS = "Saved. Newer text is not saved yet.";

class FileEditor {
  constructor({ fetchImpl, alertImpl, confirmImpl, choiceImpl, notifyImpl } = {}) {
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
    this.alertImpl = alertImpl || ((msg) => window.alert(msg));
    this.confirmImpl = confirmImpl || ((msg) => window.confirm(msg));
    // The in-app question with choices (file-choice-dialog.js) and a short
    // notice (the toast service); tests inject both.
    this.choiceImpl =
      choiceImpl ||
      ((options) =>
        typeof window !== "undefined" && window.FileChoiceDialog
          ? window.FileChoiceDialog.askChoice(options)
          : Promise.resolve({ choice: null, checked: false, value: "" }));
    this.notifyImpl =
      notifyImpl ||
      ((message, kind = "success") =>
        typeof window !== "undefined" &&
        window.ToastService?.show?.({ title: message, kind }));
    this.modal = null;
    this.view = null;
    this.cm = null; // lazy-loaded vendored module
    this.current = null; // { path, mtimeMs }
    this.dirty = false;
    this.openTurn = 0; // the number of the newest open(); close() moves it on
    this.lastSent = null; // { view, text } of the modal's last save request
    this.saveAskedFor = null; // the view the last save() was asked for
    this.savedStatusTimer = null;
    this.runSave = createSingleSave({
      send: () => this.sendSave(),
      needsAnother: (ok) => this.needsAnotherSave(ok),
    });
  }

  async ensureModule() {
    if (!this.cm) {
      this.cm = await import("/vendor/codemirror.js");
    }
    return this.cm;
  }

  // Fetches HEAD content for the file via GET /api/git/show so the editor can
  // render change bars vs the committed version. Returns the original string
  // when meaningful (tracked + changed), or null. Any failure (not a repo,
  // untracked, fetch error) silently yields null — never surfaced to the user.
  async fetchHeadOriginal(absPath) {
    try {
      const slash = String(absPath || "").lastIndexOf("/");
      if (slash <= 0) return null;
      const cwd = absPath.slice(0, slash);
      const base = absPath.slice(slash + 1);
      // "./<base>" makes git resolve the path relative to cwd (the file's
      // directory) instead of the repo root, so we don't need to know the
      // toplevel here.
      const params = new URLSearchParams({
        cwd,
        commit: "HEAD",
        path: `./${base}`,
      });
      const res = await this.fetchImpl(`/api/git/show?${params.toString()}`);
      const body = await res.json().catch(() => ({}));
      // A 404 means the file is untracked / absent at HEAD — treat as untracked.
      const isTracked = res.ok;
      return headOriginalFor({ ok: res.ok, content: body.content }, isTracked);
    } catch {
      return null;
    }
  }

  ensureModal() {
    if (this.modal) return this.modal;
    const modal = document.createElement("div");
    modal.id = "file-editor-modal";
    modal.className = "file-editor-modal hidden";
    modal.innerHTML = `
      <div class="file-editor-shell">
        <div class="file-editor-header">
          <span class="file-editor-title"></span>
          <span class="file-editor-dirty" title="Unsaved changes">●</span>
          <span class="file-editor-status" aria-live="polite"></span>
          <button type="button" class="btn btn-primary file-editor-save" title="Save (Ctrl+S)">Save</button>
          <button type="button" class="btn-icon file-editor-close" title="Close (Esc)">✕</button>
        </div>
        <div class="file-editor-mount"></div>
      </div>
    `;
    modal.querySelector(".file-editor-save").addEventListener("click", () => {
      void this.save();
    });
    modal.querySelector(".file-editor-close").addEventListener("click", () => {
      this.close();
    });
    modal.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "s") {
        event.preventDefault();
        void this.save();
      } else if (event.key === "Escape") {
        // The CodeMirror search panel (@codemirror/search) also binds Escape
        // to close ITSELF, and — since it doesn't stop propagation — the
        // keydown still bubbles up here. Without this guard the first Escape
        // while the find bar is focused would close the panel AND the whole
        // editor modal in the same keystroke. Let the panel own Escape while
        // it's open; the modal's Escape-to-close resumes once it's gone.
        if (modal.querySelector(".cm-search")) return;
        event.preventDefault();
        this.close();
      }
    });
    document.getElementById("app")?.appendChild(modal);
    this.modal = modal;
    return modal;
  }

  setStatus(text) {
    this.modal
      ?.querySelector(".file-editor-status")
      ?.replaceChildren(document.createTextNode(text || ""));
  }

  setDirty(dirty) {
    this.dirty = dirty;
    this.modal
      ?.querySelector(".file-editor-dirty")
      ?.classList.toggle("visible", dirty);
  }

  // Load a file's content + HEAD-original through the GATED file/git endpoints.
  // Returns { payload, headOriginal } on success, or null on any error (binary,
  // 403/404, fetch failure). `silent` suppresses the user-facing alert — used by
  // the IDE editor-tab path, which drops the tab or shows the sentence in it
  // (the modal path keeps the alert for direct opens). `onFailure` gets a failed
  // request as { status, text }: status 0 when no answer came, and the sentence.
  async loadFile(path, { silent = false, onFailure = null } = {}) {
    const fail = (status, text) => {
      if (!silent) this.alertImpl(text);
      onFailure?.({ status, text });
      return null;
    };
    if (!isProbablyEditable(path)) {
      if (!silent)
        this.alertImpl("This looks like a binary file — download it instead.");
      return null;
    }
    let payload;
    try {
      const res = await this.fetchImpl(
        `/api/files/content?path=${encodeURIComponent(path)}`,
      );
      payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        return fail(
          res.status,
          editorFailureText(payload, res.status, "Cannot open file for editing"),
        );
      }
    } catch {
      return fail(0, "Cannot open file for editing");
    }
    const headOriginal = await this.fetchHeadOriginal(payload.path);
    return { payload, headOriginal };
  }

  // Build a CodeMirror EditorView for a loaded file into `mount`. Shared by the
  // modal (open) and the IDE editor-tab body (mountInto) so the phase-3 HEAD
  // change-bar gutter + language setup stay identical. `onDocChanged` fires on
  // the first edit (the modal sets dirty; the tab path pins the preview tab).
  // `extraKeymaps` is an optional array of CodeMirror key bindings the IDE tab
  // path injects (e.g. a Mod-s save) — it's bound at HIGH precedence (before
  // basicSetup) so it's naturally scoped to when THIS editor view has focus,
  // and the modal path leaves it empty (the modal owns its own Ctrl+S on the
  // modal element). Returning true from such a binding swallows the browser's
  // "save page" default without a global document listener.
  buildEditorView(
    cm,
    mount,
    payload,
    headOriginal,
    path,
    onDocChanged,
    extraKeymaps = null,
  ) {
    const language = detectEditorLanguage(path);
    const languageExtensions = {
      javascript: () => cm.javascript({ typescript: true, jsx: true }),
      json: () => cm.json(),
      markdown: () => cm.markdown(),
      python: () => cm.python(),
      html: () => cm.html(),
      css: () => cm.css(),
      yaml: () => cm.yaml(),
      xml: () => cm.xml(),
      sql: () => cm.sql(),
      cpp: () => cm.cpp(),
      rust: () => cm.rust(),
      go: () => cm.go(),
    };
    return new cm.EditorView({
      state: cm.EditorState.create({
        doc: payload.content,
        extensions: [
          ...(Array.isArray(extraKeymaps) && extraKeymaps.length
            ? [cm.keymap.of(extraKeymaps)]
            : []),
          // In-editor search (Mod-f). basicSetup already bundles
          // @codemirror/search's own default Mod-f binding (opens the same
          // panel) but WITHOUT stopping propagation, so it would also let the
          // document-level terminal-scrollback-search handler (app.js, plain
          // Ctrl+F) fire for the same keystroke. Declaring our own binding
          // here — BEFORE basicSetup in the array, same ordering as the
          // extraKeymaps save binding above — makes it win ("keymaps
          // specified early... get checked first", @codemirror/view) and
          // `stopPropagation: true` keeps the keystroke from bubbling past
          // this view's DOM, so it only ever fires while THIS editor is
          // focused and never shadows the terminal shortcut when it isn't.
          cm.keymap.of([
            {
              key: "Mod-f",
              preventDefault: true,
              stopPropagation: true,
              run: (view) => {
                cm.openSearchPanel(view);
                return true;
              },
            },
          ]),
          cm.highlightSelectionMatches(),
          cm.basicSetup,
          cm.keymap.of([cm.indentWithTab]),
          cm.oneDark,
          ...(language ? [languageExtensions[language]()] : []),
          // Change bars vs HEAD (no accept/reject merge controls). Only added
          // when the file is tracked and differs — otherwise no false markers.
          ...(typeof headOriginal === "string"
            ? [
                cm.unifiedMergeView({
                  original: headOriginal,
                  mergeControls: false,
                  gutter: true,
                }),
              ]
            : []),
          cm.EditorView.updateListener.of((update) => {
            if (update.docChanged && typeof onDocChanged === "function")
              onDocChanged(update);
          }),
        ],
      }),
      parent: mount,
    });
  }

  confirmDiscard() {
    return this.confirmImpl("Discard unsaved changes?");
  }

  // Show `path` in the modal. Returns true when the file is shown, and false
  // when it is not: the person kept the unsaved text of the open file, the load
  // failed, or a newer open() or a close() came while this one was loading. Then
  // this call changed nothing in the editor.
  async open(path) {
    const turn = ++this.openTurn;
    let discardable = null; // the text the person agreed to discard
    if (this.dirty) {
      if (!this.confirmDiscard()) return false;
      discardable = this.view?.state.doc.toString();
    }
    const loaded = await this.loadFile(path);
    if (!loaded) return false;
    const { payload, headOriginal } = loaded;

    const cm = await this.ensureModule();
    if (turn !== this.openTurn) return false;
    const modal = this.ensureModal();

    // The open file can be edited while the other one loads. A Yes counts only
    // for the text it was given for.
    if (
      this.dirty &&
      this.view?.state.doc.toString() !== discardable &&
      !this.confirmDiscard()
    )
      return false;

    this.view?.destroy();
    const mount = modal.querySelector(".file-editor-mount");
    mount.replaceChildren();

    this.view = this.buildEditorView(
      cm,
      mount,
      payload,
      headOriginal,
      path,
      () => this.setDirty(true),
    );

    this.current = { path: payload.path, mtimeMs: payload.mtimeMs };
    this.setDirty(false);
    this.setStatus("");
    modal.querySelector(".file-editor-title").textContent = editorTitleText(
      payload.path,
    );
    modal.classList.remove("hidden");
    this.view.focus();
    return true;
  }

  // Mount a standalone CodeMirror editor for `path` into an arbitrary host (the
  // IDE editor-tab body) — NO modal, NO SurfaceWindow. Reuses the exact gated
  // load + the phase-3 HEAD change-bar gutter via buildEditorView. Returns a
  // small handle the tab controller drives:
  //   { view, save(), refresh(), destroy() }  (or null when the load failed —
  //   `onLoadFailure` then gets the answer, see loadFile's `onFailure`).
  // `onEdit` fires on the first edit so the tab controller can pin the preview.
  // `autosaveMs` is the initial debounce interval from the editor.autosave
  // setting (null/0 = off; see parseAutosaveMs) — the caller can change it
  // live via the returned handle's setAutosaveIntervalMs.
  // Each mounted tab owns its OWN view + current pointer (the modal's this.view
  // / this.current stay reserved for the modal path).
  async mountInto(hostEl, path, { onEdit, autosaveMs = null, onLoadFailure = null } = {}) {
    if (!hostEl) return null;
    const loaded = await this.loadFile(path, { silent: true, onFailure: onLoadFailure });
    if (!loaded) return null;
    const { payload, headOriginal } = loaded;
    const cm = await this.ensureModule();

    hostEl.replaceChildren();
    let current = { path: payload.path, mtimeMs: payload.mtimeMs };
    let edited = false;
    // Forward reference so the Mod-s keymap (built before the handle) can route
    // to the handle's CURRENT save(). It points at the handle object (not a
    // captured function) so a caller that WRAPS handle.save (e.g. the app adding
    // a success toast) is still invoked by the keybinding. The binding only
    // fires when THIS view has DOM focus, so Ctrl/Cmd+S is naturally scoped to
    // the focused editor tab and never steals the shortcut from a terminal, the
    // modal, or the explorer.
    const handleRef = { handle: null };
    // Debounced autosave — always goes through handle.save() (whatever the
    // CURRENT one is, including any wrapper a caller installs, e.g. the
    // "Saved ✓" toast in app.js's mountEditorFileTab), so it gets the exact
    // same expectedMtimeMs optimistic-locking + 409-conflict-UI behavior as a
    // manual save. See createAutosaveController for the off/failed-save
    // invariants.
    const autosave = createAutosaveController({
      save: () => handleRef.handle?.save?.(),
      intervalMs: autosaveMs,
    });
    const view = this.buildEditorView(
      cm,
      hostEl,
      payload,
      headOriginal,
      path,
      () => {
        if (!edited) {
          edited = true;
          if (typeof onEdit === "function") onEdit();
        }
        autosave.notifyChange();
      },
      [
        {
          key: "Mod-s",
          preventDefault: true,
          run: () => {
            void handleRef.handle?.save?.();
            // Returning true marks the key as handled → CodeMirror swallows the
            // browser "save page" default without a global document listener.
            return true;
          },
        },
      ],
    );

    let destroyed = false;
    let sentText = null;
    const sendSave = async () => {
      sentText = view.state.doc.toString();
      try {
        const res = await this.fetchImpl("/api/files/content", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: current.path,
            content: sentText,
            expectedMtimeMs: current.mtimeMs,
          }),
        });
        const body = await res.json().catch(() => ({}));
        if (res.status === 409) {
          const result = await this.resolveSaveConflict(current.path, () =>
            view.state.doc.toString(),
          );
          const ok = this.applyConflictResult(result, {
            view,
            current,
            setDirty: (dirty) => {
              edited = dirty;
            },
            setStatus: (text, kind) => text && this.notifyImpl(text, kind),
          });
          sentText =
            result.outcome === "saved" ? result.text : view.state.doc.toString();
          // As after a plain save: newer text stays unsaved, and autosave is
          // armed for it.
          if (ok) edited = view.state.doc.toString() !== sentText;
          autosave.notifySaved(ok);
          if (ok && edited && !destroyed) autosave.notifyChange();
          return ok;
        }
        if (!res.ok) {
          this.alertImpl(editorFailureText(body, res.status, "Save failed"));
          autosave.notifySaved(false);
          return false;
        }
        // The file on disk is the sent text now, whatever was typed meanwhile.
        takeFileTime(current, body.mtimeMs);
        edited = view.state.doc.toString() !== sentText;
        autosave.notifySaved(true);
        // notifySaved stopped the timer the newer text had started. A closed
        // tab starts none: its text was discarded.
        if (edited && !destroyed) autosave.notifyChange();
        return true;
      } catch {
        this.alertImpl("Save failed");
        autosave.notifySaved(false);
        return false;
      }
    };

    const handle = {
      view,
      path: payload.path,
      // Returns true when the file has unsaved changes. Used by the tab
      // controller's dirty-close guard (Codex fix 2: isDirty lives here, not
      // in FileEditor.dispose; the modal's confirmImpl stays on close()).
      isDirty: () => edited,
      // Atomic save through the gated PUT, mirroring the modal's save() (409 +
      // access-denied handling), one request at a time. Returns true on success.
      save: createSingleSave({
        send: sendSave,
        // After a failure nothing is sent by itself: the person was told, and
        // the text stays unsaved.
        needsAnother: (ok) => {
          const more =
            ok && !destroyed && view.state.doc.toString() !== sentText;
          if (more) edited = true;
          return more;
        },
      }),
      // CodeMirror needs a measure after its container resizes (mode switch,
      // dock sash drag, tab activation).
      refresh: () => {
        try {
          view.requestMeasure();
        } catch {
          // best-effort
        }
      },
      // Live-update the autosave debounce interval (editor.autosave setting
      // changed while this tab is open). null/0 turns autosave off for this
      // tab and cancels any pending scheduled save.
      setAutosaveIntervalMs: (ms) => autosave.setIntervalMs(ms),
      destroy: () => {
        destroyed = true;
        autosave.dispose();
        try {
          view.destroy();
        } catch {
          // best-effort
        }
      },
    };
    // Bind the forward reference so the Mod-s keymap routes to this handle's
    // current save (including a wrapper a caller may install on handle.save).
    handleRef.handle = handle;
    return handle;
  }

  // Save the open file, one request at a time. Resolves true when the last
  // request succeeded.
  async save() {
    if (!this.view || !this.current) return false;
    this.saveAskedFor = this.view;
    return this.runSave();
  }

  // After a save ended and another was asked for meanwhile: is there something
  // to send? Another file can be open by then; it is saved only when the save
  // was asked for it. After a failure nothing is sent by itself: the person was
  // told, and the text stays unsaved.
  needsAnotherSave(ok) {
    if (!this.view || !this.current || this.view !== this.saveAskedFor)
      return false;
    if (this.view !== this.lastSent.view) return true;
    const more = ok && this.view.state.doc.toString() !== this.lastSent.text;
    if (more) this.setDirty(true);
    return more;
  }

  async sendSave() {
    // The answer belongs to this view and file, also when the editor was closed
    // or shows another file by then.
    const { view, current } = this;
    const isShown = () => this.view === view;
    const setStatus = (text) => {
      if (isShown()) this.setStatus(text);
    };
    const text = view.state.doc.toString();
    this.lastSent = { view, text };
    clearTimeout(this.savedStatusTimer);
    this.setStatus("Saving…");
    try {
      const res = await this.fetchImpl("/api/files/content", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: current.path,
          content: text,
          expectedMtimeMs: current.mtimeMs,
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (res.status === 409 && isShown()) {
        this.setStatus("");
        const result = await this.resolveSaveConflict(current.path, () =>
          view.state.doc.toString(),
        );
        if (!isShown()) return false;
        const ok = this.applyConflictResult(result, {
          view,
          current,
          setDirty: (dirty) => this.setDirty(dirty),
          setStatus,
        });
        this.lastSent.text =
          result.outcome === "saved" ? result.text : view.state.doc.toString();
        if (ok && view.state.doc.toString() !== this.lastSent.text) {
          this.setDirty(true);
          this.setStatus(NEWER_TEXT_STATUS);
        }
        return ok;
      }
      if (!res.ok) {
        setStatus("");
        this.alertImpl(editorFailureText(payload, res.status, "Save failed"));
        return false;
      }
      // The file on disk is the sent text now, whatever was typed meanwhile.
      takeFileTime(current, payload.mtimeMs);
      if (!isShown()) return true;
      const newerText = view.state.doc.toString() !== text;
      this.setDirty(newerText);
      if (newerText) {
        this.setStatus(NEWER_TEXT_STATUS);
      } else {
        this.setStatus("Saved ✓");
        this.savedStatusTimer = setTimeout(() => setStatus(""), 2000);
      }
      return true;
    } catch {
      setStatus("");
      this.alertImpl("Save failed");
      return false;
    }
  }

  // The version on disk now: { exists: true, content, mtimeMs }, or
  // { exists: false } when the file is gone, or { error } with the sentence to
  // show when it cannot be read. A 403 says with `missing` that the file is not
  // there; without it, it is a refusal like any other.
  async readDiskVersion(path) {
    try {
      const res = await this.fetchImpl(
        `/api/files/content?path=${encodeURIComponent(path)}`,
      );
      const body = await res.json().catch(() => ({}));
      if (res.ok && typeof body.content === "string") {
        const sha256 = await diskVersionSha256(body);
        return {
          exists: true,
          content: body.content,
          mtimeMs: body.mtimeMs,
          ...(Number.isFinite(body.size) ? { size: body.size } : {}),
          ...(sha256 ? { sha256 } : {}),
        };
      }
      if (res.status === 404 || (res.status === 403 && body.missing === true))
        return { exists: false };
      return {
        error: editorFailureText(
          body,
          res.status,
          "The version on disk could not be read.",
        ),
      };
    } catch {
      return { error: "The version on disk could not be read." };
    }
  }

  // The side-by-side comparison for the conflict question: the disk version
  // on the left, mine on the right, read-only (the same CodeMirror merge view
  // the Git panel uses for diffs; one column under 768 pixels).
  buildConflictCompare(cm, disk, mine, path) {
    const doc = typeof document !== "undefined" ? document : null;
    if (!doc || !cm) return { element: null, refresh() {}, destroy() {} };
    const element = doc.createElement("div");
    element.className = "save-conflict-compare";
    const labels = doc.createElement("div");
    labels.className = "save-conflict-labels";
    for (const text of disk.exists
      ? ["On disk now", "Your version"]
      : ["Your version (the file is no longer on disk)"]) {
      const span = doc.createElement("span");
      span.textContent = text;
      labels.appendChild(span);
    }
    const mount = doc.createElement("div");
    mount.className = "save-conflict-view";
    element.appendChild(labels);
    element.appendChild(mount);
    const language = detectEditorLanguage(path);
    const shared = [
      cm.EditorView.editable.of(false),
      cm.EditorState.readOnly.of(true),
      cm.oneDark,
      ...(language && typeof cm[language] === "function" ? [cm[language]()] : []),
    ];
    const narrow = typeof window !== "undefined" && window.innerWidth < 768;
    let view;
    if (!disk.exists) {
      view = new cm.EditorView({ doc: mine, extensions: shared, parent: mount });
    } else if (narrow) {
      element.classList.add("save-conflict-inline");
      view = new cm.EditorView({
        doc: mine,
        extensions: [
          ...shared,
          cm.unifiedMergeView({ original: disk.content, mergeControls: false }),
        ],
        parent: mount,
      });
    } else {
      view = new cm.MergeView({
        a: { doc: disk.content, extensions: shared },
        b: { doc: mine, extensions: shared },
        parent: mount,
      });
    }
    const each = (fn) => {
      for (const v of [view, view?.a, view?.b]) {
        if (v && typeof v.requestMeasure === "function") {
          try {
            fn(v);
          } catch {
            // best-effort
          }
        }
      }
    };
    return {
      element,
      refresh: () => each((v) => v.requestMeasure()),
      destroy: () => {
        try {
          view?.destroy?.();
        } catch {
          // best-effort
        }
      },
    };
  }

  // Ask what to do after a save was refused because the file changed on
  // disk. Resolves { outcome: "saved" | "took_disk" | "saved_as" |
  // "cancelled", ... }. Nothing is lost on any path the person did not pick.
  // `mineOrRead` is the person's text, or a function that reads it from the
  // editor. A function is read once each time the question is shown, so text
  // typed while the disk version was loading is part of the question; "saved"
  // and "saved_as" then carry the text that was written as `text`.
  async resolveSaveConflict(path, mineOrRead) {
    const readMine = typeof mineOrRead === "function" ? mineOrRead : null;
    let again = false;
    for (let round = 0; round < 10; round++) {
      const disk = await this.readDiskVersion(path);
      if (disk.error) {
        this.alertImpl(
          `${disk.error} Your version stays in the editor, unsaved.`,
        );
        return { outcome: "cancelled" };
      }
      let cm = null;
      try {
        cm = await this.ensureModule();
      } catch {
        cm = null;
      }
      const mine = readMine ? readMine() : mineOrRead;
      const written = readMine ? { text: mine } : {};
      const compare = this.buildConflictCompare(cm, disk, mine, path);
      const name = String(path).split("/").pop();
      const answer = await this.choiceImpl({
        title: again
          ? "The file changed on disk again"
          : "The file changed on disk",
        message: disk.exists
          ? `"${name}" was changed by something else after you opened it. Nothing is lost yet: choose which version to keep.`
          : `"${name}" was removed from disk after you opened it. Your version is still here.`,
        details: disk.exists
          ? [
              "Keep mine: the version on disk goes to the Trash, where you can restore it, and yours is saved.",
              "Use the disk version: the editor shows the disk version and your changes are discarded.",
              "Save mine as a new file: yours is saved beside it under a new name; the disk version stays.",
              "Cancel: nothing changes; your version stays in the editor, unsaved.",
            ]
          : [
              "Save mine again here: your version is saved under the same name.",
              "Save mine as a new file: yours is saved under a new name.",
              "Cancel: nothing changes; your version stays in the editor, unsaved.",
            ],
        choices: saveConflictChoices(disk),
        content: compare.element,
        wide: true,
        testId: "save-conflict-dialog",
        onShown: () => {
          compare.refresh();
          if (typeof requestAnimationFrame === "function")
            requestAnimationFrame(() => compare.refresh());
        },
      });
      compare.destroy();
      const choice = answer?.choice || null;
      if (!choice) return { outcome: "cancelled" };
      if (choice === "take_disk")
        return {
          outcome: "took_disk",
          content: disk.content,
          mtimeMs: disk.mtimeMs,
        };
      if (choice === "keep_mine") {
        const result = await this.sendConflictSave(
          saveConflictRequest("keep_mine", { path, mine, disk }),
        );
        if (result.ok)
          return {
            outcome: "saved",
            mtimeMs: result.body.mtimeMs,
            trashed: Boolean(result.body.trashItemId),
            ...written,
          };
        if (result.status === 409 && result.body.reason === "mtime_conflict") {
          again = true;
          continue;
        }
        const said = result.body.error || "Save failed.";
        this.alertImpl(
          said.includes("still in the editor")
            ? said
            : `${said} Your version stays in the editor, unsaved.`,
        );
        return { outcome: "cancelled" };
      }
      if (choice === "save_as") {
        const saved = await this.saveConflictAsNewFile(path, mine);
        if (!saved) continue; // back to the question
        return {
          outcome: "saved_as",
          newPath: saved.path,
          content: disk.exists ? disk.content : null,
          mtimeMs: disk.exists ? disk.mtimeMs : null,
          ...written,
        };
      }
      return { outcome: "cancelled" };
    }
    return { outcome: "cancelled" };
  }

  async sendConflictSave(body) {
    try {
      const res = await this.fetchImpl("/api/files/content", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, body: payload };
    } catch {
      return { ok: false, status: 0, body: { error: "Save failed." } };
    }
  }

  // Ask for a new name in the same folder and create the file there; never
  // overwrites. Returns { path } or null when the person went back.
  async saveConflictAsNewFile(path, mine) {
    let value = suggestedCopyName(path);
    let problem = "";
    for (let tries = 0; tries < 10; tries++) {
      const answer = await this.choiceImpl({
        title: "Save your version as a new file",
        message: problem || "It is saved in the same folder; the file on disk is not touched.",
        input: { label: "File name", value },
        choices: [{ id: "save", label: "Save", primary: true, needsValue: true }],
        cancelLabel: "Back",
        testId: "save-conflict-name-dialog",
      });
      if (!answer || answer.choice !== "save") return null;
      value = answer.value || value;
      const newPath = siblingPath(path, value);
      const result = await this.sendConflictSave(
        saveConflictRequest("save_as", { path, mine, newPath }),
      );
      if (result.ok) return { path: result.body.path || newPath };
      problem =
        result.status === 409
          ? `"${value}" already exists in this folder. Choose another name.`
          : `${result.body.error || "Save failed."} Choose another name or go back.`;
    }
    return null;
  }

  // Apply a conflict outcome to an open editor. Returns true when the editor
  // and the disk agree again (nothing unsaved), false when mine is still
  // unsaved (Cancel, or text newer than what went into a new file).
  applyConflictResult(result, { view, current, setDirty, setStatus }) {
    const replaceDoc = (content) => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: content },
      });
    };
    switch (result?.outcome) {
      case "saved":
        takeFileTime(current, result.mtimeMs);
        setDirty(false);
        setStatus(
          result.trashed
            ? "Saved. The version from disk is in the Trash."
            : "Saved.",
        );
        return true;
      case "took_disk":
        replaceDoc(result.content);
        takeFileTime(current, result.mtimeMs);
        setDirty(false);
        setStatus("The editor now shows the version from disk.");
        return true;
      case "saved_as": {
        const newName = String(result.newPath || "").split("/").pop();
        // Text typed while the new file was being written is only here: the
        // editor keeps it, unsaved. The file time stays the old one, so the
        // next save of this file asks again instead of overwriting the version
        // the person chose to leave on disk.
        if (
          typeof result.text === "string" &&
          view.state.doc.toString() !== result.text
        ) {
          setDirty(true);
          setStatus(
            `Your version was saved as "${newName}" without the newest text, which is still in this editor, unsaved.`,
            "info",
          );
          return false;
        }
        if (typeof result.content === "string") {
          replaceDoc(result.content);
          takeFileTime(current, result.mtimeMs);
          setDirty(false);
          setStatus(
            `Your version was saved as "${newName}". This editor now shows the file from disk.`,
          );
          return true;
        }
        setDirty(false);
        setStatus(`Your version was saved as "${newName}".`);
        return true;
      }
      default:
        setDirty(true);
        setStatus("Not saved: your version is still here.", "info");
        return false;
    }
  }

  close() {
    if (this.dirty && !this.confirmDiscard()) {
      return;
    }
    // A file that is still loading must not bring the closed window back. With
    // no file open there is nothing to close, and the loading one goes on.
    if (this.view) this.openTurn++;
    this.modal?.classList.add("hidden");
    this.view?.destroy();
    this.view = null;
    this.current = null;
    this.setDirty(false);
    // In windowed mode the editor lives inside a SurfaceWindow that must
    // close with it (Esc and the in-editor ✕ call close() directly).
    if (typeof window !== "undefined") {
      window.terminalManager?.surfaceWindowManager?.close("editor");
    }
  }
}

const FileEditorModule = {
  detectEditorLanguage,
  isProbablyEditable,
  headOriginalFor,
  parseAutosaveMs,
  editorTitleText,
  createAutosaveController,
  saveConflictChoices,
  saveConflictRequest,
  suggestedCopyName,
  diskVersionSha256,
  editorFailureText,
  hasUnsavedEditorText,
  FileEditor,
};

if (typeof window !== "undefined") {
  window.FileEditorModule = FileEditorModule;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = FileEditorModule;
}

if (typeof exports !== "undefined") {
  exports.detectEditorLanguage = detectEditorLanguage;
  exports.isProbablyEditable = isProbablyEditable;
  exports.headOriginalFor = headOriginalFor;
  exports.parseAutosaveMs = parseAutosaveMs;
  exports.editorTitleText = editorTitleText;
  exports.createAutosaveController = createAutosaveController;
  exports.saveConflictChoices = saveConflictChoices;
  exports.saveConflictRequest = saveConflictRequest;
  exports.suggestedCopyName = suggestedCopyName;
  exports.diskVersionSha256 = diskVersionSha256;
  exports.editorFailureText = editorFailureText;
  exports.hasUnsavedEditorText = hasUnsavedEditorText;
  exports.FileEditor = FileEditor;
}
