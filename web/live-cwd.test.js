import { expect, test } from "bun:test";
import {
  acceptsOsc7Cwd,
  isCwdWithinRoots,
  shouldRetryCreateWithoutCwd,
  planLiveCwdAdoption,
  normalizeLiveCwd,
  parseOsc7Cwd,
  resolveServerLiveCwd,
  shouldSurfaceFollowCwd,
} from "./live-cwd.js";

test("normalizeLiveCwd trims and drops trailing slashes but keeps root", () => {
  expect(normalizeLiveCwd(" /home/a/ ")).toBe("/home/a");
  expect(normalizeLiveCwd("/")).toBe("/");
  expect(normalizeLiveCwd("")).toBe("");
  expect(normalizeLiveCwd(null)).toBe("");
});

test("server cwd is adopted when the client has none (any backend)", () => {
  expect(
    resolveServerLiveCwd({
      clientCwd: "",
      serverCwd: "/srv/app",
      backendMode: "raw",
    }),
  ).toBe("/srv/app");
});

test("tmux server cwd overrides a stale client cwd", () => {
  expect(
    resolveServerLiveCwd({
      clientCwd: "/home/deploy",
      serverCwd: "/home/deploy/repo",
      backendMode: "tmux",
    }),
  ).toBe("/home/deploy/repo");
});

test("no update when the cwd is unchanged (ignoring trailing slash)", () => {
  expect(
    resolveServerLiveCwd({
      clientCwd: "/home/deploy/repo/",
      serverCwd: "/home/deploy/repo",
      backendMode: "tmux",
    }),
  ).toBeNull();
});

test("raw backend server cwd is the spawn cwd, so it never overrides the client", () => {
  expect(
    resolveServerLiveCwd({
      clientCwd: "/home/deploy/repo",
      serverCwd: "/home/deploy",
      backendMode: "raw",
    }),
  ).toBeNull();
});

test("missing or invalid server cwd is ignored", () => {
  for (const serverCwd of [undefined, null, "", "   ", 42]) {
    expect(
      resolveServerLiveCwd({
        clientCwd: "/a",
        serverCwd,
        backendMode: "tmux",
      }),
    ).toBeNull();
  }
});

test("a client cwd updated after the poll started is fresher and wins", () => {
  expect(
    resolveServerLiveCwd({
      clientCwd: "/new",
      serverCwd: "/old",
      backendMode: "tmux",
      clientCwdUpdatedAt: 2000,
      requestStartedAt: 1500,
    }),
  ).toBeNull();
  expect(
    resolveServerLiveCwd({
      clientCwd: "/old",
      serverCwd: "/new",
      backendMode: "tmux",
      clientCwdUpdatedAt: 1000,
      requestStartedAt: 1500,
    }),
  ).toBe("/new");
});

test("a surface follows the cwd only while it still shows the previous cwd", () => {
  expect(
    shouldSurfaceFollowCwd({ surfacePath: "/a/", previousCwd: "/a" }),
  ).toBe(true);
  expect(shouldSurfaceFollowCwd({ surfacePath: "", previousCwd: "/a" })).toBe(
    true,
  );
  expect(shouldSurfaceFollowCwd({ surfacePath: null, previousCwd: "" })).toBe(
    true,
  );
  // The user navigated the explorer elsewhere — leave it alone.
  expect(
    shouldSurfaceFollowCwd({ surfacePath: "/a/sub", previousCwd: "/a" }),
  ).toBe(false);
});

const NOTHING = { field: false, explorer: "none", git: false };

test("OSC 7 never drives the field or the Files/Git surfaces", () => {
  expect(
    planLiveCwdAdoption({
      source: "osc7",
      active: true,
      inRoots: true,
      explorerOnWorkspace: true,
      explorerFollows: true,
      filesVisible: true,
      gitVisible: true,
    }),
  ).toEqual(NOTHING);
});

test("an inactive terminal only updates its own cwd/label", () => {
  expect(
    planLiveCwdAdoption({
      source: "server",
      active: false,
      filesVisible: true,
      gitVisible: true,
    }),
  ).toEqual(NOTHING);
});

test("hidden Files/Git: the field follows, the explorer is only retargeted, git does not run", () => {
  expect(
    planLiveCwdAdoption({
      source: "server",
      active: true,
      inRoots: true,
      explorerOnWorkspace: true,
      explorerFollows: true,
      filesVisible: false,
      gitVisible: false,
    }),
  ).toEqual({ field: true, explorer: "retarget", git: false });
  // Explorer never opened for this workspace: nothing to retarget.
  expect(
    planLiveCwdAdoption({
      source: "server",
      active: true,
      inRoots: true,
      explorerOnWorkspace: false,
      explorerFollows: true,
    }),
  ).toEqual({ field: true, explorer: "none", git: false });
});

