import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, describe, expect, mock, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  createOsMapping,
  grantScopedCapability,
  initializeFoundationState,
} from "./services/foundation-state";

/**
 * The git routes under per-user isolation, with the root helper's own list of
 * accepted shapes between the route and git. The routes themselves run, so an
 * argument list is what a route really sends and never a copy of it: every git
 * call goes through build_git_argv of scripts/broker/deckterm-broker, and what
 * that gives is run by git, as this test's own account and with the helper's
 * own environment. A shape that one side changes and the other does not know
 * therefore fails here. The file calls go to the real file helper, as in
 * files-data-loss-isolation.test.ts.
 *
 * Foundation-bearing and loads the server, so this file runs as its own
 * chained `bun test` call in test:unit.
 */

// Every request starts several processes; see files-data-loss-isolation.test.ts.
setDefaultTimeout(30_000);

const BROKER_DIR = join(import.meta.dir, "..", "scripts", "broker");
const GIT = Bun.which("git")!;
const PERSON_UID = 64211;
// Python's compiled copy of the helper goes here, not into the checkout.
const pythonCache = mkdtempSync(join(tmpdir(), "dk-isogit-py-"));

// The helper's answer to one git request: its refusal (exit 71 and its own
// line), or git run with the argument list and the environment it builds.
const GIT_DRIVER = `
import importlib.machinery, os, sys, types
broker, git, root, reldir, home, *operands = sys.argv[1:]
b = importlib.machinery.SourceFileLoader("b", broker).load_module()
b._log = lambda **fields: None
argv = b.build_git_argv(git, operands)
person = types.SimpleNamespace(pw_dir=home, pw_name="ada", pw_shell="/bin/bash")
env = b.build_git_env({}, person, root)
os.chdir(os.path.join(root, reldir))
os.execve(argv[0], argv, env)
`;

type GitCall = { args: string[]; refused: boolean };
const gitCalls: GitCall[] = [];

async function run(argv: string[], cwd: string, stdin = "") {
  const proc = Bun.spawn(argv, {
    cwd,
    stdin: Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PYTHONPYCACHEPREFIX: pythonCache },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

const realBrokerClient = await import("./services/broker-client");
const mustNotRun = (name: string) => () => {
  throw new Error(`${name} must not run in this test`);
};
mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  brokerSpeaksServerProof: () => true,
  brokerExec: async (opts: {
    profile: string;
    cwd: string;
    reldir?: string;
    profileArgs?: string[];
    stdin?: string;
  }) => {
    if (opts.profile === "fs") {
      return run(["python3", join(BROKER_DIR, "deckterm-fs-helper")], opts.cwd, opts.stdin);
    }
    if (opts.profile !== "git") throw new Error(`unexpected profile: ${opts.profile}`);
    const args = opts.profileArgs ?? [];
    const answer = await run(
      ["python3", "-c", GIT_DRIVER, join(BROKER_DIR, "deckterm-broker"), GIT, opts.cwd, opts.reldir ?? "", home, ...args],
      opts.cwd,
    );
    gitCalls.push({
      args,
      refused: answer.code === 71 && answer.stderr.startsWith("deckterm-broker: "),
    });
    return answer;
  },
  brokerSpawn: mustNotRun("brokerSpawn"),
  brokerKill: mustNotRun("brokerKill"),
  brokerCheck: mustNotRun("brokerCheck"),
  brokerCheckDetailed: mustNotRun("brokerCheckDetailed"),
  brokerVerifyServer: mustNotRun("brokerVerifyServer"),
}));

const realEligibility = await import("./services/os-mapping-eligibility");
const realGatherFacts = realEligibility.gatherOsAccountFacts;
const realResolvePolicy = realEligibility.resolveEligibilityPolicy;
const standInAccounts = new Map<string, { uid: number; home: string }>();
mock.module("./services/os-mapping-eligibility", () => ({
  ...realEligibility,
  gatherOsAccountFacts: (username: string, protectedPaths: string[]) => {
    const account = standInAccounts.get(username);
    if (!account) return realGatherFacts(username, protectedPaths);
    const policy = realResolvePolicy(process.env);
    return {
      exists: true,
      username,
      uid: account.uid,
      gid: account.uid,
      loginShell: "/bin/bash",
      home: account.home,
      groupGids: [account.uid, policy.requiredGroupGid],
      canWriteProtectedPath: false,
    };
  },
}));

