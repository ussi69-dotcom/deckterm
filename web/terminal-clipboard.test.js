// What a program prints into a terminal is untrusted (security model, part
// 8.3). One thing it can print is OSC 52, the escape sequence that asks the
// terminal to put text on the clipboard; a tmux running inside a DeckTerm
// terminal uses it for its copies. These tests check the rules the page puts
// in front of the clipboard (web/terminal-clipboard.js, design
// docs/plans/2026-12-12-terminal-clipboard-design.md), without a browser.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  TERMINAL_COPY_MAX_BYTES,
  TERMINAL_COPY_MIN_SPACING_MS,
  REFUSED_NOTICE_SPACING_MS,
  TAKEN_NOTICE_KEY,
  REFUSED_NOTICE_KEY,
  parseOsc52,
  cleanTerminalLabel,
  createTerminalCopyGate,
  pendingNotice,
  beginReplay,
  endReplay,
} from "./terminal-clipboard";
import { SETTINGS_SCHEMA, defaultsOf } from "./settings-schema";
import FeatureGuide from "./feature-guide";

const appSource = readFileSync(new URL("./app.js", import.meta.url), "utf8");

// OSC 52 as tmux and other programs send it: "c;" and the text in base64.
const osc52 = (text, selection = "c") =>
  selection + ";" + Buffer.from(text, "utf8").toString("base64");

// A gate with a clock the test drives.
function gateAt(start = 1_000_000) {
  let now = start;
  const gate = createTerminalCopyGate({ now: () => now });
  return {
    gate,
    advance(ms) {
      now += ms;
    },
    copy(data, options = {}) {
      return gate.decide({
        terminalId: "t1",
        label: "proj",
        enabled: true,
        focusedTerminalId: "t1",
        replaying: false,
        data,
        ...options,
      });
    },
  };
}

test("a copy from the terminal the person is looking at is taken, with one notice that names the terminal and the count", () => {
  const { copy } = gateAt();
  const decision = copy(osc52("hello wörld"));
  expect(decision.action).toBe("write");
  expect(decision.text).toBe("hello wörld");
  expect(decision.chars).toBe(11);
  expect(decision.notice).toEqual({
    key: TAKEN_NOTICE_KEY,
    kind: "success",
    title: "Terminal “proj” copied 11 characters to your clipboard",
    timeoutMs: 2500,
  });
  // One character, and a large count with thousands separators.
  const one = gateAt().copy(osc52("x"));
  expect(one.notice.title).toBe("Terminal “proj” copied 1 character to your clipboard");
  const many = gateAt().copy(osc52("y".repeat(12345)));
  expect(many.notice.title).toBe(
    "Terminal “proj” copied 12,345 characters to your clipboard",
  );
  // Every selection a program may name goes to the one clipboard the page has.
  for (const selection of ["", "p", "s", "0", "cp"]) {
    expect(gateAt().copy(osc52("a", selection)).action).toBe("write");
  }
});

test("a copy from a terminal the person is not looking at is dropped and counted, with at most one quiet notice per terminal per minute", () => {
  const { gate, copy, advance } = gateAt();
  const first = copy(osc52("secret"), { focusedTerminalId: "t2" });
  expect(first.action).toBe("drop");
  expect(first.reason).toBe("background");
  expect(first.text).toBeUndefined();
  expect(first.notice).toEqual({
    key: REFUSED_NOTICE_KEY,
    kind: "info",
    title: "Terminal “proj” tried to copy to your clipboard",
    body: "Only the terminal you are looking at may copy. Nothing was copied.",
    timeoutMs: 4000,
  });
  // A hidden page has no terminal in view: dropped the same way.
  advance(1_000);
  const hidden = copy(osc52("secret"), { focusedTerminalId: null });
  expect(hidden.reason).toBe("background");
  expect(hidden.notice).toBeNull();
  advance(REFUSED_NOTICE_SPACING_MS - 2_000);
  expect(copy(osc52("secret"), { focusedTerminalId: "t2" }).notice).toBeNull();
  // A minute after the last notice: one more, which says how often it tried.
  advance(1_000);
  const again = copy(osc52("secret"), { focusedTerminalId: "t2" });
  expect(again.notice.body).toBe(
    "Only the terminal you are looking at may copy. Nothing was copied (3 tries).",
  );
  // Another terminal has its own minute.
  const other = gate.decide({
    terminalId: "t3",
    label: "other",
    enabled: true,
    focusedTerminalId: "t2",
    replaying: false,
    data: osc52("x"),
  });
  expect(other.notice.title).toBe("Terminal “other” tried to copy to your clipboard");
  expect(gate.counts()).toMatchObject({ background: 5, taken: 0 });
});

