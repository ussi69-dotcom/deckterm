import { describe, expect, test } from "bun:test";
import {
  holdsStateFolder,
  isReservedStatePath,
  stateFoldersOfGitWorkTree,
} from "./state-folder-guard";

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

describe("a git work tree and the state folder", () => {
  test("a work tree that holds the state folder names it", () => {
    expect(stateFoldersOfGitWorkTree(HOME, [STATE], [HOME])).toEqual({
      topIsReserved: false,
      held: [STATE],
    });
    // Also from far above, and from the file system's top folder.
    expect(stateFoldersOfGitWorkTree("/home", [STATE], [HOME]).held).toEqual([STATE]);
    expect(stateFoldersOfGitWorkTree("/", [STATE], [HOME]).held).toEqual([STATE]);
  });

  test("a work tree beside the state folder has nothing to do with it", () => {
    for (const top of [
      `${HOME}/work/project`,
      // A name that only starts like the state folder, and one that starts
      // like the work tree.
      `${HOME}/.deckterm-old`,
      "/home/sv",
    ]) {
      expect(stateFoldersOfGitWorkTree(top, [STATE], [HOME])).toEqual({
        topIsReserved: false,
        held: [],
      });
    }
  });

  test("a work tree in the state folder is reserved, a task worktree is not", () => {
    expect(stateFoldersOfGitWorkTree(STATE, [STATE], [HOME])).toEqual({
      topIsReserved: true,
      held: [],
    });
    expect(
      stateFoldersOfGitWorkTree(`${STATE}/tasks/owner/task-1`, [STATE], [HOME]),
    ).toEqual({ topIsReserved: true, held: [] });
    expect(
      stateFoldersOfGitWorkTree(`${STATE}/worktrees/task-1`, [STATE], [HOME]),
    ).toEqual({ topIsReserved: false, held: [] });
  });

  test("an allowed root that is the state folder, or lies in it, keeps its git", () => {
    expect(stateFoldersOfGitWorkTree(STATE, [STATE], [STATE])).toEqual({
      topIsReserved: false,
      held: [],
    });
    expect(
      stateFoldersOfGitWorkTree(`${STATE}/tasks/repo`, [STATE], [`${STATE}/tasks`]),
    ).toEqual({ topIsReserved: false, held: [] });
  });

  test("the folder as it is set and with its links resolved: each one below the top folder is named once", () => {
    const states = ["/home/svc/.deckterm", "/data/deckterm-state", "/home/svc/.deckterm", ""];
    expect(stateFoldersOfGitWorkTree(HOME, states, [HOME]).held).toEqual([
      "/home/svc/.deckterm",
    ]);
    expect(stateFoldersOfGitWorkTree("/data", states, ["/data"]).held).toEqual([
      "/data/deckterm-state",
    ]);
  });
});

describe("a folder that holds the state folder", () => {
  test("the folders above the state folder hold it, up to the file system's top folder", () => {
    const state = "/a/b/state";
    expect(holdsStateFolder("/a/b", [state])).toBe(true);
    expect(holdsStateFolder("/a", [state])).toBe(true);
    expect(holdsStateFolder("/", [state])).toBe(true);
  });

  test("the state folder itself and a path inside it do not hold it (isReservedStatePath decides about those)", () => {
    const state = "/a/b/state";
    expect(holdsStateFolder(state, [state])).toBe(false);
    expect(holdsStateFolder(`${state}/deckterm.db`, [state])).toBe(false);
    expect(holdsStateFolder(`${state}/worktrees/task-1`, [state])).toBe(false);
  });

  test("a folder beside the state folder, or one whose name only starts like it, does not hold it", () => {
    expect(holdsStateFolder("/a/b/other", ["/a/b/state"])).toBe(false);
    expect(holdsStateFolder("/a/b/state-other", ["/a/b/state"])).toBe(false);
    // And the other way round: a folder whose name the state folder's starts with.
    expect(holdsStateFolder("/a/b/state", ["/a/b/state-other"])).toBe(false);
    expect(holdsStateFolder("/a/bc", ["/a/b/state"])).toBe(false);
  });

  test("the folder as it is set and with its links resolved: a folder above either one holds it", () => {
    const states = ["/home/svc/.deckterm", "/data/deckterm-state"];
    expect(holdsStateFolder("/home/svc", states)).toBe(true);
    expect(holdsStateFolder("/data", states)).toBe(true);
    expect(holdsStateFolder("/srv", states)).toBe(false);
    expect(holdsStateFolder("/data/deckterm-state", states)).toBe(false);
  });

  test("an empty state folder entry is held by nothing", () => {
    expect(holdsStateFolder("/", [""])).toBe(false);
    expect(holdsStateFolder("/a", [])).toBe(false);
  });
});
