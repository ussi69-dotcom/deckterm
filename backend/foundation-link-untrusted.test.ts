import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  createOsMapping,
  grantScopedCapability,
  initializeFoundationState,
} from "./services/foundation-state";

/**
 * Isolation plan slice I14, fix round 1: the root helper (broker) refuses a
 * granted folder whose path goes through a link that another account could
 * change, before anything starts, with "deckterm-broker: cwd_link_untrusted:
 * …" on its error output. File, git and search routes answer that refusal
 * with 403, reason cwd_link_untrusted and one plain sentence, instead of a
 * generic broker failure, "cannot tell" or "No results".
 *
 * Foundation-bearing and loads the server: its own chained bun test call in
 * test:unit. The broker client is mocked for the whole file: every git and
 * fs exec answers with the broker's refusal (or, for one control case,
 * another refusal); the brokered search runs a stand-in command that prints
 * the refusal and exits 71, as the broker does.
 */

const REFUSAL =
  "deckterm-broker: cwd_link_untrusted: the folder's path goes through a link that another account could change\n";
const SENTENCE =
  "This folder is reached through a link that another account could change. Ask an administrator to grant the folder by its real path.";
let brokerStderr = REFUSAL;
const profiles: string[] = [];

const realBrokerClient = await import("./services/broker-client");
mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  brokerExec: async (opts: { profile: string }) => {
    profiles.push(opts.profile);
    return { code: 71, stdout: "", stderr: brokerStderr };
  },
  buildBrokerArgv: () => [
    "sh",
    "-c",
    'printf "%s" "$0" >&2; exit 71',
    brokerStderr,
  ],
  brokerSpawn: () => {
    throw new Error("brokerSpawn must not run in this test");
  },
  brokerKill: async () => {
    throw new Error("brokerKill must not run in this test");
  },
  brokerCheck: () => {
    throw new Error("brokerCheck must not run in this test");
  },
  brokerCheckDetailed: () => {
    throw new Error("brokerCheckDetailed must not run in this test");
  },
  brokerVerifyServer: () => {
    throw new Error("brokerVerifyServer must not run in this test");
  },
}));

const realEligibility = await import("./services/os-mapping-eligibility");
const realGatherFacts = realEligibility.gatherOsAccountFacts;
const realResolvePolicy = realEligibility.resolveEligibilityPolicy;
const standIn = new Map<string, { uid: number; home: string }>();
mock.module("./services/os-mapping-eligibility", () => ({
  ...realEligibility,
  gatherOsAccountFacts: (username: string, protectedPaths: string[]) => {
    const account = standIn.get(username);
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
let parent = "";
let folder = "";
let app: { fetch: (req: Request) => Response | Promise<Response> };
let signJwt: (sub: string) => Promise<string>;
const ownerSub = "owner-sub";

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

  parent = mkdtempSync(join(tmpdir(), "dk-link-"));
  const stateDir = join(parent, "s");
  folder = join(parent, "shared-work");
  mkdirSync(folder, { mode: 0o700 });
  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = folder;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.CF_ACCESS_REQUIRED = "1";
  process.env.CF_ACCESS_TEAM_NAME = TEAM;
  process.env.CF_ACCESS_AUD = AUD;
  delete process.env.TMUX_BACKEND;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  process.env.DECKTERM_OS_ISOLATION = "1";

  const seed = await initializeFoundationState({ stateDir, allowedFileRoots: [folder], env: {} });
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
  const state = await initializeFoundationState({ stateDir, allowedFileRoots: [folder], env: {} });
  const db = state.db;
  const userId = createInvitedUser(db, {
    provider: "cloudflare_access",
    issuer: TEAM,
    subject: "ada-sub",
    role: "member",
  }).user.id;
  standIn.set("dk-link-ada", { uid: 64210, home: folder });
  createOsMapping(db, { userId, osUsername: "dk-link-ada", osUid: 64210, osGid: 64210, createdBy: "test" });
  const root = db.query("SELECT id FROM project_roots WHERE path = ?").get(folder) as { id: string };
  grantScopedCapability(db, { userId, capability: "root.use", resourceType: "root", resourceId: root.id });
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  rmSync(parent, { recursive: true, force: true });
});

async function call(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers = new Headers({ "cf-access-jwt-assertion": await signJwt("ada-sub") });
  if (init.body !== undefined) headers.set("content-type", "application/json");
  return app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
  );
}

async function expectRefusal(res: Response) {
  const body = (await res.json()) as Record<string, unknown>;
  expect({ status: res.status, reason: body.reason, message: body.message }).toEqual({
    status: 403,
    reason: "cwd_link_untrusted",
    message: SENTENCE,
  });
}

describe("a broker refusal of a folder reached through an untrusted link", () => {
  test("file routes answer 403 cwd_link_untrusted with the sentence", async () => {
    brokerStderr = REFUSAL;
    await expectRefusal(
      await call("/api/files/content", { method: "PUT", body: { path: `${folder}/a.txt`, content: "x" } }),
    );
    await expectRefusal(await call(`/api/files/content?path=${encodeURIComponent(`${folder}/a.txt`)}`));
    await expectRefusal(await call(`/api/browse?path=${encodeURIComponent(folder)}`));
  });

  test("git status, branches and a path call answer the same", async () => {
    brokerStderr = REFUSAL;
    await expectRefusal(await call(`/api/git/status?cwd=${encodeURIComponent(folder)}`));
    await expectRefusal(await call(`/api/git/branches?cwd=${encodeURIComponent(folder)}`));
    await expectRefusal(
      await call("/api/git/stage", { method: "POST", body: { cwd: folder, paths: ["a.txt"] } }),
    );
  });

  test("search answers the same instead of 'No results'", async () => {
    brokerStderr = REFUSAL;
    await expectRefusal(
      await call("/api/files/search", { method: "POST", body: { cwd: folder, query: "x" } }),
    );
  });

  test("another broker refusal keeps its old answer (files: broker_unavailable)", async () => {
    brokerStderr = "deckterm-broker: cwd_unsafe: cwd_link_untrusted (No such file or directory)\n";
    const res = await call(`/api/files/content?path=${encodeURIComponent(`${folder}/a.txt`)}`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as Record<string, unknown>).reason).toBe("broker_unavailable");
  });
});