test("two copies within a second from one terminal: the second is dropped; after a second the next is taken", () => {
  const { gate, copy, advance } = gateAt();
  expect(copy(osc52("one")).action).toBe("write");
  advance(TERMINAL_COPY_MIN_SPACING_MS - 1);
  const second = copy(osc52("two"));
  expect(second.action).toBe("drop");
  expect(second.reason).toBe("rate");
  expect(second.notice).toEqual({
    key: REFUSED_NOTICE_KEY,
    kind: "info",
    title: "Terminal “proj” copies more than once a second",
    body: "This copy was not taken. Wait a second and copy again.",
    timeoutMs: 4000,
  });
  // A dropped copy does not move the second on.
  advance(1);
  const third = copy(osc52("three"));
  expect(third.action).toBe("write");
  expect(third.text).toBe("three");
  expect(TERMINAL_COPY_MIN_SPACING_MS).toBe(1_000);
  expect(gate.counts()).toMatchObject({ taken: 2, rate: 1 });
});

test("the same text twice within a second is one copy that arrived twice: the second is dropped without a notice", () => {
  // A program inside tmux prints its own OSC 52 and tmux prints one for its
  // buffer: one selection, two identical sequences a few milliseconds apart.
  const { gate, copy, advance } = gateAt();
  const first = copy(osc52("the selected line"));
  expect(first.action).toBe("write");
  advance(5);
  const again = copy(osc52("the selected line"));
  expect(again).toEqual({ action: "drop", reason: "repeat", notice: null });
  // Any number of them, and under any selection name: still nothing to say.
  advance(5);
  expect(copy(osc52("the selected line", "p"))).toEqual({ action: "drop", reason: "repeat", notice: null });
  // Another text inside the same second is a second copy: refused, with the notice.
  advance(5);
  const other = copy(osc52("something else"));
  expect(other.reason).toBe("rate");
  expect(other.notice.title).toBe("Terminal “proj” copies more than once a second");
  // After the second the same text is a new copy again (the person copied it again).
  advance(TERMINAL_COPY_MIN_SPACING_MS);
  const later = copy(osc52("the selected line"));
  expect(later.action).toBe("write");
  expect(later.notice.title).toBe("Terminal “proj” copied 17 characters to your clipboard");
  // Each terminal has its own last copy: the same text from another terminal
  // in view is that terminal's first copy.
  const elsewhere = gate.decide({
    terminalId: "t2",
    label: "other",
    enabled: true,
    focusedTerminalId: "t2",
    replaying: false,
    data: osc52("the selected line"),
  });
  expect(elsewhere.action).toBe("write");
  // A closed terminal's last copy is forgotten with it.
  gate.forget("t2");
  expect(gate.counts()).toMatchObject({ taken: 3, repeat: 2, rate: 1 });
});

test("a copy larger than the bound is refused before it is decoded", () => {
  expect(TERMINAL_COPY_MAX_BYTES).toBe(200 * 1024);
  const { gate, copy, advance } = gateAt();
  const atBound = copy(osc52("a".repeat(TERMINAL_COPY_MAX_BYTES)));
  expect(atBound.action).toBe("write");
  expect(atBound.chars).toBe(TERMINAL_COPY_MAX_BYTES);
  advance(2_000);
  const over = copy(osc52("a".repeat(TERMINAL_COPY_MAX_BYTES + 1)));
  expect(over.action).toBe("drop");
  expect(over.reason).toBe("too_large");
  expect(over.notice).toEqual({
    key: REFUSED_NOTICE_KEY,
    kind: "info",
    title: "Terminal “proj” tried to copy more than 200 KB",
    body: "Nothing was copied. A program may copy at most 200 KB at a time.",
    timeoutMs: 4000,
  });
  // Many megabytes are refused by their length alone: nothing is decoded.
  advance(2_000);
  const huge = copy("c;" + "QUFB".repeat(3_000_000));
  expect(huge.reason).toBe("too_large");
  // The bound counts bytes: 200 KB of three-byte characters is refused too.
  advance(2_000);
  expect(copy(osc52("€".repeat(70_000))).reason).toBe("too_large");
  expect(gate.counts()).toMatchObject({ taken: 1, too_large: 3 });
});

test("a read request is never answered: no text comes back, whatever the selection or the setting", () => {
  for (const data of ["c;?", "p;?", ";?", "s0;?", "c;?\u0007", "c;QUFB?"]) {
    expect(parseOsc52(data)).toEqual({ kind: "read" });
    for (const enabled of [true, false]) {
      const { copy } = gateAt();
      const decision = copy(data, { enabled });
      expect(decision.action).toBe("drop");
      expect(decision.reason).toBe("read");
      expect("text" in decision).toBe(false);
    }
  }
  const { gate, copy, advance } = gateAt();
  expect(copy("c;?").notice).toEqual({
    key: REFUSED_NOTICE_KEY,
    kind: "info",
    title: "Terminal “proj” asked to read your clipboard",
    body: "DeckTerm never answers that: the program got nothing.",
    timeoutMs: 4000,
  });
  // A read from a terminal in the background is noticed too, once a minute.
  advance(1_000);
  expect(copy("c;?", { focusedTerminalId: "t2" }).notice).toBeNull();
  expect(gate.counts().read).toBe(2);
});

