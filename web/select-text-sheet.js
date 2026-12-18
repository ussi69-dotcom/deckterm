// "Select text": a sheet with a still snapshot of what the active terminal
// shows, as plain text a phone can select with its own handles.
//
// The terminal is drawn on a canvas, so on a phone the system's selection
// handles and its Copy menu never reach the terminal's text. This sheet shows
// a snapshot (web/terminal-text-snapshot.js) in an ordinary text block where
// they work. The terminal keeps running underneath; the snapshot does not
// change until the person changes "Include earlier output" or opens the sheet
// again, so a selection is never moved by new output.
//
// Opened from the tools sheet, the command palette, or a long press on the
// terminal on touch layouts (app.js). It reuses the compose sheet's scrim,
// panel and motion classes (styles.css), and copies through the browser's
// clipboard with notices from the toast service (app.js hands both in).
//
// Pure parts are exported for Bun unit tests (select-text-sheet.test.js);
// app.js owns the glue (window.SelectTextSheet).

(function () {
  const SELECT_TEXT_TEXTS = Object.freeze({
    title: "Select text",
    intro: "This snapshot stays still while the terminal runs.",
    includeEarlier: "Include earlier output",
    alternateScreen: "Earlier output isn't available in full-screen apps.",
    // Without tmux: the switch added nothing (the page keeps no earlier rows).
    noEarlier: "No earlier output is kept in this view.",
    // Under tmux the page's terminal holds only the screen (tmux keeps the
    // history), so the switch could never add anything: this line instead.
    scrollBackFirst:
      "To copy older output, scroll the terminal back first, then open Select text again.",
    truncated: "Some earlier text was left out.",
    empty: "No text to select.",
    copied: "Copied",
    copyFailed: "Couldn't copy. Use your device's Copy menu.",
    copyAll: "Copy all",
    copySelection: "Copy selection",
    region: "Terminal snapshot",
  });

  // How many earlier rows "Include earlier output" asks for.
  const SELECT_TEXT_EARLIER_ROWS = 500;

  /**
   * What the sheet shows for a snapshot. includeEarlier: the switch is on;
   * hasSelection: a nonempty selection lies inside the snapshot;
   * earlierAvailable: the page's terminal can hold earlier rows at all
   * (false under tmux, where the page's xterm holds only the screen).
   * Returns which controls are there and enabled, and the notice lines.
   */
  function planSelectTextView({
    snapshot = null,
    includeEarlier = false,
    hasSelection = false,
    earlierAvailable = true,
  } = {}) {
    const empty = !snapshot || snapshot.empty || !snapshot.text;
    const alternate = Boolean(snapshot?.alternate);
    const notices = [];
    if (
      earlierAvailable &&
      includeEarlier &&
      !alternate &&
      !(Number(snapshot?.earlierRowsIncluded) > 0)
    ) {
      notices.push(SELECT_TEXT_TEXTS.noEarlier);
    }
    if (snapshot?.truncated) notices.push(SELECT_TEXT_TEXTS.truncated);
    // Where the switch cannot work, one line says why (full-screen app) or
    // how to reach older output instead (tmux).
    let switchNote = "";
    if (alternate) switchNote = SELECT_TEXT_TEXTS.alternateScreen;
    else if (!earlierAvailable) switchNote = SELECT_TEXT_TEXTS.scrollBackFirst;
    return {
      showSwitch: !switchNote,
      switchNote,
      emptyText: empty ? SELECT_TEXT_TEXTS.empty : "",
      notices,
      copyAllDisabled: empty,
      copySelectionDisabled: empty || !hasSelection,
    };
  }

  /**
   * The selected text when the whole selection lies inside `container`
   * (the snapshot block), else "". A selection that reaches outside it (the
   * header, the page) never counts, so Copy selection copies only snapshot
   * text.
   */
  function selectionTextInside(selection, container) {
    if (!selection || !container || selection.isCollapsed) return "";
    if (!(selection.rangeCount > 0)) return "";
    const inside = (node) => Boolean(node && container.contains(node));
    for (let i = 0; i < selection.rangeCount; i += 1) {
      const range = selection.getRangeAt(i);
      if (!inside(range.startContainer) || !inside(range.endContainer)) {
        return "";
      }
    }
    const text = String(selection.toString?.() ?? "");
    return text;
  }

  /** The toast for a copy that worked or did not. */
  function copyNotice(ok) {
    return ok
      ? { key: "select-text-copy", kind: "success", title: SELECT_TEXT_TEXTS.copied }
      : {
          key: "select-text-copy",
          kind: "error",
          title: SELECT_TEXT_TEXTS.copyFailed,
        };
  }

  // --- DOM (browser only) -----------------------------------------------------

  // web/toast-service.js mounts its region in the same host (#app).
  const TOAST_REGION_CLASS = "toast-region";

  const FOCUSABLE =
    'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

  class SelectTextSheet {
    constructor({
      document: doc,
      // (includeEarlier) => snapshot of captureTerminalText.
      takeSnapshot,
      // (text) => Promise; rejects when the browser refused the write.
      writeClipboard,
      notify = null,
      onClose = null,
      mount = null,
      requestFrame = (fn) => requestAnimationFrame(fn),
    }) {
      this.doc = doc;
      this.takeSnapshot = takeSnapshot;
      this.writeClipboard = writeClipboard;
      this.notify = notify;
      this.onClose = onClose;
      this.mount = mount;
      this.requestFrame = requestFrame;
      this.root = null;
      this.snapshot = null;
      this.previousFocus = null;
      this.madeInert = [];
      this.earlierAvailable = true;
      // Selection text taken when a press on Copy selection began: a phone
      // may drop the selection before the click arrives.
      this.pressedSelection = "";
      this.pressing = false;
      this.onSelectionChange = () => this.syncButtons();
    }

    get isOpen() {
      return Boolean(this.root && !this.root.classList.contains("hidden"));
    }

    build() {
      if (this.root?.isConnected) return this.root;
      const doc = this.doc;
      const make = (tag, className, text) => {
        const el = doc.createElement(tag);
        if (className) el.className = className;
        if (text) el.textContent = text;
        return el;
      };

      // The compose sheet's classes give the scrim, the bottom panel and the
      // slide; select-text-sheet* only adds what differs.
      const root = make("div", "compose-sheet select-text-sheet hidden");
      root.id = "select-text-sheet";
      root.setAttribute("aria-hidden", "true");
      const backdrop = make("div", "compose-sheet-backdrop");
      backdrop.addEventListener("click", () => this.close());

      const panel = make("div", "compose-sheet-panel select-text-sheet-panel");
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
      panel.setAttribute(
        "aria-labelledby",
        "select-text-sheet-title select-text-sheet-target",
      );
      panel.setAttribute("aria-describedby", "select-text-sheet-intro");

      const header = make("div", "compose-sheet-header");
      const heading = make("div", "compose-sheet-heading");
      const title = make("h2", "", SELECT_TEXT_TEXTS.title);
      title.id = "select-text-sheet-title";
      const target = make("span", "compose-sheet-target");
      target.id = "select-text-sheet-target";
      heading.append(title, target);
      const close = make("button", "compose-sheet-close select-text-sheet-close", "×");
      close.type = "button";
      close.setAttribute("aria-label", "Close select text");
      close.title = "Close (Esc)";
      close.addEventListener("click", () => this.close());
      header.append(heading, close);

      const intro = make("p", "compose-sheet-intro", SELECT_TEXT_TEXTS.intro);
      intro.id = "select-text-sheet-intro";

      // A native checkbox with role="switch": keyboard, label and state come
      // from the browser.
      const switchRow = make("label", "select-text-sheet-switch");
      // The settings sheet's drawn switch (track and knob, theme tokens).
      const earlier = make("input", "settings-toggle select-text-sheet-earlier");
      earlier.type = "checkbox";
      earlier.setAttribute("role", "switch");
      earlier.addEventListener("change", () => this.refresh());
      switchRow.append(earlier, make("span", "", SELECT_TEXT_TEXTS.includeEarlier));
      const switchNote = make("p", "select-text-sheet-note select-text-sheet-switch-note");
      switchNote.hidden = true;

      const text = make("div", "select-text-sheet-text");
      text.tabIndex = 0;
      text.setAttribute("role", "region");
      text.setAttribute("aria-label", SELECT_TEXT_TEXTS.region);
      const body = make("div", "select-text-sheet-body");
      text.appendChild(body);

      const notice = make("p", "select-text-sheet-note select-text-sheet-notice");
      notice.setAttribute("aria-live", "polite");

      const footer = make("div", "compose-sheet-actions select-text-sheet-footer");
      const copyAll = make("button", "compose-sheet-btn select-text-sheet-copy-all", SELECT_TEXT_TEXTS.copyAll);
      copyAll.type = "button";
      copyAll.addEventListener("click", () => {
        void this.copy(this.snapshot?.text || "");
      });
      const copySelection = make(
        "button",
        "compose-sheet-btn compose-sheet-btn-primary select-text-sheet-copy-selection",
        SELECT_TEXT_TEXTS.copySelection,
      );
      copySelection.type = "button";
      // A press must not take the selection away: no focus move on mouse
      // down, and the text is remembered in case a phone clears it anyway.
      copySelection.addEventListener("pointerdown", () => {
        this.pressing = true;
        this.pressedSelection = this.currentSelection();
      });
      copySelection.addEventListener("mousedown", (event) => event.preventDefault());
      const endPress = () => {
        this.pressing = false;
      };
      copySelection.addEventListener("pointercancel", endPress);
      copySelection.addEventListener("click", () => {
        const chosen = this.currentSelection() || this.pressedSelection;
        this.pressedSelection = "";
        endPress();
        if (chosen) void this.copy(chosen);
        this.syncButtons();
      });
      footer.append(copyAll, copySelection);

      panel.append(header, intro, switchRow, switchNote, text, notice, footer);
      root.append(backdrop, panel);
      root.addEventListener("keydown", (event) => this.onKeyDown(event));

      const host =
        (typeof this.mount === "function" ? this.mount() : this.mount) ||
        doc.getElementById("app") ||
        doc.body;
      host.appendChild(root);
      this.root = root;
      this.els = {
        panel,
        target,
        close,
        switchRow,
        earlier,
        switchNote,
        text,
        body,
        notice,
        copyAll,
        copySelection,
      };
      return root;
    }

    currentSelection() {
      const selection = this.doc.getSelection?.() || null;
      return selectionTextInside(selection, this.els?.body);
    }

    clearSelectionInside() {
      const selection = this.doc.getSelection?.();
      if (!selection || !this.els) return;
      const anchor = selection.anchorNode;
      if (anchor && this.els.text.contains(anchor)) selection.removeAllRanges();
    }

    // Take a fresh snapshot (switch changed or the sheet opened) and show it.
    refresh() {
      const includeEarlier =
        this.earlierAvailable && Boolean(this.els.earlier.checked);
      let snapshot = null;
      try {
        snapshot = this.takeSnapshot?.(includeEarlier) || null;
      } catch (err) {
        console.warn("Select text: snapshot failed:", err);
        snapshot = null;
      }
      this.snapshot = snapshot;
      this.clearSelectionInside();
      this.pressedSelection = "";
      this.render();
      this.scrollToBottom();
    }

    viewPlan() {
      return planSelectTextView({
        snapshot: this.snapshot,
        includeEarlier: Boolean(this.els.earlier.checked),
        hasSelection: Boolean(this.currentSelection()),
        earlierAvailable: this.earlierAvailable,
      });
    }

    render() {
      const plan = this.viewPlan();
      const { body, text, switchRow, switchNote, notice } = this.els;
      body.textContent = plan.emptyText ? "" : this.snapshot.text;
      text.classList.toggle("is-empty", Boolean(plan.emptyText));
      text.dataset.empty = plan.emptyText;
      switchRow.hidden = !plan.showSwitch;
      switchNote.hidden = !plan.switchNote;
      switchNote.textContent = plan.switchNote;
      notice.textContent = [plan.emptyText, ...plan.notices]
        .filter(Boolean)
        .join(" ");
      notice.hidden = !notice.textContent;
      this.applyButtons(plan);
    }

    applyButtons(plan) {
      this.els.copyAll.disabled = plan.copyAllDisabled;
      // While Copy selection is pressed it stays enabled, or a selection a
      // phone dropped on the press would cancel the click.
      if (!this.pressing) {
        this.els.copySelection.disabled = plan.copySelectionDisabled;
      }
    }

    syncButtons() {
      if (!this.isOpen) return;
      this.applyButtons(this.viewPlan());
    }

    // Newest text at the bottom: open (and re-snapshot) scrolled to the end,
    // once layout has settled.
    scrollToBottom() {
      const text = this.els.text;
      text.scrollTop = text.scrollHeight;
      this.requestFrame(() =>
        this.requestFrame(() => {
          text.scrollTop = text.scrollHeight;
        }),
      );
    }

    async copy(text) {
      if (!text) return false;
      let ok = false;
      try {
        await this.writeClipboard(text);
        ok = true;
      } catch (err) {
        console.warn("Select text: clipboard write failed:", err);
        ok = false;
      }
      const notice = copyNotice(ok);
      if (typeof this.notify === "function") this.notify(notice);
      return ok;
    }

    // The page behind the sheet takes no focus, tap or reader while it is
    // open; only what this sheet made inert is given back. The toast region
    // stays live: an inert toast could not be dismissed or announced, and a
    // tap on it would fall through to the sheet's own header under it.
    setBackgroundInert(on) {
      if (on) {
        const host = this.root.parentElement;
        this.madeInert = Array.from(host?.children || []).filter(
          (el) =>
            el !== this.root &&
            !el.hasAttribute("inert") &&
            !el.classList?.contains(TOAST_REGION_CLASS),
        );
        for (const el of this.madeInert) el.setAttribute("inert", "");
      } else {
        for (const el of this.madeInert) el.removeAttribute("inert");
        this.madeInert = [];
      }
    }

    onKeyDown(event) {
      // Keys here belong to the sheet: keep the app's document shortcuts
      // (Ctrl+W, tile keys, ...) away. Ctrl+C still copies natively.
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        this.close();
        return;
      }
      if (event.key === "Tab") {
        const items = Array.from(
          this.els.panel.querySelectorAll(FOCUSABLE),
        ).filter((el) => !el.closest("[hidden]"));
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        const active = this.doc.activeElement;
        if (event.shiftKey && (active === first || !this.els.panel.contains(active))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || !this.els.panel.contains(active))) {
          event.preventDefault();
          first.focus();
        }
      }
    }

    open({ targetLabel = "", earlierAvailable = true } = {}) {
      this.build();
      this.earlierAvailable = earlierAvailable !== false;
      const wasOpen = this.isOpen;
      if (!wasOpen) {
        const active = this.doc.activeElement;
        this.previousFocus = active && active !== this.doc.body ? active : null;
      }
      this.els.target.textContent = targetLabel || "";
      this.els.earlier.checked = false;
      this.root.classList.remove("hidden");
      this.root.setAttribute("aria-hidden", "false");
      if (!wasOpen) {
        this.setBackgroundInert(true);
        this.doc.addEventListener("selectionchange", this.onSelectionChange);
      }
      this.refresh();
      // The close button, never a text field: no keyboard pops up.
      this.els.close.focus({ preventScroll: true });
    }

    close({ restoreFocus = true } = {}) {
      if (!this.isOpen) return;
      this.clearSelectionInside();
      this.root.classList.add("hidden");
      this.root.setAttribute("aria-hidden", "true");
      this.doc.removeEventListener("selectionchange", this.onSelectionChange);
      this.setBackgroundInert(false);
      if (this.doc.activeElement && this.root.contains(this.doc.activeElement)) {
        this.doc.activeElement.blur?.();
      }
      this.pressing = false;
      this.pressedSelection = "";
      const previousFocus = this.previousFocus;
      this.previousFocus = null;
      this.onClose?.({ restoreFocus, previousFocus });
    }
  }

  const SelectTextSheetApi = {
    SELECT_TEXT_TEXTS,
    SELECT_TEXT_EARLIER_ROWS,
    planSelectTextView,
    selectionTextInside,
    copyNotice,
    SelectTextSheet,
  };

  if (typeof window !== "undefined") {
    window.SelectTextSheet = SelectTextSheetApi;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = SelectTextSheetApi;
  }
})();
