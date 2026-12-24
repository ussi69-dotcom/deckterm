// OSC 7501 parser (backend/program-status.ts). Design:
// docs/plans/2026-12-12-agent-reported-status-design.md.
//
// The fixture holds only the OSC 7501 escape sequences, in order, of a real
// pipe-pane log recorded on 12 December 2026 (Claude Code 2.1.346's probe,
// then two Codex 0.177.1 runs under tmux 3.8). No screen text. A second
// fixture holds the sequences of one Codex 0.180.0 session, recorded the same
// way on 23 December 2026.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PROGRAM_STATUS_MAX_CHARS,
  createProgramStatusParseState,
  parseProgramStatusBody,
  parseProgramStatusReports,
  type ProgramStatusReport,
} from "./program-status";

const FIXTURE = readFileSync(
  join(import.meta.dir, "fixtures", "program-status", "codex-0.177.1-session.bin"),
  "latin1",
);

const FIXTURE_180 = readFileSync(
  join(import.meta.dir, "fixtures", "program-status", "codex-0.180.0-session.bin"),
  "latin1",
);

const ST = "\x1b\\";
const BEL = "\x07";
const osc = (body: string, end = ST) => "\x1b]7501;" + body + end;

const CODEX_RUN: ProgramStatusReport[] = [
  { state: "blocked", id: "startup/update", app: "codex", kind: "question" },
  { state: "clear", id: "startup/update", app: null, kind: null },
  { state: "idle", id: "", app: "codex", kind: null },
  { state: "clear", id: "", app: null, kind: null },
];
const CODEX_RUN_2: ProgramStatusReport[] = [
  { state: "blocked", id: "startup/update", app: "codex", kind: "question" },
  { state: "clear", id: "startup/update", app: null, kind: null },
  { state: "idle", id: "", app: "codex", kind: null },
  { state: "working", id: "", app: "codex", kind: null },
  { state: "blocked", id: "", app: "codex", kind: "permission" },
  { state: "working", id: "", app: "codex", kind: null },
  { state: "idle", id: "", app: "codex", kind: null },
  { state: "clear", id: "", app: null, kind: null },
];

function parseAll(chunks: string[]): ProgramStatusReport[] {
  let state = createProgramStatusParseState();
  const reports: ProgramStatusReport[] = [];
  for (const chunk of chunks) {
    const parsed = parseProgramStatusReports(chunk, state);
    state = parsed.state;
    reports.push(...parsed.reports);
  }
  return reports;
}

describe("the real capture", () => {
  test("the fixture is escape sequences only", () => {
    expect(FIXTURE.replace(/\x1b\]7501;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "")).toBe("");
  });

  test("gives both Codex runs in order and ignores Claude's probe", () => {
    expect(parseAll([FIXTURE])).toEqual([...CODEX_RUN, ...CODEX_RUN_2]);
  });

  // Two prompts, each with an approval that was refused, then /quit. No
  // update question: 0.180.0 was the newest version that day.
  test("a Codex 0.180.0 session reports in the same grammar", () => {
    expect(
      FIXTURE_180.replace(/\x1b\]7501;[^\x07\x1b]*(?:\x07|\x1b\\)/g, ""),
    ).toBe("");
    const turn: ProgramStatusReport[] = [
      { state: "working", id: "", app: "codex", kind: null },
      { state: "blocked", id: "", app: "codex", kind: "permission" },
      { state: "working", id: "", app: "codex", kind: null },
      { state: "idle", id: "", app: "codex", kind: null },
    ];
    expect(parseAll([FIXTURE_180])).toEqual([
      { state: "idle", id: "", app: "codex", kind: null },
      ...turn,
      ...turn,
      { state: "clear", id: "", app: null, kind: null },
    ]);
  });

  test("Codex's trust prompt from a bare terminal", () => {
    expect(
      parseAll([osc("state=blocked:app=codex:kind=permission:id=startup/trust")]),
    ).toEqual([
      { state: "blocked", id: "startup/trust", app: "codex", kind: "permission" },
    ]);
  });

  test("a sequence split at every byte position gives the same reports", () => {
    const whole = parseAll([FIXTURE]);
    for (let cut = 0; cut <= FIXTURE.length; cut++) {
      expect(parseAll([FIXTURE.slice(0, cut), FIXTURE.slice(cut)])).toEqual(whole);
    }
  });

  test("one byte per read gives the same reports", () => {
    expect(parseAll(FIXTURE.split(""))).toEqual(parseAll([FIXTURE]));
  });

  test("reports among screen output", () => {
    const chunk =
      "\x1b[?2026l" + osc("state=working:app=codex") + "\x1b[33;27Hhello\r\n" +
      osc("state=idle:app=codex") + "\x1b]0;title\x07";
    expect(parseAll([chunk]).map((r) => r.state)).toEqual(["working", "idle"]);
  });
});

