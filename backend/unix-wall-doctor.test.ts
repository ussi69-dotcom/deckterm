import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountFolderAccess,
  nodeUnixWallFs,
  unixWallDoctorChecks,
  unixWallPeople,
  type FolderFacts,
  type UnixWallFs,
  type UnixWallPerson,
} from "./services/unix-wall";

/**
 * The Setup doctor's Unix-permission lines under per-user isolation (audit
 * row M11; delivery record docs/plans/2026-12-12-unix-wall-for-admins.md).
 * With isolation on, what a person's shell, files, git and search reach is
 * decided by their own Unix account's permissions, not by DeckTerm's folder
 * grants. These lines compare the two from what the service account may
 * already see: owner, group and mode bits from stat, and the account's group
 * list from the system's account database. Nothing runs as the person.
 * Most tests feed a made-up file system; one uses real folders.
 */

const dir = (mode: number, uid = 0, gid = 0): FolderFacts => ({
  mode,
  uid,
  gid,
  isDirectory: true,
});

/** A made-up file system: stat answers from the table; a path marked
 *  "unseen" throws EACCES (the service account may not look there), one
 *  marked { fault } throws that code, a path not in the table throws ENOENT. No links unless realpath is given. */
function fakeFs(
  table: Record<string, FolderFacts | "unseen" | { fault: string }>,
  realpath: Record<string, string> = {},
): UnixWallFs {
  return {
    stat(path) {
      const target = realpath[path] ?? path;
      const entry = table[target];
      if (entry === "unseen") {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      if (entry && "fault" in entry) {
        throw Object.assign(new Error(entry.fault), { code: entry.fault });
      }
      if (!entry) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return entry;
    },
    realpath(path) {
      return realpath[path] ?? path;
    },
  };
}

const alice = { username: "alice", uid: 1001, groupGids: [1001, 2000] };
const bob = { username: "bob", uid: 1002, groupGids: [1002] };

const person = (
  account: typeof alice,
  folders: string[],
  over: Partial<UnixWallPerson> = {},
): UnixWallPerson => ({
  username: account.username,
  uid: account.uid,
  role: "member",
  account,
  home: `/home/${account.username}`,
  folders,
  ...over,
});

/** The usual shape: "/" and "/home" open to pass, homes closed. */
const BASE: Record<string, FolderFacts | "unseen"> = {
  "/": dir(0o755),
  "/home": dir(0o755),
  "/home/alice": dir(0o750, 1001, 1001),
  "/home/bob": dir(0o750, 1002, 1002),
  "/srv": dir(0o755),
  "/srv/projects": dir(0o755),
};

describe("accountFolderAccess: the Unix rule, owner first, then group, then others", () => {
  test("the owner class decides for the owner even when the group class would allow", () => {
    const fs = fakeFs({ ...BASE, "/srv/projects/a": dir(0o070, 1001, 2000) });
    const access = accountFolderAccess(alice, "/srv/projects/a", fs);
    expect(access.kind).toBe("no_enter");
  });

  test("a supplementary group gives entry; without it the others class decides", () => {
    const fs = fakeFs({ ...BASE, "/srv/projects/a": dir(0o2770, 0, 2000) });
    expect(accountFolderAccess(alice, "/srv/projects/a", fs)).toMatchObject({
      kind: "ok",
      via: "group",
    });
    expect(accountFolderAccess(bob, "/srv/projects/a", fs)).toMatchObject({
      kind: "no_enter",
      at: "/srv/projects/a",
    });
  });

  test("a closed folder on the way is named, not the folder itself", () => {
    const fs = fakeFs({
      ...BASE,
      "/srv/projects": dir(0o750, 0, 3000),
      "/srv/projects/a": dir(0o777),
    });
    expect(accountFolderAccess(alice, "/srv/projects/a", fs)).toMatchObject({
      kind: "no_enter",
      at: "/srv/projects",
    });
  });

  test("search without read: the account can enter but not list", () => {
    const fs = fakeFs({ ...BASE, "/srv/projects/a": dir(0o711, 0, 0) });
    expect(accountFolderAccess(alice, "/srv/projects/a", fs).kind).toBe("no_read");
  });

  test("a folder the service account may not look into is reported as unseen, never as ok", () => {
    const fs = fakeFs({ ...BASE, "/home/bob": "unseen" });
    expect(accountFolderAccess(bob, "/home/bob/work", fs)).toMatchObject({
      kind: "unseen",
      at: "/home/bob",
    });
  });

  test("a missing folder is missing", () => {
    expect(accountFolderAccess(alice, "/srv/projects/none", fakeFs(BASE)).kind).toBe(
      "missing",
    );
  });

  test("through a link, the folders on the real path count too", () => {
    // /srv/projects/b is a link to /data/b; /data is closed to others.
    const fs = fakeFs(
      { ...BASE, "/data": dir(0o750, 0, 0), "/data/b": dir(0o777) },
      { "/srv/projects/b": "/data/b" },
    );
    expect(accountFolderAccess(alice, "/srv/projects/b", fs)).toMatchObject({
      kind: "no_enter",
      at: "/data",
    });
  });
});

describe("unixWallDoctorChecks", () => {
  test("off without isolation", () => {
    expect(unixWallDoctorChecks(false, [person(alice, ["/home/alice"])], fakeFs(BASE))).toEqual(
      [],
    );
  });

  test("nobody linked: one ok line that says so", () => {
    const lines = unixWallDoctorChecks(true, [], fakeFs(BASE));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.id).toBe("unix-wall");
    expect(lines[0]!.status).toBe("ok");
    expect(lines[0]!.message).toBe(
      "no person has an active link to a Unix account, so there are no granted folders to compare with Unix permissions",
    );
  });

  test("grants and permissions agree: one ok summary line", () => {
    const fs = fakeFs({ ...BASE, "/srv/projects/a": dir(0o2770, 0, 2000) });
    const lines = unixWallDoctorChecks(
      true,
      [person(alice, ["/home/alice", "/srv/projects/a"]), person(bob, ["/home/bob"])],
      fs,
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ id: "unix-wall", status: "ok", source: "config" });
    expect(lines[0]!.message).toBe(
      "Unix permissions compared with the folders given by name to 2 people (3 folders): they agree. Read from owner, group and mode bits as the service account sees them; ACLs and a network file server's own rules are not read, and a shell still reaches whatever its account may (docs/install-dedicated-server.md, section 7)",
    );
    expect(lines[0]!.raw).toBe(`OK: ${lines[0]!.message}`);
  });

  test("a granted folder the account cannot enter is a warning that names the folder on the way", () => {
    const fs = fakeFs({
      ...BASE,
      "/srv/projects": dir(0o750, 0, 3000),
      "/srv/projects/a": dir(0o770, 0, 2000),
    });
    const lines = unixWallDoctorChecks(true, [person(alice, ["/srv/projects/a"])], fs);
    expect(lines.map((l) => l.id)).toEqual(["unix-wall-1", "unix-wall"]);
    expect(lines[0]!.status).toBe("warning");
    expect(lines[0]!.message).toBe(
      "the Unix account alice (uid 1001) cannot enter the folder /srv/projects/a it was given: the folder /srv/projects on the way (mode 0750, owner uid 0, group gid 3000) does not let it pass. Give the account that folder's group, or take the folder away in Settings → Users",
    );
    expect(lines[1]!.status).toBe("warning");
    expect(lines[1]!.message.startsWith(
      "Unix permissions compared with the folders given by name to 1 person (1 folder): 1 mismatch listed in this report.",
    )).toBe(true);
  });

  test("the folder itself closed, and a folder that can be entered but not listed", () => {
    const fs = fakeFs({
      ...BASE,
      "/srv/projects/a": dir(0o770, 0, 3000),
      "/srv/projects/b": dir(0o711, 0, 0),
    });
    const lines = unixWallDoctorChecks(
      true,
      [person(alice, ["/srv/projects/a", "/srv/projects/b"])],
      fs,
    );
    expect(lines.map((l) => l.message).slice(0, 2)).toEqual([
      "the Unix account alice (uid 1001) cannot enter the folder /srv/projects/a it was given (mode 0770, owner uid 0, group gid 3000). Give the account the folder's group, or take the folder away in Settings → Users",
      "the Unix account alice (uid 1001) can enter but not list the folder /srv/projects/b it was given (mode 0711, owner uid 0, group gid 0). Give the account read permission on it, or take the folder away in Settings → Users",
    ]);
  });

  test("a granted folder open to everyone, and a home readable by everyone", () => {
    const fs = fakeFs({
      ...BASE,
      "/home/alice": dir(0o755, 1001, 1001),
      "/srv/projects/a": dir(0o777, 0, 0),
      "/srv/projects/c": dir(0o1777, 0, 0),
    });
    const lines = unixWallDoctorChecks(
      true,
      [person(alice, ["/srv/projects/a", "/srv/projects/c"])],
      fs,
    );
    const messages = lines.filter((l) => l.id !== "unix-wall").map((l) => l.message);
    expect(messages).toEqual([
      "the home folder of the Unix account alice (uid 1001) /home/alice can be read by every account on the server (mode 0755, owner uid 1001, group gid 1001): a colleague who was not given it in DeckTerm can still read it from their own terminal, as far as the files inside allow. Remove the others' permissions (chmod o-rwx)",
      "the granted folder /srv/projects/a can be read and changed by every account on the server (mode 0777, owner uid 0, group gid 0): a colleague who was not given it in DeckTerm can still read it from their own terminal, as far as the files inside allow, and can add, delete and rename entries in it. Remove the others' permissions (chmod o-rwx)",
      "the granted folder /srv/projects/c can be read and changed by every account on the server (mode 1777, owner uid 0, group gid 0): a colleague who was not given it in DeckTerm can still read it from their own terminal, as far as the files inside allow, and can add entries in it (the sticky bit stops them deleting or renaming other people's). Remove the others' permissions (chmod o-rwx)",
    ]);
  });

  test("an open folder inside a closed one is not open to everyone", () => {
    const fs = fakeFs({
      ...BASE,
      "/srv/projects": dir(0o750, 0, 2000),
      "/srv/projects/a": dir(0o777, 0, 0),
    });
    const lines = unixWallDoctorChecks(true, [person(alice, ["/srv/projects/a"])], fs);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.status).toBe("ok");
  });

  test("a granted folder that a member who was not given it can read through its group", () => {
    const carol = { username: "carol", uid: 1003, groupGids: [1003, 2000] };
    const fs = fakeFs({
      ...BASE,
      "/home/carol": dir(0o700, 1003, 1003),
      "/srv/projects/a": dir(0o2750, 0, 2000),
    });
    const lines = unixWallDoctorChecks(
      true,
      [
        person(alice, ["/srv/projects/a"]),
        person(bob, []),
        person(carol, []),
        // An administrator may use every folder through the role: never listed.
        person({ username: "dave", uid: 1004, groupGids: [1004, 2000] }, [], {
          role: "admin",
          home: null,
        }),
      ],
      fs,
    );
    expect(lines.map((l) => l.message)[0]).toBe(
      "the granted folder /srv/projects/a can also be read by Unix accounts of people who were not given it in DeckTerm: carol (uid 1003, through group gid 2000). Give them the folder in Settings → Users, or take their accounts out of the folder's group",
    );
    expect(lines).toHaveLength(2);
  });

  test("folders the service account may not look into, or that are missing, are counted, not judged", () => {
    const fs = fakeFs({ ...BASE, "/home/bob": "unseen" });
    const lines = unixWallDoctorChecks(
      true,
      [person(bob, ["/home/bob/work"], { home: null }), person(alice, ["/srv/projects/none"])],
      fs,
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]!.status).toBe("ok");
    expect(lines[0]!.message).toBe(
      "Unix permissions compared with the folders given by name to 2 people (2 folders): no mismatch in what could be checked; 1 folder could not be checked because the service account may not look inside the folder that holds it (normal inside a home closed to others); 1 folder was not found. Read from owner, group and mode bits as the service account sees them; ACLs and a network file server's own rules are not read, and a shell still reaches whatever its account may (docs/install-dedicated-server.md, section 7)",
    );
  });

  test("a stat error other than not-there or not-allowed is a fault with its own warning", () => {
    const fs = fakeFs({ ...BASE, "/srv/projects": { fault: "EIO" } });
    expect(accountFolderAccess(alice, "/srv/projects/a", fs)).toEqual({
      kind: "fault",
      at: "/srv/projects",
      code: "EIO",
    });
    const lines = unixWallDoctorChecks(true, [person(alice, ["/srv/projects/a"])], fs);
    expect(lines.map((l) => l.id)).toEqual(["unix-wall-1", "unix-wall"]);
    expect(lines[0]!.status).toBe("warning");
    expect(lines[0]!.message).toBe(
      "the folder /srv/projects could not be read (stat failed with EIO), so the folders given to people behind it could not be checked. That points to a fault such as a failing disk, a stale network mount or a loop of links, not to permissions",
    );
    expect(lines[1]!.status).toBe("warning");
    expect(
      lines[1]!.message.startsWith(
        "Unix permissions compared with the folders given by name to 1 person (1 folder): no mismatch in what could be checked; 1 folder could not be checked because reading a folder on the way failed (listed in this report).",
      ),
    ).toBe(true);
  });

  test("a home the open-to-everyone check cannot judge is counted, and the verdict is not that they agree", () => {
    const fs = fakeFs({
      ...BASE,
      "/home/alice": "unseen",
      "/srv/projects/a": dir(0o2770, 0, 2000),
    });
    const lines = unixWallDoctorChecks(true, [person(alice, ["/srv/projects/a"])], fs);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.status).toBe("ok");
    expect(
      lines[0]!.message.startsWith(
        "Unix permissions compared with the folders given by name to 1 person (1 folder): no mismatch in what could be checked; 1 folder could not be checked because the service account may not look inside the folder that holds it (normal inside a home closed to others).",
      ),
    ).toBe(true);
  });

  test("a folder only the check of members who were not given it cannot judge is counted", () => {
    // alice cannot pass /srv/projects, so her own check stops there; bob can
    // pass it through group 3000 and meets a folder the service may not see.
    const bobInGroup = { ...bob, groupGids: [1002, 3000] };
    const fs = fakeFs({
      ...BASE,
      "/srv/projects": dir(0o750, 0, 3000),
      "/srv/projects/a": "unseen",
    });
    const lines = unixWallDoctorChecks(
      true,
      [person(alice, ["/srv/projects/a"]), person(bobInGroup, [])],
      fs,
    );
    expect(lines.map((l) => l.id)).toEqual(["unix-wall-1", "unix-wall"]);
    expect(lines[1]!.message.startsWith(
      "Unix permissions compared with the folders given by name to 2 people (1 folder): 1 mismatch listed in this report; 1 folder could not be checked because the service account may not look inside the folder that holds it (normal inside a home closed to others).",
    )).toBe(true);
  });

  test("an account that no longer matches its link is a warning and is not checked", () => {
    const lines = unixWallDoctorChecks(
      true,
      [person(alice, ["/srv/projects"], { account: null })],
      fakeFs(BASE),
    );
    expect(lines[0]).toMatchObject({ id: "unix-wall-1", status: "warning" });
    expect(lines[0]!.message).toBe(
      "the Unix account alice (uid 1001) linked to a person no longer matches the system's account database (removed, or its user or group id changed), so its folders were not checked (docs/security-model.md, section 9.2)",
    );
  });

  test("an account that could not be checked is a warning of its own, not a changed account", () => {
    const lines = unixWallDoctorChecks(
      true,
      [person(alice, ["/srv/projects"], { account: null, unchecked: true })],
      fakeFs(BASE),
    );
    expect(lines[0]).toMatchObject({ id: "unix-wall-1", status: "warning" });
    expect(lines[0]!.message).toBe(
      "the Unix account alice (uid 1001) linked to a person could not be checked just now (the system's account lookup failed), so its folders were not checked; open Setup again in a moment",
    );
  });

  test("many mismatches: at most 12 lines, then one line with the rest", () => {
    const table: Record<string, FolderFacts> = { ...BASE } as Record<string, FolderFacts>;
    const folders: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      table[`/srv/projects/p${i}`] = dir(0o700, 0, 0);
      folders.push(`/srv/projects/p${i}`);
    }
    const lines = unixWallDoctorChecks(true, [person(alice, folders)], fakeFs(table));
    expect(lines).toHaveLength(14);
    expect(lines[12]).toMatchObject({ id: "unix-wall-13", status: "warning" });
    expect(lines[12]!.message).toBe(
      "and 3 more mismatches between granted folders and Unix permissions; fix the ones above and open Setup again",
    );
    expect(lines[13]!.message.includes("15 mismatches listed in this report")).toBe(true);
  });
});

