import { describe, expect, test } from "bun:test";
import { isReservedStatePath } from "./state-folder-guard";

const HOME = "/home/svc";
const STATE = "/home/svc/.deckterm";

describe("the state folder is reserved", () => {
  test("inside an allowed root that holds the state folder, the folder and everything in it is refused", () => {
    for (const path of [
      STATE,
      `${STATE}/deckterm.db`,
      `${STATE}/deckterm.db-wal`,
      `${STATE}/bootstrap-token`,
      `${STATE}/backups/2026-12-17/deckterm.db`,
      `${STATE}/tasks/owner/task-1/brief.md`,
      // The worktrees folder itself lists every task's worktree.
      `${STATE}/worktrees`,
    ]) {
      expect(isReservedStatePath(path, [STATE], [HOME])).toBe(true);
    }
  });

  test("paths outside the state folder are not touched", () => {
    for (const path of [
      HOME,
      `${HOME}/work/notes.txt`,
      // A name that only starts like the state folder.
      `${HOME}/.deckterm-old/deckterm.db`,
      `${HOME}/.decktermrc`,
    ]) {
      expect(isReservedStatePath(path, [STATE], [HOME])).toBe(false);
    }
  });

  test("task worktrees stay reachable", () => {
    expect(isReservedStatePath(`${STATE}/worktrees/task-1`, [STATE], [HOME])).toBe(false);
    expect(
      isReservedStatePath(`${STATE}/worktrees/task-1/src/app.ts`, [STATE], [HOME]),
    ).toBe(false);
    // Not a folder that only starts like it.
    expect(isReservedStatePath(`${STATE}/worktrees-old/x`, [STATE], [HOME])).toBe(true);
  });

  test("a root that is the state folder, or lies in it, was named on purpose", () => {
    expect(isReservedStatePath(`${STATE}/deckterm.db`, [STATE], [STATE])).toBe(false);
    expect(isReservedStatePath(STATE, [STATE], [STATE])).toBe(false);
    const roots = [HOME, `${STATE}/tasks`];
    expect(isReservedStatePath(`${STATE}/tasks/owner/brief.md`, [STATE], roots)).toBe(false);
    // The other root, above the state folder, opens nothing in it.
    expect(isReservedStatePath(`${STATE}/deckterm.db`, [STATE], roots)).toBe(true);
  });

  test("the folder as set and with its links resolved are both the state folder", () => {
    const states = ["/home/svc/.deckterm", "/data/deckterm-state"];
    expect(isReservedStatePath("/data/deckterm-state/deckterm.db", states, ["/data"])).toBe(true);
    expect(isReservedStatePath("/home/svc/.deckterm/deckterm.db", states, [HOME])).toBe(true);
    expect(isReservedStatePath("/data/other/file", states, ["/data"])).toBe(false);
  });

  test("an empty state folder entry reserves nothing", () => {
    expect(isReservedStatePath("/anything", [""], ["/"])).toBe(false);
  });
});