describe("terminators", () => {
  test("ST and BEL are both accepted", () => {
    expect(parseAll([osc("state=working:app=codex", ST)])[0]?.state).toBe("working");
    expect(parseAll([osc("state=working:app=codex", BEL)])[0]?.state).toBe("working");
  });

  test("two reports in one chunk: both seen, in order, the last one last", () => {
    const reports = parseAll([
      osc("state=working:app=codex") + osc("state=blocked:app=codex:kind=auth", BEL),
    ]);
    expect(reports.map((r) => r.state)).toEqual(["working", "blocked"]);
    expect(reports.at(-1)).toEqual({ state: "blocked", id: "", app: "codex", kind: "auth" });
  });

  test("an ESC that does not start ST aborts the sequence; a new one may start there", () => {
    expect(
      parseAll(["\x1b]7501;state=working:app=co\x1b[0m" + osc("state=idle:app=codex")]),
    ).toEqual([{ state: "idle", id: "", app: "codex", kind: null }]);
  });

  test("a control character inside the body aborts it", () => {
    expect(parseAll(["\x1b]7501;state=working\napp=codex" + ST])).toEqual([]);
  });
});

describe("bounds", () => {
  test("an unterminated flood stays bounded and is dropped", () => {
    let state = createProgramStatusParseState();
    state = parseProgramStatusReports("\x1b]7501;state=working:app=codex:x=", state).state;
    for (let i = 0; i < 2_000; i++) {
      const parsed = parseProgramStatusReports("a".repeat(1_000), state);
      state = parsed.state;
      expect(parsed.reports).toEqual([]);
      expect(state.carry.length).toBeLessThanOrEqual(PROGRAM_STATUS_MAX_CHARS);
    }
    expect(state.carry).toBe("");
    // The tail of the dropped sequence and its terminator do not make a report,
    // and the next real report is read.
    const after = parseProgramStatusReports("aaa" + ST + osc("state=idle:app=codex"), state);
    expect(after.reports).toEqual([{ state: "idle", id: "", app: "codex", kind: null }]);
  });

  test("a sequence longer than 4096 characters is dropped whole, one at the cap is read", () => {
    expect(PROGRAM_STATUS_MAX_CHARS).toBe(4096);
    const prefix = "state=working:app=codex:pad=";
    const fits = 4096 - "\x1b]7501;".length - prefix.length - ST.length;
    expect(parseAll([osc(prefix + "a".repeat(fits))]).length).toBe(1);
    expect(parseAll([osc(prefix + "a".repeat(fits + 1))])).toEqual([]);
    // Split across reads as well.
    const long = osc(prefix + "a".repeat(fits + 1));
    expect(parseAll([long.slice(0, 3000), long.slice(3000)])).toEqual([]);
  });

  test("a partial introducer at the end of a read is carried", () => {
    const reports = parseAll(["text\x1b]75", "01;state=working:app=codex" + BEL]);
    expect(reports.map((r) => r.state)).toEqual(["working"]);
  });

  test("no escape at all carries nothing", () => {
    const parsed = parseProgramStatusReports("plain text", createProgramStatusParseState());
    expect(parsed).toEqual({ reports: [], state: { carry: "" } });
  });
});

