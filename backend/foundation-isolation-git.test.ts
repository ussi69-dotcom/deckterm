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
import { GIT_TOP_FORM } from "./git-readonly";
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
// What a test does right before the helper gets a git call.
let beforeGit: ((args: string[]) => void) | undefined;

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
    beforeGit?.(args);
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

// ── Every argument list of the git routes, through the helper's shapes ──

const CHANGED_FILES = ["diff-tree", "--no-commit-id", "--name-status", "-r", "--root"];
const LOG = ["log", "--max-count=50", "--format=%h|%H|%s|%an|%aI", "--graph", "--"];

type Case = {
  name: string;
  route: string;
  params?: Params;
  /** What has to be on the disk first. */
  before?: () => void;
  /** All git calls of the request, without the question for the top folder. */
  sends: () => string[][];
  status?: number;
  /** What the answer has to say, where the git calls do not tell enough. */
  says?: (answer: any) => void;
};

let repo: ReturnType<typeof mergedRepo>;

const ACCEPTED: Case[] = [
  {
    name: "the list of changes",
    route: "GET /api/git/status",
    sends: () => [["status", "--porcelain", "-z", "-uall", "-b"]],
  },
  {
    name: "the branches",
    route: "GET /api/git/branches",
    sends: () => [["branch", "-a", "--format=%(refname:short)"]],
  },
  { name: "the history", route: "GET /api/git/log", sends: () => [LOG] },
  {
    name: "the history of a file with a space in its name",
    route: "GET /api/git/log",
    params: { path: "a b.txt" },
    sends: () => [[...LOG, "a b.txt"]],
  },
  {
    name: "the history of a repository with no commit",
    route: "GET /api/git/log",
    params: { cwd: "unborn" },
    before: () => void newRepo("unborn"),
    sends: () => [LOG, ["status", "--porcelain", "-b"]],
  },
  {
    name: "the files of a commit",
    route: "GET /api/git/commit-files",
    params: { commit: "files" },
    sends: () => [[...CHANGED_FILES, repo.files + "^{commit}"]],
  },
  {
    // With "^{commit}" the name has more than the 128 characters that the
    // helper takes.
    name: "the files of a commit named by a branch of 120 characters",
    route: "GET /api/git/commit-files",
    params: { commit: "b".repeat(120) },
    before: () => void git(repo.top, "branch", "b".repeat(120), repo.files),
    sends: () => [[...CHANGED_FILES, "b".repeat(120)]],
    says: ({ files }) =>
      expect(files.map((f: any) => f.path)).toEqual(["a b.txt", "a.txt", "gone.txt"]),
  },
  {
    name: "the files of a merge",
    route: "GET /api/git/commit-files",
    params: { commit: "merge" },
    sends: () => [
      [...CHANGED_FILES, repo.merge + "^{commit}"],
      [...CHANGED_FILES, repo.merge + "^{commit}^-1"],
    ],
  },
  {
    name: "the files of a first commit without any",
    route: "GET /api/git/commit-files",
    params: { commit: "empty" },
    sends: () => [
      [...CHANGED_FILES, repo.empty + "^{commit}"],
      [...CHANGED_FILES, repo.empty + "^{commit}^-1"],
    ],
  },
  {
    name: "a file at a commit",
    route: "GET /api/git/show",
    params: { commit: "HEAD~1", path: "a b.txt" },
    sends: () => [["show", "HEAD~1:a b.txt", "--"]],
  },
  {
    name: "a staged file",
    route: "GET /api/git/show",
    params: { commit: "INDEX", path: "a.txt" },
    sends: () => [["show", ":0:a.txt", "--"]],
  },
  {
    name: "one side of a conflict that is not there",
    route: "GET /api/git/show",
    params: { commit: "STAGE2", path: "a.txt" },
    sends: () => [["show", ":2:a.txt", "--"]],
    status: 404,
  },
  {
    name: "a file that is not there at a commit",
    route: "GET /api/git/show",
    params: { commit: "files", path: "side.txt" },
    sends: () => [
      ["show", repo.files + ":side.txt", "--"],
      [...CHANGED_FILES, repo.files + "^{commit}.." + repo.files + "^{commit}"],
    ],
    status: 404,
  },
  {
    name: "a file whose folders are not there at a commit",
    route: "GET /api/git/show",
    params: { commit: "files", path: "no such/deep/side.txt" },
    sends: () => [
      ["show", repo.files + ":no such/deep/side.txt", "--"],
      [...CHANGED_FILES, repo.files + "^{commit}.." + repo.files + "^{commit}"],
      ["show", repo.files + ":no such/deep", "--"],
      ["show", repo.files + ":no such", "--"],
    ],
    status: 404,
  },
  {
    name: "the diff of a whole commit",
    route: "GET /api/git/diff",
    params: { commit: "files" },
    sends: () => [["show", "--format=", "--color=never", repo.files]],
  },
  {
    // The Git panel asks for this one when it cannot show the two sides of a
    // file next to each other. The commit changed three files.
    name: "the diff of one file of a commit",
    route: "GET /api/git/diff",
    params: { commit: "files", path: "a.txt" },
    sends: () => [["show", "--format=", "--color=never", repo.files, "--", "a.txt"]],
    says: ({ diff }) => {
      expect(diff.match(/^diff --git .*$/gm)).toEqual(["diff --git a/a.txt b/a.txt"]);
      expect(diff).toEndWith("\n@@ -0,0 +1 @@\n+one\n");
    },
  },
  {
    name: "the diff of the work tree",
    route: "GET /api/git/diff",
    before: () => put(repo.top, "a b.txt", "two\n"),
    sends: () => [["diff", "--color=never"]],
  },
  {
    name: "the diff of one file",
    route: "GET /api/git/diff",
    params: { path: "a b.txt" },
    sends: () => [["diff", "--color=never", "--", "a b.txt"]],
  },
  {
    name: "stage",
    route: "POST /api/git/stage",
    params: { paths: ["a b.txt"] },
    sends: () => [["add", "--", "a b.txt"]],
  },
  {
    name: "the staged diff of one file",
    route: "GET /api/git/diff",
    params: { path: "a b.txt", staged: "1" },
    sends: () => [["diff", "--staged", "--color=never", "--", "a b.txt"]],
  },
  {
    name: "unstage",
    route: "POST /api/git/unstage",
    params: { paths: ["a b.txt"] },
    sends: () => [["restore", "--staged", "--", "a b.txt"]],
  },
  {
    name: "the stage step of a solved conflict",
    route: "POST /api/git/resolve-stage",
    params: { paths: ["a b.txt"], resolution: "ours" },
    sends: () => [["add", "--", "a b.txt"]],
  },
  {
    name: "commit",
    route: "POST /api/git/commit",
    params: { message: "two\n\nlines" },
    sends: () => [["commit", "-m", "two\n\nlines"]],
  },
  {
    name: "commit --amend",
    route: "POST /api/git/commit",
    params: { message: "again", amend: true },
    sends: () => [["commit", "--amend", "-m", "again"]],
  },
  {
    name: "a new branch",
    route: "POST /api/git/branch",
    params: { action: "create", name: "feature/x" },
    sends: () => [["branch", "feature/x"]],
  },
  {
    name: "deleting a branch",
    route: "POST /api/git/branch",
    params: { action: "delete", name: "feature/x" },
    sends: () => [["branch", "-d", "feature/x"]],
  },
  {
    name: "a new branch that is checked out",
    route: "POST /api/git/branch",
    params: { action: "create", name: "feature/y", checkout: true },
    sends: () => [["checkout", "-b", "feature/y"]],
  },
  {
    name: "checkout",
    route: "POST /api/git/checkout",
    params: { branch: "main" },
    sends: () => [["checkout", "main", "--"]],
  },
  {
    name: "deleting a branch by force",
    route: "POST /api/git/branch",
    params: { action: "delete", name: "feature/y", force: true },
    sends: () => [["branch", "-D", "feature/y"]],
  },
  {
    name: "a stash with a message",
    route: "POST /api/git/stash",
    params: { action: "push", message: "for later" },
    before: () => put(repo.top, "a.txt", "stashed\n"),
    sends: () => [["stash", "push", "--include-untracked", "-m", "for later"]],
  },
  {
    name: "the stashes",
    route: "GET /api/git/stash",
    sends: () => [["stash", "list", "--format=%gd%x09%s"]],
  },
  {
    name: "stash pop",
    route: "POST /api/git/stash",
    params: { action: "pop" },
    sends: () => [["stash", "pop"]],
  },
  {
    name: "a stash without a message",
    route: "POST /api/git/stash",
    params: { action: "push" },
    sends: () => [["stash", "push", "--include-untracked"]],
  },
  {
    name: "stash apply",
    route: "POST /api/git/stash",
    params: { action: "apply", index: 0 },
    sends: () => [["stash", "apply", "stash@{0}"]],
  },
  {
    name: "stash drop",
    route: "POST /api/git/stash",
    params: { action: "drop", index: 0 },
    sends: () => [["stash", "drop", "stash@{0}"]],
  },
  {
    // The route's further status with -uall, for a repository deeper in an
    // untracked folder, is not among them: here the first one lists the files
    // one by one and leaves no folder to look into.
    name: "discard of a changed file, a staged deletion and an untracked folder",
    route: "POST /api/git/discard",
    params: { paths: ["a.txt", "gone.txt", "new"], confirm: true },
    before: () => {
      git(repo.top, "rm", "-q", "gone.txt");
      put(repo.top, "new/x y.txt", "new\n");
    },
    sends: () => [
      ["status", "--porcelain", "-z", "-uall", "--", "a.txt", "gone.txt", "new"],
      ["status", "--porcelain", "-z", "--", "gone.txt"],
      ["clean", "-f", "--", "new/x y.txt"],
      ["restore", "--staged", "--", "gone.txt"],
      ["restore", "--worktree", "--", "a.txt", "gone.txt"],
    ],
  },
  {
    // git names no top folder here, so the one-line question follows, the one
    // that a root helper of any age knows.
    name: "a path call in a folder that is no repository",
    route: "POST /api/git/stage",
    params: { cwd: "plain", paths: ["a.txt"] },
    before: () => mkdirSync(join(home, "plain")),
    sends: () => [["rev-parse", "--show-toplevel"], ["add", "--", "a.txt"]],
    status: 400,
  },
];

