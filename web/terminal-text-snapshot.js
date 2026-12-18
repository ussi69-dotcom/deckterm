// A plain-text snapshot of what a terminal shows, for the "Select text" sheet
// (web/select-text-sheet.js).
//
// The terminal is drawn on a canvas (WebGL), so a phone's own selection
// handles cannot reach its text. The sheet shows this snapshot instead, as
// ordinary text that the phone can select and copy. It is taken once and
// then holds still: output that arrives later never changes it.
//
// Only xterm's PUBLIC buffer API is read (buffer.active: length, viewportY,
// type, getLine(i) with isWrapped and translateToString), never xterm's
// internals, the DOM or the canvas. Under tmux the page's xterm shows what
// tmux paints, so the snapshot is exactly the rows the person sees now.
//
// Rules:
// - the visible rows start at viewportY (the terminal's own scroll position);
// - a row xterm marks as a wrapped continuation joins the row before it with
//   no line break, so a long line wrapped by the terminal copies as one line;
// - the cell padding at the end of a row is removed; leading spaces and
//   spaces inside a row are kept;
// - blank rows at the bottom of the screen are dropped;
// - "earlier rows" (at most 500) come from xterm's own scrollback above the
//   view, never on the alternate screen (a full-screen app has none);
// - past the size cap the NEWEST text is kept (cut at a line start, never
//   inside a surrogate pair) and truncated is set.
//
// Pure (no DOM) so it is unit-tested in Bun (terminal-text-snapshot.test.js).

(function () {
  const EARLIER_ROWS_MAX = 500;
  // 200,000 UTF-16 units: far more than a phone screen, small enough that a
  // selection in the sheet stays quick.
  const SNAPSHOT_MAX_CHARS = 200000;

  function wholeNumber(value, fallback) {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) ? n : fallback;
  }

  function isLowSurrogate(code) {
    return code >= 0xdc00 && code <= 0xdfff;
  }

  // Keep the newest maxChars units of text. Prefer to start at a line start;
  // when the newest line alone is too long, start inside it, but never on
  // the second half of a surrogate pair (an emoji stays whole or goes).
  function keepNewest(text, maxChars) {
    if (text.length <= maxChars) return { text, truncated: false };
    const from = text.length - maxChars;
    const lineStart = text.indexOf("\n", from === 0 ? 0 : from - 1);
    if (lineStart >= 0 && lineStart + 1 < text.length && lineStart + 1 >= from) {
      return { text: text.slice(lineStart + 1), truncated: true };
    }
    let start = from;
    if (isLowSurrogate(text.charCodeAt(start))) start += 1;
    return { text: text.slice(start), truncated: true };
  }

  /**
   * terminal: { rows, buffer: { active } } (an xterm Terminal, or a stand-in).
   * options.earlierRows: rows of scrollback above the view to add (0..500).
   * options.maxChars: the size cap in UTF-16 units.
   * Returns { text, alternate, earlierRowsIncluded, truncated, empty }.
   */
  function captureTerminalText(terminal, options = {}) {
    const buffer = terminal?.buffer?.active;
    const alternate = buffer?.type === "alternate";
    const result = (text, extra = {}) => ({
      text,
      alternate,
      earlierRowsIncluded: 0,
      truncated: false,
      empty: text.length === 0,
      ...extra,
    });
    if (!buffer || typeof buffer.getLine !== "function") return result("");

    const length = Math.max(0, wholeNumber(buffer.length, 0));
    const rows = Math.max(0, wholeNumber(terminal.rows, 0));
    const viewStart = Math.min(
      length,
      Math.max(0, wholeNumber(buffer.viewportY, 0)),
    );
    const viewEnd = Math.min(length, viewStart + rows);
    const wanted = alternate
      ? 0
      : Math.min(
          EARLIER_ROWS_MAX,
          Math.max(0, wholeNumber(options.earlierRows, 0)),
        );
    const start = Math.max(0, viewStart - wanted);
    const maxChars = Math.max(
      1,
      wholeNumber(options.maxChars, SNAPSHOT_MAX_CHARS),
    );

    const lines = [];
    for (let i = start; i < viewEnd; i += 1) {
      const line = buffer.getLine(i);
      if (!line) continue;
      const next = i + 1 < viewEnd ? buffer.getLine(i + 1) : null;
      // A row that continues on the next one was filled to its last cell:
      // its trailing spaces are real text, so only the last row of a
      // wrapped line loses its padding.
      const text = line.translateToString(!next?.isWrapped);
      if (line.isWrapped && lines.length > 0 && i > start) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();

    const kept = keepNewest(lines.join("\n"), maxChars);
    return result(kept.text, {
      earlierRowsIncluded: viewStart - start,
      truncated: kept.truncated,
    });
  }

  const TerminalTextSnapshot = {
    EARLIER_ROWS_MAX,
    SNAPSHOT_MAX_CHARS,
    captureTerminalText,
    keepNewest,
  };

  if (typeof window !== "undefined") {
    window.TerminalTextSnapshot = TerminalTextSnapshot;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = TerminalTextSnapshot;
  }
})();