const TEAM = "test-team";
const AUD = "our-app";
const ENV_KEYS = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_AUD",
  "TMUX_BACKEND",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
const originalFetch = globalThis.fetch;
const dirs: string[] = [];

let app: { fetch: (req: Request) => Response | Promise<Response> };
let signJwt: (sub: string) => Promise<string>;
let home = "";
const ownerSub = "owner-sub";
const personSub = "ada-sub";

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "key-1",
    use: "sig",
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`) {
      return Response.json({ keys: [jwk] });
    }
    return originalFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  signJwt = async (sub: string) => {
    const now = Math.floor(Date.now() / 1000);
    const content = `${encode({ alg: "RS256", kid: "key-1" })}.${encode({
      sub,
      email: `${sub}@example.test`,
      iss: `https://${TEAM}.cloudflareaccess.com`,
      aud: [AUD],
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      Buffer.from(content),
    );
    return `${content}.${Buffer.from(signature).toString("base64url")}`;
  };

  const parent = mkdtempSync(join(tmpdir(), "dk-isogit-"));
  dirs.push(parent);
  const stateDir = join(parent, "s");
  home = join(parent, "home-ada");
  mkdirSync(home, { mode: 0o700 });
  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = home;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.CF_ACCESS_REQUIRED = "1";
  process.env.CF_ACCESS_TEAM_NAME = TEAM;
  process.env.CF_ACCESS_AUD = AUD;
  delete process.env.TMUX_BACKEND;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  process.env.DECKTERM_OS_ISOLATION = "1";

  const seed = await initializeFoundationState({ stateDir, allowedFileRoots: [home], env: {} });
  const token = readFileSync(join(stateDir, "bootstrap-token"), "utf8").trim();
  const bootstrapped = await bootstrapFirstAdmin({
    state: seed,
    stateDir,
    actorUserId: ownerSub,
    actorEmail: `${ownerSub}@example.test`,
    token,
    authIdentity: { provider: "cloudflare_access", providerSubject: ownerSub },
    env: {},
  });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.error}`);
  seed.db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
  const state = await initializeFoundationState({ stateDir, allowedFileRoots: [home], env: {} });
  const db = state.db;
  const userId = createInvitedUser(db, {
    provider: "cloudflare_access",
    issuer: TEAM,
    subject: personSub,
    role: "member",
  }).user.id;
  standInAccounts.set("dk-git-ada", { uid: PERSON_UID, home });
  createOsMapping(db, {
    userId,
    osUsername: "dk-git-ada",
    osUid: PERSON_UID,
    osGid: PERSON_UID,
    createdBy: "test",
  });
  const rootRow = db.query("SELECT id FROM project_roots WHERE path = ?").get(home) as { id: string };
  grantScopedCapability(db, {
    userId,
    capability: "root.use",
    resourceType: "root",
    resourceId: rootRow.id,
  });
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  dirs.push(pythonCache);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Params = Record<string, unknown>;

/** One request as the person, with the git calls it made. */
async function ask(route: string, params: Params) {
  const [method, path] = route.split(" ") as [string, string];
  const headers = new Headers({ "cf-access-jwt-assertion": await signJwt(personSub) });
  let url = "http://deckterm.test" + path;
  let body: string | undefined;
  if (method === "GET") {
    url += "?" + new URLSearchParams(params as Record<string, string>);
  } else {
    headers.set("content-type", "application/json");
    body = JSON.stringify(params);
  }
  gitCalls.length = 0;
  const res = await app.fetch(new Request(url, { method, headers, body }));
  const answer = (await res.json()) as any;
  return { status: res.status, answer, calls: gitCalls.splice(0) };
}

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync([GIT, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error("git " + args.join(" ") + ": " + proc.stderr.toString());
  return proc.stdout.toString().trim();
}

function put(top: string, path: string, text: string): void {
  mkdirSync(dirname(join(top, path)), { recursive: true });
  writeFileSync(join(top, path), text);
}

const read = (top: string, path: string) => readFileSync(join(top, path), "utf8");

function newRepo(name: string, ...init: string[]): string {
  const top = join(home, name);
  git(home, "init", "-q", "-b", "main", ...init, name);
  git(top, "config", "user.email", "test@deckterm.local");
  git(top, "config", "user.name", "DeckTerm Test");
  return top;
}

function commitAll(top: string, message: string): string {
  git(top, "add", "-A");
  git(top, "commit", "-q", "--allow-empty", "-m", message);
  return git(top, "rev-parse", "HEAD");
}

/** An empty first commit, one with files, and a merge that brings side.txt. */
function mergedRepo(name: string, ...init: string[]) {
  const top = newRepo(name, ...init);
  const empty = commitAll(top, "empty start");
  for (const path of ["a.txt", "a b.txt", "gone.txt"]) put(top, path, "one\n");
  const files = commitAll(top, "files");
  git(top, "checkout", "-q", "-b", "side");
  put(top, "side.txt", "side\n");
  commitAll(top, "side");
  git(top, "checkout", "-q", "main");
  put(top, "main.txt", "main\n");
  commitAll(top, "main");
  git(top, "merge", "-q", "--no-ff", "-m", "merge", "side");
  return { top, empty, files, merge: git(top, "rev-parse", "HEAD") };
}

const canMakeSha256 = (() => {
  const dir = mkdtempSync(join(tmpdir(), "dk-isogit-sha-"));
  try {
    return Bun.spawnSync([GIT, "init", "-q", "--object-format=sha256", dir]).exitCode === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

// The longest revisions that the routes send: a SHA-256 id has 64 characters.
test.skipIf(!canMakeSha256)(
  "in a repository with SHA-256 ids the files of a merge are listed, and a file that is not there is told from a commit that is not",
  async () => {
    const { top, empty, files, merge } = mergedRepo("long-ids", "--object-format=sha256");
    const filesOf = async (commit: string) => {
      const { status, answer } = await ask("GET /api/git/commit-files", { cwd: top, commit });
      return { status, files: answer.files?.map((f: any) => f.status + " " + f.path) };
    };
    expect(merge).toHaveLength(64);
    expect(await filesOf(merge)).toEqual({ status: 200, files: ["A side.txt"] });
    expect(await filesOf(files)).toEqual({
      status: 200,
      files: ["A a b.txt", "A a.txt", "A gone.txt"],
    });
    expect(await filesOf(empty)).toEqual({ status: 200, files: [] });
    for (const [commit, error] of [
      [merge + "~1", "File not found at commit"],
      [files + "~9", "Commit not found"],
      ["12345678".repeat(8), "Commit not found"],
    ] as const) {
      const { status, answer, calls } = await ask("GET /api/git/show", { cwd: top, commit, path: "side.txt" });
      expect({ commit, status, error: answer.error }).toEqual({ commit, status: 404, error });
      expect(calls.some((call) => call.refused)).toBe(false);
    }
  },
);

// ── Discard under isolation, whatever status.showUntrackedFiles says ──

describe("discard under isolation finds untracked files whatever the repository's setting says", () => {
  const discard = async (top: string, paths: string[], more: Params = {}) => {
    const { status, answer } = await ask("POST /api/git/discard", { cwd: top, paths, confirm: true, ...more });
    return { status, answer };
  };
  const repoWith = (name: string, setting: string) => {
    const top = newRepo(name + "-" + setting);
    put(top, "a.txt", "committed\n");
    put(top, "place", "committed\n");
    commitAll(top, "files");
    git(top, "config", "status.showUntrackedFiles", setting);
    put(top, ".git/info/exclude", "*.log\n");
    put(top, "a.txt", "changed\n");
    return top;
  };

  for (const setting of ["no", "normal", "all"]) {
    test(setting + ": a file, and several paths together", async () => {
      const top = repoWith("files", setting);
      for (const path of ["one.txt", "two.txt", "new/deep.txt", "new/stays.txt"]) put(top, path, "mine\n");
      expect(await discard(top, ["one.txt"])).toEqual({
        status: 200,
        answer: { ok: true, discarded: { tracked: [], untracked: ["one.txt"] } },
      });
      expect(existsSync(join(top, "one.txt"))).toBe(false);
      expect(read(top, "a.txt")).toBe("changed\n");
      expect(await discard(top, ["a.txt", "new/deep.txt", "two.txt"])).toEqual({
        status: 200,
        answer: { ok: true, discarded: { tracked: ["a.txt"], untracked: ["new/deep.txt", "two.txt"] } },
      });
      expect(read(top, "a.txt")).toBe("committed\n");
      expect(existsSync(join(top, "two.txt"))).toBe(false);
      expect(existsSync(join(top, "new/deep.txt"))).toBe(false);
      expect(read(top, "new/stays.txt")).toBe("mine\n");
    });

    // Without isolation the folder goes too, and an ignored file in it is told
    // by "kept". Here its files go one by one.
    test(setting + ": a folder loses its files and stays itself, with what git ignores and its empty folders", async () => {
      const top = repoWith("folder", setting);
      put(top, "fresh/one.txt", "mine\n");
      put(top, "fresh/deep/two.txt", "mine\n");
      put(top, "fresh/keep.log", "ignored\n");
      mkdirSync(join(top, "fresh/empty"));
      expect(await discard(top, ["fresh"])).toEqual({
        status: 200,
        answer: { ok: true, discarded: { tracked: [], untracked: ["fresh/deep/two.txt", "fresh/one.txt"] } },
      });
      expect(existsSync(join(top, "fresh/one.txt"))).toBe(false);
      expect(existsSync(join(top, "fresh/deep/two.txt"))).toBe(false);
      expect(read(top, "fresh/keep.log")).toBe("ignored\n");
      expect(existsSync(join(top, "fresh/empty"))).toBe(true);
      expect(existsSync(join(top, "fresh/deep"))).toBe(true);
      // Nothing that git lists is left in it.
      expect(await discard(top, ["fresh"])).toMatchObject({
        status: 409,
        answer: { reason: "nothing_to_discard" },
      });
    });

    test(setting + ": a folder with a repository in it, a bare one too, is refused as a whole", async () => {
      const top = repoWith("nested", setting);
      put(top, "out/mine.txt", "mine\n");
      git(top, "init", "-q", "out/repo");
      put(top, "bare/mine.txt", "mine\n");
      git(top, "init", "-q", "--bare", "bare/deep/store");
      for (const [paths, repository] of [
        [["a.txt", "out"], "out/repo"],
        [["out/repo/"], "out/repo"],
        [["a.txt", "bare/"], "bare/deep/store"],
        [["bare/deep/store/HEAD"], "bare/deep/store"],
      ] as const) {
        const { status, answer } = await discard(top, [...paths]);
        expect({ paths, status, reason: answer.reason }).toEqual({
          paths,
          status: 409,
          reason: "nested_repository",
        });
        expect(answer.paths[0]).toStartWith(repository + "/");
        expect(answer.message).toContain('"' + repository + '"');
      }
      expect(read(top, "a.txt")).toBe("changed\n");
      expect(read(top, "out/mine.txt")).toBe("mine\n");
      expect(read(top, "bare/mine.txt")).toBe("mine\n");
      expect(existsSync(join(top, "bare/deep/store/HEAD"))).toBe(true);
    });

    test(setting + ": a folder in the place of a staged deletion is told from the deleted file", async () => {
      const top = repoWith("place", setting);
      git(top, "rm", "-q", "place");
      put(top, "place/mine.txt", "mine\n");
      expect(await discard(top, ["a.txt", "place"])).toMatchObject({
        status: 409,
        answer: { reason: "staged_deletion", paths: ["place/"] },
      });
      expect(read(top, "a.txt")).toBe("changed\n");
      expect(read(top, "place/mine.txt")).toBe("mine\n");
      expect(await discard(top, ["place/mine.txt"], { untracked: true })).toEqual({
        status: 200,
        answer: { ok: true, discarded: { tracked: [], untracked: ["place/mine.txt"] } },
      });
      expect(git(top, "status", "--porcelain", "--", "place")).toBe("D  place");
    });
  }
});
