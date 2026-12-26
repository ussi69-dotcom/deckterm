// The pause from the host: the look at the pause file, and what DeckTerm writes for the
// script that made it (design: docs/plans/2026-12-25-host-monitor-host-pause-design.md, parts 1
// and 2).
//
// A script of the host creates the file before a measurement and removes it after it. While
// something is there, or when that cannot be told, the monitor reads nothing else of the
// machine. The state file is a help for the script's wait and no proof: DeckTerm says in it
// what it knows of itself.
//
// The path of the pause file never leaves this module: no answer, no error and no state file
// has it. Whoever writes a line for the log gets the code of an error and nothing more.

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat as lstatOfSystem, stat as statOfSystem } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HostHold } from "./host-hold";
import type { HostReadsLedger } from "./host-monitor-reads";
import type { HostReadKind } from "./host-monitor-types";

/** The code of an error of the system, such as EACCES; its text could name a path. */
function codeOf(err: unknown): string | null {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : null;
}

// ------------------------------------------------------------------- one look

/** After this a look is given up: both questions of it together. */
export const PAUSE_FILE_WAIT_MS = 2_000;

/** What one look saw. */
export type HostPauseLook = {
  /** Only "absent" is a clear "it is not there". "unknown" counts as a pause. */
  file: "present" | "absent" | "unknown";
  /** Why it is unknown, for the log: the error's code, ETIMEDOUT without an answer in time. Else null. */
  code: string | null;
};

const unknownBy = (code: string | null): HostPauseLook => ({ file: "unknown", code });
const NO_ANSWER = "ETIMEDOUT";

/**
 * Makes the function that looks once. Something under the path is present, whatever it is, also
 * a link that leads nowhere: nothing is opened. Only where nothing is there its folder is asked
 * for: without the folder nobody could have made the file, and that is no clear answer.
 *
 * Every look is counted as one read. There is never a second one beside one that has not come
 * back: after the limit the answer is "unknown" until then, without another question to the
 * system, and what the late one says is dropped, as it is about an earlier time. The limit goes
 * by the clock and not by its timer alone: a process that was busy may hear of the answer, or
 * be asked again, first. Within the limit the answer is null, "one is under way": whoever began
 * that one gets what it sees. So one of these functions serves a monitor for its whole life,
 * also over a stop and a start.
 */
export function createPauseFileLook({
  path,
  ledger,
  lstat = (at) => lstatOfSystem(at),
  stat = (at) => statOfSystem(at),
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  clock = () => performance.now(),
}: {
  /** The absolute path of the pause file. */
  path: string;
  /** Where every look is counted. */
  ledger?: Pick<HostReadsLedger, "begin">;
  lstat?: (path: string) => Promise<unknown>;
  stat?: (path: string) => Promise<{ isDirectory(): boolean }>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** For the limit: a clock that nobody sets. */
  clock?: () => number;
}): () => Promise<HostPauseLook | null> {
  /** hangs: it was given up. endsAtMs: its limit, by the clock. giveUp: does it, once. */
  type Look = { hangs: boolean; endsAtMs: number; giveUp: () => void };
  /** The look that has not come back. */
  let open: Look | null = null;
  const isOver = (own: Look) => own.hangs || clock() >= own.endsAtMs;

  async function ask(own: Look): Promise<HostPauseLook> {
    try {
      await lstat(path);
      return { file: "present", code: null };
    } catch (err) {
      const code = codeOf(err);
      if (code !== "ENOENT") return unknownBy(code);
    }
    // Nobody waits for it any more: then the folder is not asked either.
    if (isOver(own)) return unknownBy(NO_ANSWER);
    try {
      const folder = await stat(dirname(path));
      return folder.isDirectory() ? { file: "absent", code: null } : unknownBy("ENOTDIR");
    } catch (err) {
      return unknownBy(codeOf(err));
    }
  }

  return () => {
    if (open) {
      if (isOver(open)) open.giveUp();
      return Promise.resolve(open.hangs ? unknownBy(NO_ANSWER) : null);
    }
    const endsAtMs = clock() + PAUSE_FILE_WAIT_MS;
    return new Promise((resolve) => {
      const own: Look = {
        hangs: false,
        endsAtMs,
        giveUp() {
          if (open !== own || own.hangs) return;
          own.hangs = true;
          resolve(unknownBy(NO_ANSWER));
          read?.gaveUp();
        },
      };
      open = own;
      const read = ledger?.begin("pause-file");
      const timer = setTimer(own.giveUp, PAUSE_FILE_WAIT_MS);
      void ask(own).then((answer) => {
        clearTimer(timer);
        open = null;
        const seen = isOver(own) ? unknownBy(NO_ANSWER) : answer;
        // Where it was given up this changes nothing: the answer was given.
        resolve(seen);
        read?.end(seen.file === "unknown" ? "failed" : "whole");
      });
    });
  };
}

// ------------------------------------------------------------- the state file

/** In the state folder, for the script that waits until the pause is in force. */
export const HOST_READER_STATE_FILE = "host-monitor-reader.json";