// What the helper refuses today, each with what the person gets. When a case
// starts to work it belongs into the list above.
const REFUSED: Array<Case & { error: string }> = [
  {
    // On purpose: such a name could be read as an option. "Git add failed".
    name: "a file whose name starts with a dash",
    route: "POST /api/git/stage",
    params: { paths: ["-x"] },
    sends: () => [["add", "--", "-x"]],
    error: "Git add failed",
  },
  {
    // On purpose: such a name could be read as a pattern. "Git add failed".
    name: "a file whose name starts with a colon",
    route: "POST /api/git/stage",
    params: { paths: [":x"] },
    sends: () => [["add", "--", ":x"]],
    error: "Git add failed",
  },
  {
    // The page names files, never the whole folder. "Git add failed".
    name: "every file, asked for as the folder itself",
    route: "POST /api/git/stage",
    params: { paths: ["."] },
    sends: () => [["add", "--", "."]],
    error: "Git add failed",
  },
];

const isTopQuestion = ({ args }: GitCall) => args.join("\n") === GIT_TOP_FORM.join("\n");

async function askCase({ route, params = {}, before }: Case) {
  before?.();
  const { cwd, commit, ...rest } = params;
  const named = { empty: repo.empty, files: repo.files, merge: repo.merge }[String(commit)];
  const result = await ask(route, {
    cwd: cwd ? join(home, String(cwd)) : repo.top,
    ...(commit ? { commit: named ?? commit } : {}),
    ...rest,
  });
  // The question for the top folder comes with most requests.
  expect(result.calls.filter((call) => call.refused && isTopQuestion(call))).toEqual([]);
  return { ...result, calls: result.calls.filter((call) => !isTopQuestion(call)) };
}

