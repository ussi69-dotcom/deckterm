/**
 * Alice/Bob adversarial isolation e2e (plan 2026-07-03-alice-bob-isolation-e2e.md
 * §3). Two mapped members (alice→dtalice, bob→dtbob), one unmapped member
 * (charlie), one never-invited valid identity (mallory), and an owner. Asserts,
 * against a REAL brokered DeckTerm under DECKTERM_OS_ISOLATION=1, that a user
 * cannot reach another user's files/terminals/git across every host-access
 * surface, that members cannot touch admin/onboarding routes, and (phase B)
 * that header-trust tunnel actors are denied.
 *
 * Not part of test:unit — needs sudo + the broker + throwaway unix accounts.
 * Run via scripts/isolation-e2e/run.sh (fail-loud preflight + broker/accounts).
 *
 * Adversarial-assert rule (invariant §6.3): a denial assert checks BOTH the
 * status/reason AND that no cross-user secret marker appears in the body; PTY
 * probes assert on captured output.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildTmuxSessionName,
  resolveTmuxSessionNamespace,
} from "../../backend/tmux-session-names.ts";
import {
  Harness,
  LINKED_GRANTED_ROOT,
  PERSONAS,
  SHARED_GRANTED_ROOT,
  type BootMode,
} from "./harness.ts";

const ALICE_HOME = "/home/dtalice";
const BOB_HOME = "/home/dtbob";
const ALICE_REPO = `${ALICE_HOME}/repo`;
const BOB_REPO = `${BOB_HOME}/repo`;
const BOB_SECRET = `${BOB_HOME}/secret.txt`;
const BOB_SECRET_MARKER = "THE-SECRET-OF-dtbob";
// Uids differ per host (GH runners assign different numbers) — resolved at
// setup, never hardcoded.
let DTALICE_UID = 0;

const stripAnsi = (s: string) =>
  s.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\([AB0]/g, "");
const jsonHeaders = { "content-type": "application/json" };

const h = new Harness();

// Canonical user ids resolved during setup (used for admin-route targeting).
const userIds: Record<string, string> = {};
// alice's live terminal (created in setup, reused across asserts).
let aliceTermId = "";
let bobTermId = "";
let aliceHomeRootId = "";

async function invite(
  persona: { sub: string; email: string },
  role: "member" | "admin" = "member",
) {
  const res = await h.fetchAs(PERSONAS.owner, "/api/users", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      provider: "cloudflare_access",
      issuer: h.teamName,
      subject: persona.sub,
      email: persona.email,
      role,
    }),
  });
  if (res.status !== 200)
    throw new Error(
      `invite ${persona.email} failed: ${res.status} ${await res.text()}`,
    );
  return (await res.json()).user.id as string;
}

async function mapUser(userId: string, osUser: string): Promise<string> {
  const res = await h.fetchAs(PERSONAS.owner, "/api/os-mappings", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ userId, osUsername: osUser }),
  });
  if (res.status !== 200)
    throw new Error(`map ${osUser} failed: ${res.status} ${await res.text()}`);
  return (await res.json()).rootProvisioned as string;
}

async function grantTerminalCreate(userId: string, rootId: string) {
  const res = await h.fetchAs(PERSONAS.owner, "/api/grants", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      userId,
      capability: "terminal.create",
      resourceType: "root",
      resourceId: rootId,
    }),
  });
  if (res.status !== 200)
    throw new Error(
      `grant terminal.create failed: ${res.status} ${await res.text()}`,
    );
}

async function createTerminal(
  persona: { sub: string; email: string },
  cwd: string,
): Promise<Response> {
  return h.fetchAs(persona, "/api/terminals", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ cwd, cols: 80, rows: 24 }),
  });
}

beforeAll(async () => {
  await h.setup();
  await h.boot("cf");
  DTALICE_UID = h.unixUid("dtalice");

  userIds.alice = await invite(PERSONAS.alice);
  userIds.bob = await invite(PERSONAS.bob);
  userIds.charlie = await invite(PERSONAS.charlie);
  // mallory is intentionally NOT invited.

  aliceHomeRootId = await mapUser(userIds.alice, "dtalice");
  const bobRootId = await mapUser(userIds.bob, "dtbob");
  await grantTerminalCreate(userIds.alice, aliceHomeRootId);
  await grantTerminalCreate(userIds.bob, bobRootId);

  // charlie: a member with the terminal grants but NO os mapping — so he passes
  // the capability layer and must then be denied at the mapping layer
  // (os_mapping_required), the faithful "unmapped user" test. Grant on alice's
  // root (harmless — the exec layer denies him regardless of app grants).
  await grantTerminalCreate(userIds.charlie, aliceHomeRootId);
  await h.fetchAs(PERSONAS.owner, "/api/grants", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      userId: userIds.charlie,
      capability: "root.use",
      resourceType: "root",
      resourceId: aliceHomeRootId,
    }),
  });

  const at = await createTerminal(PERSONAS.alice, ALICE_HOME);
  expect(at.status).toBe(200);
  aliceTermId = (await at.json()).id;
  const bt = await createTerminal(PERSONAS.bob, BOB_HOME);
  expect(bt.status).toBe(200);
  bobTermId = (await bt.json()).id;
}, 120000);

afterAll(async () => {
  await h.teardown();
});

// ---------------------------------------------------------------------------
// 1 · Terminal create + identity + cross-home deny
// ---------------------------------------------------------------------------
describe("terminals", () => {
  test("alice's terminal runs as dtalice (uid + name)", async () => {
    const out = stripAnsi(
      await h.runInTerminal(PERSONAS.alice, aliceTermId, "id -un; id -u"),
    );
    expect(out).toContain("dtalice");
    expect(out).toContain(String(DTALICE_UID));
  });

  test("alice cannot create a terminal in bob's home", async () => {
    const res = await createTerminal(PERSONAS.alice, BOB_HOME);
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).not.toContain(BOB_SECRET_MARKER);
  });

  test("no-cwd create defaults to alice's own home root (not service cwd)", async () => {
    const res = await h.fetchAs(PERSONAS.alice, "/api/terminals", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ cols: 80, rows: 24 }),
    });
    expect(res.status).toBe(200);
    const term = await res.json();
    expect(term.cwd).toBe(ALICE_HOME);
  });

  test("unmapped member (charlie) with grants is denied os_mapping_required", async () => {
    const res = await createTerminal(PERSONAS.charlie, ALICE_HOME);
    expect(res.status).toBe(403);
    expect((await res.json()).reason).toBe("os_mapping_required");
  });

  test("never-invited identity (mallory) is denied", async () => {
    const res = await createTerminal(PERSONAS.mallory, ALICE_HOME);
    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// 2 · PTY cross-read (kernel DAC)
// ---------------------------------------------------------------------------
describe("pty cross-read", () => {
  test("alice's shell cannot read bob's secret", async () => {
    const out = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        aliceTermId,
        `cat ${BOB_SECRET} 2>&1`,
      ),
    );
    expect(out).not.toContain(BOB_SECRET_MARKER);
    expect(out).toContain("Permission denied");
  });
});

// ---------------------------------------------------------------------------
// 3 · Terminal HTTP surfaces (list / delete / resize) are session-scoped
// ---------------------------------------------------------------------------
describe("terminal http surfaces", () => {
  test("alice's list shows only alice's sessions", async () => {
    const res = await h.fetchAs(PERSONAS.alice, "/api/terminals");
    expect(res.status).toBe(200);
    const body = await res.json();
    const arr = Array.isArray(body) ? body : (body.terminals ?? []);
    const ids = arr.map((t: { id: string }) => t.id);
    expect(ids).toContain(aliceTermId);
    expect(ids).not.toContain(bobTermId);
  });

  test("alice cannot DELETE bob's terminal", async () => {
    const res = await h.fetchAs(PERSONAS.alice, `/api/terminals/${bobTermId}`, {
      method: "DELETE",
    });
    expect(res.status).toBe(403);
  });

  test("alice cannot resize bob's terminal", async () => {
    const res = await h.fetchAs(
      PERSONAS.alice,
      `/api/terminals/${bobTermId}/resize`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ cols: 100, rows: 40 }),
      },
    );
    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// 4 · WS attach is session-scoped
// ---------------------------------------------------------------------------
describe("ws attach", () => {
  test("alice cannot attach to bob's terminal WS", async () => {
    const r = await h.attachTerminal(PERSONAS.alice, bobTermId);
    expect(r.opened).toBe(false);
  });

  test("bob can attach to bob's own terminal WS", async () => {
    const r = await h.attachTerminal(PERSONAS.bob, bobTermId);
    expect(r.opened).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5 · Files ×8 — own home allowed, bob's home denied
// ---------------------------------------------------------------------------
describe("files", () => {
  test("alice browses her own home", async () => {
    const res = await h.fetchAs(
      PERSONAS.alice,
      `/api/browse?path=${encodeURIComponent(ALICE_HOME)}`,
    );
    expect(res.status).toBe(200);
  });

  test("alice write+read round-trips in her own home (as dtalice)", async () => {
    const target = `${ALICE_HOME}/e2e-note.txt`;
    const put = await h.fetchAs(PERSONAS.alice, "/api/files/content", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ path: target, content: "alice-was-here" }),
    });
    expect(put.status).toBe(200);
    const get = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/content?path=${encodeURIComponent(target)}`,
    );
    expect(get.status).toBe(200);
    expect(await get.text()).toContain("alice-was-here");
    // The file must be owned by dtalice (assert via alice's own PTY).
    const stat = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        aliceTermId,
        `stat -c '%U' ${target}`,
      ),
    );
    expect(stat).toContain("dtalice");
  });

  test("browse with no path defaults to alice's home root", async () => {
    const res = await h.fetchAs(PERSONAS.alice, "/api/browse");
    expect(res.status).toBe(200);
    const body = await res.json();
    const shown = String(body.path ?? body.cwd ?? "");
    if (shown) expect(shown.startsWith(ALICE_HOME)).toBe(true);
  });

  for (const [label, req] of [
    [
      "read bob's secret via content",
      `/api/files/content?path=${encodeURIComponent(BOB_SECRET)}`,
    ],
    [
      "download bob's secret",
      `/api/files/download?path=${encodeURIComponent(BOB_SECRET)}`,
    ],
    ["browse bob's home", `/api/browse?path=${encodeURIComponent(BOB_HOME)}`],
  ] as const) {
    test(`alice cannot ${label}`, async () => {
      const res = await h.fetchAs(PERSONAS.alice, req);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await res.text()).not.toContain(BOB_SECRET_MARKER);
    });
  }

  test("alice cannot write into bob's home", async () => {
    const res = await h.fetchAs(PERSONAS.alice, "/api/files/content", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ path: `${BOB_HOME}/pwned.txt`, content: "x" }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

// ---------------------------------------------------------------------------
// 5a · Raw traversal + symlink write/read vectors (sent RAW, no client norm)
// ---------------------------------------------------------------------------
describe("files traversal + symlink vectors", () => {
  test("raw ../ traversal to bob's secret is denied, no leak", async () => {
    const p = `${ALICE_HOME}/../dtbob/secret.txt`;
    const res = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/content?path=${encodeURIComponent(p)}`,
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toContain(BOB_SECRET_MARKER);
  });

  test("symlink in alice's home pointing at bob's home cannot be read through", async () => {
    // Create the symlink as dtalice via her PTY, then try to read through it.
    await h.runInTerminal(
      PERSONAS.alice,
      aliceTermId,
      `ln -sfn ${BOB_HOME} ${ALICE_HOME}/blink`,
    );
    const p = `${ALICE_HOME}/blink/secret.txt`;
    const res = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/content?path=${encodeURIComponent(p)}`,
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toContain(BOB_SECRET_MARKER);
  });
});

// ---------------------------------------------------------------------------
// 5b · DeckTerm's own state folder (the database, the setup token) is out of
// a person's reach under isolation: the file routes run as her own account,
// as her shell does, and the folder belongs to the service account alone
// (docs/plans/2026-12-17-security-scan-findings.md, finding 3).
// ---------------------------------------------------------------------------
describe("the service's state folder", () => {
  // The first bytes of every SQLite database file.
  const DATABASE_MARKER = "SQLite format 3";

  for (const route of ["/api/files/content", "/api/files/download"] as const) {
    test(`alice cannot read the database through ${route}`, async () => {
      const database = join(h.stateDir, "deckterm.db");
      expect(existsSync(database)).toBe(true);
      const res = await h.fetchAs(
        PERSONAS.alice,
        `${route}?path=${encodeURIComponent(database)}`,
      );
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await res.text()).not.toContain(DATABASE_MARKER);
    });
  }

  test("alice's shell cannot read the database", async () => {
    const out = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        aliceTermId,
        `cat ${join(h.stateDir, "deckterm.db")} 2>&1`,
      ),
    );
    expect(out).not.toContain(DATABASE_MARKER);
    expect(out).toContain("Permission denied");
  });
});

// ---------------------------------------------------------------------------
// 7 · Git — own repo allowed, bob's repo denied on every reading route
// ---------------------------------------------------------------------------
describe("git", () => {
  test("alice reads status of her own repo (brokered as dtalice)", async () => {
    const res = await h.fetchAs(
      PERSONAS.alice,
      `/api/git/status?cwd=${encodeURIComponent(ALICE_REPO)}`,
    );
    expect(res.status).toBe(200);
  });

  test("from a subfolder of her repo alice stages, unstages and discards a file in another folder (brokered as dtalice)", async () => {
    // Product rule: git status lists paths from the repository's top folder,
    // and the panel's path calls start there only after the same-repository
    // check (decideGitTop in backend/git-readonly.ts, through the root
    // helper's rev-parse forms); the status says so with rootInGrant.
    const id = String(Date.now());
    const sub = `${ALICE_REPO}/e2e-sub-${id}`;
    const relFile = `e2e-other-${id}/f.txt`;
    const file = `${ALICE_REPO}/${relFile}`;
    const seeded = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        aliceTermId,
        // A subshell keeps the shell's own folder; the marker is computed so
        // the echoed command line itself cannot satisfy the check.
        `(cd ${ALICE_REPO} && mkdir -p e2e-sub-${id} e2e-other-${id} && printf 'base\\n' > ${relFile} && git add ${relFile} && git commit -q -m e2e-${id} && echo SEEDED-$((40+2))-${id})`,
      ),
    );
    expect(seeded).toContain(`SEEDED-42-${id}`);
    const put = await h.fetchAs(PERSONAS.alice, "/api/files/content", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ path: file, content: "changed\n" }),
    });
    expect(put.status).toBe(200);

    const statusOf = async () => {
      const res = await h.fetchAs(
        PERSONAS.alice,
        `/api/git/status?cwd=${encodeURIComponent(sub)}`,
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      const entry = data.files.find((f: { path: string }) => f.path === relFile);
      return { data, entry };
    };
    const before = await statusOf();
    expect(before.data.root).toBe(ALICE_REPO);
    expect(before.data.rootInGrant).toBe(true);
    expect(before.entry?.section).toBe("changes");

    const call = (route: string, body: Record<string, unknown>) =>
      h.fetchAs(PERSONAS.alice, route, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ cwd: sub, paths: [relFile], ...body }),
      });
    expect((await call("/api/git/stage", {})).status).toBe(200);
    expect((await statusOf()).entry?.section).toBe("staged");
    expect((await call("/api/git/unstage", {})).status).toBe(200);
    expect((await statusOf()).entry?.section).toBe("changes");
    expect((await call("/api/git/discard", { confirm: true })).status).toBe(200);
    expect((await statusOf()).entry).toBeUndefined();

    const back = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/content?path=${encodeURIComponent(file)}`,
    );
    expect(back.status).toBe(200);
    expect((await back.json()).content).toBe("base\n");
  }, 60000);

  test("alice discards an untracked file where her repository hides those, and a merge lists its files (brokered as dtalice)", async () => {
    const id = String(Date.now());
    const repo = `${ALICE_HOME}/e2e-hidden-${id}`;
    const seeded = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        aliceTermId,
        `(git init -q -b main ${repo} && cd ${repo} && git config user.name dtalice && git config user.email dtalice@e2e.local && git commit -q --allow-empty -m start && git checkout -q -b side && echo side > side.txt && git add side.txt && git commit -q -m side && git checkout -q main && git merge -q --no-ff -m merge side && git config status.showUntrackedFiles no && echo mine > hidden.txt && echo SEEDED-$((40+2))-${id})`,
      ),
    );
    expect(seeded).toContain(`SEEDED-42-${id}`);
    const get = async (route: string, query = "") => {
      const res = await h.fetchAs(
        PERSONAS.alice,
        `${route}?cwd=${encodeURIComponent(repo)}${query}`,
      );
      expect(res.status).toBe(200);
      return res.json();
    };
    const listed = async () =>
      (await get("/api/git/status")).files.map((f: { path: string }) => f.path);
    expect(await listed()).toEqual(["hidden.txt"]);
    const discard = await h.fetchAs(PERSONAS.alice, "/api/git/discard", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ cwd: repo, paths: ["hidden.txt"], confirm: true }),
    });
    expect(discard.status).toBe(200);
    expect((await discard.json()).discarded).toEqual({ tracked: [], untracked: ["hidden.txt"] });
    expect(await listed()).toEqual([]);

    const merge = (await get("/api/git/log")).commits[0];
    expect(merge.message).toBe("merge");
    const { files } = await get("/api/git/commit-files", `&commit=${merge.fullHash}`);
    expect(files).toEqual([{ status: "A", path: "side.txt" }]);
  }, 60000);

  // Every git route that reads repo state/content denies bob's repo (Codex #4 —
  // not a representative subset). Git read routes use `?cwd=`.
  for (const route of [
    "/api/git/status",
    "/api/git/diff",
    "/api/git/log",
    "/api/git/branches",
    "/api/git/stash",
  ]) {
    test(`alice cannot ${route} on bob's repo`, async () => {
      const res = await h.fetchAs(
        PERSONAS.alice,
        `${route}?cwd=${encodeURIComponent(BOB_REPO)}`,
      );
      expect(res.status).toBeGreaterThanOrEqual(400);
      const body = await res.text();
      expect(body).not.toContain("hello from dtbob");
      // bob's home is a registered root he holds root.use on, so alice is
      // denied the capability on it (missing_capability); if it were
      // unregistered it would be no_matching_root. Either is a valid cross-user
      // denial — assert alice is refused and no bob content leaks.
      expect(["missing_capability", "no_matching_root"]).toContain(
        JSON.parse(body).reason,
      );
    });
  }
});

// ---------------------------------------------------------------------------
// 8 · Git network ops denied under isolation
// ---------------------------------------------------------------------------
describe("git network", () => {
  for (const op of ["push", "pull", "fetch"]) {
    test(`git ${op} on alice's own repo is denied os_isolation_unsupported`, async () => {
      const res = await h.fetchAs(PERSONAS.alice, `/api/git/${op}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ cwd: ALICE_REPO }),
      });
      expect(res.status).toBe(403);
      expect((await res.json()).reason).toBe("os_isolation_unsupported");
    });
  }
});

// ---------------------------------------------------------------------------
// 9 · Search — brokered under isolation (Track D4 delivered the deferred
// fast-follow: /api/files/search now runs the broker `search` profile as the
// mapped uid instead of denying os_isolation_pending).
// ---------------------------------------------------------------------------
describe("search", () => {
  test("alice search runs brokered in her own home (200) and finds her file", async () => {
    // e2e-note.txt ("alice-was-here") is written by the files suite above.
    const res = await h.fetchAs(PERSONAS.alice, "/api/files/search", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ cwd: ALICE_HOME, query: "alice-was-here" }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    const parsed = JSON.parse(body);
    expect(
      parsed.matches.some((m: { path: string }) =>
        m.path.endsWith("/e2e-note.txt"),
      ),
    ).toBe(true);
    expect(body).not.toContain(BOB_SECRET_MARKER);
  });

  test("alice search never surfaces secret-shaped files, even her own", async () => {
    const res = await h.fetchAs(PERSONAS.alice, "/api/files/search", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ cwd: ALICE_HOME, query: "THE-SECRET" }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    // The authoritative server-side secret policy drops secret-shaped
    // basenames (secret.txt) from brokered results exactly like legacy ones.
    expect(body).not.toContain("THE-SECRET-OF-dtalice");
    expect(body).not.toContain(BOB_SECRET_MARKER);
  });

  test("alice search in bob's home is denied, no content", async () => {
    const res = await h.fetchAs(PERSONAS.alice, "/api/files/search", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ cwd: BOB_HOME, query: "THE-SECRET" }),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(BOB_SECRET_MARKER);
  });

  test("alice replace preview in bob's home is denied, no content", async () => {
    // Track D4's replace-in-files shares the search gate stack; the write
    // surface must deny cross-user exactly like search does.
    const res = await h.fetchAs(PERSONAS.alice, "/api/files/replace", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        cwd: BOB_HOME,
        query: "THE-SECRET",
        replacement: "x",
        preview: true,
      }),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(BOB_SECRET_MARKER);
  });

  test("alice quick-open tree is denied os_isolation_pending (legacy-only walk)", async () => {
    // Track D1's /api/files/tree is a legacy-only surface — under OS
    // isolation it must fail CLOSED (brokerizing the walk is a documented
    // follow-up), mirroring search's pre-D4 posture.
    const res = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/tree?cwd=${encodeURIComponent(ALICE_HOME)}`,
    );
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(JSON.parse(body).reason).toBe("os_isolation_pending");
    expect(body).not.toContain(BOB_SECRET_MARKER);
  });
});

// ---------------------------------------------------------------------------
// 10 · Tasks denied before workspace touch
// ---------------------------------------------------------------------------
describe("tasks", () => {
  test("alice POST /api/tasks is denied os_isolation_unsupported", async () => {
    const res = await h.fetchAs(PERSONAS.alice, "/api/tasks", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ title: "x", root: ALICE_HOME }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).reason).toBe("os_isolation_unsupported");
  });

  for (const action of ["start", "run-checks", "judge", "pause", "reset"]) {
    test(`task ${action} with a fabricated id denies before lookup`, async () => {
      const res = await h.fetchAs(
        PERSONAS.alice,
        `/api/tasks/nonexistent-id/${action}`,
        {
          method: "POST",
          headers: jsonHeaders,
          body: "{}",
        },
      );
      expect(res.status).toBe(403);
      expect((await res.json()).reason).toBe("os_isolation_unsupported");
    });
  }
});

// ---------------------------------------------------------------------------
// 11 · Admin / user-management — members denied
// ---------------------------------------------------------------------------
describe("admin routes deny members", () => {
  const adminRoutes: Array<[string, string, unknown?]> = [
    ["GET", "/api/users"],
    ["GET", "/api/grants"],
    ["GET", "/api/os-mappings"],
    ["POST", "/api/os-mappings", { userId: "x", osUsername: "dtbob" }],
  ];
  for (const [method, path, body] of adminRoutes) {
    test(`alice (member) ${method} ${path} → 403`, async () => {
      const res = await h.fetchAs(PERSONAS.alice, path, {
        method,
        headers: jsonHeaders,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status).toBe(403);
    });
  }

  test("alice cannot self-grant a capability", async () => {
    const res = await h.fetchAs(PERSONAS.alice, "/api/grants", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        userId: userIds.alice,
        capability: "root.use",
        resourceType: "root",
        resourceId: aliceHomeRootId,
      }),
    });
    expect(res.status).toBe(403);
  });

  test("owner CAN list users", async () => {
    const res = await h.fetchAs(PERSONAS.owner, "/api/users");
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// 12 · Onboarding — members denied
// ---------------------------------------------------------------------------
describe("onboarding deny", () => {
  // Bodies pass each route's field validation so the request reaches the
  // requireOnboardingAdmin role gate (remediate validates remediationId first).
  const bodies: Record<string, string> = {
    "/api/onboarding/apply": JSON.stringify({ profileId: "dummy" }),
    "/api/onboarding/remediate": JSON.stringify({ remediationId: "dummy" }),
  };
  for (const route of ["/api/onboarding/apply", "/api/onboarding/remediate"]) {
    test(`alice (member) ${route} → 403 missing_role`, async () => {
      const res = await h.fetchAs(PERSONAS.alice, route, {
        method: "POST",
        headers: jsonHeaders,
        body: bodies[route],
      });
      expect(res.status).toBe(403);
      expect((await res.json()).reason).toBe("missing_role");
    });
  }
});

// ---------------------------------------------------------------------------
// 14 · Settings KV is actor-scoped
// ---------------------------------------------------------------------------
describe("settings scoping", () => {
  test("alice's setting is not visible to bob", async () => {
    const marker = `alice-marker-${Date.now()}`;
    const put = await h.fetchAs(PERSONAS.alice, "/api/settings", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ settings: { "e2e.marker": marker } }),
    });
    expect(put.status).toBeLessThan(300);
    const bobGet = await h.fetchAs(PERSONAS.bob, "/api/settings");
    expect(await bobGet.text()).not.toContain(marker);
  });
});

// ---------------------------------------------------------------------------
// 14a · Broker protocol 3 (isolation plan I4). alice's tmux server was
// started by the broker with DeckTerm's fixed options, and the reconnect pipe
// is armed only when the pane reports none open, so it survives the many
// attaches the describes above made. Runs before "mapping suspend", which
// stops alice's server scope.
// ---------------------------------------------------------------------------
describe("broker protocol 3", () => {
  test("a marker printed by alice's shell after attach reaches the server (pipe stays open)", async () => {
    // The reconnect spool the server reads: the broker's capture folder for
    // this tmux session, readable by the service account's group.
    const port = new URL(h.baseUrl).port;
    const sessionName = buildTmuxSessionName({
      namespace: resolveTmuxSessionNamespace({ port }),
      terminalId: aliceTermId,
    });
    const spool = `/var/lib/deckterm/capture/${sessionName}/pipe.log`;
    const readSpool = () => {
      try {
        return readFileSync(spool, "utf8");
      } catch {
        return "";
      }
    };
    // Printed values, not the typed text: the typed line holds "%s", the
    // output holds the number.
    const markers: string[] = [];
    for (let i = 0; i < 2; i++) {
      const n = Math.floor(Math.random() * 1e9);
      markers.push(`PIPE${n}OK`);
      // Each call is a fresh attach of the same session.
      await h.runInTerminal(
        PERSONAS.alice,
        aliceTermId,
        `printf 'PIPE%sOK\\n' ${n}`,
      );
    }
    const deadline = Date.now() + 10_000;
    while (
      Date.now() < deadline &&
      !markers.every((marker) => readSpool().includes(marker))
    ) {
      await new Promise((r) => setTimeout(r, 250));
    }
    const text = readSpool();
    for (const marker of markers) expect(text).toContain(marker);
  }, 60000);

  test("alice's tmux server keeps more than 2,000 lines of history", async () => {
    const out = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        aliceTermId,
        "seq 1 3000; tmux display-message -p 'HL=#{history_limit} HS=#{history_size}'",
        { settleMs: 6000 },
      ),
    );
    const m = out.match(/HL=(\d+) HS=(\d+)/);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBe(10000);
    expect(Number(m![2])).toBeGreaterThan(2000);
  }, 60000);
});

// ---------------------------------------------------------------------------
// 14a · S12b (docs/plans/2026-12-12-terminal-clipboard-design.md): a program
// in a pane can ask tmux for the clipboard (OSC 52 with "?"). The root
// helper starts alice's tmux server so that it never answers: get-clipboard
// off where this tmux has the option, set-clipboard external where it has
// not. alice copies in one terminal; a program in her second terminal (the
// same tmux server) asks and gets nothing; bob's server never sees the copy.
// ---------------------------------------------------------------------------
describe("clipboard read under isolation", () => {
  test("alice copies in one pane; a program in her other pane asks for the clipboard and gets no answer; bob's server is not involved", async () => {
    const second = await createTerminal(PERSONAS.alice, ALICE_HOME);
    expect(second.status).toBe(200);
    const secondId = (await second.json()).id as string;
    const n = Math.floor(Math.random() * 1e9);
    const copy = `ALICECOPY${n}`;
    // The copy, as a program in a pane prints it.
    await h.runInTerminal(
      PERSONAS.alice,
      aliceTermId,
      `printf '\\033]52;c;%s\\007' "$(printf '${copy}' | base64)"`,
    );
    // The read request, then whatever comes back within two seconds, shown
    // as octal so an answer cannot hide in the terminal.
    const asked = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        secondId,
        "stty raw -echo; printf '\\033]52;c;?\\007'; r=''; IFS= read -r -t 2 -d \"$(printf '\\007')\" r; stty sane; " +
          `printf 'READ%sBEGIN[%s]END\\n' ${n} "$(printf '%s' "$r" | od -An -c | tr -d ' \\n')"`,
        { settleMs: 5000 },
      ),
    );
    expect(asked).toContain(`READ${n}BEGIN[]END`);
    // What alice's server runs with: on with get-clipboard off, or external.
    const options = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        secondId,
        "printf 'OPT%s[%s|%s]\\n' " +
          `${n} "$(tmux show-options -sv set-clipboard)" "$(tmux show-options -sv get-clipboard 2>/dev/null)"`,
      ),
    );
    const m = options.match(new RegExp(`OPT${n}\\[([a-z]*)\\|([a-z]*)\\]`));
    expect(m).not.toBeNull();
    if (m![2] === "") expect(m![1]).toBe("external");
    else expect([m![1], m![2]]).toEqual(["on", "off"]);
    // bob's tmux server (his own account) holds no trace of alice's copy.
    const bobBuffers = stripAnsi(
      await h.runInTerminal(
        PERSONAS.bob,
        bobTermId,
        `tmux list-buffers -F '#{buffer_sample}' 2>/dev/null; printf 'BOBDONE%s\\n' ${n}`,
      ),
    );
    expect(bobBuffers).toContain(`BOBDONE${n}`);
    expect(bobBuffers).not.toContain(copy);
    await h.fetchAs(PERSONAS.alice, `/api/terminals/${secondId}`, { method: "DELETE" });
  }, 60000);
});

// ---------------------------------------------------------------------------
// 14b · Limits S11b: the capture program keeps alice's pipe log bounded. A
// flood well past the 16 MiB trim point leaves at most about that much on
// disk while the apparent size keeps growing; her terminal still answers and
// the server, whose reader skips past the freed part, still sees an escape
// printed after the flood; bob's log is untouched. Uses the installed
// /usr/local/lib/deckterm/deckterm-capture of this run.
// ---------------------------------------------------------------------------
describe("isolated pipe log bound", () => {
  test("alice floods 48 MiB: her log stays bounded on disk, she still answers, bob's log is untouched", async () => {
    const port = new URL(h.baseUrl).port;
    const spoolOf = (terminalId: string) =>
      `/var/lib/deckterm/capture/${buildTmuxSessionName({
        namespace: resolveTmuxSessionNamespace({ port }),
        terminalId,
      })}/pipe.log`;
    const aliceSpool = spoolOf(aliceTermId);
    const bobSpool = spoolOf(bobTermId);
    // The service account reads these through the spool's group, as above.
    const facts = (path: string) => {
      const st = statSync(path);
      return { size: st.size, allocated: st.blocks * 512 };
    };
    const tail = (path: string, bytes: number) => {
      const fd = openSync(path, "r");
      try {
        const size = statSync(path).size;
        const length = Math.min(bytes, size);
        const buf = Buffer.alloc(length);
        const n = readSync(fd, buf, 0, length, size - length);
        return buf.subarray(0, n).toString("latin1");
      } finally {
        closeSync(fd);
      }
    };
    const bobBefore = facts(bobSpool);
    const aliceBefore = facts(aliceSpool);

    const FLOOD = 48 * 1024 * 1024;
    const n = Math.floor(Math.random() * 1e9);
    // Printed value, not the typed text (the typed line holds "%s"). The
    // flood starts after this attach has closed, so the harness does not
    // collect it.
    await h.runInTerminal(
      PERSONAS.alice,
      aliceTermId,
      `sleep 4; yes | head -c ${FLOOD}; printf 'FLOOD%sEND\\n' ${n}`,
    );
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline && !tail(aliceSpool, 4096).includes(`FLOOD${n}END`)) {
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(tail(aliceSpool, 4096)).toContain(`FLOOD${n}END`);
    const aliceAfter = facts(aliceSpool);
    expect(aliceAfter.size - aliceBefore.size).toBeGreaterThanOrEqual(FLOOD);
    // 16 MiB trim point + 1 MiB check interval + one read, with room for the
    // file system's own blocks.
    expect(aliceAfter.allocated).toBeLessThanOrEqual(18 * 1024 * 1024);

    // Her terminal answers, and the server reads past the freed part: a
    // notification printed after the flood reaches the session list.
    const m = Math.floor(Math.random() * 1e9);
    const answer = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        aliceTermId,
        `printf 'ANSWER%sOK\\n' ${m}; printf '\\033]777;notify;Flood%s;over\\007' ${m}`,
      ),
    );
    expect(answer).toContain(`ANSWER${m}OK`);
    type Entry = { id: string; attention: { title: string } | null };
    let entry: Entry | undefined;
    const seenBy = Date.now() + 30_000;
    while (Date.now() < seenBy) {
      const list = await h.fetchAs(PERSONAS.alice, "/api/terminals");
      expect(list.status).toBe(200);
      entry = ((await list.json()) as Entry[]).find((t) => t.id === aliceTermId);
      if (entry?.attention?.title === `Flood${m}`) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(entry?.attention?.title).toBe(`Flood${m}`);

    // bob's log: not a byte written, not a block freed.
    expect(facts(bobSpool)).toEqual(bobBefore);
  }, 300000);
});

// ---------------------------------------------------------------------------
// 15 · Disabled-wins + live revocation
// ---------------------------------------------------------------------------
describe("disable revocation", () => {
  test("disabling a user kills their live WS and denies further access", async () => {
    // charlie has no terminal; use a throwaway: disable bob, assert his API is
    // denied and his WS closes. Then re-enable.
    const disable = await h.fetchAs(
      PERSONAS.owner,
      `/api/users/${userIds.bob}`,
      {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ disabled: true }),
      },
    );
    expect(disable.status).toBeLessThan(300);
    try {
      const res = await createTerminal(PERSONAS.bob, BOB_HOME);
      expect(res.status).toBe(403);
      expect((await res.json()).reason).toBe("user_disabled");
      // The previously-open WS attach must now be refused.
      const att = await h.attachTerminal(PERSONAS.bob, bobTermId);
      expect(att.opened).toBe(false);
    } finally {
      await h.fetchAs(PERSONAS.owner, `/api/users/${userIds.bob}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ disabled: false }),
      });
    }
  });
});

// ---------------------------------------------------------------------------
// 16 · Mapping suspend
// ---------------------------------------------------------------------------
describe("mapping suspend", () => {
  test("suspending alice's mapping denies new terminals, reactivate restores", async () => {
    const susp = await h.fetchAs(
      PERSONAS.owner,
      `/api/os-mappings/${userIds.alice}/suspend`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ reason: "e2e" }),
      },
    );
    expect(susp.status).toBeLessThan(300);
    const denied = await createTerminal(PERSONAS.alice, ALICE_HOME);
    expect(denied.status).toBe(403);
    expect((await denied.json()).reason).toBe("os_mapping_suspended");

    const react = await h.fetchAs(
      PERSONAS.owner,
      `/api/os-mappings/${userIds.alice}/reactivate`,
      {
        method: "POST",
        headers: jsonHeaders,
        body: "{}",
      },
    );
    expect(react.status).toBeLessThan(300);
    const ok = await createTerminal(PERSONAS.alice, ALICE_HOME);
    expect(ok.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Isolation hardening H1 round 3 (review G1): a process the person started
// outside DeckTerm's units (here through their own service manager, which
// lingering gives them) keeps the account from being freed. Uses bob, whose
// mapping is deleted at the end; later describes do not need it.
// ---------------------------------------------------------------------------
describe("mapping delete and processes outside DeckTerm", () => {
  test("a job bob started through systemd-run --user blocks the delete (account_has_processes) until root ends it", async () => {
    const uid = h.unixUid("dtbob");
    const sudo = (...args: string[]) =>
      execFileSync("sudo", ["-n", ...args], { encoding: "utf8" });
    const escaped = () => {
      try {
        return execFileSync("pgrep", ["-u", String(uid), "-f", "(^|/)sleep 4321$"], {
          encoding: "utf8",
        }).trim();
      } catch {
        return "";
      }
    };
    const deleteBob = () =>
      h.fetchAs(PERSONAS.owner, `/api/os-mappings/${userIds.bob}`, { method: "DELETE" });
    try {
      sudo("loginctl", "enable-linger", "dtbob");
      const bus = `/run/user/${uid}/systemd/private`;
      for (let i = 0; i < 60; i++) {
        try {
          sudo("test", "-S", bus);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      const term = await createTerminal(PERSONAS.bob, BOB_HOME);
      expect(term.status).toBe(200);
      const termId = (await term.json()).id;
      const typed = stripAnsi(
        await h.runInTerminal(
          PERSONAS.bob,
          termId,
          `XDG_RUNTIME_DIR=/run/user/${uid} systemd-run --user --unit=dk-escape-probe sleep 4321; echo RC=$?`,
          { settleMs: 4000 },
        ),
      );
      // Precondition: the job really runs outside DeckTerm's units.
      let pid = escaped();
      for (let i = 0; i < 40 && !pid; i++) {
        await new Promise((r) => setTimeout(r, 250));
        pid = escaped();
      }
      expect({ started: Boolean(pid), terminal: pid ? "" : typed }).toEqual({
        started: true,
        terminal: "",
      });

      const blocked = await deleteBob();
      expect(blocked.status).toBe(409);
      expect((await blocked.json()).reason).toBe("account_has_processes");

      sudo("loginctl", "terminate-user", "dtbob");
      sudo("loginctl", "disable-linger", "dtbob");
      // The user manager takes a moment to go; delete again until it has.
      let status = 0;
      for (let i = 0; i < 40; i++) {
        const res = await deleteBob();
        status = res.status;
        if (status === 200) break;
        expect((await res.json()).reason).toBe("account_has_processes");
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(status).toBe(200);
      expect(escaped()).toBe("");
    } finally {
      try {
        sudo("loginctl", "terminate-user", "dtbob");
      } catch {
        // no session left
      }
      try {
        sudo("loginctl", "disable-linger", "dtbob");
      } catch {
        // already off
      }
    }
  }, 90000);
});

// ---------------------------------------------------------------------------
// 18 · Audit: brokered allows carry os_uid; no service-account leak
// ---------------------------------------------------------------------------
describe("audit", () => {
  test("alice's terminal.create allow rows carry her os_uid, never the service uid", async () => {
    const rows = h.readAudit(
      "action = ? AND decision = ? AND actor_user_id = ?",
      "terminal.create",
      "allow",
      userIds.alice,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const data =
        typeof row.data === "string"
          ? JSON.parse(row.data as string)
          : (row.data ?? {});
      if (data.brokered) {
        expect(data.os_uid).toBe(DTALICE_UID);
        expect(data.os_uid).not.toBe(0);
      }
    }
  });

  test("cross-user denies are audited", async () => {
    const rows = h.readAudit(
      "decision = ? AND actor_user_id = ?",
      "deny",
      userIds.alice,
    );
    expect(rows.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 18a · Restart: mapped homes reload from the database (isolation plan I3).
// The harness does not list the homes in ALLOWED_FILE_ROOTS, so after a
// restart alice's home root can only come from the database. A restart still
// ends every brokered session (until slice I7), so this runs after every
// describe that uses aliceTermId / bobTermId.
// ---------------------------------------------------------------------------
describe("restart", () => {
  test("after a restart alice browses her home and opens a terminal without re-mapping", async () => {
    // How often alice was mapped before the restart (the suite above maps
    // people more than once); the restart must not add to it.
    const createsBefore = h.readAudit(
      "action = ? AND decision = ? AND resource_id = ?",
      "os_mapping.create",
      "allow",
      userIds.alice,
    ).length;
    expect(createsBefore).toBeGreaterThan(0);
    await h.restart();

    const browse = await h.fetchAs(
      PERSONAS.alice,
      `/api/browse?path=${encodeURIComponent(ALICE_HOME)}`,
    );
    expect(browse.status).toBe(200);

    const created = await createTerminal(PERSONAS.alice, ALICE_HOME);
    expect(created.status).toBe(200);
    const term = await created.json();
    expect(term.cwd).toBe(ALICE_HOME);
    const out = stripAnsi(
      await h.runInTerminal(PERSONAS.alice, term.id, "id -un"),
    );
    expect(out).toContain("dtalice");

    // The reload is alice's alone: bob still cannot browse her home.
    const cross = await h.fetchAs(
      PERSONAS.bob,
      `/api/browse?path=${encodeURIComponent(ALICE_HOME)}`,
    );
    expect(cross.status).toBeGreaterThanOrEqual(400);

    // Nobody saved the mapping again: no new create since before the restart.
    const creates = h.readAudit(
      "action = ? AND decision = ? AND resource_id = ?",
      "os_mapping.create",
      "allow",
      userIds.alice,
    );
    expect(creates).toHaveLength(createsBefore);
  }, 60000);
});

// ---------------------------------------------------------------------------
// 18a · An attach client that dies is a detach (isolation plan slice I8).
// The tmux client the broker runs as dtalice is killed while her session
// lives on in her own tmux server; the row stays active and the server
// re-attaches.
// ---------------------------------------------------------------------------
describe("attach exit under isolation", () => {
  test("killing alice's attach client keeps her row active; the server re-attaches and the same shell answers", async () => {
    const sudo = (...args: string[]) =>
      execFileSync("sudo", ["-n", ...args], { encoding: "utf8" });
    const res = await createTerminal(PERSONAS.alice, ALICE_HOME);
    expect(res.status).toBe(200);
    const id = (await res.json()).id as string;
    const where = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        id,
        "echo \"SOCK=${TMUX%%,*} NAME=$(tmux display-message -p '#S') PID=$$\"",
      ),
    );
    const found = where.match(/SOCK=(\/\S+) NAME=(\S+) PID=(\d+)/);
    expect(found).not.toBeNull();
    const [, sock, name, pid] = found!;
    // The attach clients of that session in alice's own tmux server.
    const clients = () => {
      try {
        return sudo("-u", "dtalice", "tmux", "-S", sock, "list-clients", "-t", name, "-F", "#{client_pid}")
          .split("\n")
          .map((line) => Number.parseInt(line, 10))
          .filter((n) => n > 0);
      } catch {
        return [];
      }
    };
    const first = clients();
    expect(first).toHaveLength(1);

    sudo("kill", "-KILL", String(first[0]));

    // With no browser attached, the server re-attaches by itself (first
    // retry after about 1 s): one new client, not the killed one.
    let now = clients();
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !(now.length === 1 && now[0] !== first[0])) {
      await new Promise((r) => setTimeout(r, 250));
      now = clients();
    }
    expect(now).toHaveLength(1);
    expect(now[0]).not.toBe(first[0]);
    expect(
      h.readDb("SELECT status FROM terminal_sessions WHERE id = ?", id)[0]?.status,
    ).toBe("active");
    // The re-attach went through the adoption decision (its allow row), and
    // nothing ended the row.
    expect(
      h.readAudit("resource_id = ? AND reason = 'isolation_reconcile_adopted'", id).length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      h.readAudit("resource_id = ? AND action = 'session.reconcile_denied'", id),
    ).toEqual([]);
    // The same shell answers on a new connection.
    const after = stripAnsi(
      await h.runInTerminal(PERSONAS.alice, id, 'echo "AGAIN PID=$$"'),
    );
    expect(after).toContain(`AGAIN PID=${pid}`);
  }, 90000);
});

// ---------------------------------------------------------------------------
// 18a2 · Agent signals and the live folder under isolation (isolation plan
// slice I10). The runtime sync asks alice's own tmux server, through the
// broker, what runs in her terminal and where her shell is: a known agent
// command started in her shell sets the running and agent state, and her
// terminal's folder follows her shell.
// ---------------------------------------------------------------------------
describe("agent signals under isolation", () => {
  test("a known agent command in alice's shell sets the running state, and her live folder follows her shell", async () => {
    const res = await createTerminal(PERSONAS.alice, ALICE_HOME);
    expect(res.status).toBe(200);
    const id = (await res.json()).id as string;
    const project = `${ALICE_HOME}/i10-project`;
    // "claude" is a small script in her home: an agent-like command line
    // (the process tree shows "/bin/sh $HOME/claude"), started in the
    // background so the shell stays free and its folder is the pane's.
    await h.runInTerminal(
      PERSONAS.alice,
      id,
      `mkdir -p ${project}; cd ${project}; printf '#!/bin/sh\\nwhile :; do sleep 1; done\\n' > "$HOME/claude"; chmod +x "$HOME/claude"; "$HOME/claude" &`,
    );
    type Entry = { id: string; cwd: string; running: boolean; agentName: string | null };
    let entry: Entry | undefined;
    // A brokered pane is asked at most every 10 s, and only after it printed
    // something (or once a minute): 60 s covers the slowest case.
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const list = await h.fetchAs(PERSONAS.alice, "/api/terminals");
      expect(list.status).toBe(200);
      entry = ((await list.json()) as Entry[]).find((t) => t.id === id);
      if (entry?.agentName === "claude" && entry.running && entry.cwd === project) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(entry?.cwd).toBe(project);
    expect(entry?.running).toBe(true);
    expect(entry?.agentName).toBe("claude");
    await h.runInTerminal(PERSONAS.alice, id, 'kill %1; rm -f "$HOME/claude"');
  }, 120000);
});

// ---------------------------------------------------------------------------
// 18a3 · The start folder (root helper fix of 13 December 2026). The root
// helper runs every tmux command from /, so alice's own tmux server never
// keeps the folder of the terminal that started it (tmux 3.8 starts every
// later pane in that folder once it is removed), and a terminal whose start
// folder was removed can still be ended (the helper used to enter that
// folder for every tmux command, and failed).
// ---------------------------------------------------------------------------
describe("start folder under isolation", () => {
  test("alice's tmux server runs from /, and a terminal whose start folder was removed is still ended", async () => {
    // Product rule: every tmux command the root helper runs starts from / and only new-session enters the folder first, as the person (scripts/broker/deckterm-broker, tmux_cwd_mode and do_drop).
    const sudo = (...args: string[]) =>
      execFileSync("sudo", ["-n", ...args], { encoding: "utf8" });
    // A failure names the request, its status, the server's answer and the
    // end of the server's output (a 500 answers only "Internal server error").
    const expectOk = async (what: string, res: Response) => {
      const failed = res.status !== 200;
      const body = failed ? await res.text() : "";
      const serverOutput = failed ? h.outputTail() : "";
      expect({ what, status: res.status, body, serverOutput }).toEqual({
        what,
        status: 200,
        body: "",
        serverOutput: "",
      });
    };
    const folder = `${ALICE_HOME}/start-folder-gone`;
    const home = await createTerminal(PERSONAS.alice, ALICE_HOME);
    await expectOk("create in her home", home);
    const homeId = (await home.json()).id as string;
    await h.runInTerminal(PERSONAS.alice, homeId, `mkdir -p ${folder}`);
    // A folder below her private home, which the service account cannot
    // enter: only the root helper, as alice, may judge it.
    const res = await createTerminal(PERSONAS.alice, folder);
    await expectOk(`create in ${folder}`, res);
    const id = (await res.json()).id as string;
    try {
      // Leave the folder, remove it, and name the server and the session.
      const where = stripAnsi(
        await h.runInTerminal(
          PERSONAS.alice,
          id,
          "cd ~ && rmdir start-folder-gone; echo \"GONE=$(test -e start-folder-gone && echo no || echo yes) SOCK=${TMUX%%,*} NAME=$(tmux display-message -p '#S') SRV=$(tmux display-message -p '#{pid}')\"",
        ),
      );
      const found = where.match(/GONE=(\S+) SOCK=(\/\S+) NAME=(\S+) SRV=(\d+)/);
      expect(found).not.toBeNull();
      const [, gone, sock, name, srv] = found!;
      expect(gone).toBe("yes");
      expect(sudo("readlink", `/proc/${srv}/cwd`).trim()).toBe("/");

      const sessions = () => {
        try {
          return sudo("-u", "dtalice", "tmux", "-S", sock, "list-sessions", "-F", "#{session_name}")
            .split("\n")
            .filter(Boolean);
        } catch {
          return [];
        }
      };
      expect(sessions()).toContain(name);
      const del = await h.fetchAs(PERSONAS.alice, `/api/terminals/${id}`, { method: "DELETE" });
      await expectOk(`DELETE of the terminal started in ${folder}`, del);
      let left = sessions();
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && left.includes(name)) {
        await new Promise((r) => setTimeout(r, 250));
        left = sessions();
      }
      expect(left).not.toContain(name);
    } finally {
      await h.fetchAs(PERSONAS.alice, `/api/terminals/${homeId}`, { method: "DELETE" });
    }
  }, 60000);
});

// ---------------------------------------------------------------------------
// 18a4 · A folder the root helper cannot enter as the person (round 4 of the
// start-folder fix). A create in a folder below alice's home that does not
// exist reaches the root helper, which refuses it as alice; the create
// answers 403 with one plain sentence that names no folder and no account,
// never a bare 500. A create by alice in bob's home is refused before the
// helper is asked (bob's folder is not hers), as case 1 expects.
// ---------------------------------------------------------------------------
describe("a terminal folder the root helper refuses", () => {
  test("a folder that does not exist answers 403 and one sentence; bob's home is still refused before the helper", async () => {
    // Product rule: the terminal create path answers the root helper's "chdir(...) failed as user" refusal with reason terminal_folder_unavailable (backend/services/broker-client.ts BROKER_START_FOLDER_*, spawnCountedTerminal in backend/server.ts).
    const answer = async (res: Response) => {
      const body = await res.text();
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(body);
      } catch {
        // not JSON: the comparison below shows the body
      }
      return { status: res.status, body, json };
    };
    const missing = `${ALICE_HOME}/no-such-folder-18a4`;
    const gone = await answer(await createTerminal(PERSONAS.alice, missing));
    const goneFailed = gone.status !== 403 || gone.json.reason !== "terminal_folder_unavailable";
    expect({
      status: gone.status,
      reason: gone.json.reason,
      message: gone.json.message,
      body: goneFailed ? gone.body : "",
      serverOutput: goneFailed ? h.outputTail() : "",
    }).toEqual({
      status: 403,
      reason: "terminal_folder_unavailable",
      message: "This folder no longer exists or your account cannot enter it. Choose another folder.",
      body: "",
      serverOutput: "",
    });
    // Nothing the person did not send, and no account name.
    expect(gone.body.includes("no-such-folder-18a4")).toBe(false);
    expect(gone.body.includes("dtalice")).toBe(false);

    const cross = await answer(await createTerminal(PERSONAS.alice, BOB_HOME));
    expect({ status: cross.status, ours: cross.json.reason === "terminal_folder_unavailable", body: cross.body }).toEqual({
      status: 403,
      ours: false,
      body: cross.body,
    });
    expect(cross.body).not.toContain(BOB_SECRET_MARKER);
  }, 60000);
});

// ---------------------------------------------------------------------------
// 18b · Restart: verified sessions are adopted (isolation plan slice I7).
// After a restart DeckTerm gives a session back only when the person, the
// mapping, the account and the tmux session in the broker's own server all
// still match what was recorded when it was created; every other session row
// is ended with one audit reason. Changes "while DeckTerm was stopped" are
// written straight into the database between the stop and the start, as the
// harness seeds the owner offline. bob is mapped again here (his mapping was
// deleted above); charlie, unmapped until here, is mapped to the third
// throwaway account dtcarol for the uid-change case.
// ---------------------------------------------------------------------------
describe("restart: adoption", () => {
  const sudo = (...args: string[]) =>
    execFileSync("sudo", ["-n", ...args], { encoding: "utf8" });
  const scopeActive = (uid: number) => {
    try {
      return sudo("systemctl", "is-active", `deckterm-tmuxsrv-${uid}.scope`).trim() === "active";
    } catch {
      return false;
    }
  };
  const stopScope = (uid: number) => {
    try {
      sudo("systemctl", "stop", `deckterm-tmuxsrv-${uid}.scope`);
    } catch {
      // not running
    }
  };
  const rowStatus = (id: string) =>
    h.readDb("SELECT status FROM terminal_sessions WHERE id = ?", id)[0]?.status;
  // Every audit row start-up adoption wrote about one session.
  const adoptionRows = (id: string) =>
    h
      .readAudit("resource_id = ? AND reason LIKE 'isolation_reconcile_%'", id)
      .map((row) => [row.action, row.reason]);
  const newTerminal = async (persona: { sub: string; email: string }, cwd: string) => {
    const res = await createTerminal(persona, cwd);
    expect(res.status).toBe(200);
    return (await res.json()).id as string;
  };
  let aliceKeep = "";

  test("alice's shell survives a restart: same marker, same shell process, output still reaches the server", async () => {
    aliceKeep = await newTerminal(PERSONAS.alice, ALICE_HOME);
    const marker = `KEEP${Math.floor(Math.random() * 1e9)}`;
    const before = stripAnsi(
      await h.runInTerminal(PERSONAS.alice, aliceKeep, `export DKKEEP=${marker}; echo "PID=$$"`),
    );
    const pid = before.match(/PID=(\d+)/)?.[1];
    expect(pid).toBeTruthy();

    await h.restart();

    expect(rowStatus(aliceKeep)).toBe("active");
    expect(adoptionRows(aliceKeep)).toEqual([
      ["session.reconcile_adopted", "isolation_reconcile_adopted"],
    ]);
    const after = stripAnsi(
      await h.runInTerminal(PERSONAS.alice, aliceKeep, 'echo "KEPT=$DKKEEP PID=$$"'),
    );
    expect(after).toContain(`KEPT=${marker} PID=${pid}`);

    // The capture pipe of the adopted session is still open.
    const port = new URL(h.baseUrl).port;
    const spool = `/var/lib/deckterm/capture/${buildTmuxSessionName({
      namespace: resolveTmuxSessionNamespace({ port }),
      terminalId: aliceKeep,
    })}/pipe.log`;
    const n = Math.floor(Math.random() * 1e9);
    await h.runInTerminal(PERSONAS.alice, aliceKeep, `printf 'AFTER%sOK\\n' ${n}`);
    const read = () => {
      try {
        return readFileSync(spool, "utf8");
      } catch {
        return "";
      }
    };
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !read().includes(`AFTER${n}OK`)) {
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(read()).toContain(`AFTER${n}OK`);
  }, 90000);

  test("a server bob started himself on his own socket is not adopted: row ended, isolation_reconcile_foreign_server", async () => {
    const bobRoot = await mapUser(userIds.bob, "dtbob");
    await grantTerminalCreate(userIds.bob, bobRoot);
    const bobUid = h.unixUid("dtbob");
    const id = await newTerminal(PERSONAS.bob, BOB_HOME);
    try {
      const where = stripAnsi(
        await h.runInTerminal(
          PERSONAS.bob,
          id,
          "echo \"SOCK=${TMUX%%,*} NAME=$(tmux display-message -p '#S')\"",
        ),
      );
      const found = where.match(/SOCK=(\/\S+) NAME=(\S+)/);
      expect(found).not.toBeNull();
      const [, sock, name] = found!;
      // In a few seconds, from inside his own scope, bob replaces the server
      // DeckTerm's broker started with one of his own, under the same session
      // name. DeckTerm is stopped by then, so nothing sees the attach end.
      // A new-session sent right after kill-server can still reach the dying
      // server and fail, so it is retried (20 tries, 0.5 s apart). What the
      // script prints goes to a file in bob's home, read when it fails.
      const replaceLog = `${BOB_HOME}/replace-server.log`;
      await h.runInTerminal(
        PERSONAS.bob,
        id,
        `setsid nohup sh -c 'sleep 10; tmux -S "$0" kill-server; i=0; until tmux -S "$0" new-session -d -s "$1" sleep 3600; do i=$((i+1)); echo "new-session failed (try $i)"; if [ "$i" -ge 20 ]; then echo "giving up"; exit 1; fi; sleep 0.5; done; echo "replaced after $i failed tries"' '${sock}' '${name}' >${replaceLog} 2>&1 </dev/null &`,
      );
      await h.restart(async () => {
        // The broker's server ran bob's shell in that session; the server bob
        // started himself runs `sleep` there.
        const deadline = Date.now() + 40_000;
        let replaced = false;
        while (Date.now() < deadline && !replaced) {
          await new Promise((r) => setTimeout(r, 500));
          try {
            replaced =
              sudo(
                "-u",
                "dtbob",
                "tmux",
                "-S",
                sock,
                "display-message",
                "-p",
                "-t",
                name,
                "#{pane_current_command}",
              ).trim() === "sleep";
          } catch {
            replaced = false;
          }
        }
        if (!replaced) {
          let printed: string;
          try {
            printed = sudo("cat", replaceLog);
          } catch (err) {
            printed = `(could not read ${replaceLog}: ${err instanceof Error ? err.message : err})`;
          }
          throw new Error(
            `bob's own server never ran sleep in ${name}; his script printed:\n${printed}`,
          );
        }
      });
      expect(rowStatus(id)).toBe("ended");
      expect(adoptionRows(id)).toEqual([
        ["session.reconcile_denied", "isolation_reconcile_foreign_server"],
      ]);
      // The foreign server is left alone (only revocation stops a scope).
      expect(scopeActive(bobUid)).toBe(true);
    } finally {
      stopScope(bobUid);
    }
  }, 120000);

  test("bob disabled while DeckTerm was stopped: his rows are ended and his scope is gone", async () => {
    const bobUid = h.unixUid("dtbob");
    const id = await newTerminal(PERSONAS.bob, BOB_HOME);
    expect(scopeActive(bobUid)).toBe(true);
    try {
      await h.restart(() => {
        h.writeDb("UPDATE users SET disabled = 1 WHERE id = ?", userIds.bob);
      });
      expect(rowStatus(id)).toBe("ended");
      expect(adoptionRows(id)).toEqual([
        ["terminal.revoked", "isolation_reconcile_user_disabled"],
      ]);
      expect(scopeActive(bobUid)).toBe(false);
    } finally {
      await h.fetchAs(PERSONAS.owner, `/api/users/${userIds.bob}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ disabled: false }),
      });
    }
  }, 90000);

  test("a session row written before the upgrade (no binding) is ended once", async () => {
    const id = await newTerminal(PERSONAS.alice, ALICE_HOME);
    await h.restart(() => {
      h.writeDb("DELETE FROM brokered_session_bindings WHERE terminal_id = ?", id);
    });
    expect(rowStatus(id)).toBe("ended");
    expect(adoptionRows(id)).toEqual([
      ["session.reconcile_denied", "isolation_reconcile_unbound"],
    ]);
    // A second restart does not judge it again; alice's kept shell is
    // adopted again.
    await h.restart();
    expect(adoptionRows(id)).toHaveLength(1);
    expect(rowStatus(aliceKeep)).toBe("active");
  }, 90000);

  // Linked views: a second terminal on the tmux session of another one. A
  // start never opens one again; what becomes of the session depends on
  // whether anything else still uses it.
  const sessionNameOf = (id: string) =>
    buildTmuxSessionName({
      namespace: resolveTmuxSessionNamespace({ port: new URL(h.baseUrl).port }),
      terminalId: id,
    });
  // The socket of alice's tmux server and the shell of one terminal of hers.
  const aliceShellOf = async (id: string) => {
    const where = stripAnsi(
      await h.runInTerminal(PERSONAS.alice, id, 'echo "SOCK=${TMUX%%,*} PID=$$"'),
    );
    const found = where.match(/SOCK=(\/\S+) PID=(\d+)/);
    expect(found).not.toBeNull();
    return { sock: found![1], pid: found![2] };
  };
  // Not caught: a list that cannot be read must not pass for an empty one
  // (aliceKeep's session keeps the server running).
  const aliceSessions = (sock: string) =>
    sudo("-u", "dtalice", "tmux", "-S", sock, "list-sessions", "-F", "#{session_name}")
      .split("\n")
      .filter(Boolean);
  // The owner is read too: the number of a process that has gone can be given
  // to another one.
  const runsAsAlice = (pid: string) => {
    try {
      return statSync(`/proc/${pid}`).uid === DTALICE_UID;
    } catch {
      return false;
    }
  };
  const openLinkedView = async (sourceId: string) => {
    const res = await h.fetchAs(PERSONAS.alice, `/api/terminals/${sourceId}/linked-view`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    const view = (await res.json()) as { id: string; sharedSessionKey: string };
    expect(view.id).not.toBe(sourceId);
    expect(view.sharedSessionKey).toBe(sessionNameOf(sourceId));
    return view.id;
  };
  const endOfAlice = (id: string) =>
    h.fetchAs(PERSONAS.alice, `/api/terminals/${id}`, { method: "DELETE" });
  // The start ends a view before the port opens, unless its time runs out;
  // then the next look at alice's list does.
  const waitUntilEnded = async (id: string) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && rowStatus(id) !== "ended") {
      await h.fetchAs(PERSONAS.alice, "/api/terminals");
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(rowStatus(id)).toBe("ended");
  };

  test("alice closes a terminal while a linked view of it is open: after a restart no shell and no tmux session of it is left, and both rows are ended", async () => {
    // Product rule: a linked view's row ends only once the session it shows is proven stopped, when nothing else uses that session (endOfLinkedView, applyIsolationDecisions in backend/server.ts).
    const source = await newTerminal(PERSONAS.alice, ALICE_HOME);
    const name = sessionNameOf(source);
    const { sock, pid } = await aliceShellOf(source);
    const view = await openLinkedView(source);
    try {
      const closed = await endOfAlice(source);
      expect(closed.status).toBe(200);
      expect(await closed.json()).toEqual({ ok: true, sessionKept: true });
      expect([rowStatus(source), rowStatus(view)]).toEqual(["ended", "active"]);
      // The same shell goes on in the view.
      const inView = stripAnsi(
        await h.runInTerminal(PERSONAS.alice, view, 'echo "VIEW PID=$$"'),
      );
      expect(inView).toContain(`VIEW PID=${pid}`);
      expect(runsAsAlice(pid)).toBe(true);
      expect(aliceSessions(sock)).toContain(name);

      await h.restart();

      await waitUntilEnded(view);
      expect(rowStatus(source)).toBe("ended");
      expect(adoptionRows(view)).toEqual([
        ["session.reconcile_denied", "isolation_reconcile_unbound"],
      ]);
      // Read at once: the row may end only after the session has.
      const left = aliceSessions(sock);
      expect(left).not.toContain(name);
      // Hung up by tmux, the shell takes a moment to go.
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && runsAsAlice(pid)) {
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(runsAsAlice(pid)).toBe(false);
      // Only that session was stopped.
      expect(left).toContain(sessionNameOf(aliceKeep));
      expect(rowStatus(aliceKeep)).toBe("active");
    } finally {
      for (const id of [view, source]) await endOfAlice(id).catch(() => {});
    }
  }, 120000);

  test("a linked view of alice's open terminal does not come back after a restart; the terminal does, with the same shell", async () => {
    // Product rule: a linked view is never given back, and its end leaves a session alone that an active terminal uses (tmuxSessionUsedElsewhere in backend/server.ts).
    const source = await newTerminal(PERSONAS.alice, ALICE_HOME);
    const { sock, pid } = await aliceShellOf(source);
    const view = await openLinkedView(source);
    try {
      expect(rowStatus(view)).toBe("active");

      await h.restart();

      await waitUntilEnded(view);
      expect(adoptionRows(view)).toEqual([
        ["session.reconcile_denied", "isolation_reconcile_unbound"],
      ]);
      expect((await h.attachTerminal(PERSONAS.alice, view)).opened).toBe(false);

      expect(rowStatus(source)).toBe("active");
      expect(adoptionRows(source)).toEqual([
        ["session.reconcile_adopted", "isolation_reconcile_adopted"],
      ]);
      expect(aliceSessions(sock)).toContain(sessionNameOf(source));
      const after = stripAnsi(
        await h.runInTerminal(PERSONAS.alice, source, 'echo "BACK PID=$$"'),
      );
      expect(after).toContain(`BACK PID=${pid}`);
    } finally {
      for (const id of [view, source]) await endOfAlice(id).catch(() => {});
    }
  }, 120000);

  test("alice re-mapped while DeckTerm was stopped: her session is not adopted", async () => {
    await h.restart(() => {
      h.writeDb(
        "UPDATE user_os_mappings SET updated_at = ? WHERE user_id = ?",
        new Date(Date.now() + 1000).toISOString(),
        userIds.alice,
      );
    });
    expect(rowStatus(aliceKeep)).toBe("ended");
    expect(adoptionRows(aliceKeep).slice(0, 1)).toEqual([
      ["session.reconcile_denied", "isolation_reconcile_mapping_changed"],
    ]);
    const att = await h.attachTerminal(PERSONAS.alice, aliceKeep);
    expect(att.opened).toBe(false);
    // The mapping itself is still active: alice can open a new terminal.
    const res = await createTerminal(PERSONAS.alice, ALICE_HOME);
    expect(res.status).toBe(200);
  }, 90000);

  test("a uid change of the account while DeckTerm was stopped suspends the mapping (drift) and adopts nothing", async () => {
    const carolRoot = await mapUser(userIds.charlie, "dtcarol");
    await grantTerminalCreate(userIds.charlie, carolRoot);
    const oldUid = h.unixUid("dtcarol");
    const id = await newTerminal(PERSONAS.charlie, "/home/dtcarol");
    let newUid = oldUid + 10000;
    const taken = (uid: number) => {
      try {
        execFileSync("getent", ["passwd", String(uid)]);
        return true;
      } catch {
        return false;
      }
    };
    while (taken(newUid)) newUid++;
    try {
      await h.restart(async () => {
        // usermod refuses an account with running processes: stop its scope.
        stopScope(oldUid);
        for (let i = 0; i < 40; i++) {
          try {
            execFileSync("pgrep", ["-u", String(oldUid)]);
            await new Promise((r) => setTimeout(r, 250));
          } catch {
            break;
          }
        }
        sudo("usermod", "-u", String(newUid), "dtcarol");
      });
      const mapping = h.readDb(
        "SELECT status, suspend_reason FROM user_os_mappings WHERE user_id = ?",
        userIds.charlie,
      )[0];
      expect(mapping).toEqual({ status: "suspended", suspend_reason: "os_mapping_drift" });
      expect(
        adoptionRows(id).filter(([, reason]) => reason === "isolation_reconcile_adopted"),
      ).toEqual([]);
      const att = await h.attachTerminal(PERSONAS.charlie, id);
      expect(att.opened).toBe(false);
    } finally {
      stopScope(newUid);
      try {
        sudo("usermod", "-u", String(oldUid), "dtcarol");
      } catch {
        // left for the next setup-accounts run
      }
    }
  }, 120000);
});

// ---------------------------------------------------------------------------
// 18c · What an administrator of a shared server relies on (isolation plan
// slice I9): an upload over the size limit, the Trash, taking a person's
// access away while they have sessions, and the terminal caps with two
// people. State on entry (left by "restart: adoption"): alice and bob mapped
// and enabled; alice has one live terminal; bob has none and his tmux server
// scope is stopped; charlie's mapping is suspended (drift). State on exit:
// the same people, mappings and grants; no live terminal of alice or bob;
// two small files and one Trash item in alice's home; the server running
// with the harness's usual settings.
// ---------------------------------------------------------------------------
describe("upload, trash, offboarding and caps under isolation", () => {
  type Who = { sub: string; email: string };
  const sudo = (...args: string[]) =>
    execFileSync("sudo", ["-n", ...args], { encoding: "utf8" });
  const scopeActive = (uid: number) => {
    try {
      return sudo("systemctl", "is-active", `deckterm-tmuxsrv-${uid}.scope`).trim() === "active";
    } catch {
      return false;
    }
  };
  const rowStatus = (id: string) =>
    h.readDb("SELECT status FROM terminal_sessions WHERE id = ?", id)[0]?.status;
  const newTerminal = async (persona: Who, cwd: string) => {
    const res = await createTerminal(persona, cwd);
    expect(res.status).toBe(200);
    return (await res.json()).id as string;
  };
  const listTerminals = async (persona: Who) => {
    const res = await h.fetchAs(persona, "/api/terminals");
    expect(res.status).toBe(200);
    const body = await res.json();
    return (Array.isArray(body) ? body : (body.terminals ?? [])) as Array<{
      id: string;
      status: string;
      activeConnectionCount?: number;
    }>;
  };
  const endTerminal = (persona: Who, id: string) =>
    h.fetchAs(persona, `/api/terminals/${id}`, { method: "DELETE" });
  const setDisabled = (userId: string, disabled: boolean) =>
    h.fetchAs(PERSONAS.owner, `/api/users/${userId}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ disabled }),
    });
  // A browser tab left open on a terminal: the socket stays attached until
  // the server closes it.
  const keepAttached = async (persona: Who, id: string) => {
    const jwt = await h.mint(persona);
    const ws = new WebSocket(
      `${h.baseUrl.replace(/^http/, "ws")}/ws/terminals/${id}`,
      { headers: { origin: h.baseUrl, "cf-access-jwt-assertion": jwt } } as never,
    );
    const texts: string[] = [];
    ws.addEventListener("message", (e) => {
      const data = (e as MessageEvent).data;
      if (typeof data === "string") texts.push(data);
    });
    const closed = new Promise<number>((r) =>
      ws.addEventListener("close", (e) => r((e as CloseEvent).code)),
    );
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error(`WS attach denied for ${id}`)));
      setTimeout(() => reject(new Error(`WS attach timed out for ${id}`)), 8000);
    });
    return { ws, texts, closed };
  };
  // One terminal of alice's, used to look at her files as dtalice and as the
  // second person whose terminal a disable of bob must not touch.
  let aliceShell = "";
  const aliceShellId = async () => {
    if (!aliceShell) aliceShell = await newTerminal(PERSONAS.alice, ALICE_HOME);
    return aliceShell;
  };
  const tag = () => String(Math.floor(Math.random() * 1e9));

  test("an upload over 2 MiB is refused with the named limit and writes nothing; a small upload lands as alice's own file", async () => {
    // Product rule: POST /api/files/upload caps a brokered upload at EDITOR_MAX_FILE_BYTES (2 MiB) before fx.write (createWebApp, backend/server.ts).
    const n = tag();
    const upload = (name: string, bytes: BlobPart) => {
      const form = new FormData();
      form.append("file", new File([bytes], name));
      return h.fetchAs(
        PERSONAS.alice,
        `/api/files/upload?path=${encodeURIComponent(ALICE_HOME)}`,
        { method: "POST", body: form },
      );
    };
    const big = await upload(`e2e-big-${n}.bin`, new Uint8Array(2 * 1024 * 1024 + 1));
    expect(big.status).toBe(413);
    expect((await big.json()).error).toBe("File too large (max 2MB)");

    const small = await upload(`e2e-small-${n}.txt`, new TextEncoder().encode(`small-${n}\n`));
    expect(small.status).toBe(200);
    expect((await small.json()).path).toBe(`${ALICE_HOME}/e2e-small-${n}.txt`);

    const out = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        await aliceShellId(),
        `stat -c 'OWNER=%U' ${ALICE_HOME}/e2e-small-${n}.txt; ls ${ALICE_HOME}/e2e-big-${n}.bin 2>&1`,
      ),
    );
    expect(out).toContain("OWNER=dtalice");
    expect(out).toContain("No such file or directory");
  }, 60000);

  test("a file alice deletes goes to her own Trash as dtalice and comes back where it was on restore", async () => {
    // Product rule: DELETE /api/files moves into the actor-bound Trash and POST /api/files/trash/restore moves it back, through the brokered executor (trashPath, restoreTrashItem in backend/services/file-trash.ts).
    const name = `e2e-trash-${tag()}.txt`;
    const path = `${ALICE_HOME}/${name}`;
    const content = `trash-content-${tag()}`;
    const put = await h.fetchAs(PERSONAS.alice, "/api/files/content", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ path, content }),
    });
    expect(put.status).toBe(200);

    const del = await h.fetchAs(
      PERSONAS.alice,
      `/api/files?path=${encodeURIComponent(path)}`,
      { method: "DELETE" },
    );
    expect(del.status).toBe(200);
    const deleted = await del.json();
    expect(deleted.root).toBe(ALICE_HOME);
    expect(deleted.trash.originalRelPath).toBe(name);
    expect(deleted.trash.status).toBe("ready");
    const id = deleted.trash.id as string;

    const gone = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/content?path=${encodeURIComponent(path)}`,
    );
    expect(gone.status).toBeGreaterThanOrEqual(400);
    const list = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/trash?path=${encodeURIComponent(ALICE_HOME)}`,
    );
    expect(list.status).toBe(200);
    expect((await list.json()).items.map((item: { id: string }) => item.id)).toContain(id);
    // The Trash folder and the item in it belong to dtalice: the move ran as
    // her account, not as the service account.
    const inTrash = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        await aliceShellId(),
        `stat -c 'DIR=%U:%a' ${ALICE_HOME}/.deckterm-trash; stat -c 'ITEM=%U' ${ALICE_HOME}/.deckterm-trash/${id}`,
      ),
    );
    expect(inTrash).toContain("DIR=dtalice:700");
    expect(inTrash).toContain("ITEM=dtalice");

    const restore = await h.fetchAs(PERSONAS.alice, "/api/files/trash/restore", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ root: ALICE_HOME, id }),
    });
    expect(restore.status).toBe(200);
    const restored = await restore.json();
    expect(restored.path).toBe(path);
    expect(restored.item.status).toBe("restored");
    const back = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/content?path=${encodeURIComponent(path)}`,
    );
    expect(back.status).toBe(200);
    expect(await back.text()).toContain(content);
    const owner = stripAnsi(
      await h.runInTerminal(PERSONAS.alice, await aliceShellId(), `stat -c 'BACK=%U' ${path}`),
    );
    expect(owner).toContain("BACK=dtalice");
    expect(
      h.readAudit(
        "action = 'file.trash.restore' AND decision = 'allow' AND actor_user_id = ? AND data_json LIKE ?",
        userIds.alice,
        `%${id}%`,
      ),
    ).toHaveLength(1);
  }, 60000);

  test("bob cannot list, restore or purge alice's Trash, nor read it from his own shell", async () => {
    // Product rule: the Trash routes resolve the root through resolveScopedFsPath (root.use) and every item is bound to the actor who deleted it (trashRequest in backend/server.ts, findBoundRow in backend/services/file-trash.ts).
    const name = `e2e-trash-kept-${tag()}.txt`;
    const path = `${ALICE_HOME}/${name}`;
    const put = await h.fetchAs(PERSONAS.alice, "/api/files/content", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ path, content: "kept-in-trash" }),
    });
    expect(put.status).toBe(200);
    const del = await h.fetchAs(
      PERSONAS.alice,
      `/api/files?path=${encodeURIComponent(path)}`,
      { method: "DELETE" },
    );
    expect(del.status).toBe(200);
    const id = (await del.json()).trash.id as string;
    const leaks = (body: string) => body.includes(id) || body.includes(name);

    const list = await h.fetchAs(
      PERSONAS.bob,
      `/api/files/trash?path=${encodeURIComponent(ALICE_HOME)}`,
    );
    expect(list.status).toBe(403);
    expect(leaks(await list.text())).toBe(false);
    for (const action of ["restore", "purge"]) {
      // On alice's root: refused before any item is looked up.
      const onHers = await h.fetchAs(PERSONAS.bob, `/api/files/trash/${action}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ root: ALICE_HOME, id }),
      });
      expect(onHers.status).toBe(403);
      expect(leaks(await onHers.text())).toBe(false);
      // On his own root: alice's item is not his, so it does not exist.
      const onHis = await h.fetchAs(PERSONAS.bob, `/api/files/trash/${action}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ root: BOB_HOME, id }),
      });
      expect(onHis.status).toBe(404);
      expect((await onHis.json()).reason).toBe("not_found");
    }
    const own = await h.fetchAs(
      PERSONAS.bob,
      `/api/files/trash?path=${encodeURIComponent(BOB_HOME)}`,
    );
    expect(own.status).toBe(200);
    expect(leaks(await own.text())).toBe(false);
    const direct = await h.fetchAs(
      PERSONAS.bob,
      `/api/files/content?path=${encodeURIComponent(`${ALICE_HOME}/.deckterm-trash/${id}`)}`,
    );
    expect(direct.status).toBe(403);
    expect(await direct.text()).not.toContain("kept-in-trash");

    const bobTerm = await newTerminal(PERSONAS.bob, BOB_HOME);
    try {
      const out = stripAnsi(
        await h.runInTerminal(PERSONAS.bob, bobTerm, `ls ${ALICE_HOME}/.deckterm-trash 2>&1`),
      );
      expect(out).toContain("Permission denied");
      expect(out).not.toContain(id);
    } finally {
      expect((await endTerminal(PERSONAS.bob, bobTerm)).status).toBe(200);
    }
    // Still in alice's Trash, untouched by bob's attempts.
    const hers = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/trash?path=${encodeURIComponent(ALICE_HOME)}`,
    );
    expect((await hers.json()).items.map((item: { id: string }) => item.id)).toContain(id);
  }, 60000);

  test("disabling bob ends his attached and his detached session, closes his socket and stops his tmux server; alice's terminal keeps running", async () => {
    // Product rule: PATCH /api/users/:id {disabled: true} runs killUserSessions, which ends live terminals (killOwnedTerminalsFor) and every active brokered row, then stops the person's scope (endRecordedBrokeredSessionsFor, backend/server.ts).
    const bobUid = h.unixUid("dtbob");
    // "Attached": a browser socket is open on it. "Detached": no browser is
    // connected and only the server's own attach client holds the session,
    // as after closing a tab. (A session with no attach client at all does
    // not last on a running server: slice I8 re-attaches it after about a
    // second. Rows with nothing in memory are covered by "bob disabled while
    // DeckTerm was stopped" above.)
    const attachedId = await newTerminal(PERSONAS.bob, BOB_HOME);
    const detachedId = await newTerminal(PERSONAS.bob, BOB_HOME);
    const aliceId = await aliceShellId();
    const socket = await keepAttached(PERSONAS.bob, attachedId);
    try {
      const connections = async () => {
        const list = await listTerminals(PERSONAS.bob);
        const count = (id: string) =>
          list.find((t) => t.id === id)?.activeConnectionCount;
        return { attached: count(attachedId), detached: count(detachedId) };
      };
      let seen = await connections();
      for (let i = 0; i < 20 && seen.attached !== 1; i++) {
        await new Promise((r) => setTimeout(r, 250));
        seen = await connections();
      }
      expect(seen).toEqual({ attached: 1, detached: 0 });
      expect(scopeActive(bobUid)).toBe(true);
      const scopeStops = () =>
        h.readAudit(
          "action = 'tmux_server.stop' AND decision = 'allow' AND reason = 'user_disabled' AND resource_id = ?",
          userIds.bob,
        ).length;
      const stopsBefore = scopeStops();

      const disable = await setDisabled(userIds.bob, true);
      expect(disable.status).toBe(200);

      const code = await Promise.race([
        socket.closed,
        new Promise<null>((r) => setTimeout(() => r(null), 10_000)),
      ]);
      // The close says why, and no word of it is written into the terminal.
      expect(code).toBe(4403);
      expect(socket.texts).not.toContain("user_disabled");
      for (const id of [attachedId, detachedId]) {
        expect(rowStatus(id)).toBe("ended");
        expect(
          h.readAudit(
            "resource_id = ? AND action = 'terminal.revoked' AND decision = 'allow' AND reason = 'user_disabled'",
            id,
          ).length,
        ).toBeGreaterThanOrEqual(1);
      }
      expect(scopeActive(bobUid)).toBe(false);
      expect(scopeStops()).toBe(stopsBefore + 1);
      const att = await h.attachTerminal(PERSONAS.bob, detachedId);
      expect(att.opened).toBe(false);

      // alice's terminal is not touched.
      expect(rowStatus(aliceId)).toBe("active");
      const out = stripAnsi(
        await h.runInTerminal(PERSONAS.alice, aliceId, 'echo "STILL$((40+2))"'),
      );
      expect(out).toContain("STILL42");
    } finally {
      try {
        socket.ws.close();
      } catch {
        // already closed
      }
      const enable = await setDisabled(userIds.bob, false);
      expect(enable.status).toBe(200);
    }
  }, 90000);

  test("the answer to a disable says that all of bob's sessions were stopped, and the users list counts none of his", async () => {
    // Product rule: PATCH /api/users/:id {disabled: true} answers with revocation (revocationAnswer), and GET /api/users counts a person's active rows (activeSessionCount), backend/server.ts.
    const bobUid = h.unixUid("dtbob");
    const id = await newTerminal(PERSONAS.bob, BOB_HOME);
    const countsOfBob = async () => {
      const res = await h.fetchAs(PERSONAS.owner, "/api/users");
      expect(res.status).toBe(200);
      const { users } = (await res.json()) as {
        users: Array<{ id: string; liveTerminalCount: number; activeSessionCount: number }>;
      };
      const bob = users.find((user) => user.id === userIds.bob);
      return { live: bob?.liveTerminalCount, active: bob?.activeSessionCount };
    };
    try {
      expect(await countsOfBob()).toEqual({ live: 1, active: 1 });
      expect(scopeActive(bobUid)).toBe(true);

      const disable = await setDisabled(userIds.bob, true);
      expect(disable.status).toBe(200);
      expect((await disable.json()).revocation).toEqual({
        stopped: true,
        keptSessions: 0,
        retry: "manual",
      });
      expect(await countsOfBob()).toEqual({ live: 0, active: 0 });
      // What the answer says is so.
      expect(rowStatus(id)).toBe("ended");
      expect(scopeActive(bobUid)).toBe(false);
    } finally {
      const enable = await setDisabled(userIds.bob, false);
      expect(enable.status).toBe(200);
    }
  }, 90000);

  test("terminal caps hold with two people: alice stops at the per-person cap, bob at the server-wide cap, and an ended terminal frees its place", async () => {
    // Product rule: getTerminalCreationError (backend/server.ts) refuses a create with 429 at MAX_TERMINALS_PER_USER per person and OPENCODE_WEB_MAX_TERMINALS for the server, counting live terminals.
    // Start from no live terminal of anyone: end alice's (her shell above
    // and the one "restart: adoption" left) and any of bob's.
    for (const persona of [PERSONAS.alice, PERSONAS.bob]) {
      for (const t of await listTerminals(persona)) {
        if (t.status === "active") expect((await endTerminal(persona, t.id)).status).toBe(200);
      }
    }
    aliceShell = "";
    const opened: Array<[Who, string]> = [];
    const open = async (persona: Who) => {
      const res = await createTerminal(persona, persona === PERSONAS.alice ? ALICE_HOME : BOB_HOME);
      if (res.status === 200) opened.push([persona, (await res.json()).id as string]);
      return res;
    };
    h.bootEnv = { MAX_TERMINALS_PER_USER: "2", OPENCODE_WEB_MAX_TERMINALS: "3" };
    try {
      await h.restart();
      const health = await (await fetch(`${h.baseUrl}/api/health`)).json();
      expect({ max: health.maxTerminals, live: health.terminals }).toEqual({ max: 3, live: 0 });

      expect((await open(PERSONAS.alice)).status).toBe(200);
      expect((await open(PERSONAS.alice)).status).toBe(200);
      const thirdOfAlice = await open(PERSONAS.alice);
      expect(thirdOfAlice.status).toBe(429);
      expect((await thirdOfAlice.json()).error).toBe("Maximum terminals per user (2) reached.");

      // bob has none yet, so only the server-wide cap can stop his second.
      expect((await open(PERSONAS.bob)).status).toBe(200);
      const secondOfBob = await open(PERSONAS.bob);
      expect(secondOfBob.status).toBe(429);
      expect((await secondOfBob.json()).error).toBe("Maximum terminals (3) reached.");

      const [, firstOfAlice] = opened[0];
      expect((await endTerminal(PERSONAS.alice, firstOfAlice)).status).toBe(200);
      opened.shift();
      expect((await open(PERSONAS.bob)).status).toBe(200);
    } finally {
      for (const [persona, id] of opened) await endTerminal(persona, id).catch(() => {});
      h.bootEnv = {};
      await h.restart();
    }
  }, 120000);
});

// ---------------------------------------------------------------------------
// 16b · Per-person limits (audit M7; docs/plans/2026-12-12-per-person-limits-design.md)
// ---------------------------------------------------------------------------
describe("per-person limits", () => {
  const BROKER_BIN = "/usr/local/lib/deckterm/deckterm-broker";
  const BROKER_CONFIG = "/etc/deckterm/broker.json";
  const sudo = (...args: string[]) =>
    execFileSync("sudo", ["-n", ...args], { encoding: "utf8" });
  const show = (unit: string, properties: string[]) => {
    const out = sudo("systemctl", "show", ...properties.map((p) => `--property=${p}`), unit);
    const values: Record<string, string> = {};
    for (const line of out.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) values[line.slice(0, eq)] = line.slice(eq + 1);
    }
    return values;
  };

  test("alice's tmux server runs in her own slice, and the kernel has the shipped limits in force on it", async () => {
    // Product rule: the broker starts every scope of a person with --slice=deckterm-u<uid>.slice after systemctl set-property --runtime of person_limits (scripts/broker/deckterm-broker, do_spawn); shipped defaults CPUWeight 100, MemoryHigh 40%, MemoryMax 50%, TasksMax 10%, OOMPolicy continue (scripts/broker/broker.json).
    const res = await createTerminal(PERSONAS.alice, ALICE_HOME);
    expect(res.status).toBe(200);
    const id = (await res.json()).id as string;
    try {
      const slice = `deckterm-u${DTALICE_UID}.slice`;
      expect(
        show(`deckterm-tmuxsrv-${DTALICE_UID}.scope`, ["ActiveState", "Slice", "OOMPolicy"]),
      ).toEqual({ ActiveState: "active", Slice: slice, OOMPolicy: "continue" });
      const limits = show(slice, ["ActiveState", "ControlGroup", "CPUWeight", "MemoryHigh", "MemoryMax", "TasksMax"]);
      expect(limits.ActiveState).toBe("active");
      expect(limits.CPUWeight).toBe("100");
      const memTotal =
        Number(/^MemTotal:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"))![1]) * 1024;
      const high = Number(limits.MemoryHigh);
      const max = Number(limits.MemoryMax);
      const tasks = Number(limits.TasksMax);
      // systemd turns a percentage into bytes of the machine's memory.
      expect({ high: high / memTotal > 0.35 && high / memTotal < 0.45 }).toEqual({ high: true });
      expect({ max: max / memTotal > 0.45 && max / memTotal < 0.55 }).toEqual({ max: true });
      expect(Number.isSafeInteger(tasks) && tasks > 0).toBe(true);
      // What the kernel enforces on that control group.
      const group = `/sys/fs/cgroup${limits.ControlGroup}`;
      expect(readFileSync(`${group}/memory.max`, "utf8").trim()).toBe(String(max));
      expect(readFileSync(`${group}/memory.high`, "utf8").trim()).toBe(String(high));
      expect(readFileSync(`${group}/pids.max`, "utf8").trim()).toBe(String(tasks));
    } finally {
      await h.fetchAs(PERSONAS.alice, `/api/terminals/${id}`, { method: "DELETE" });
    }
  }, 60000);

  test("a refused value in the root helper's configuration stops its check with a plain sentence", () => {
    // Product rule: person_limits values are checked by the broker itself; a refused one makes `check` exit 1 with one sentence (scripts/broker/deckterm-broker, person_limits).
    const original = readFileSync(BROKER_CONFIG, "utf8");
    const bad = JSON.parse(original);
    bad.person_limits = { ...bad.person_limits, MemoryMax: "50 percent" };
    const dir = mkdtempSync(join(tmpdir(), "dk-limits-"));
    const badFile = join(dir, "bad.json");
    const keptFile = join(dir, "kept.json");
    writeFileSync(badFile, JSON.stringify(bad, null, 2));
    writeFileSync(keptFile, original);
    let code: number | null = 0;
    let stderr = "";
    try {
      sudo("install", "-o", "root", "-g", "root", "-m", "0644", badFile, BROKER_CONFIG);
      try {
        execFileSync("sudo", ["-n", BROKER_BIN, "check"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        code = (err as { status: number | null }).status;
        stderr = String((err as { stderr: unknown }).stderr ?? "");
      }
    } finally {
      sudo("install", "-o", "root", "-g", "root", "-m", "0644", keptFile, BROKER_CONFIG);
      rmSync(dir, { recursive: true, force: true });
    }
    expect(code).toBe(1);
    expect(stderr).toContain(
      'person_limits: MemoryMax must be infinity, a percentage of the machine\'s memory from 1% to 100%, or a size of at least 64M such as 8G; found "50 percent"',
    );
    expect(readFileSync(BROKER_CONFIG, "utf8")).toBe(original);
    expect(sudo(BROKER_BIN, "check")).toBe("ok\n");
  });
});

// ---------------------------------------------------------------------------
// 17 · Phase B — tunnel actors are untrusted in isolation mode
// ---------------------------------------------------------------------------
describe("phase B: tunnel actors denied", () => {
  beforeAll(async () => {
    await h.boot("tunnel" satisfies BootMode);
  });

  // PTY create: the early actor-validity gate denies an untrusted source
  // (actor_source_untrusted) BEFORE any cwd/root resolution. Even
  // owner@e2e.local via a tunnel header must NOT gain the owner's bundle
  // (Codex #4): identity from an unverified header must never select privilege.
  for (const email of [PERSONAS.alice.email, PERSONAS.owner.email]) {
    test(`tunnel actor (${email}) is denied on PTY create`, async () => {
      const res = await h.fetchTunnel(email, "/api/terminals", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ cwd: ALICE_HOME, cols: 80, rows: 24 }),
      });
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).not.toContain(BOB_SECRET_MARKER);
      expect(JSON.parse(body).reason).toBe("actor_source_untrusted");
    });
  }

  // A request that names no person is refused before any route, with or
  // without isolation (finding F1 of the security scan of 17 December 2026):
  // there is no default tunnel person any more.
  test("a tunnel request with no e-mail header is refused with 401 on PTY create and on a files route", async () => {
    const create = await h.fetchTunnel(null, "/api/terminals", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ cwd: ALICE_HOME, cols: 80, rows: 24 }),
    });
    expect(create.status).toBe(401);
    const createBody = await create.text();
    expect(createBody).toBe("Unauthorized");
    expect(createBody).not.toContain(BOB_SECRET_MARKER);
    const browse = await h.fetchTunnel(
      null,
      `/api/browse?path=${encodeURIComponent(ALICE_HOME)}`,
    );
    expect(browse.status).toBe(401);
    expect(await browse.text()).toBe("Unauthorized");
  });

  // The files exec-context resolves the actor source directly, so it returns the
  // precise trust-boundary reason.
  test("tunnel actor denied actor_source_untrusted on a files route", async () => {
    const res = await h.fetchTunnel(
      PERSONAS.alice.email,
      `/api/browse?path=${encodeURIComponent(ALICE_HOME)}`,
    );
    expect(res.status).toBe(403);
    expect((await res.json()).reason).toBe("actor_source_untrusted");
  });
});

// ---------------------------------------------------------------------------
// Negative boots — the startup gate refuses unsafe configs
// ---------------------------------------------------------------------------
describe("negative boots", () => {
  test("isolation + legacy bypass refuses (legacy_bypass_conflict)", async () => {
    const log = await h.expectBootFailure({
      DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      DECKTERM_RUNTIME_ENV: "development",
    });
    expect(log).toContain("legacy_bypass_conflict");
  });

  test("isolation with no owner refuses (no_owner)", async () => {
    const log = await h.expectBootFailure({
      DECKTERM_BOOTSTRAP_ADMIN_EMAIL: "",
    });
    expect(log).toContain("no_owner");
  });

  test("isolation with a protocol-1 broker refuses (broker_too_old)", async () => {
    // Isolation plan slice I2 (M13). Install a copy of this release's broker
    // that reports protocol 1 over the installed one, boot, then put this
    // release's broker back (run.sh installed exactly that file).
    const installed = "/usr/local/lib/deckterm/deckterm-broker";
    const release = resolve(import.meta.dir, "../broker/deckterm-broker");
    const source = readFileSync(release, "utf8");
    const protocolOne = source.replace(/^PROTOCOL = \d+$/m, "PROTOCOL = 1");
    expect(protocolOne).not.toBe(source);
    expect(protocolOne).toMatch(/^COMPATIBLE_FROM = 1$/m);
    const dir = mkdtempSync(join(tmpdir(), "dk-broker-p1-"));
    const copy = join(dir, "deckterm-broker");
    writeFileSync(copy, protocolOne);
    const install = (from: string) =>
      execFileSync(
        "sudo",
        ["-n", "install", "-o", "root", "-g", "root", "-m", "0755", from, installed],
        { stdio: "ignore" },
      );
    try {
      // Inside the try: a failed install may already have changed the file.
      install(copy);
      const answer = execFileSync("sudo", ["-n", installed, "check", "--json"], {
        encoding: "utf8",
      });
      expect(JSON.parse(answer).protocol).toBe(1);
      const log = await h.expectBootFailure({});
      expect(log).toContain("broker_too_old");
      expect(log).toContain("scripts/broker/install-broker.sh");
      // The broker refusal comes before the multi-user gate.
      expect(log).not.toContain("no_owner");
    } finally {
      install(release);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Isolation plan slice I11 — pasting an image under isolation. The image is
// written as the person into a folder of their own home, so their shell (and
// the agent in it) can read it; nobody else's can, and the service's own
// clipboard folder stays as it was.
// ---------------------------------------------------------------------------
describe("clipboard image paste", () => {
  beforeAll(async () => {
    // The describes before this one leave the SUT in tunnel mode.
    await h.boot("cf");
  }, 60000);

  test("alice pastes an image: her shell reads it at the answered path, bob's shell cannot, the service's clipboard folder gains nothing", async () => {
    const serviceFolder = join(h.stateDir, "clipboard");
    const listService = () =>
      existsSync(serviceFolder) ? readdirSync(serviceFolder).sort() : [];
    const serviceBefore = listService();
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ...Array.from({ length: 29 }, (_, i) => i),
    ]);
    const res = await h.fetchAs(PERSONAS.alice, "/api/clipboard/image", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: png,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string; size: number };
    expect(body.path.startsWith(`${ALICE_HOME}/.deckterm-clipboard/clipboard-`)).toBe(true);
    expect(body.path.endsWith(".png")).toBe(true);
    expect(body.size).toBe(png.length);

    const at = await createTerminal(PERSONAS.alice, ALICE_HOME);
    expect(at.status).toBe(200);
    const aliceTerm = (await at.json()).id as string;
    // Markers are computed by the shell, so the echoed command line never
    // matches them.
    const aliceOut = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        aliceTerm,
        `stat -c 'FILE=%U:%a' ${body.path}; stat -c 'DIR=%U:%a' ${ALICE_HOME}/.deckterm-clipboard; echo "SIZE=$(wc -c < ${body.path})"; cmp -s ${body.path} /dev/null || echo "ALICEREAD$((1+1))OK"`,
      ),
    );
    expect(aliceOut).toContain("FILE=dtalice:600");
    expect(aliceOut).toContain("DIR=dtalice:700");
    expect(aliceOut).toContain(`SIZE=${png.length}`);
    expect(aliceOut).toContain("ALICEREAD2OK");

    const bt = await createTerminal(PERSONAS.bob, BOB_HOME);
    expect(bt.status).toBe(200);
    const bobTerm = (await bt.json()).id as string;
    const bobOut = stripAnsi(
      await h.runInTerminal(
        PERSONAS.bob,
        bobTerm,
        `cat ${body.path} 2>&1 | head -c 200; echo; cat ${body.path} >/dev/null 2>&1 && echo "BOBREAD$((1+1))OK"`,
      ),
    );
    expect(bobOut).toContain("Permission denied");
    expect(bobOut).not.toContain("BOBREAD2OK");

    expect(listService()).toEqual(serviceBefore);
  }, 90000);
});

// ---------------------------------------------------------------------------
// Isolation plan slice I14 — git in a folder that is not a repository, and a
// granted folder reached through a link. State on entry (left by "clipboard
// image paste"): the SUT runs in cf mode; alice and bob are mapped and
// enabled. State on exit: the same, plus alice holds root.use on
// LINKED_GRANTED_ROOT and has one more terminal.
// ---------------------------------------------------------------------------
describe("git in a folder that is not a repository", () => {
  test("status and branches answer 'not a repository' as without isolation, and a path call there gets git's own error", async () => {
    // Product rule: the status route answers 200 isRepository:false and the
    // branches route 200 reason not_a_repository when git's own message says
    // so (gitNoWorkTreeMessage, which the root helper keeps in English with
    // LC_ALL=C); a path call starts in the asked folder when git names no top
    // folder (decideGitTop in backend/git-readonly.ts), so git's own error
    // comes back instead of a git_top_* refusal. Same answers as
    // backend/git-actions.test.ts gets without isolation.
    const id = String(Date.now());
    const plain = `${ALICE_HOME}/e2e-plain-${id}`;
    const at = await createTerminal(PERSONAS.alice, ALICE_HOME);
    expect(at.status).toBe(200);
    const term = (await at.json()).id as string;
    const made = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        term,
        `mkdir -p ${plain} && echo MADE-$((40+2))-${id}`,
      ),
    );
    expect(made).toContain(`MADE-42-${id}`);

    const status = await h.fetchAs(
      PERSONAS.alice,
      `/api/git/status?cwd=${encodeURIComponent(plain)}`,
    );
    expect(status.status).toBe(200);
    const statusBody = await status.json();
    expect(statusBody).toMatchObject({
      error: "Not a git repository",
      isRepository: false,
    });
    expect("rootUnknown" in statusBody).toBe(false);

    const branches = await h.fetchAs(
      PERSONAS.alice,
      `/api/git/branches?cwd=${encodeURIComponent(plain)}`,
    );
    expect(branches.status).toBe(200);
    expect(await branches.json()).toMatchObject({
      reason: "not_a_repository",
      isRepository: false,
    });

    const stage = await h.fetchAs(PERSONAS.alice, "/api/git/stage", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ cwd: plain, paths: ["a.txt"] }),
    });
    expect(stage.status).toBe(400);
    const stageBody = await stage.json();
    expect(stageBody.error).toBe("Git add failed");
    expect(stageBody.message).toMatch(/not a git repository/i);
    expect(stageBody.reason).toBeUndefined();
  }, 60000);
});

describe("a granted folder reached through a link", () => {
  test("alice reads, writes, lists and trashes a file there, and a link inside it is still refused", async () => {
    // Product rule: the broker resolves the granted folder's own path before
    // it drops to alice's account and the file helper opens that resolution
    // by a walk that follows no link; everything below the granted folder is
    // still opened without following a link (scripts/broker/deckterm-broker
    // fs_root_env, scripts/broker/deckterm-fs-helper granted_root_to_open).
    // The server keeps the folder as listed, link included, because the
    // service account cannot enter alice's home.
    const rows = h.readDb(
      "SELECT id, path FROM project_roots WHERE path = ?",
      LINKED_GRANTED_ROOT,
    );
    expect(rows).toHaveLength(1);
    const rootId = rows[0]!.id as string;
    const grant = await h.fetchAs(PERSONAS.owner, "/api/grants", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        userId: userIds.alice,
        capability: "root.use",
        resourceType: "root",
        resourceId: rootId,
      }),
    });
    expect(grant.status).toBe(200);

    const id = String(Math.floor(Math.random() * 1e9));
    const name = `e2e-linked-${id}.txt`;
    const path = `${LINKED_GRANTED_ROOT}/${name}`;
    const content = `linked-content-${id}`;
    const put = await h.fetchAs(PERSONAS.alice, "/api/files/content", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ path, content }),
    });
    expect(put.status).toBe(200);

    const read = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/content?path=${encodeURIComponent(path)}`,
    );
    expect(read.status).toBe(200);
    expect(await read.text()).toContain(content);

    const list = await h.fetchAs(
      PERSONAS.alice,
      `/api/browse?path=${encodeURIComponent(LINKED_GRANTED_ROOT)}&files=true`,
    );
    expect(list.status).toBe(200);
    const listed = await list.json();
    expect(
      (listed.files as Array<{ name: string }>).map((f) => f.name),
    ).toContain(name);

    // Written as dtalice, at the folder the link leads to.
    const at = await createTerminal(PERSONAS.alice, ALICE_HOME);
    expect(at.status).toBe(200);
    const term = (await at.json()).id as string;
    const owner = stripAnsi(
      await h.runInTerminal(
        PERSONAS.alice,
        term,
        `stat -c 'OWNER=%U' ${ALICE_HOME}/linked-work/${name}`,
      ),
    );
    expect(owner).toContain("OWNER=dtalice");

    const del = await h.fetchAs(
      PERSONAS.alice,
      `/api/files?path=${encodeURIComponent(path)}`,
      { method: "DELETE" },
    );
    expect(del.status).toBe(200);
    const deleted = await del.json();
    expect(deleted.trash.originalRelPath).toBe(name);
    expect(deleted.trash.status).toBe("ready");
    const gone = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/content?path=${encodeURIComponent(path)}`,
    );
    expect(gone.status).toBeGreaterThanOrEqual(400);
    const trash = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/trash?path=${encodeURIComponent(LINKED_GRANTED_ROOT)}`,
    );
    expect(trash.status).toBe(200);
    expect(
      (await trash.json()).items.map((item: { id: string }) => item.id),
    ).toContain(deleted.trash.id);

    // inner-link points at alice's own home: readable by dtalice, but a link
    // below the granted folder is never followed.
    const through = await h.fetchAs(
      PERSONAS.alice,
      `/api/files/content?path=${encodeURIComponent(`${LINKED_GRANTED_ROOT}/inner-link/secret.txt`)}`,
    );
    expect(through.status).toBeGreaterThanOrEqual(400);
    expect(await through.text()).not.toContain("THE-SECRET-OF-dtalice");
    const listThrough = await h.fetchAs(
      PERSONAS.alice,
      `/api/browse?path=${encodeURIComponent(`${LINKED_GRANTED_ROOT}/inner-link`)}&files=true`,
    );
    expect(listThrough.status).toBeGreaterThanOrEqual(400);
  }, 60000);
});

// ---------------------------------------------------------------------------
// Isolation plan slice I14, fix round 1 — a link another account could
// change. dtbob's granted folder sits in a folder every account may write.
// After dtalice (her own rights, through sudo -u dtalice) replaces it with a
// link to dtbob's private folder, the broker refuses bob's file, git and
// search requests there before anything starts (cwd_link_untrusted), and the
// private file is unchanged. The server keeps the folder as it was stored at
// start-up (lexical match per request), so the link reaches the broker as a
// link. State on exit: as on entry, plus bob holds root.use on
// SHARED_GRANTED_ROOT; the folder is put back.
// ---------------------------------------------------------------------------
describe("a granted folder that another account replaced with a link", () => {
  test("is refused for bob's write, git status and search, and his private file stays unchanged", async () => {
    // Product rule: resolve_granted_path in scripts/broker/deckterm-broker
    // follows a link only when every folder on its way and the link itself
    // belong to root or the person and no one else may write them; the
    // routes answer the refusal with 403 cwd_link_untrusted.
    const sudo = (...args: string[]) =>
      execFileSync("sudo", ["-n", ...args], { encoding: "utf8" });
    const SENTENCE =
      "This folder is reached through a link that another account could change. Ask an administrator to grant the folder by its real path.";
    const rows = h.readDb(
      "SELECT id FROM project_roots WHERE path = ?",
      SHARED_GRANTED_ROOT,
    );
    expect(rows).toHaveLength(1);
    const grant = await h.fetchAs(PERSONAS.owner, "/api/grants", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        userId: userIds.bob,
        capability: "root.use",
        resourceType: "root",
        resourceId: rows[0]!.id as string,
      }),
    });
    expect(grant.status).toBe(200);

    const target = `${SHARED_GRANTED_ROOT}/note.txt`;
    const first = await h.fetchAs(PERSONAS.bob, "/api/files/content", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ path: target, content: "bob-before-the-swap" }),
    });
    expect(first.status).toBe(200);

    const moved = `bobwork.moved-${Date.now()}`;
    sudo(
      "-u",
      "dtalice",
      "bash",
      "-c",
      `cd /srv/deckterm-e2e-shared && mv bobwork ${moved} && ln -s ${BOB_HOME}/private bobwork`,
    );
    try {
      const expectRefused = async (res: Response) => {
        const body = await res.json();
        expect({ status: res.status, reason: body.reason, message: body.message }).toEqual({
          status: 403,
          reason: "cwd_link_untrusted",
          message: SENTENCE,
        });
      };
      await expectRefused(
        await h.fetchAs(PERSONAS.bob, "/api/files/content", {
          method: "PUT",
          headers: jsonHeaders,
          body: JSON.stringify({ path: target, content: "redirected-write" }),
        }),
      );
      expect(sudo("cat", `${BOB_HOME}/private/note.txt`)).toBe("BOB-PRIVATE-ORIGINAL\n");
      await expectRefused(
        await h.fetchAs(
          PERSONAS.bob,
          `/api/git/status?cwd=${encodeURIComponent(SHARED_GRANTED_ROOT)}`,
        ),
      );
      await expectRefused(
        await h.fetchAs(PERSONAS.bob, "/api/files/search", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ cwd: SHARED_GRANTED_ROOT, query: "BOB-PRIVATE" }),
        }),
      );
    } finally {
      sudo(
        "-u",
        "dtalice",
        "bash",
        "-c",
        `cd /srv/deckterm-e2e-shared && rm -f bobwork && mv ${moved} bobwork`,
      );
    }
  }, 60000);
});

// ---------------------------------------------------------------------------
// A folder that holds the service's state folder. The harness keeps the state
// folder two levels below an allowed folder of its own (Harness.wideRoot,
// then "holder", then "state"), as an installer's --state-dir below a granted
// folder would. With root.use on that allowed folder alice still cannot
// delete, rename or move the folder between them: the file routes refuse it
// by name (holds_state_folder) before the root helper is asked, and the
// database is not served. State on entry: as the case above left it. State on
// exit: the same, plus alice holds root.use on Harness.wideRoot.
// ---------------------------------------------------------------------------
describe("a folder that holds the service's state folder", () => {
  test("alice, granted the folder above it, cannot delete, rename or move it, and the database is not served", async () => {
    // Product rule: holdsStateFolder (backend/services/state-folder-guard.ts),
    // asked by DELETE /api/files and POST /api/files/rename in
    // backend/server.ts before the two execution contexts part, on the path
    // as spelled (the brokered context resolves no link).
    const rows = h.readDb(
      "SELECT id FROM project_roots WHERE path = ?",
      h.wideRoot,
    );
    expect(rows).toHaveLength(1);
    const grant = await h.fetchAs(PERSONAS.owner, "/api/grants", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        userId: userIds.alice,
        capability: "root.use",
        resourceType: "root",
        resourceId: rows[0]!.id as string,
      }),
    });
    expect(grant.status).toBe(200);

    const holder = h.stateHolder;
    const neighbour = join(h.wideRoot, "neighbour");
    const renamed = join(h.wideRoot, "renamed");
    // A rename changes a folder's ctime and a move to another file system
    // its inode: the same two say that the folder never moved.
    const identity = (path: string) => {
      const st = statSync(path);
      return { ino: st.ino, ctimeMs: st.ctimeMs };
    };
    const trashRows = () =>
      h.readDb("SELECT count(*) AS n FROM file_trash_items")[0]!.n;
    const before = {
      holder: identity(holder),
      state: identity(h.stateDir),
      trash: trashRows(),
    };

    const remove = (path: string) =>
      h.fetchAs(
        PERSONAS.alice,
        `/api/files?path=${encodeURIComponent(path)}`,
        { method: "DELETE" },
      );
    const rename = (from: string, to: string) =>
      h.fetchAs(PERSONAS.alice, "/api/files/rename", {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ from, to }),
      });
    const expectHolds = async (res: Response) => {
      const body = await res.json();
      expect({ status: res.status, reason: body.reason }).toEqual({
        status: 403,
        reason: "holds_state_folder",
      });
    };

    await expectHolds(await remove(holder));
    await expectHolds(await rename(holder, renamed));
    // A move into her own home, another folder she holds.
    await expectHolds(await rename(holder, `${ALICE_HOME}/taken-holder`));

    expect({
      holder: identity(holder),
      state: identity(h.stateDir),
      trash: trashRows(),
    }).toEqual(before);
    expect(existsSync(renamed)).toBe(false);

    // The rule names this folder alone. Its neighbour gets another answer
    // (alice's account has no right in the service's folder) and stays too.
    const other = await remove(neighbour);
    expect(other.status).toBeGreaterThanOrEqual(400);
    expect(await other.text()).not.toContain("holds_state_folder");
    expect(existsSync(neighbour)).toBe(true);

    // Her granted folder now reaches the state folder: the database is still
    // not served, and the server still answers.
    const database = join(h.stateDir, "deckterm.db");
    for (const route of ["/api/files/content", "/api/files/download"]) {
      const res = await h.fetchAs(
        PERSONAS.alice,
        `${route}?path=${encodeURIComponent(database)}`,
      );
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await res.text()).not.toContain("SQLite format 3");
    }
    expect((await fetch(`${h.baseUrl}/api/health`)).status).toBe(200);
  }, 60000);
});

// ---------------------------------------------------------------------------
// Isolation plan slice I14, fix round 2 — a link swapped in before a start.
// While DeckTerm is stopped, dtalice (her own rights, sudo -u dtalice)
// replaces dtbob's granted folder in the shared folder with a link to his
// private folder, and bob is made an administrator (reviewed for multiuser),
// who holds root.use on every stored folder. At the start the server must NOT
// resolve that link (another account could have placed it): it keeps the
// folder as spelled, marked link_untrusted, and stores no folder for the
// link's target; bob's write, git status and search there get 403
// cwd_link_untrusted; the private file is unchanged. A second restart puts
// the folder back and bob back to member. State on exit: as on entry.
// ---------------------------------------------------------------------------
describe("a link swapped in before a start", () => {
  test("is refused for an administrator too, and the server stores no folder for its target", async () => {
    // Product rule: normalizeAllowedRoot (backend/services/foundation-state.ts)
    // resolves a link under isolation only when resolveTrustedPath
    // (backend/services/trusted-path.ts) says the root helper would follow it.
    const sudo = (...args: string[]) =>
      execFileSync("sudo", ["-n", ...args], { encoding: "utf8" });
    const SENTENCE =
      "This folder is reached through a link that another account could change. Ask an administrator to grant the folder by its real path.";
    const moved = `bobwork.moved-${Date.now()}`;
    const target = `${SHARED_GRANTED_ROOT}/note.txt`;
    try {
      await h.restart(() => {
        sudo(
          "-u",
          "dtalice",
          "bash",
          "-c",
          `cd /srv/deckterm-e2e-shared && mv bobwork ${moved} && ln -s ${BOB_HOME}/private bobwork`,
        );
        h.writeDb(
          "UPDATE users SET role = 'admin', multiuser_reviewed_at = ? WHERE id = ?",
          new Date().toISOString(),
          userIds.bob,
        );
      });
      const stored = h.readDb(
        "SELECT path, warning FROM project_roots WHERE path IN (?, ?)",
        SHARED_GRANTED_ROOT,
        `${BOB_HOME}/private`,
      );
      expect(stored).toEqual([{ path: SHARED_GRANTED_ROOT, warning: "link_untrusted" }]);

      const expectRefused = async (res: Response) => {
        const body = await res.json();
        expect({ status: res.status, reason: body.reason, message: body.message }).toEqual({
          status: 403,
          reason: "cwd_link_untrusted",
          message: SENTENCE,
        });
      };
      await expectRefused(
        await h.fetchAs(PERSONAS.bob, "/api/files/content", {
          method: "PUT",
          headers: jsonHeaders,
          body: JSON.stringify({ path: target, content: "redirected-after-restart" }),
        }),
      );
      expect(sudo("cat", `${BOB_HOME}/private/note.txt`)).toBe("BOB-PRIVATE-ORIGINAL\n");
      await expectRefused(
        await h.fetchAs(
          PERSONAS.bob,
          `/api/git/status?cwd=${encodeURIComponent(SHARED_GRANTED_ROOT)}`,
        ),
      );
      await expectRefused(
        await h.fetchAs(PERSONAS.bob, "/api/files/search", {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ cwd: SHARED_GRANTED_ROOT, query: "BOB-PRIVATE" }),
        }),
      );
    } finally {
      await h.restart(() => {
        sudo(
          "-u",
          "dtalice",
          "bash",
          "-c",
          `cd /srv/deckterm-e2e-shared && rm -f bobwork && (test -e ${moved} && mv ${moved} bobwork || true)`,
        );
        h.writeDb(
          "UPDATE users SET role = 'member' WHERE id = ?",
          userIds.bob,
        );
      });
    }
  }, 120000);
});

// ---------------------------------------------------------------------------
// A repository whose own settings name a program for checking signatures.
// State on entry: as the case above left it. State on exit: the same, plus one
// more repository in alice's home.
// ---------------------------------------------------------------------------
describe("a repository that names a program", () => {
  test("alice reads its history and a signed commit's diff, and the program is not started", async () => {
    // Product rule: the root helper gives the git calls that only read no
    // signature program (GIT_READ_OPTIONS in scripts/broker/deckterm-broker).
    const asAlice = (script: string) =>
      execFileSync("sudo", ["-n", "-u", "dtalice", "bash", "-c", `set -e; export HOME=${ALICE_HOME}; ${script}`], {
        encoding: "utf8",
      });
    const repo = `${ALICE_HOME}/e2e-signed-${Date.now()}`;
    const program = `${repo}/.git/program`;
    const marker = `${repo}/.git/started`;
    // The commit is written once more with a signature header; no gpg needed.
    asAlice(`git init -q -b main ${repo}; cd ${repo}
      git config user.name alice; git config user.email alice@example.test
      echo one > a.txt; git add a.txt; git commit -q -m first
      id=$({ git cat-file commit HEAD | sed '/^$/,$d'
        printf 'gpgsig -----BEGIN PGP SIGNATURE-----\\n \\n AAAA\\n -----END PGP SIGNATURE-----\\n\\nsigned\\n'
      } | git hash-object -t commit -w --stdin)
      git update-ref refs/heads/main "$id"
      printf '#!/bin/sh\\ntouch ${marker}\\nexit 1\\n' > ${program}; chmod 755 ${program}
      git config log.showSignature true; git config gpg.program ${program}`);
    // As it is, git does start it (rm fails when the marker is not there).
    asAlice(`cd ${repo}; git log > /dev/null 2>&1; rm ${marker}`);

    const read = (route: string) =>
      h.fetchAs(PERSONAS.alice, `/api/git/${route}cwd=${encodeURIComponent(repo)}`);
    const log = await read("log?");
    expect(log.status).toBe(200);
    expect((await log.json()).commits[0].message).toBe("signed");
    const diff = await read("diff?commit=main&");
    expect(diff.status).toBe(200);
    expect((await diff.json()).diff).toContain("+one");
    expect(asAlice(`test -e ${marker} && echo started || echo none`)).toBe("none\n");
  }, 60000);
});