describe("unixWallPeople: who is checked and against which folders", () => {
  const roots = [
    { id: "r-home-a", path: "/home/alice", status: "active" as const },
    { id: "r-proj", path: "/srv/projects/a", status: "active" as const },
    { id: "r-gone", path: "/srv/projects/gone", status: "missing" as const },
  ];
  const lookup = (username: string) =>
    username === "alice"
      ? { exists: true, uid: 1001, gid: 1001, home: "/home/alice", groupGids: [1001, 2000] }
      : username === "bob"
        ? { exists: true, uid: 1999, gid: 1002, home: "/home/bob", groupGids: [1002] }
        : { exists: false, uid: -1, gid: -1, home: "", groupGids: [] };

  test("active links of enabled people, with the folders given to them by name", () => {
    const people = unixWallPeople({
      users: [
        { id: "u-a", role: "member", disabled: false },
        { id: "u-b", role: "admin", disabled: false },
        { id: "u-c", role: "member", disabled: true },
        { id: "u-d", role: "member", disabled: false },
      ],
      mappings: [
        { userId: "u-a", osUsername: "alice", osUid: 1001, osGid: 1001, status: "active" },
        { userId: "u-b", osUsername: "bob", osUid: 1002, osGid: 1002, status: "active" },
        { userId: "u-c", osUsername: "carol", osUid: 1003, osGid: 1003, status: "active" },
        { userId: "u-d", osUsername: "dave", osUid: 1004, osGid: 1004, status: "suspended" },
      ],
      grants: [
        { userId: "u-a", capability: "root.use", resourceType: "root", resourceId: "r-home-a" },
        { userId: "u-a", capability: "root.use", resourceType: "root", resourceId: "r-proj" },
        { userId: "u-a", capability: "root.use", resourceType: "root", resourceId: "r-gone" },
        { userId: "u-a", capability: "terminal.create", resourceType: "root", resourceId: "r-proj" },
        { userId: "u-b", capability: "root.use", resourceType: "*", resourceId: "*" },
      ],
      roots,
      lookup,
    });
    expect(people).toEqual([
      {
        username: "alice",
        uid: 1001,
        role: "member",
        account: { username: "alice", uid: 1001, groupGids: [1001, 2000] },
        home: "/home/alice",
        folders: ["/home/alice", "/srv/projects/a"],
      },
      // bob's uid changed on the system since the link: not checked.
      { username: "bob", uid: 1002, role: "admin", account: null, home: null, folders: [] },
    ]);
  });
});