describe("the root helper accepts what the git routes send", () => {
  beforeAll(() => {
    repo = mergedRepo("panel");
  });

  for (const each of ACCEPTED) {
    test(each.name, async () => {
      const { status, answer, calls } = await askCase(each);
      expect(calls).toEqual(each.sends().map((args) => ({ args, refused: false })));
      expect(status).toBe(each.status ?? 200);
      each.says?.(answer);
    });
  }

  test("every git route is in the list, and those that reach the network ask no helper", async () => {
    const routes = (app as unknown as { routes: Array<{ method: string; path: string }> }).routes
      .filter(({ method, path }) => method !== "ALL" && path.startsWith("/api/git/"))
      .map(({ method, path }) => method + " " + path);
    const network = ["push", "pull", "fetch"].map((op) => "POST /api/git/" + op);
    expect([...new Set(routes)].sort()).toEqual(
      [...new Set([...ACCEPTED.map(({ route }) => route), ...network])].sort(),
    );
    for (const route of network) {
      const { status, calls } = await ask(route, { cwd: repo.top });
      expect({ route, status, calls }).toEqual({ route, status: 403, calls: [] });
    }
  });
});

describe("refused by the root helper today", () => {
  for (const each of REFUSED) {
    test(each.name, async () => {
      const { status, answer, calls } = await askCase(each);
      expect(calls).toEqual(each.sends().map((args) => ({ args, refused: true })));
      expect({ status, error: answer.error }).toEqual({ status: 400, error: each.error });
    });
  }
});

