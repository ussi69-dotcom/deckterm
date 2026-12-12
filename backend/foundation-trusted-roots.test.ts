import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import {
  createInvitedUser,
  createOsMapping,
  grantScopedCapability,
  initializeFoundationState,
  provisionProjectRoot,
  recordOsMappingRoot,
  type FoundationState,
} from "./services/foundation-state";
import {
  osMappingProtectedPathsFor,
  resolveMappedHome,
} from "./services/os-mapping-eligibility";
import { untrustedLinkRootDoctorChecks } from "./onboarding-doctor";

/**
 * Isolation plan slice I14, fix round 2 (design 5.13): under per-user
 * isolation the server resolves a link on a granted folder's path, when it
 * stores the folder, only if the root helper would follow it (every folder on
 * the way and the link itself belong to root or the trusted account, and no
 * one else may write them). Otherwise it stores the folder as spelled, marked
 * "link_untrusted", so the root helper meets the link on every request and
 * refuses it, and the Setup doctor names the folder. With isolation off both
 * are resolved as before.
 *
 * Trusted sets: the allowed-folder list, root and the service account (this
 * test's account); a person's home, root and that person (here also this
 * account). Foundation-bearing: its own chained bun test call in test:unit.
 *
 * The folders live under HOME: every folder from / to HOME must be trusted
 * for a link below it to be trusted (the real /tmp is world-writable). A
 * folder of mode 0777 under it makes a link untrusted.
 */

const HOME = process.env.HOME || "/";
const ME = { name: userInfo().username, uid: process.getuid!(), gid: process.getgid!() };
const ISOLATION_ON = { DECKTERM_OS_ISOLATION: "1", HOME };
const ISOLATION_OFF = { HOME };

/** Every folder from / down to HOME is root's or ours and not writable by others. */
function homeChainTrusted(): boolean {
  let p = HOME;
  for (;;) {
    const st = lstatSync(p);
    if (st.isSymbolicLink() || ![0, ME.uid].includes(st.uid) || (st.mode & 0o022) !== 0) {
      return false;
    }
    if (p === "/") return true;
    p = dirname(p);
  }
}
const trustedHome = homeChainTrusted();

let base = "";
let real = "";
const parents: string[] = [];

function stateFolder(): string {
  const parent = mkdtempSync(join(tmpdir(), "dk-troots-"));
  parents.push(parent);
  return join(parent, "s");
}

beforeAll(() => {
  base = mkdtempSync(join(HOME, ".dk-trusted-"));
  real = realpathSync(base);
  for (const name of ["work1", "work2", "home1", "home2"]) {
    mkdirSync(join(base, "data", name), { recursive: true, mode: 0o700 });
  }
  // Made by us in a folder only we may write: trusted.
  symlinkSync("data", join(base, "tlink"));
  // In a folder everyone may write: another account could have put it there.
  mkdirSync(join(base, "open"));
  chmodSync(join(base, "open"), 0o777);
  symlinkSync("../data", join(base, "open", "ulink"));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
  for (const parent of parents) rmSync(parent, { recursive: true, force: true });
});

const trustedEntry = () => join(base, "tlink", "work1");
const untrustedEntry = () => join(base, "open", "ulink", "work2");

async function rootsOf(env: Record<string, string>): Promise<FoundationState> {
  return initializeFoundationState({
    stateDir: stateFolder(),
    allowedFileRoots: [trustedEntry(), untrustedEntry()],
    env,
  });
}