export type HostReaderState = {
  /** True only while the pause of the FILE is in force. The one field a script waits for. */
  pausedByFile: boolean;
  /** "none": this server has no cards that are read. */
  reader: "starting" | "running" | "stopping" | "stopped" | "cannot-stop" | "none";
  /** What pauses, as asked for: a file that cannot be checked counts as the file. */
  quiet: null | "switch" | "file" | "both";
  /** What the newest look saw; "unknown" also before the first one. */
  file: "absent" | "present" | "unknown";
  /** Since when the pause of the file is in force; null while pausedByFile is false. */
  sinceMs: number | null;
  /** The number of the card reader's process, up to 5 seconds old. */
  readerPid: number | null;
  /** The kinds that the pause waits for (HostPaused.stillOpen). */
  stillOpen: HostReadKind[];
  /** The kinds that go on in the host's pause: HOST_PAUSE_GOES_ON (a list in host-monitor-reads.ts), without what is off. */
  goesOn: HostReadKind[];
  /** The process that wrote this. */
  pid: number;
  writtenAtMs: number;
};

/** Only the listed fields and in this order, so nothing else can slip into the file. */
function pick(state: HostReaderState): HostReaderState {
  return {
    pausedByFile: state.pausedByFile,
    reader: state.reader,
    quiet: state.quiet,
    file: state.file,
    sinceMs: state.sinceMs,
    readerPid: state.readerPid,
    stillOpen: state.stillOpen,
    goesOn: state.goesOn,
    pid: state.pid,
    writtenAtMs: state.writtenAtMs,
  };
}

/** Replaces a file as a whole: whoever reads it sees the old text or the new one, never a part. */
function replaceFile(folder: string, name: string, text: string): void {
  const temp = join(folder, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(handle, text, "utf8");
    } finally {
      closeSync(handle);
    }
    chmodSync(temp, 0o600);
    renameSync(temp, join(folder, name));
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // The first error is the one that says something.
    }
    throw err;
  }
}

/**
 * Removes the state file, whoever wrote it. True: none is there now. False: one may still be
 * there, and it may say that reading is paused.
 */
export function removeHostReaderState(dir: string): boolean {
  try {
    unlinkSync(join(dir, HOST_READER_STATE_FILE));
    return true;
  } catch (err) {
    return codeOf(err) === "ENOENT";
  }
}

/** ok: the file says this now. code: that of the error, where it has one. */
export type HostReaderStateWrite = { ok: true } | { ok: false; code: string | null };

export type HostReaderStateFile = {
  /**
   * Written before this returns, so that a look made after it comes after it for the script
   * too. Nothing is written when the file says the same already, but for the time of writing.
   * After a failure the file says what it said before, and the next call tries again.
   */
  write(state: HostReaderState): HostReaderStateWrite;
  /** As removeHostReaderState; the next write writes in any case. */
  remove(): boolean;
};

export function createHostReaderStateFile(dir: string): HostReaderStateFile {
  /** What the file says, without the time of writing; null: not known, or there is none. */
  let said: string | null = null;
  return {
    write(state) {
      const { writtenAtMs, ...rest } = pick(state);
      const says = JSON.stringify(rest);
      if (says === said) return { ok: true };
      try {
        replaceFile(dir, HOST_READER_STATE_FILE, `${JSON.stringify({ ...rest, writtenAtMs }, null, 2)}\n`);
      } catch (err) {
        return { ok: false, code: codeOf(err) };
      }
      said = says;
      return { ok: true };
    },
    remove() {
      said = null;
      return removeHostReaderState(dir);
    },
  };
}

// ---------------------------------------------------- before the server listens

/**
 * Called once, before the server listens and after it owns its state folder: a request of a
 * page can come before the monitor is made, and must not read under a pause file. The hold is
 * set where somebody will look, and only there: with the monitor off nobody would ever end it.
 * What an earlier process left in the state file goes in any case. Where it cannot be removed it
 * is replaced by one that says that no pause is in force: without a pause file, or with the
 * monitor off, nobody would write it anew. False: that failed too, and it may still say that
 * reading is paused.
 */
export function prepareHostPause(
  stateDir: string,
  /** Will the monitor run, with real figures or with the example? */
  monitorOn: boolean,
  /** The path of the pause file, or null when none is set. */
  pauseFile: string | null,
  hold: Pick<HostHold, "set">,
  /** Only a test gives another one. */
  remove: (dir: string) => boolean = removeHostReaderState,
): boolean {
  if (monitorOn && pauseFile !== null) hold.set("first-look");
  if (remove(stateDir)) return true;
  return createHostReaderStateFile(stateDir).write({
    pausedByFile: false,
    reader: monitorOn ? "starting" : "none",
    quiet: null,
    file: "unknown",
    sinceMs: null,
    readerPid: null,
    stillOpen: [],
    goesOn: [],
    pid: process.pid,
    writtenAtMs: Date.now(),
  }).ok;
}