// The question about a merge's first parent has no shorter form.
test("a merge named by a branch of 116 characters is listed, one of 117 is not", async () => {
  const { top } = mergedRepo("long-names");
  for (const [length, status] of [[116, 200], [117, 400]] as const) {
    git(top, "branch", "m".repeat(length), "main");
    const res = await ask("GET /api/git/commit-files", { cwd: top, commit: "m".repeat(length) });
    expect({ length, status: res.status }).toEqual({ length, status });
  }
});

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
    // Twice in one revision the id does not fit; the name of the branch does.
    // Where the plain list says nothing (a merge, a commit without a change),
    // the difference to the first parent is asked as well.
    const LIST = ["^{commit}"];
    const LIST_AND_PARENT = ["^{commit}", "^{commit}^-1"];
    const expectShow = async (commit: string, asked: string[], expected: { status: number; error: string }) => {
      const { status, answer, calls } = await ask("GET /api/git/show", { cwd: top, commit, path: "none.txt" });
      expect({ commit, status, error: answer.error }).toEqual({ commit, ...expected });
      expect(calls).toEqual(
        [["show", commit + ":none.txt", "--"], ...asked.map((end) => [...CHANGED_FILES, commit + end])].map(
          (args) => ({ args, refused: false }),
        ),
      );
    };
    const noFile = { status: 404, error: "File not found at commit" };
    const noCommit = { status: 404, error: "Commit not found" };
    await expectShow(files, LIST, noFile);
    await expectShow(merge + "~1", LIST, noFile);
    await expectShow(merge, LIST_AND_PARENT, noFile);
    await expectShow(empty, LIST_AND_PARENT, noFile);
    await expectShow(files + "~9", LIST, noCommit);
    await expectShow("12345678".repeat(8), LIST, noCommit);
    const byName = await ask("GET /api/git/show", { cwd: top, commit: "main", path: "gone" });
    expect(byName).toMatchObject({ status: 404, answer: { error: "File not found at commit" } });
    expect(byName.calls.at(-1)).toEqual({
      args: [...CHANGED_FILES, "main^{commit}..main^{commit}"],
      refused: false,
    });
    // The merge's own list of files is gone: nobody knows what it holds.
    const tree = git(top, "rev-parse", merge + "^{tree}");
    rmSync(join(top, ".git/objects", tree.slice(0, 2), tree.slice(2)));
    await expectShow(merge, LIST_AND_PARENT, { status: 502, error: "Git show failed" });
  },
);

// The root helper takes no question that tells the edge of a shallow copy from
// a first commit, so none is sent that it would refuse.
test("the side before the oldest commit of a shallow copy is still answered as a commit that is not there", async () => {
  const { top } = mergedRepo("shallow-source");
  git(home, "clone", "-q", "--depth", "1", "file://" + top, "shallow-copy");
  const { status, answer, calls } = await ask("GET /api/git/show", {
    cwd: join(home, "shallow-copy"),
    commit: "HEAD~1",
    path: "a.txt",
  });
  expect({ status, answer }).toEqual({ status: 404, answer: { error: "Commit not found" } });
  expect(calls.filter((call) => call.refused)).toEqual([]);
});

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

  // Ignored only after the route's status: git clean leaves the file, exits 0.
  // A name that is not valid UTF-8 cannot be told, so it is in no list.
  test("a file that is still there is named in kept, not among the discarded ones", async () => {
    const top = repoWith("kept", "normal");
    for (const path of ["one.txt", "new/deep.txt", "new/late.tmp"]) put(top, path, "mine\n");
    const odd = Buffer.concat([Buffer.from(join(top, "new/odd-")), Buffer.of(0xe9), Buffer.from(".txt")]);
    writeFileSync(odd, "mine\n");
    beforeGit = (args) => {
      if (args[0] === "clean") put(top, ".git/info/exclude", "*.tmp\n");
    };
    try {
      expect(await discard(top, ["one.txt", "new"])).toEqual({
        status: 200,
        answer: {
          ok: true,
          discarded: { tracked: [], untracked: ["new/deep.txt", "one.txt"] },
          kept: ["new/late.tmp"],
        },
      });
    } finally {
      beforeGit = undefined;
    }
    expect(existsSync(join(top, "new/deep.txt"))).toBe(false);
    expect(read(top, "new/late.tmp")).toBe("mine\n");
    expect(existsSync(odd)).toBe(true);
  });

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