describe("the allowed-folder list", () => {
  test.skipIf(!trustedHome)("isolation on: an entry behind an untrusted link is stored as spelled and the doctor names it; one behind a trusted link is resolved", async () => {
    const state = await rootsOf(ISOLATION_ON);
    try {
      const byPath = new Map(state.roots.map((r) => [r.path, r]));
      expect(byPath.get(join(real, "data", "work1"))?.warning ?? null).toBeNull();
      const kept = byPath.get(untrustedEntry());
      expect(kept).toBeDefined();
      expect(kept?.warning).toBe("link_untrusted");
      expect(byPath.has(join(real, "data", "work2"))).toBe(false);

      const lines = untrustedLinkRootDoctorChecks(true, state.roots);
      expect(lines).toHaveLength(1);
      expect(lines[0]!.status).toBe("warning");
      expect(lines[0]!.message).toContain(untrustedEntry());
      expect(lines[0]!.message).toContain(join(base, "open"));
      expect(lines[0]!.message).toContain("file, git and search");
      expect(lines[0]!.message).toContain("real path");
      expect(lines[0]!.message).toContain("writable only by its owner");
    } finally {
      state.db.close();
    }
  });

  test("isolation off: both entries are resolved as before and the doctor says nothing", async () => {
    const state = await rootsOf(ISOLATION_OFF);
    try {
      const paths = state.roots.map((r) => r.path).sort();
      expect(paths).toEqual([join(real, "data", "work1"), join(real, "data", "work2")].sort());
      expect(state.roots.every((r) => r.warning === null)).toBe(true);
      expect(untrustedLinkRootDoctorChecks(false, state.roots)).toEqual([]);
    } finally {
      state.db.close();
    }
  });
});

describe("a person's home", () => {
  const protectedPaths = () => osMappingProtectedPathsFor(join(tmpdir(), "no-such-state"));

  test.skipIf(!trustedHome)("isolation on: a home behind an untrusted link keeps its spelling; behind a trusted link it is resolved", () => {
    expect(
      resolveMappedHome(join(base, "open", "ulink", "home2"), ME.uid, protectedPaths(), {
        isolation: true,
      }),
    ).toEqual({ ok: true, path: join(base, "open", "ulink", "home2") });
    expect(
      resolveMappedHome(join(base, "tlink", "home1"), ME.uid, protectedPaths(), {
        isolation: true,
      }),
    ).toEqual({ ok: true, path: join(real, "data", "home1") });
  });

  test("isolation off: both are resolved as before", () => {
    for (const [given, name] of [
      [join(base, "open", "ulink", "home2"), "home2"],
      [join(base, "tlink", "home1"), "home1"],
    ] as const) {
      expect(resolveMappedHome(given, ME.uid, protectedPaths())).toEqual({
        ok: true,
        path: join(real, "data", name),
      });
    }
  });

  test.skipIf(!trustedHome)("isolation on: a home kept as spelled is stored, marked, loaded back at the next start, and named by the doctor", async () => {
    const stateDir = stateFolder();
    const first = await initializeFoundationState({ stateDir, allowedFileRoots: [], env: ISOLATION_ON });
    const userId = createInvitedUser(first.db, {
      provider: "cloudflare_access",
      issuer: "",
      subject: "home-sub",
      role: "member",
    }).user.id;
    createOsMapping(first.db, {
      userId,
      osUsername: ME.name,
      osUid: ME.uid,
      osGid: ME.gid,
      createdBy: "test-owner",
    });
    const home = join(base, "open", "ulink", "home2");
    const { rootId } = await provisionProjectRoot(first, home, ISOLATION_ON, new Date(), {
      trustedUids: [0, ME.uid],
    });
    grantScopedCapability(first.db, { userId, capability: "root.use", resourceType: "root", resourceId: rootId });
    recordOsMappingRoot(first.db, { userId, rootId });
    const stored = first.roots.find((r) => r.id === rootId);
    expect(stored?.path).toBe(home);
    expect(stored?.warning).toBe("link_untrusted");
    first.db.close();

    const again = await initializeFoundationState({ stateDir, allowedFileRoots: [], env: ISOLATION_ON });
    try {
      const loaded = again.roots.find((r) => r.id === rootId);
      expect(loaded?.path).toBe(home);
      expect(loaded?.warning).toBe("link_untrusted");
      const lines = untrustedLinkRootDoctorChecks(true, again.roots);
      expect(lines.map((l) => l.message.includes(home))).toEqual([true]);
    } finally {
      again.db.close();
    }
  });
});
