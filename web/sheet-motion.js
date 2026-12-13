// Phone sheets open and close with a short slide (look slice 15, design
// docs/plans/2026-12-12-session-signals-look-design.md, section 5.2, row
// "Phone request"): the sheet slides up from the bottom while its scrim fades
// in, and on close it slides back down while the scrim fades out. No drag.
//
// A sheet is hidden with the `hidden` class (display: none), which cannot
// animate out. So on close the caller still adds `hidden` at once (every
// check of "is this sheet open?" and every test sees it closed straight away)
// and this module keeps the sheet drawn a little longer with a second class,
// `is-leaving`, while its leave animation plays:
//
// - the leaving sheet gets `inert` at once: it takes no tap, no key and no
//   focus, so the terminal under it takes the very next tap and keystroke;
// - the leave always ends on a timer, never on animationend or
//   transitionend (a hidden tab, reduced motion, a display change or an
//   interrupted animation can swallow those events);
// - opening the same sheet again during its leave cancels the leave and
//   shows the sheet in its open place at once (no second entry, no flicker);
// - with reduced motion, in a hidden tab, or where the stylesheet gives the
//   sheet no leave animation (a desktop, a sheet inside a window), the sheet
//   goes at once, as before.
//
// Where a sheet moves, and for how long, is decided only by the stylesheet
// (the motion tokens in styles.css): the leave lasts as long as the
// animation the stylesheet gives the sheet's panel while it carries
// `is-leaving`. planSheetMotion and leaveDurationMs are pure and unit-tested
// in sheet-motion.test.js; sheetEnter and sheetLeave are the browser part.

