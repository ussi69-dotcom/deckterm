// The one reading of the root helper of per-user isolation that the
// installer and the upgrade share (scripts/root-helper-check.ts). Every path
// is pinned to a scratch folder: the real /usr/local/lib/deckterm and
// /etc/deckterm are never read, so the result is the same on a machine that
// has a root helper and on one that has none. A test cannot make a file that
// belongs to root, so "root" is this test's own user id (ownerUid), and a
// file that is not root's is one judged against another user id.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BROKER_INSTALLED_FILES } from "../backend/services/broker-client";
import { open } from "node:fs/promises";
import { ROOT_HELPER_DIR, ROOT_HELPER_PROGRAMS, ROOT_HELPER_SETTINGS, compareRootHelper, helperNames, readBounded, readRootHelper } from "./root-helper-check";

const repoRoot = resolve(import.meta.dir, "..");
const TOOL = join(repoRoot, "scripts", "root-helper-check.ts");
const ME = process.getuid!();
const boxes: string[] = [];

afterEach(() => {
  for (const dir of boxes.splice(0)) {
    Bun.spawnSync(["chmod", "-R", "u+rwX", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A release copy and an installed copy that are equal, and a settings file
 *  that names this account, all in a scratch folder. */
function box() {
  const root = mkdtempSync(join(tmpdir(), "rhc-"));
  boxes.push(root);
  const p = { root, release: join(root, "release", "scripts", "broker"), installed: join(root, "lib"), settings: join(root, "etc", "broker.json") };
  mkdirSync(p.release, { recursive: true });
  mkdirSync(p.installed, { mode: 0o755 });
  mkdirSync(join(root, "etc"));
  for (const name of ROOT_HELPER_PROGRAMS) {
    writeFileSync(join(p.release, name), "#!/usr/bin/env python3\n# " + name + " of this release\n");
    writeFileSync(join(p.installed, name), "#!/usr/bin/env python3\n# " + name + " of this release\n");
    chmodSync(join(p.installed, name), 0o755);
  }
  writeFileSync(join(p.release, "broker.json"), JSON.stringify({ namespace: "deckterm", service_uid: 0 }));
  settings(p, { namespace: "deckterm", service_uid: ME });
  return p;
}
type Box = ReturnType<typeof box>;

function settings(p: Box, value: unknown) {
  writeFileSync(p.settings, typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

const read = (p: Box, over: { ownerUid?: number; settingsFile?: string | null } = {}) =>
  readRootHelper({ installedDir: p.installed, settingsFile: p.settings, releaseDir: p.release, uid: ME, ownerUid: ME, ...over });

describe("readRootHelper", () => {
  test("the three programs equal to this release's copy, root's and not writable by group or others: fits, and the settings file names this account", async () => {
    const p = box();
    expect(await read(p)).toEqual({ state: "fits", owner: "this" });
  });

  test("broker.json is never compared: the installed settings file differs from the release's and it still fits", async () => {
    const p = box();
    writeFileSync(join(p.installed, "broker.json"), "{}");
    expect((await read(p)).state).toBe("fits");
  });

  test("no deckterm-broker: missing, also when the folder itself is not there", async () => {
    const p = box();
    rmSync(join(p.installed, "deckterm-broker"));
    expect((await read(p)).state).toBe("missing");
    rmSync(p.installed, { recursive: true });
    expect((await read(p)).state).toBe("missing");
  });

  test("a changed byte differs, by name", async () => {
    const p = box();
    writeFileSync(join(p.installed, "deckterm-capture"), "#!/usr/bin/env python3\n# deckterm-capture of this releasf\n");
    expect(await read(p)).toEqual({ state: "differs", differing: ["deckterm-capture"], owner: "this" });
  });

  test("a link differs, even to the release's own copy: the last step of a path is never followed as a link", async () => {
    const p = box();
    rmSync(join(p.installed, "deckterm-fs-helper"));
    symlinkSync(join(p.release, "deckterm-fs-helper"), join(p.installed, "deckterm-fs-helper"));
    expect(await read(p)).toEqual({ state: "differs", differing: ["deckterm-fs-helper"], owner: "this" });
    // A link as the main program is installed but differs, it is not "missing".
    rmSync(join(p.installed, "deckterm-broker"));
    symlinkSync(join(p.release, "deckterm-broker"), join(p.installed, "deckterm-broker"));
    expect((await read(p)).state).toBe("differs");
  });

  test("the programs' folder as a link: every program differs", async () => {
    const p = box();
    const real = join(p.root, "real-lib");
    Bun.spawnSync(["mv", p.installed, real]);
    symlinkSync(real, p.installed);
    expect(await read(p)).toEqual({ state: "differs", differing: [...ROOT_HELPER_PROGRAMS], owner: "this" });
  });

  test("a file writable by group, or by others, differs", async () => {
    const p = box();
    chmodSync(join(p.installed, "deckterm-broker"), 0o775);
    chmodSync(join(p.installed, "deckterm-capture"), 0o757);
    expect(await read(p)).toEqual({ state: "differs", differing: ["deckterm-broker", "deckterm-capture"], owner: "this" });
  });

  test("files that do not belong to root differ (here: judged against another user id than their owner's)", async () => {
    const p = box();
    expect(await read(p, { ownerUid: ME + 1 })).toEqual({ state: "differs", differing: [...ROOT_HELPER_PROGRAMS], owner: "this" });
    // The default owner is root, so as an ordinary user every file here differs.
    if (ME !== 0) expect((await compareRootHelper({ installedDir: p.installed, releaseDir: p.release })).state).toBe("differs");
  });

  test("an installed file that cannot be read differs; a release copy that cannot be read is not compared at all", async () => {
    const p = box();
    rmSync(join(p.release, "deckterm-capture"));
    expect(await read(p)).toEqual({ state: "release-unreadable", owner: "this" });
    // A missing helper needs no release copy to say so.
    rmSync(join(p.installed, "deckterm-broker"));
    expect((await read(p)).state).toBe("missing");
    if (ME !== 0) {
      // root reads every file, so this part needs an ordinary user.
      const q = box();
      chmodSync(join(q.installed, "deckterm-fs-helper"), 0o311);
      expect(await read(q)).toEqual({ state: "differs", differing: ["deckterm-fs-helper"], owner: "this" });
      const r = box();
      chmodSync(join(r.release, "deckterm-broker"), 0o000);
      expect((await read(r)).state).toBe("release-unreadable");
    }
  });

  test("a program with the right bytes but not the modes the helper's installer sets (0755) differs", async () => {
    const p = box();
    chmodSync(join(p.installed, "deckterm-broker"), 0o644);
    chmodSync(join(p.installed, "deckterm-capture"), 0o754);
    chmodSync(join(p.installed, "deckterm-fs-helper"), 0o555);
    expect(await read(p)).toEqual({ state: "differs", differing: ["deckterm-broker", "deckterm-capture"], owner: "this" });
  });

  test("the size cap bounds what is read: at most the cap plus one byte, in pieces", async () => {
    const p = box();
    const big = join(p.root, "big");
    writeFileSync(big, Buffer.alloc(200 * 1024, 120));
    const handle = await open(big, "r");
    try {
      expect(await readBounded(handle, 100 * 1024)).toBeNull();
    } finally {
      await handle.close();
    }
    const fits = await open(big, "r");
    try {
      expect((await readBounded(fits, 200 * 1024))?.length).toBe(200 * 1024);
    } finally {
      await fits.close();
    }
    // A settings file over 1 MiB cannot tell whose it is.
    settings(p, JSON.stringify({ namespace: "deckterm", service_uid: ME, pad: "x".repeat(1024 * 1024) }));
    expect((await read(p)).owner).toBe("unknown");
  });

  test("a missing second program differs", async () => {
    const p = box();
    rmSync(join(p.installed, "deckterm-fs-helper"));
    expect(await read(p)).toEqual({ state: "differs", differing: ["deckterm-fs-helper"], owner: "this" });
  });

  test("whose it is: this account, another account, cannot tell (not there, not JSON, not what the helper's installer writes), or unreadable (a link)", async () => {
    const p = box();
    settings(p, { namespace: "deckterm", service_uid: ME + 7 });
    expect((await read(p)).owner).toBe("other");
    settings(p, "{ not json");
    expect((await read(p)).owner).toBe("unknown");
    for (const bad of [[], { namespace: "deckterm" }, { namespace: "deckterm", service_uid: 0 }, { namespace: "deckterm", service_uid: "1000" }, { service_uid: ME }]) {
      settings(p, bad);
      expect((await read(p)).owner).toBe("unknown");
    }
    rmSync(p.settings);
    expect((await read(p)).owner).toBe("unknown");
    const elsewhere = join(p.root, "elsewhere.json");
    writeFileSync(elsewhere, JSON.stringify({ namespace: "deckterm", service_uid: ME }));
    symlinkSync(elsewhere, p.settings);
    // A link at the last step cannot be opened: unreadable, not "not there".
    expect((await read(p)).owner).toBe("unreadable");
    // A path through a file (ENOTDIR) is "not there".
    expect((await read(p, { settingsFile: join(p.settings, "x") })).owner).toBe("unknown");
    // null: not read at all.
    expect((await read(p, { settingsFile: null })).owner).toBe("unknown");
  });

  test("a settings file there that this account cannot open (a closed folder, a closed file) is unreadable, never unknown", async () => {
    if (ME === 0) return; // root opens every file
    const p = box();
    settings(p, { namespace: "deckterm", service_uid: ME + 7 });
    chmodSync(p.settings, 0o000);
    expect((await read(p)).owner).toBe("unreadable");
    chmodSync(p.settings, 0o644);
    chmodSync(join(p.root, "etc"), 0o000);
    expect((await read(p)).owner).toBe("unreadable");
    chmodSync(join(p.root, "etc"), 0o755);
    expect((await read(p)).owner).toBe("other");
  });

  test("the names are the server's own list, and the defaults are where the helper's installer puts it", () => {
    expect(ROOT_HELPER_PROGRAMS).toBe(BROKER_INSTALLED_FILES);
    expect(ROOT_HELPER_DIR).toBe("/usr/local/lib/deckterm");
    expect(ROOT_HELPER_SETTINGS).toBe("/etc/deckterm/broker.json");
    expect(helperNames(["deckterm-broker", "x; rm", "deckterm-fs-helper"])).toBe("deckterm-broker, deckterm-fs-helper");
  });
});

describe("root-helper-check.ts compare (what upgrade.sh runs)", () => {
  const run = (p: Box, args: string[]) => {
    const proc = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", TOOL, ...args], { cwd: repoRoot, stdout: "pipe", stderr: "pipe" });
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
  };
  const pinned = (p: Box) => ["--installed", p.installed, "--settings", p.settings, "--owner-uid", String(ME)];

  test("one line of fixed words and names: fits, differs with names, missing", () => {
    const p = box();
    expect(run(p, ["compare", p.release, ...pinned(p)])).toEqual({ code: 0, out: "fits this\n", err: "" });
    writeFileSync(join(p.installed, "deckterm-broker"), "older");
    chmodSync(join(p.installed, "deckterm-fs-helper"), 0o777);
    expect(run(p, ["compare", p.release, ...pinned(p)]).out).toBe("differs this deckterm-broker deckterm-fs-helper\n");
    rmSync(join(p.installed, "deckterm-broker"));
    expect(run(p, ["compare", p.release, ...pinned(p)]).out).toBe("missing this\n");
  });

  test("a helper that is not this account's is not compared", () => {
    const p = box();
    settings(p, { namespace: "deckterm", service_uid: ME + 7 });
    expect(run(p, ["compare", join(p.root, "no-such-release"), ...pinned(p)])).toEqual({ code: 0, out: "- other\n", err: "" });
    rmSync(p.settings);
    expect(run(p, ["compare", p.release, ...pinned(p)]).out).toBe("- unknown\n");
  });

  test("a release copy that cannot be read: exit 3, nothing compared", () => {
    const p = box();
    rmSync(join(p.release, "deckterm-fs-helper"));
    expect(run(p, ["compare", p.release, ...pinned(p)])).toMatchObject({ code: 3, out: "" });
  });

  test("a release folder that is not there: exit 3, nothing compared; a wrong command line: exit 2", () => {
    const p = box();
    const missing = run(p, ["compare", join(p.root, "no-such-release"), ...pinned(p)]);
    expect(missing.code).toBe(3);
    expect(missing.out).toBe("");
    expect(run(p, ["compare", "relative/path", ...pinned(p)]).code).toBe(2);
    expect(run(p, ["compare", p.release, "--installed", "relative"]).code).toBe(2);
    expect(run(p, ["compare", p.release, "--owner-uid", "x"]).code).toBe(2);
    expect(run(p, ["check", p.release]).code).toBe(2);
  });
});

// Round 4 (re-check P1-2): when the helper differs, which kept release it IS.
describe("which kept release the installed helper is", () => {
  /** A releases folder with releases whose scripts/broker hold programs of
   *  their own name ("<id>" in each file), and an installed helper that is a
   *  copy of release `as`. */
  function kept(ids: string[], as: string) {
    const root = mkdtempSync(join(tmpdir(), "rhk-"));
    boxes.push(root);
    const releases = join(root, "releases");
    const installed = join(root, "lib");
    mkdirSync(installed, { recursive: true, mode: 0o755 });
    for (const id of ids) {
      mkdirSync(join(releases, id, "scripts", "broker"), { recursive: true });
      for (const name of ROOT_HELPER_PROGRAMS) writeFileSync(join(releases, id, "scripts", "broker", name), "# " + name + " of " + id + "\n");
    }
    for (const name of ROOT_HELPER_PROGRAMS) {
      writeFileSync(join(installed, name), "# " + name + " of " + as + "\n");
      chmodSync(join(installed, name), 0o755);
    }
    const ask = (id: string) =>
      compareRootHelper({ installedDir: installed, releaseDir: join(releases, id, "scripts", "broker"), ownerUid: ME, kept: { releasesDir: releases, releaseId: id } });
    return { root, releases, installed, ask };
  }
  const ALL = [...ROOT_HELPER_PROGRAMS];

  test("an older kept release's copy, a newer one's, and no kept release's copy", async () => {
    const k = kept(["1.0.0", "1.1.0", "2.0.0"], "1.1.0");
    expect(await k.ask("2.0.0")).toEqual({ state: "differs", differing: ALL, kept: { release: "1.1.0", relation: "older" } });
    expect(await k.ask("1.0.0")).toEqual({ state: "differs", differing: ALL, kept: { release: "1.1.0", relation: "newer" } });
    expect(await k.ask("1.1.0")).toEqual({ state: "fits" });
    const none = kept(["1.0.0", "2.0.0"], "0.5.0");
    expect(await none.ask("2.0.0")).toEqual({ state: "differs", differing: ALL });
    // Without kept releases to look at, nothing is identified.
    expect(await compareRootHelper({ installedDir: k.installed, releaseDir: join(k.releases, "2.0.0", "scripts", "broker"), ownerUid: ME })).toEqual({
      state: "differs",
      differing: ALL,
    });
  });

  test("ids that are not versions are never ordered, a link is not a kept release, and the installed rules still apply", async () => {
    const k = kept(["abc123", "2.0.0"], "abc123");
    expect(await k.ask("2.0.0")).toEqual({ state: "differs", differing: ALL });
    // A checkout's id (version-commit) reads as a pre-release but is never ordered, on either side.
    const c = kept(["1.0.0-0123456789ab", "1.0.0-fedcba987654"], "1.0.0-0123456789ab");
    expect(await c.ask("1.0.0-fedcba987654")).toEqual({ state: "differs", differing: ALL });
    const d = kept(["0.9.0", "1.0.0-fedcba987654"], "0.9.0");
    expect(await d.ask("1.0.0-fedcba987654")).toEqual({ state: "differs", differing: ALL });
    // The same when the checkout's own version is a pre-release (1.0.0-rc.3 and a commit).
    const p = kept(["1.0.0-rc.3-0123456789ab", "1.0.0-rc.3-fedcba987654"], "1.0.0-rc.3-0123456789ab");
    expect(await p.ask("1.0.0-rc.3-fedcba987654")).toEqual({ state: "differs", differing: ALL });
    const q = kept(["1.0.0-rc.2", "1.0.0-rc.3-fedcba987654"], "1.0.0-rc.2");
    expect(await q.ask("1.0.0-rc.3-fedcba987654")).toEqual({ state: "differs", differing: ALL });
    // Two published pre-releases are ordered as versions.
    const r = kept(["1.0.0-rc.2", "1.0.0-rc.3"], "1.0.0-rc.2");
    expect((await r.ask("1.0.0-rc.3")) as unknown).toMatchObject({ kept: { release: "1.0.0-rc.2", relation: "older" } });
    const l = kept(["2.0.0"], "x");
    mkdirSync(join(l.root, "elsewhere", "scripts", "broker"), { recursive: true });
    for (const name of ROOT_HELPER_PROGRAMS) writeFileSync(join(l.root, "elsewhere", "scripts", "broker", name), "# " + name + " of x\n");
    symlinkSync(join(l.root, "elsewhere"), join(l.releases, "1.0.0"));
    expect(await l.ask("2.0.0")).toEqual({ state: "differs", differing: ALL });
    // An installed program writable by group is not anyone's copy.
    const m = kept(["1.0.0", "2.0.0"], "1.0.0");
    chmodSync(join(m.installed, "deckterm-broker"), 0o775);
    expect(await m.ask("2.0.0")).toEqual({ state: "differs", differing: ALL });
  });

  test("several matches: the closest one; matches on both sides identify nothing", async () => {
    const k = kept(["1.0.0", "1.1.0", "2.0.0"], "same");
    for (const id of ["1.0.0", "1.1.0"]) for (const name of ROOT_HELPER_PROGRAMS) writeFileSync(join(k.releases, id, "scripts", "broker", name), "# " + name + " of same\n");
    expect((await k.ask("2.0.0")) as unknown).toMatchObject({ kept: { release: "1.1.0", relation: "older" } });
    const both = kept(["1.0.0", "2.0.0", "3.0.0"], "same");
    for (const id of ["1.0.0", "3.0.0"]) for (const name of ROOT_HELPER_PROGRAMS) writeFileSync(join(both.releases, id, "scripts", "broker", name), "# " + name + " of same\n");
    expect(await both.ask("2.0.0")).toEqual({ state: "differs", differing: ALL });
  });

  test("the command's output: older and newer name the kept release before the programs; differs names only the programs", () => {
    const k = kept(["1.0.0", "1.1.0", "2.0.0"], "1.1.0");
    const settingsFile = join(k.root, "broker.json");
    writeFileSync(settingsFile, JSON.stringify({ namespace: "deckterm", service_uid: ME }));
    const run = (id: string, extra: string[] = ["--releases", k.releases, "--release-id", id]) => {
      const proc = Bun.spawnSync(
        [process.execPath, "--no-env-file", "--no-install", TOOL, "compare", join(k.releases, id, "scripts", "broker"), "--installed", k.installed, "--settings", settingsFile, "--owner-uid", String(ME), ...extra],
        { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
      );
      return { code: proc.exitCode, out: proc.stdout.toString() };
    };
    expect(run("2.0.0")).toEqual({ code: 0, out: "older this 1.1.0 deckterm-broker deckterm-capture deckterm-fs-helper\n" });
    expect(run("1.0.0")).toEqual({ code: 0, out: "newer this 1.1.0 deckterm-broker deckterm-capture deckterm-fs-helper\n" });
    expect(run("1.1.0")).toEqual({ code: 0, out: "fits this\n" });
    expect(run("2.0.0", [])).toEqual({ code: 0, out: "differs this deckterm-broker deckterm-capture deckterm-fs-helper\n" });
    // --releases and --release-id go together; a release id must match the pattern.
    expect(run("2.0.0", ["--releases", k.releases]).code).toBe(2);
    expect(run("2.0.0", ["--releases", k.releases, "--release-id", "../x"]).code).toBe(2);
    // A settings file nobody can read: "- unreadable", nothing compared.
    if (ME !== 0) {
      chmodSync(settingsFile, 0o000);
      expect(run("2.0.0")).toEqual({ code: 0, out: "- unreadable\n" });
    }
  });
});
