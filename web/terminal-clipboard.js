// The rules between a program's OSC 52 copy and the person's clipboard.
//
// OSC 52 is the escape sequence a program prints to ask the terminal to put
// text on the clipboard ("ESC ] 52 ; c ; <base64> BEL"). DeckTerm passes it on
// on purpose: tmux runs with `set-clipboard on`, so a copy made in a tmux
// inside a DeckTerm terminal (or over ssh) reaches the browser. But what a
// program prints is untrusted (docs/security-model.md, part 8.3): a terminal in
// the background, or a file shown with `cat`, could otherwise replace what the
// person is about to paste somewhere else. So a copy is taken only when:
//
// - the setting "Let programs copy to the clipboard" (terminal.programCopy)
//   is on;
// - it comes from the terminal the person is looking at (the active terminal
//   of a visible page), and not from output replayed after a reconnect;
// - it is at most TERMINAL_COPY_MAX_BYTES once decoded;
// - it is the terminal's first taken copy for TERMINAL_COPY_MIN_SPACING_MS.
//   The same text again inside that time is not a second copy: a program in
//   a tmux prints its own sequence and tmux prints one for its buffer, so one
//   selection arrives twice. The text is already on the clipboard; the repeat
//   is dropped without a notice.
//
// A read request ("?" instead of the text, which would hand the clipboard to
// the program) is never answered. Every taken copy shows one notice (one key,
// so a new one replaces the last); a refused one shows at most one quiet
// notice per terminal per REFUSED_NOTICE_SPACING_MS. Every refusal is counted.
//
// Pure: no DOM, no clipboard. app.js (ClipboardManager.handleTerminalCopy)
// asks decide() and acts on its answer. Design:
// docs/plans/2026-12-12-terminal-clipboard-design.md.