test("with the setting off every copy is dropped, and only the terminal in view says why, once a minute", () => {
  const { gate, copy, advance } = gateAt();
  const focused = copy(osc52("hello"), { enabled: false });
  expect(focused.action).toBe("drop");
  expect(focused.reason).toBe("off");
  expect(focused.notice).toEqual({
    key: REFUSED_NOTICE_KEY,
    kind: "info",
    title: "Copying from programs is turned off",
    body: "Terminal “proj” tried to copy. Turn it on in Settings, Terminal.",
    timeoutMs: 4000,
  });
  advance(5_000);
  expect(copy(osc52("hello"), { enabled: false }).notice).toBeNull();
  advance(REFUSED_NOTICE_SPACING_MS);
  const background = copy(osc52("hello"), {
    enabled: false,
    focusedTerminalId: "t2",
  });
  expect(background.reason).toBe("off");
  expect(background.notice).toBeNull();
  expect(gate.counts()).toMatchObject({ off: 3, taken: 0 });
});

test("output replayed after a reconnect never copies, and says nothing", () => {
  const { gate, copy } = gateAt();
  const replayed = copy(osc52("old copy"), { replaying: true });
  expect(replayed.action).toBe("drop");
  expect(replayed.reason).toBe("replay");
  expect(replayed.notice).toBeNull();
  expect(copy("c;?", { replaying: true }).reason).toBe("replay");
  expect(gate.counts().replay).toBe(2);
});

test("an empty, malformed or non-UTF-8 copy is dropped quietly; an empty one never clears the clipboard", () => {
  const { gate, copy, advance } = gateAt();
  for (const data of [
    "c;", // empty: xterm would clear the selection
    "nonsense",
    "x;QUFB", // not a selection name
    "c;QU FB",
    "c;%%%",
    "c;/w==", // the byte 0xFF is not UTF-8
    42,
    null,
  ]) {
    const decision = copy(data);
    expect(decision.action).toBe("drop");
    expect(["empty", "malformed"]).toContain(decision.reason);
    expect(decision.notice).toBeNull();
    advance(2_000);
  }
  expect(gate.counts()).toMatchObject({ empty: 1, malformed: 7, taken: 0 });
});

test("the terminal's name in a notice is plain, short text", () => {
  expect(cleanTerminalLabel("proj")).toBe("proj");
  expect(cleanTerminalLabel("a\u202ebc\u0007d\nx")).toBe("abcdx");
  expect(cleanTerminalLabel("")).toBe("a terminal");
  expect(cleanTerminalLabel(null)).toBe("a terminal");
  expect(Array.from(cleanTerminalLabel("z".repeat(100))).length).toBe(40);
  const { copy } = gateAt();
  expect(copy(osc52("a"), { label: "<b>\u202eevil" }).notice.title).toBe(
    "Terminal “<b>evil” copied 1 character to your clipboard",
  );
});

test("when the browser refuses the write, the notice offers the copy with the same count", () => {
  const { copy } = gateAt();
  const decision = copy(osc52("abc"));
  expect(decision.label).toBe("proj");
  expect(pendingNotice(decision.label, decision.chars)).toEqual({
    key: TAKEN_NOTICE_KEY,
    kind: "info",
    title: "Terminal “proj” wants to copy 3 characters: press Copy to take it",
  });
});

test("forget() drops a closed terminal's spacing and notice state", () => {
  const { gate, copy } = gateAt();
  expect(copy(osc52("a")).action).toBe("write");
  gate.forget("t1");
  expect(copy(osc52("b")).action).toBe("write");
});

test("one setting turns copies from programs off; it is on by default and says what is lost", () => {
  const def = SETTINGS_SCHEMA.find((d) => d.key === "terminal.programCopy");
  expect(def).toBeDefined();
  expect(def.type).toBe("toggle");
  expect(def.category).toBe("Terminal");
  expect(def.default).toBe(true);
  expect(defaultsOf(SETTINGS_SCHEMA)["terminal.programCopy"]).toBe(true);
  expect(def.description).toContain("the terminal you are looking at");
  expect(def.description).toContain("tmux");
  expect(def.searchText).toContain("osc 52");
});