test("visible Files reloads and visible Git refreshes", () => {
  expect(
    planLiveCwdAdoption({
      source: "server",
      active: true,
      inRoots: true,
      explorerOnWorkspace: true,
      explorerFollows: true,
      filesVisible: true,
      gitVisible: true,
    }),
  ).toEqual({ field: true, explorer: "load", git: true });
  expect(
    planLiveCwdAdoption({
      source: "server",
      active: true,
      inRoots: true,
      explorerOnWorkspace: false,
      explorerFollows: true,
      gitVisible: true,
    }),
  ).toEqual({ field: true, explorer: "none", git: true });
});

test("an explorer the user navigated elsewhere keeps its place (and git with it)", () => {
  expect(
    planLiveCwdAdoption({
      source: "server",
      active: true,
      inRoots: true,
      explorerOnWorkspace: true,
      explorerFollows: false,
      filesVisible: true,
      gitVisible: true,
    }),
  ).toEqual({ field: true, explorer: "none", git: false });
});

test("OSC 7 is ignored for tmux-backed terminals (the pane path is authoritative)", () => {
  expect(acceptsOsc7Cwd("tmux")).toBe(false);
  expect(acceptsOsc7Cwd("raw")).toBe(true);
  expect(acceptsOsc7Cwd(null)).toBe(true);
});


test("isCwdWithinRoots: inside, equal, outside, and unknown roots", () => {
  const roots = ["/home/deploy", "/srv/app/"];
  expect(isCwdWithinRoots("/home/deploy", roots)).toBe(true);
  expect(isCwdWithinRoots("/home/deploy/repo/", roots)).toBe(true);
  expect(isCwdWithinRoots("/srv/app/x", roots)).toBe(true);
  // A sibling that only shares the prefix is outside.
  expect(isCwdWithinRoots("/home/deployer", roots)).toBe(false);
  expect(isCwdWithinRoots("/tmp", roots)).toBe(false);
  expect(isCwdWithinRoots("", roots)).toBe(false);
  // No roots list → the client cannot tell.
  expect(isCwdWithinRoots("/tmp", null)).toBeNull();
  expect(isCwdWithinRoots("/tmp", [])).toBeNull();
  expect(isCwdWithinRoots("/tmp", ["", null])).toBeNull();
  // "/" as a root admits everything absolute.
  expect(isCwdWithinRoots("/etc", ["/"])).toBe(true);
});

test("a cwd outside (or not known to be inside) the roots touches nothing", () => {
  for (const inRoots of [false, null]) {
    expect(
      planLiveCwdAdoption({
        source: "server",
        active: true,
        inRoots,
        explorerOnWorkspace: true,
        explorerFollows: true,
        filesVisible: true,
        gitVisible: true,
      }),
    ).toEqual(NOTHING);
  }
});

test("createTerminal retries without a cwd only for an implicit forbidden root", () => {
  const base = { status: 403, reason: "forbidden_root", cwd: "/tmp" };
  expect(shouldRetryCreateWithoutCwd(base)).toBe(true);
  // The caller asked for that directory explicitly: surface the error.
  expect(
    shouldRetryCreateWithoutCwd({ ...base, explicitCwd: true }),
  ).toBe(false);
  // Nothing to drop.
  expect(shouldRetryCreateWithoutCwd({ ...base, cwd: undefined })).toBe(false);
  // Other denials are not a stale-cwd problem.
  expect(
    shouldRetryCreateWithoutCwd({ ...base, reason: "missing_capability" }),
  ).toBe(false);
  expect(shouldRetryCreateWithoutCwd({ ...base, status: 500 })).toBe(false);
});

test("parseOsc7Cwd reads a file URL or a bare path and decodes it", () => {
  expect(parseOsc7Cwd("file://host/home/u/my%20dir")).toBe("/home/u/my dir");
  expect(parseOsc7Cwd("/srv/app")).toBe("/srv/app");
  expect(parseOsc7Cwd("file://host")).toBeNull();
  expect(parseOsc7Cwd("relative/path")).toBeNull();
  expect(parseOsc7Cwd("")).toBeNull();
});

test("parseOsc7Cwd answers null for a malformed % escape instead of throwing", () => {
  expect(() => parseOsc7Cwd("file://host/tmp/%E0%A4%A")).not.toThrow();
  expect(parseOsc7Cwd("file://host/tmp/%E0%A4%A")).toBeNull();
  expect(parseOsc7Cwd("/tmp/100%")).toBeNull();
});