(function () {
  // 200 KiB of text: the same cap DeckTerm's clipboard history keeps per entry.
  // It holds thousands of lines (a copy from a tmux inside a terminal is far
  // smaller), and it stops a program from pushing megabytes into the
  // clipboard or making the page decode them.
  const TERMINAL_COPY_MAX_BYTES = 200 * 1024;
  // The longest base64 text that can decode to TERMINAL_COPY_MAX_BYTES (with
  // its padding); the size rule itself uses decodedSize below.
  const TERMINAL_COPY_MAX_ENCODED = 4 * Math.ceil(TERMINAL_COPY_MAX_BYTES / 3);
  const TERMINAL_COPY_MIN_SPACING_MS = 1000;
  const REFUSED_NOTICE_SPACING_MS = 60_000;
  // The taken-copy notice shares the clipboard's own key (ClipboardManager),
  // so it replaces "Copied" and "Click to copy" instead of stacking.
  const TAKEN_NOTICE_KEY = "clipboard";
  const REFUSED_NOTICE_KEY = "clipboard-refused";
  const TAKEN_NOTICE_MS = 2500;
  const REFUSED_NOTICE_MS = 4000;
  const LABEL_MAX_CHARS = 40;

  const REASONS = Object.freeze([
    "replay",
    "read",
    "off",
    "background",
    "malformed",
    "too_large",
    "empty",
    "rate",
    "repeat",
  ]);

  // Control characters and the characters that reorder or hide text
  // (direction marks and overrides, zero-width joiners).
  const UNSAFE_CHARS =
    /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

  // "c;<base64>" -> { kind: "write", payload } | { kind: "read" } |
  // { kind: "malformed" }. The first field names the selection (c, p, q, s,
  // 0-7 or none); the page has one clipboard, so every selection goes there.
  function parseOsc52(data) {
    if (typeof data !== "string") return { kind: "malformed" };
    const split = data.indexOf(";");
    if (split < 0) return { kind: "malformed" };
    const selection = data.slice(0, split);
    const payload = data.slice(split + 1);
    // "?" asks for the clipboard's content. Base64 never contains "?", so any
    // "?" makes this a read request, and a read request is never answered.
    if (payload.includes("?")) return { kind: "read" };
    if (!/^[cpqs0-7]*$/.test(selection)) return { kind: "malformed" };
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return { kind: "malformed" };
    return { kind: "write", payload };
  }

  // How many bytes a base64 text decodes to, from its length and padding
  // alone (parseOsc52 has already checked the alphabet): every 4 characters
  // carry 3 bytes, a "=" stands for none. No decoding.
  function decodedSize(payload) {
    let padding = 0;
    if (payload.endsWith("==")) padding = 2;
    else if (payload.endsWith("=")) padding = 1;
    return Math.floor(((payload.length - padding) * 3) / 4);
  }

  // base64 -> UTF-8 text, or null when it is not valid base64 or UTF-8.
  function decodeBase64Utf8(payload) {
    try {
      const binary = atob(payload);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return {
        bytes: bytes.length,
        text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      };
    } catch {
      return null;
    }
  }

  // The terminal's name as DeckTerm shows it (its folder), as plain short text.
  function cleanTerminalLabel(label) {
    const text =
      typeof label === "string" ? label.replace(UNSAFE_CHARS, "").trim() : "";
    if (!text) return "a terminal";
    const chars = Array.from(text);
    return chars.length > LABEL_MAX_CHARS
      ? chars.slice(0, LABEL_MAX_CHARS).join("")
      : text;
  }

  function formatCount(n) {
    return Number(n).toLocaleString("en-US");
  }

  function takenNotice(label, chars) {
    return {
      key: TAKEN_NOTICE_KEY,
      kind: "success",
      title: `Terminal “${label}” copied ${formatCount(chars)} ${chars === 1 ? "character" : "characters"} to your clipboard`,
      timeoutMs: TAKEN_NOTICE_MS,
    };
  }

  // The browser refused the write (the page did not have the focus): the
  // person can still take the copy with one click on the notice's Copy.
  function pendingNotice(label, chars) {
    return {
      key: TAKEN_NOTICE_KEY,
      kind: "info",
      title: `Terminal “${label}” wants to copy ${formatCount(chars)} ${chars === 1 ? "character" : "characters"}: press Copy to take it`,
    };
  }

  // The quiet notice of a refused copy; null for refusals that say nothing.
  function refusedNotice(reason, label, tries) {
    let title = "";
    let body = "";
    if (reason === "background") {
      title = `Terminal “${label}” tried to copy to your clipboard`;
      body =
        tries > 1
          ? `Only the terminal you are looking at may copy. Nothing was copied (${formatCount(tries)} tries).`
          : "Only the terminal you are looking at may copy. Nothing was copied.";
    } else if (reason === "read") {
      title = `Terminal “${label}” asked to read your clipboard`;
      body = "DeckTerm never answers that: the program got nothing.";
    } else if (reason === "off") {
      title = "Copying from programs is turned off";
      body = `Terminal “${label}” tried to copy. Turn it on in Settings, Terminal.`;
    } else if (reason === "too_large") {
      title = `Terminal “${label}” tried to copy more than 200 KB`;
      body = "Nothing was copied. A program may copy at most 200 KB at a time.";
    } else if (reason === "rate") {
      title = `Terminal “${label}” copies more than once a second`;
      body = "This copy was not taken. Wait a second and copy again.";
    } else {
      return null;
    }
    return {
      key: REFUSED_NOTICE_KEY,
      kind: "info",
      title,
      body,
      timeoutMs: REFUSED_NOTICE_MS,
    };
  }

  // Output replayed after a reconnect is old output (check 1 of decide). Each
  // replay gets a number on the terminal's record; the end of a replay (the
  // callback of an empty write, which runs once xterm.js has parsed the
  // replay) clears the mark only when no newer replay started meanwhile
  // (review point 2).
  function beginReplay(record) {
    record.clipboardReplaySeq = (record.clipboardReplaySeq || 0) + 1;
    record.clipboardReplaying = true;
    return record.clipboardReplaySeq;
  }

  function endReplay(record, replay) {
    if (record.clipboardReplaySeq === replay) record.clipboardReplaying = false;
  }

  function createTerminalCopyGate({ now = () => Date.now() } = {}) {
    const lastTakenAt = new Map();
    // The base64 text of each terminal's last taken copy, as it arrived.
    const lastTakenPayload = new Map();
    const lastNoticeAt = new Map();
    const triesSinceNotice = new Map();
    const counts = { taken: 0 };
    for (const reason of REASONS) counts[reason] = 0;

    function drop(reason, terminalId, label, { notify }) {
      counts[reason] += 1;
      let notice = null;
      const template = refusedNotice(reason, label, 1);
      if (template) {
        const tries = (triesSinceNotice.get(terminalId) || 0) + 1;
        triesSinceNotice.set(terminalId, tries);
        const last = lastNoticeAt.get(terminalId);
        const at = now();
        if (
          notify &&
          (last === undefined || at - last >= REFUSED_NOTICE_SPACING_MS)
        ) {
          lastNoticeAt.set(terminalId, at);
          triesSinceNotice.set(terminalId, 0);
          notice = refusedNotice(reason, label, tries);
        }
      }
      return { action: "drop", reason, notice };
    }

    /**
     * One OSC 52 sequence from one terminal.
     * @param {object} input
     * @param {string} input.terminalId the terminal the sequence came from
     * @param {unknown} input.data what follows "52;" in the sequence
     * @param {string} [input.label] the terminal's name as DeckTerm shows it
     * @param {boolean} input.enabled the terminal.programCopy setting
     * @param {string|null} input.focusedTerminalId the terminal the person is
     *   looking at (null while the page is hidden)
     * @param {boolean} [input.replaying] the output is a reconnect replay
     */
    function decide({
      terminalId,
      data,
      label,
      enabled,
      focusedTerminalId,
      replaying = false,
    }) {
      const id = typeof terminalId === "string" ? terminalId : "";
      const name = cleanTerminalLabel(label);
      const focused =
        id !== "" && typeof focusedTerminalId === "string" && focusedTerminalId === id;
      const parsed = parseOsc52(data);
      if (replaying) return drop("replay", id, name, { notify: false });
      if (parsed.kind === "read") return drop("read", id, name, { notify: true });
      if (enabled !== true) return drop("off", id, name, { notify: focused });
      if (!focused) return drop("background", id, name, { notify: true });
      if (parsed.kind !== "write") return drop("malformed", id, name, { notify: false });
      // Size and rate before any decoding (review point 7): a large copy, or
      // a flood of them inside the closed second, costs no decoding.
      if (decodedSize(parsed.payload) > TERMINAL_COPY_MAX_BYTES) {
        return drop("too_large", id, name, { notify: true });
      }
      const at = now();
      const last = lastTakenAt.get(id);
      if (last !== undefined && at - last < TERMINAL_COPY_MIN_SPACING_MS) {
        // The copy that was just taken, arriving once more (see the head of
        // this file): nothing to write and nothing to say. Compared as it
        // arrived, so it costs no decoding either.
        if (parsed.payload === lastTakenPayload.get(id)) {
          counts.repeat += 1;
          return { action: "drop", reason: "repeat", notice: null };
        }
        return drop("rate", id, name, { notify: true });
      }
      const decoded = decodeBase64Utf8(parsed.payload);
      if (!decoded) return drop("malformed", id, name, { notify: false });
      // Kept as a second check on what was really decoded.
      if (decoded.bytes > TERMINAL_COPY_MAX_BYTES) {
        return drop("too_large", id, name, { notify: true });
      }
      if (decoded.text === "") return drop("empty", id, name, { notify: false });
      lastTakenAt.set(id, at);
      lastTakenPayload.set(id, parsed.payload);
      counts.taken += 1;
      const chars = Array.from(decoded.text).length;
      return {
        action: "write",
        text: decoded.text,
        chars,
        label: name,
        notice: takenNotice(name, chars),
      };
    }

    return {
      decide,
      /** How many copies were taken, and how many were dropped for each reason. */
      counts: () => ({ ...counts }),
      /** A terminal was closed: forget its spacing and notice state. */
      forget(terminalId) {
        lastTakenAt.delete(terminalId);
        lastTakenPayload.delete(terminalId);
        lastNoticeAt.delete(terminalId);
        triesSinceNotice.delete(terminalId);
      },
    };
  }

  const TerminalClipboard = {
    TERMINAL_COPY_MAX_BYTES,
    TERMINAL_COPY_MAX_ENCODED,
    TERMINAL_COPY_MIN_SPACING_MS,
    REFUSED_NOTICE_SPACING_MS,
    TAKEN_NOTICE_KEY,
    REFUSED_NOTICE_KEY,
    parseOsc52,
    cleanTerminalLabel,
    takenNotice,
    pendingNotice,
    refusedNotice,
    createTerminalCopyGate,
    beginReplay,
    endReplay,
  };

  if (typeof window !== "undefined") {
    window.TerminalClipboard = TerminalClipboard;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = TerminalClipboard;
  }
})();