describe("unixWallPeople: a lookup without an answer", () => {
  test("the person is listed as not checked, and the others are checked as usual", () => {
    const people = unixWallPeople({
      users: [
        { id: "u-a", role: "member", disabled: false },
        { id: "u-b", role: "member", disabled: false },
      ],
      mappings: [
        { userId: "u-a", osUsername: "alice", osUid: 1001, osGid: 1001, status: "active" },
        { userId: "u-b", osUsername: "bob", osUid: 1002, osGid: 1002, status: "active" },
      ],
      grants: [],
      roots: [],
      lookup: (username) =>
        username === "alice"
          ? null
          : { exists: true, uid: 1002, gid: 1002, home: "/home/bob", groupGids: [1002] },
    });
    expect(people.map((p) => [p.username, p.account !== null, p.unchecked ?? false])).toEqual([
      ["alice", false, true],
      ["bob", true, false],
    ]);
  });
});

describe("the real file system (nodeUnixWallFs)", () => {
  const base = mkdtempSync(join(tmpdir(), "unix-wall-"));
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  test("the owner can enter a 0700 folder; another account cannot", () => {
    const mine = join(base, "mine");
    mkdirSync(mine);
    chmodSync(mine, 0o700);
    chmodSync(base, 0o755);
    const uid = process.getuid!();
    const gid = process.getgid!();
    const me = { username: "me", uid, groupGids: [gid] };
    // An account in none of this folder's classes but "others".
    const stranger = { username: "stranger", uid: 4_000_000, groupGids: [4_000_000] };
    const access = accountFolderAccess(me, mine, nodeUnixWallFs);
    // Every folder above the test's temporary folder must let its owner pass
    // too; that is true of a temporary folder made for this run.
    expect(access).toMatchObject({ kind: "ok", via: "owner" });
    // It is stopped at the folder or, when the temporary folder above it is
    // closed to others (as one made with mktemp is), already there.
    const refused = accountFolderAccess(stranger, mine, nodeUnixWallFs);
    expect(refused.kind).toBe("no_enter");
    const at = refused.kind === "no_enter" ? refused.at : "";
    expect(at === mine || mine.startsWith(`${at}/`)).toBe(true);
  });
});