describe("the body", () => {
  test("the probe and a probe answer are ignored", () => {
    expect(parseProgramStatusBody("?")).toBe(null);
    expect(parseProgramStatusBody("?:states=idle,working")).toBe(null);
    expect(parseAll([osc("?", BEL), osc("?")])).toEqual([]);
  });

  test("an unknown or missing state drops the report", () => {
    expect(parseProgramStatusBody("state=sleeping:app=codex")).toBe(null);
    expect(parseProgramStatusBody("app=codex")).toBe(null);
    expect(parseProgramStatusBody("")).toBe(null);
  });

  test("unknown keys and malformed pairs are skipped, the last repeated key wins", () => {
    expect(
      parseProgramStatusBody("future=1:nonsense:Bad=1: state = working :app=codex:state=idle"),
    ).toEqual({ state: "idle", id: "", app: "codex", kind: null });
  });

  test("kind is a closed set and only belongs to blocked", () => {
    expect(parseProgramStatusBody("state=blocked:kind=other")?.kind).toBe(null);
    expect(parseProgramStatusBody("state=working:kind=question")?.kind).toBe(null);
    for (const kind of ["permission", "question", "auth"] as const) {
      expect(parseProgramStatusBody("state=blocked:kind=" + kind)?.kind).toBe(kind);
    }
  });

  test("an app outside its character set or over 32 bytes counts as absent", () => {
    expect(parseProgramStatusBody("state=idle:app=co,dex")?.app).toBe(null);
    expect(parseProgramStatusBody("state=idle:app=" + "c".repeat(33))?.app).toBe(null);
    expect(parseProgramStatusBody("state=idle:app=" + "c".repeat(32))?.app).toBe("c".repeat(32));
  });

  test("a bad id drops the report; an empty id is the root", () => {
    expect(parseProgramStatusBody("state=idle:id=a//b")).toBe(null);
    expect(parseProgramStatusBody("state=idle:id=" + "s".repeat(33))).toBe(null);
    expect(parseProgramStatusBody("state=idle:id=" + Array(9).fill("a").join("/"))).toBe(null);
    expect(parseProgramStatusBody("state=idle:id=" + Array(8).fill("a").join("/"))?.id).toBe(
      Array(8).fill("a").join("/"),
    );
    expect(parseProgramStatusBody("state=clear:id=")?.id).toBe("");
  });

  // The slice's review: an id outside the value character set is a malformed
  // pair, and skipping only that pair would turn the report into one about
  // the root record (a clear into "remove everything").
  test("an id outside the character set drops the report; it never becomes the root", () => {
    expect(parseProgramStatusBody("state=clear:app=codex:id=x!")).toBe(null);
    expect(parseProgramStatusBody("state=blocked:app=codex:id=a b")).toBe(null);
    // The last id of a report counts: a good one after a bad one is read,
    // a bad one after a good one drops the report.
    expect(parseProgramStatusBody("state=idle:id=x!:id=ok")?.id).toBe("ok");
    expect(parseProgramStatusBody("state=idle:id=ok:id=x!")).toBe(null);
  });

  test("msg and title are checked, then dropped: never part of the report", () => {
    const ok = btoa("Allow the command?");
    expect(parseProgramStatusBody("state=blocked:app=codex:msg=" + ok)).toEqual({
      state: "blocked",
      id: "",
      app: "codex",
      kind: null,
    });
    // Not base64, too long, or a control character inside: the whole report goes.
    expect(parseProgramStatusBody("state=blocked:msg=ab,c")).toBe(null);
    expect(parseProgramStatusBody("state=blocked:msg=abcde")).toBe(null);
    // A value outside the value characters is a malformed pair: skipped.
    expect(parseProgramStatusBody("state=blocked:msg=***")?.state).toBe("blocked");
    expect(parseProgramStatusBody("state=blocked:msg=" + btoa("a\nb"))).toBe(null);
    expect(parseProgramStatusBody("state=blocked:msg=" + btoa("x".repeat(2049)))).toBe(null);
    expect(parseProgramStatusBody("state=blocked:title=" + btoa("x".repeat(193)))).toBe(null);
    expect(parseProgramStatusBody("state=blocked:title=" + btoa("x".repeat(192)))?.state).toBe(
      "blocked",
    );
  });
});