test("Help's What's what has one plain line for copies from programs", () => {
  const text = FeatureGuide.describeAction("terminal-copy");
  expect(text).toBe(
    "A program in the terminal you are looking at may copy text to your clipboard; each copy shows a notice",
  );
  expect(text.length).toBeLessThanOrEqual(FeatureGuide.MAX_DESCRIPTION_LENGTH);
  expect(FeatureGuide.buildWhatsWhat([]).map((row) => row.title)).toContain(
    "Copy from programs",
  );
});

// Review point 7 (round 3): nothing is decoded before the size rule and the
// one-a-second rule have spoken. The decoder is counted through atob, which
// the module's base64 decoding goes through.
function countAtob(fn) {
  const real = globalThis.atob;
  let calls = 0;
  globalThis.atob = (value) => {
    calls += 1;
    return real(value);
  };
  try {
    fn();
  } finally {
    globalThis.atob = real;
  }
  return calls;
}

test("the decoded size comes from the length and the padding: 273,068 characters without padding (204,801 bytes) are refused undecoded", () => {
  const { gate, copy } = gateAt();
  const exact = "QUFB".repeat(68_267); // 273,068 characters, decodes to 204,801 bytes
  expect(exact.length).toBe(273_068);
  let decision;
  const calls = countAtob(() => {
    decision = copy("c;" + exact);
  });
  expect(decision.reason).toBe("too_large");
  expect(calls).toBe(0);
  // Padding counts: 204,800 bytes are 273,068 characters ending in one "=",
  // and are taken.
  const atBound = Buffer.alloc(TERMINAL_COPY_MAX_BYTES, 0x61).toString("base64");
  expect(atBound.length).toBe(273_068);
  expect(atBound.endsWith("=")).toBe(true);
  expect(gateAt().copy("c;" + atBound).action).toBe("write");
  const oneByteOver = Buffer.alloc(TERMINAL_COPY_MAX_BYTES + 1, 0x61).toString("base64");
  expect(countAtob(() => expect(gateAt().copy("c;" + oneByteOver).reason).toBe("too_large"))).toBe(0);
  expect(gate.counts().too_large).toBe(1);
});

test("inside the closed second, copies are refused before anything is decoded", () => {
  const { gate, copy, advance } = gateAt();
  expect(copy(osc52("first")).action).toBe("write");
  const large = "c;" + Buffer.alloc(150_000, 0x62).toString("base64");
  const calls = countAtob(() => {
    for (let i = 0; i < 5; i++) {
      advance(100);
      expect(copy(large).reason).toBe("rate");
    }
  });
  expect(calls).toBe(0);
  expect(gate.counts()).toMatchObject({ taken: 1, rate: 5 });
  advance(1_000);
  expect(copy(large).action).toBe("write");
});

test("a replay's end clears only its own mark: a second replay that started meanwhile stays marked", () => {
  const record = {};
  const first = beginReplay(record);
  expect(record.clipboardReplaying).toBe(true);
  // "ready" of replay 1 queued its callback; replay 2 starts before it runs.
  const second = beginReplay(record);
  expect(second).not.toBe(first);
  endReplay(record, first);
  expect(record.clipboardReplaying).toBe(true);
  // While the mark is up, a copy in the output is dropped as replay.
  expect(gateAt().copy(osc52("old"), { replaying: record.clipboardReplaying }).reason).toBe("replay");
  endReplay(record, second);
  expect(record.clipboardReplaying).toBe(false);
  // A late callback of an old replay never raises or lowers anything again.
  endReplay(record, first);
  expect(record.clipboardReplaying).toBe(false);
});

test("app.js hands every OSC 52 sequence, with the terminal it came from, to the copy rules and answers nothing", () => {
  // The handler registered on each terminal: it passes the terminal id and
  // reports the sequence handled, so xterm.js does nothing else with it.
  expect(
    /registerOscHandler\(52, \(data\) => \{\s*this\.clipboardManager\.handleTerminalCopy\(id, data\);\s*return true;\s*\}\)/.test(
      appSource,
    ),
  ).toBe(true);
  expect(appSource.match(/registerOscHandler\(52/g)?.length).toBe(1);
  // The old unguarded path is gone.
  expect(appSource.includes("handleOsc52(")).toBe(false);
  // A reconnect replay is marked until xterm.js has parsed it, by number
  // (review point 2): the end of a replay clears only its own mark.
  expect(appSource.includes("window.TerminalClipboard?.beginReplay(t);")).toBe(true);
  expect(
    /const replay = t\.clipboardReplaySeq;[\s\S]{0,200}window\.TerminalClipboard\?\.endReplay\(t, replay\)[\s\S]{0,200}t\.terminal\.write\("", end\)/.test(
      appSource,
    ),
  ).toBe(true);
  // The setting reaches the clipboard manager.
  expect(
    /"terminal\.programCopy": \(value\) =>\s*this\.clipboardManager\?\.applyProgramCopy\(value\)/.test(
      appSource,
    ),
  ).toBe(true);
});