(function () {
  const SHEET_LEAVING_CLASS = "is-leaving";
  // Set on a sheet that was opened again during its leave: the stylesheet
  // then skips the entry animation, so the sheet does not jump down and
  // slide up a second time. Removed when the sheet next starts to leave.
  const SHEET_RESUMED_ATTRIBUTE = "data-sheet-resumed";
  // A leave never holds a sheet longer than this, whatever the stylesheet says.
  const SHEET_LEAVE_MAX_MS = 1000;
  // The timer fires two frames after the animation's end, so its last frame
  // (the sheet below the screen, the scrim clear) is drawn before the sheet
  // is hidden.
  const SHEET_LEAVE_END_MARGIN_MS = 34;

  /**
   * What happens to a sheet. `state` is "closed", "open" or "leaving";
   * `event` is "open", "close" or "leave-end" (the leave timer fired).
   * Returns the next state and the action the browser part performs:
   *   "enter"        show it (the stylesheet plays the entry);
   *   "cancel-leave" stop the leave, show it in its open place at once;
   *   "leave"        keep it drawn, inert, for `ms`, then hide it;
   *   "hide-now"     hide it at once (no leave animation);
   *   "finish-leave" the leave is over: hide it for good;
   *   "none"         nothing to do.
   */
  function planSheetMotion(state, event, options = {}) {
    const {
      reducedMotion = false,
      documentHidden = false,
      leaveMs = 0,
    } = options;
    if (event === "open") {
      if (state === "leaving") return { state: "open", action: "cancel-leave" };
      if (state === "closed") return { state: "open", action: "enter" };
      return { state: "open", action: "none" };
    }
    if (event === "close") {
      // Closing twice keeps the one leave (and its one timer) running.
      if (state === "leaving") return { state: "leaving", action: "none" };
      if (state !== "open") return { state: "closed", action: "none" };
      const ms = Number(leaveMs);
      if (reducedMotion || documentHidden || !Number.isFinite(ms) || ms <= 0) {
        return { state: "closed", action: "hide-now" };
      }
      return {
        state: "leaving",
        action: "leave",
        ms: Math.min(ms, SHEET_LEAVE_MAX_MS) + SHEET_LEAVE_END_MARGIN_MS,
      };
    }
    if (event === "leave-end") {
      // A late timer of a leave that was cancelled changes nothing.
      if (state === "leaving") return { state: "closed", action: "finish-leave" };
      return { state, action: "none" };
    }
    return { state, action: "none" };
  }

  // "0.16s" or "160ms" to milliseconds; anything else is 0.
  function timeToMs(value) {
    const match = /^\s*(-?\d*\.?\d+)(ms|s)\s*$/.exec(String(value ?? ""));
    if (!match) return 0;
    const n = Number(match[1]) * (match[2] === "s" ? 1000 : 1);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  // The longest animation (duration plus delay) in a computed style, in ms;
  // 0 when its animation-name is "none". Lists repeat as CSS repeats them.
  function leaveDurationMs(style) {
    if (!style) return 0;
    const names = String(style.animationName ?? "none").split(",").map((s) => s.trim());
    const durations = String(style.animationDuration ?? "0s").split(",");
    const delays = String(style.animationDelay ?? "0s").split(",");
    let longest = 0;
    names.forEach((name, i) => {
      if (!name || name === "none") return;
      const duration = timeToMs(durations[i % durations.length]);
      const delay = Math.max(0, timeToMs(delays[i % delays.length]));
      longest = Math.max(longest, duration + delay);
    });
    return longest;
  }

  // The one source for reduced motion (web/reduced-motion.js): the page's
  // global in the browser, the module itself in a unit test.
  function resolveReducedMotion() {
    if (typeof window !== "undefined" && window.ReducedMotion) {
      return window.ReducedMotion;
    }
    if (typeof require !== "undefined") {
      try {
        return require("./reduced-motion.js");
      } catch {
        // fall through
      }
    }
    return null;
  }

  // --- Browser part ---------------------------------------------------------

  function leaving(root) {
    return Boolean(root?.classList?.contains(SHEET_LEAVING_CLASS));
  }

  function endLeave(root) {
    if (root._sheetLeaveTimer) clearTimeout(root._sheetLeaveTimer);
    root._sheetLeaveTimer = null;
    root.classList.remove(SHEET_LEAVING_CLASS);
    root.removeAttribute("inert");
  }

  /**
   * Call where a sheet is shown (right after its `hidden` class goes).
   * `wasHidden`: the sheet was closed (or leaving) before this call.
   */
  function sheetEnter(root, { wasHidden = true } = {}) {
    if (!root?.classList) return "none";
    const state = leaving(root) ? "leaving" : wasHidden ? "closed" : "open";
    const plan = planSheetMotion(state, "open");
    if (plan.action === "cancel-leave") {
      endLeave(root);
      root.setAttribute(SHEET_RESUMED_ATTRIBUTE, "");
    }
    return plan.action;
  }

  /**
   * Call where a sheet is closed, after its `hidden` class was added and
   * focus was moved where it goes today. `panel` is the element whose leave
   * animation sets the length (the sheet's box); `wasOpen` whether the sheet
   * was shown before this close.
   */
  function sheetLeave(root, { panel = null, wasOpen = true, win = null } = {}) {
    if (!root?.classList) return "none";
    const view = win || (typeof window !== "undefined" ? window : null);
    const state = leaving(root) ? "leaving" : wasOpen ? "open" : "closed";
    // Reduced motion (look slice 16): the root element's class "still"
    // (web/reduced-motion.js). The sheet is then hidden at once.
    const reducedMotion = Boolean(
      resolveReducedMotion()?.isStill({ doc: root.ownerDocument ?? null, view }),
    );
    const documentHidden = Boolean(root.ownerDocument?.hidden);
    let leaveMs = 0;
    if (state === "open" && !reducedMotion && !documentHidden) {
      // Ask the stylesheet: does this sheet, here and now, have a leave?
      root.removeAttribute(SHEET_RESUMED_ATTRIBUTE);
      root.classList.add(SHEET_LEAVING_CLASS);
      const box = panel || root;
      leaveMs = leaveDurationMs(view?.getComputedStyle?.(box));
    }
    const plan = planSheetMotion(state, "close", {
      reducedMotion,
      documentHidden,
      leaveMs,
    });
    if (plan.action === "leave") {
      root.setAttribute("inert", "");
      root._sheetLeaveTimer = setTimeout(() => {
        const end = planSheetMotion(leaving(root) ? "leaving" : "closed", "leave-end");
        if (end.action === "finish-leave") endLeave(root);
      }, plan.ms);
    } else if (plan.action === "hide-now") {
      root.removeAttribute(SHEET_RESUMED_ATTRIBUTE);
      endLeave(root);
    }
    return plan.action;
  }

  const SheetMotion = {
    SHEET_LEAVING_CLASS,
    SHEET_RESUMED_ATTRIBUTE,
    SHEET_LEAVE_MAX_MS,
    SHEET_LEAVE_END_MARGIN_MS,
    planSheetMotion,
    leaveDurationMs,
    timeToMs,
    sheetEnter,
    sheetLeave,
  };

  if (typeof window !== "undefined") {
    window.SheetMotion = SheetMotion;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = SheetMotion;
  }
})();
