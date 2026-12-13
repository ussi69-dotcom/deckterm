// Reduced motion in one place (look slice 16, design
// docs/plans/2026-12-12-session-signals-look-design.md, section 5.4).
//
// The system setting "reduce motion" (the media query
// `(prefers-reduced-motion: reduce)`) is the only switch; DeckTerm has no
// setting of its own for it (open point 5 of the design). This script mirrors
// that setting as the class `still` on the root element (<html>) and keeps
// it in step when the setting changes while the page is open. Everything
// else reads that one class:
//
// - web/styles.css, section "REDUCED MOTION, IN ONE PLACE": every animation
//   and transition jumps to its final state under `html.still` (and, for a
//   page whose script did not run, under the media query itself);
// - web/toast-service.js and web/sheet-motion.js: a toast is removed at once
//   and its neighbours do not glide, a phone sheet is hidden at once;
// - web/app.js: the terminal cursor never blinks while the class is set, and
//   when it goes the cursor does again what the program in the terminal last
//   asked for; a scroll into view jumps instead of gliding.
//
// It loads in <head> without defer, so the class is set before the page is
// first drawn. The page's content security policy allows only scripts from
// this site (script-src 'self'), so this is a file, never an inline script.
//
// prefersReducedMotion, applyStill, isStill, createStillWatcher,
// scrollBehavior, blinkWishFromCsi and cursorBlinkFor are pure (they take the
// window, the element or the values they work on) and unit-tested in
// reduced-motion.test.js; the last lines start the watcher for this page.

(function () {
  const STILL_CLASS = "still";
  const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

  // The media query list for the setting, or null (no matchMedia, or it threw).
  function reducedMotionList(view) {
    try {
      return view?.matchMedia?.(REDUCED_MOTION_QUERY) ?? null;
    } catch {
      return null;
    }
  }

  // Does this window ask for reduced motion? A window without matchMedia: no.
  function prefersReducedMotion(view) {
    return Boolean(reducedMotionList(view)?.matches);
  }

  // Sets or clears the class on `root`; returns the value it set.
  function applyStill(root, still) {
    const on = Boolean(still);
    if (root?.classList) {
      if (on) root.classList.add(STILL_CLASS);
      else root.classList.remove(STILL_CLASS);
    }
    return on;
  }

  // Is the page still? The root element's class is the one source. Only when
  // there is no page root to read (a stand-in in a unit test) does the answer
  // come from the window's setting.
  function isStill({ doc, view } = {}) {
    const page = doc === undefined ? defaultDocument() : doc;
    const root = page?.documentElement;
    if (root?.classList) return root.classList.contains(STILL_CLASS);
    return prefersReducedMotion(view === undefined ? defaultWindow() : view);
  }

  // Sets the class on `root` from the window's setting now and on every change
  // of it. subscribe(fn) calls fn(still) after each real change; stop() ends
  // the watch. An old browser's MediaQueryList has addListener only.
  function createStillWatcher({ view, root } = {}) {
    const list = reducedMotionList(view);
    const listeners = new Set();
    let still = applyStill(root, Boolean(list?.matches));
    const sync = () => {
      const next = Boolean(list?.matches);
      applyStill(root, next);
      if (next === still) return;
      still = next;
      for (const fn of [...listeners]) {
        try {
          fn(still);
        } catch (err) {
          console.warn("[reduced-motion] a listener failed", err);
        }
      }
    };
    if (typeof list?.addEventListener === "function") {
      list.addEventListener("change", sync);
    } else if (typeof list?.addListener === "function") {
      list.addListener(sync);
    }
    return {
      isStill: () => still,
      subscribe(fn) {
        if (typeof fn !== "function") return () => {};
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      stop() {
        if (typeof list?.removeEventListener === "function") {
          list.removeEventListener("change", sync);
        } else if (typeof list?.removeListener === "function") {
          list.removeListener(sync);
        }
        listeners.clear();
      },
    };
  }

  // The `behavior` for scrollIntoView and scrollTo: a jump while still.
  function scrollBehavior(still) {
    return still ? "auto" : "smooth";
  }

  // The terminal cursor (design open point 6). A program in the terminal
  // decides whether its cursor blinks, with the standard sequences that
  // xterm.js applies to its cursorBlink option: DECSET 12 (ESC [ ? 12 h,
  // blink), DECRST 12 (ESC [ ? 12 l, steady; tmux sends it as part of its
  // "normal cursor" sequence) and DECSCUSR (ESC [ Ps SP q, a cursor shape:
  // odd Ps and 0 blink, even Ps do not). blinkWishFromCsi reads what one such
  // sequence asks for (true or false), or undefined when it says nothing about
  // blinking; params are the sequence's numbers as xterm.js passes them.
  function blinkWishFromCsi(kind, params) {
    const numbers = (Array.isArray(params) ? params : []).map((p) =>
      Array.isArray(p) ? p[0] : p,
    );
    if (kind === "decset" && numbers.includes(12)) return true;
    if (kind === "decrst" && numbers.includes(12)) return false;
    if (kind === "decscusr") return (Number(numbers[0]) || 1) % 2 === 1;
    return undefined;
  }

  // What a terminal's cursorBlink option should be: never blinking while
  // still; otherwise what the program last asked for (blinking until it says).
  function cursorBlinkFor({ still = false, wish } = {}) {
    if (still) return false;
    return wish !== false;
  }

  function defaultDocument() {
    return typeof document !== "undefined" ? document : null;
  }

  function defaultWindow() {
    return typeof window !== "undefined" ? window : null;
  }

  // --- This page --------------------------------------------------------------

  let pageWatcher = null;
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    pageWatcher = createStillWatcher({
      view: window,
      root: document.documentElement,
    });
  }

  const ReducedMotion = {
    STILL_CLASS,
    REDUCED_MOTION_QUERY,
    prefersReducedMotion,
    applyStill,
    isStill,
    createStillWatcher,
    scrollBehavior,
    blinkWishFromCsi,
    cursorBlinkFor,
    // This page: is it still now, and tell me when that changes.
    pageIsStill: () => isStill({}),
    onPageChange: (fn) => (pageWatcher ? pageWatcher.subscribe(fn) : () => {}),
    pageScrollBehavior: () => scrollBehavior(isStill({})),
  };

  if (typeof window !== "undefined") {
    window.ReducedMotion = ReducedMotion;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = ReducedMotion;
  }
})();
