/**
 * Isolation e2e harness (plan 2026-07-03-alice-bob-isolation-e2e.md §1). Boots
 * a dedicated DeckTerm instance under DECKTERM_OS_ISOLATION=1 with a mock CF
 * Access edge, seeds an owner offline (the isolation startup gate requires an
 * owner at boot), and exposes persona-authenticated HTTP/WS helpers to the
 * spec. Never touches the running dev/prod services — its own temp state dir
 * and a probed free loopback port.
 *
 * The product is booted as a CHILD PROCESS with an explicit allowlisted env
 * (`env -i` semantics — we build the env map from scratch) so Bun's .env
 * auto-load / the dev service env cannot leak in (Codex #1/#5).
 */

import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initializeFoundationState,
  bootstrapFirstAdmin,
} from "../../backend/services/foundation-state.ts";
import { MockEdge, type Persona } from "./mock-edge.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
// Test-only: sends the product's Cloudflare certs fetch to the mock edge.
const JWKS_REDIRECT_PRELOAD = join(REPO_ROOT, "scripts", "isolation-e2e", "jwks-redirect-preload.ts");
const AUD = "e2e-fixed-aud";

export const PERSONAS = {
  owner: { sub: "e2e-owner-sub", email: "owner@e2e.local" },
  alice: { sub: "e2e-alice-sub", email: "alice@e2e.local" },
  bob: { sub: "e2e-bob-sub", email: "bob@e2e.local" },
  charlie: { sub: "e2e-charlie-sub", email: "charlie@e2e.local" },
  mallory: { sub: "e2e-mallory-sub", email: "mallory@e2e.local" },
} satisfies Record<string, Persona>;

export type BootMode = "cf" | "tunnel";

/**
 * A granted folder whose own path goes through a link (isolation plan slice
 * I14): setup-accounts.sh makes linked-link in dtalice's home, a link of hers
 * to her folder linked-work. The service account cannot enter her home
 * (0700), so the server keeps this spelling, link included, and the broker
 * follows the link (every folder on the way and the link belong to root or
 * dtalice; fix rounds 1 and 2).
 */
export const LINKED_GRANTED_ROOT = join(homeOfAccount("dtalice"), "linked-link");

/** An account's home as the account database gives it (setup-accounts.sh
 *  reads it the same way), so no home path is written into this file. A
 *  machine without the account (one that only type-checks the suite) gets a
 *  folder that does not exist. */
function homeOfAccount(name: string): string {
  try {
    const entry = execFileSync("getent", ["passwd", name], { encoding: "utf8" });
    return entry.trim().split(":")[5] || "/nonexistent-" + name;
  } catch {
    return "/nonexistent-" + name;
  }
}

/**
 * A granted folder of dtbob's inside a folder every account may write
 * (setup-accounts.sh, slice I14 fix round 1). The suite lets dtalice replace
 * it with a link; the broker must then refuse dtbob's requests there.
 */
export const SHARED_GRANTED_ROOT = "/srv/deckterm-e2e-shared/bobwork";

export async function findFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {}, open() {}, close() {}, error() {} },
    });
    const port = srv.port;
    srv.stop();
    if (port) resolve(port);
    else reject(new Error("could not probe a free port"));
  });
}

export function genCert(dir: string): { certPath: string; keyPath: string } {
  const certPath = join(dir, "mock-cert.pem");
  const keyPath = join(dir, "mock-key.pem");
  // SAN=IP:127.0.0.1 is mandatory (Codex #3) — Bun's TLS SAN check rejects the
  // cert otherwise even with the CA trusted.
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "2",
    "-subj",
    "/CN=deckterm-e2e",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
  ]);
  return { certPath, keyPath };
}

/** The runner's own home folder; never a guessed account path. */
function requireHome(): string {
  const home = process.env.HOME;
  if (!home || !home.startsWith("/")) throw new Error("HOME must be set to an absolute folder");
  return home;
}

/** Base env every SUT boot gets — nothing inherited from the parent. */
function baseEnv(overrides: Record<string, string>): Record<string, string> {
  return {
    PATH:
      process.env.PATH ??
      "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: requireHome(),
    LANG: "C.UTF-8",
    ...overrides,
  };
}

export type SutHandle = {
  baseUrl: string;
  port: number;
  stop: () => Promise<void>;
  logPath: string;
};

export async function waitForHealth(
  baseUrl: string,
  timeoutMs = 20000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await Bun.sleep(200);
  }
  throw new Error(
    `SUT health check timed out at ${baseUrl}: ${String(lastErr)}`,
  );
}

export class Harness {
  edge!: MockEdge;
  stateDir!: string;
  /** An allowed folder of the harness that lies two levels above the state
   *  folder (wideRoot/holder/state), as an installer's --state-dir below a
   *  granted folder would. Nobody holds root.use on it until the case "a
   *  folder that holds the service's state folder" grants it to alice. */
  wideRoot!: string;
  /** The folder between wideRoot and the state folder: the file routes must
   *  never delete, rename or move it. */
  stateHolder!: string;
  private tmpRoot!: string;
  private certPath!: string;
  private keyPath!: string;
  private sut: SutHandle | null = null;
  private lastMode: BootMode | null = null;
  // Everything the running server printed (stdout and stderr), for a failure
  // message: a 500 answers only "Internal server error".
  private sutOutput: Buffer[] = [];
  readonly aud = AUD;
  /** Extra environment for every boot from now on, applied over the rest.
   *  Isolation plan slice I9: small terminal caps for one case, which sets
   *  it, restarts, and sets it back to {} before restarting again. */
  bootEnv: Record<string, string> = {};

  get baseUrl(): string {
    if (!this.sut) throw new Error("SUT not booted");
    return this.sut.baseUrl;
  }

  get teamName(): string {
    return this.edge.teamName;
  }

  /**
   * ALLOWED_FILE_ROOTS for every boot: one folder of the harness's own and
   * the linked granted folder (LINKED_GRANTED_ROOT, slice I14), comma-
   * separated as the server splits it. The mapped homes are NOT listed, so a
   * home root can only come from the mapping (live) or from the database
   * (after a restart, isolation plan slice I3). Nobody holds root.use on the
   * linked folder until the slice I14 case grants it to alice, nor on the
   * shared folder (SHARED_GRANTED_ROOT) until fix round 1's case grants it to
   * bob. The fourth is wideRoot, the folder that lies above the state folder.
   */
  /** The last `bytes` of what the running server printed. */
  outputTail(bytes = 3000): string {
    return Buffer.concat(this.sutOutput).toString().slice(-bytes);
  }

  private get allowedFileRoots(): string {
    return [
      join(this.tmpRoot, "projects"),
      LINKED_GRANTED_ROOT,
      SHARED_GRANTED_ROOT,
      this.wideRoot,
    ].join(",");
  }

  /** One-time setup: temp dirs, cert, mock edge, offline owner seed. */
  async setup(): Promise<void> {
    this.tmpRoot = mkdtempSync(join(tmpdir(), "deckterm-iso-e2e-"));
    this.wideRoot = join(this.tmpRoot, "wide");
    this.stateHolder = join(this.wideRoot, "holder");
    this.stateDir = join(this.stateHolder, "state");
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    // A folder next to the holder that holds nothing of the service.
    mkdirSync(join(this.wideRoot, "neighbour"), { mode: 0o700 });
    mkdirSync(join(this.tmpRoot, "projects"), { recursive: true, mode: 0o700 });

    const cert = genCert(this.tmpRoot);
    this.certPath = cert.certPath;
    this.keyPath = cert.keyPath;

    const port = await findFreePort();
    this.edge = new MockEdge({
      port,
      aud: AUD,
      certPath: this.certPath,
      keyPath: this.keyPath,
    });
    await this.edge.start();

    await this.seedOwner();
  }

  /**
   * Bootstrap the owner offline so the isolation startup gate finds an owner.
   * Writes directly to the shared sqlite file the SUT will later open.
   */
  private async seedOwner(): Promise<void> {
    const env = {
      DECKTERM_STATE_DIR: this.stateDir,
      DECKTERM_BOOTSTRAP_ADMIN_EMAIL: PERSONAS.owner.email,
      CF_ACCESS_TEAM_NAME: this.edge.teamName,
    };
    const state = await initializeFoundationState({
      stateDir: this.stateDir,
      allowedFileRoots: [this.stateDir],
      env,
    });
    const result = await bootstrapFirstAdmin({
      state,
      stateDir: this.stateDir,
      actorUserId: PERSONAS.owner.sub,
      actorEmail: PERSONAS.owner.email,
      authIdentity: {
        provider: "cloudflare_access",
        providerSubject: PERSONAS.owner.sub,
      },
      env,
    });
    if (!("ok" in result) || !result.ok) {
      throw new Error(`offline owner seed failed: ${JSON.stringify(result)}`);
    }
    state.db.close();
  }

  /** Spawn the SUT in the given mode; resolves once healthy. `port` is
   *  given only by restart(), which keeps the port (and so the tmux session
   *  namespace, which follows the port) the way a service restart does. */
  async boot(mode: BootMode, port?: number): Promise<SutHandle> {
    if (this.sut) await this.stop();
    port ??= await findFreePort();
    const logPath = join(this.tmpRoot, `sut-${mode}-${port}.log`);

    const common: Record<string, string> = {
      PORT: String(port),
      // Bind loopback: a test SUT is never public, and tunnel mode refuses a
      // non-loopback bind (the default HOST is 0.0.0.0 on a clean env).
      HOST: "127.0.0.1",
      // Public and proxy modes refuse to start without explicit origins.
      TRUSTED_ORIGINS: `http://127.0.0.1:${port}`,
      DECKTERM_STATE_DIR: this.stateDir,
      ALLOWED_FILE_ROOTS: this.allowedFileRoots,
      DECKTERM_OS_ISOLATION: "1",
      TMUX_BACKEND: "1",
      NODE_EXTRA_CA_CERTS: this.certPath,
      DECKTERM_E2E_JWKS_FROM: this.edge.certsUrl,
      DECKTERM_E2E_JWKS_TO: this.edge.localCertsUrl,
      DECKTERM_MIN_UID: "1000",
      DECKTERM_OS_USERS_GROUP: "deckterm-users",
    };
    const modeEnv: Record<string, string> =
      mode === "cf"
        ? {
            CF_ACCESS_REQUIRED: "1",
            CF_ACCESS_TEAM_NAME: this.edge.teamName,
            CF_ACCESS_AUD: AUD,
            DECKTERM_BOOTSTRAP_ADMIN_EMAIL: PERSONAS.owner.email,
          }
        : {
            DECKTERM_PUBLISH_MODE: "cloudflare-tunnel",
          };

    const env = baseEnv({ ...common, ...modeEnv, ...this.bootEnv });
    const child = spawn(
      "bun",
      ["run", "--preload", JWKS_REDIRECT_PRELOAD, join(REPO_ROOT, "backend", "index.ts")],
      {
        cwd: REPO_ROOT,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const chunks: Buffer[] = [];
    this.sutOutput = chunks;
    child.stdout.on("data", (d) => chunks.push(Buffer.from(d)));
    child.stderr.on("data", (d) => chunks.push(Buffer.from(d)));
    const writeLog = () => writeFileSync(logPath, Buffer.concat(chunks));

    const baseUrl = `http://127.0.0.1:${port}`;
    const stop = async () => {
      writeLog();
      child.kill("SIGTERM");
      await new Promise<void>((r) => {
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          r();
        }, 4000);
        child.on("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    };

    const exited = new Promise<never>((_, reject) => {
      child.on("exit", (code) => {
        writeLog();
        reject(
          new Error(
            `SUT exited early (code ${code}); log: ${logPath}\n${Buffer.concat(chunks).toString().slice(-2000)}`,
          ),
        );
      });
    });

    try {
      await Promise.race([waitForHealth(baseUrl), exited]);
    } catch (err) {
      await stop().catch(() => {});
      throw err;
    }

    this.sut = { baseUrl, port, stop, logPath };
    this.lastMode = mode;
    return this.sut;
  }

  /**
   * Stop the SUT with SIGTERM and start it again in the same mode on the same
   * state folder and the same port, as a service restart does. The per-user
   * tmux servers live in their own systemd scopes, outside this child process.
   * `whileStopped` runs between the stop and the start (isolation plan slice
   * I7: changes "while DeckTerm was stopped" are written then, with writeDb).
   */
  async restart(
    whileStopped?: () => void | Promise<void>,
  ): Promise<SutHandle> {
    if (!this.lastMode) throw new Error("SUT was never booted");
    const mode = this.lastMode;
    const port = this.sut?.port;
    await this.stop();
    try {
      if (whileStopped) await whileStopped();
    } catch (err) {
      // Boot again before reporting the callback's error, so one failed case
      // does not leave the SUT stopped and fail every later case as a
      // cascade ("SUT not booted").
      await this.boot(mode, port).catch(() => {});
      throw err;
    }
    return this.boot(mode, port);
  }

  /**
   * Attempt a boot that is EXPECTED to fail the startup gate. Returns the
   * captured stderr/stdout so the caller can assert on the refusal reason. Uses
   * a throwaway state dir unless one is supplied.
   */
  async expectBootFailure(
    extraEnv: Record<string, string>,
    stateDir?: string,
  ): Promise<string> {
    const port = await findFreePort();
    const env = baseEnv({
      PORT: String(port),
      // Set so a boot failure comes from the gate under test, not this guard.
      TRUSTED_ORIGINS: `http://127.0.0.1:${port}`,
      DECKTERM_STATE_DIR:
        stateDir ?? mkdtempSync(join(this.tmpRoot, "negstate-")),
      ALLOWED_FILE_ROOTS: this.allowedFileRoots,
      DECKTERM_OS_ISOLATION: "1",
      CF_ACCESS_REQUIRED: "1",
      CF_ACCESS_TEAM_NAME: this.edge.teamName,
      CF_ACCESS_AUD: AUD,
      ...extraEnv,
    });
    const child = spawn(
      "bun",
      ["run", "--preload", JWKS_REDIRECT_PRELOAD, join(REPO_ROOT, "backend", "index.ts")],
      {
        cwd: REPO_ROOT,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const chunks: Buffer[] = [];
    child.stdout.on("data", (d) => chunks.push(Buffer.from(d)));
    child.stderr.on("data", (d) => chunks.push(Buffer.from(d)));
    const baseUrl = `http://127.0.0.1:${port}`;
    const outcome = await Promise.race([
      new Promise<{ exited: true; code: number | null }>((r) =>
        child.on("exit", (code) => r({ exited: true, code })),
      ),
      waitForHealth(baseUrl, 8000)
        .then(() => ({ exited: false as const }))
        .catch(() => ({ exited: false as const })),
    ]);
    if (!("exited" in outcome) || !outcome.exited) {
      child.kill("SIGKILL");
      throw new Error(`expected boot to fail, but it became healthy or hung`);
    }
    return Buffer.concat(chunks).toString();
  }

  // ---- HTTP / WS helpers ----------------------------------------------------

  async mint(
    persona: Persona,
    opts?: Parameters<MockEdge["mint"]>[1],
  ): Promise<string> {
    return this.edge.mint(persona, opts);
  }

  /** Resolve a unix account's numeric uid (uids differ per host — never hardcode). */
  unixUid(username: string): number {
    const out = execFileSync("id", ["-u", username], {
      encoding: "utf8",
    }).trim();
    const uid = Number(out);
    if (!Number.isInteger(uid)) {
      throw new Error(`could not resolve uid for ${username}`);
    }
    return uid;
  }

  /** HTTP request authenticated as a CF-Access persona (mode "cf"). */
  async fetchAs(
    persona: Persona | null,
    path: string,
    init: RequestInit & { rawJwt?: string } = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    // Same marker the real web client sends (web/api-client.js); without it
    // the browser boundary rejects every mutating /api request with 403.
    headers.set("X-DeckTerm-Request", "1");
    if (init.rawJwt) headers.set("cf-access-jwt-assertion", init.rawJwt);
    else if (persona)
      headers.set("cf-access-jwt-assertion", await this.mint(persona));
    return fetch(`${this.baseUrl}${path}`, { ...init, headers });
  }

  /** HTTP request as a cloudflare-tunnel actor (mode "tunnel", phase B). */
  async fetchTunnel(
    email: string | null,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("X-DeckTerm-Request", "1");
    if (email) headers.set("cf-access-authenticated-user-email", email);
    return fetch(`${this.baseUrl}${path}`, { ...init, headers });
  }

  /**
   * Attempt a terminal WS upgrade as a persona. Resolves `{ opened }` — true if
   * the socket opened (attach allowed), false if it closed/errored before
   * opening (attach denied at upgrade). Always closes.
   */
  async attachTerminal(
    persona: Persona | null,
    terminalId: string,
    opts: { rawJwt?: string } = {},
  ): Promise<{ opened: boolean; closeCode?: number }> {
    const jwt = opts.rawJwt ?? (persona ? await this.mint(persona) : "");
    const url = `${this.baseUrl.replace(/^http/, "ws")}/ws/terminals/${terminalId}`;
    // A browser upgrade always carries its page origin; the boundary rejects
    // originless cookie/JWT upgrades before authorization is even checked.
    const headers: Record<string, string> = { origin: this.baseUrl };
    if (jwt) headers["cf-access-jwt-assertion"] = jwt;
    return await new Promise((resolve) => {
      let settled = false;
      const ws = new WebSocket(url, { headers } as never);
      const done = (opened: boolean, closeCode?: number) => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // already closing
        }
        resolve({ opened, closeCode });
      };
      ws.addEventListener("open", () => done(true));
      ws.addEventListener("error", () => done(false));
      ws.addEventListener("close", (e) => done(false, (e as CloseEvent).code));
      setTimeout(() => done(false), 5000);
    });
  }

  /**
   * Open a terminal WS as a persona, send `cmd`, collect raw PTY output for
   * `settleMs`, return the captured text. Throws if the upgrade is denied.
   * (Legacy WS protocol — no `?protocol=v2` — so output frames are raw; JSON
   * control frames like pong/exit are filtered out.)
   */
  async runInTerminal(
    persona: Persona,
    terminalId: string,
    cmd: string,
    opts: { settleMs?: number; primeMs?: number } = {},
  ): Promise<string> {
    const settleMs = opts.settleMs ?? 1200;
    const primeMs = opts.primeMs ?? 700;
    const jwt = await this.mint(persona);
    const url = `${this.baseUrl.replace(/^http/, "ws")}/ws/terminals/${terminalId}`;
    const out: string[] = [];
    const decoder = new TextDecoder();
    const appendFrame = (data: unknown) => {
      let text: string;
      if (typeof data === "string") text = data;
      else if (data instanceof ArrayBuffer) text = decoder.decode(data);
      else if (ArrayBuffer.isView(data))
        text = decoder.decode(data as ArrayBufferView);
      else return;
      // Filter JSON control frames (pong/exit/terminal_state/…).
      const trimmed = text.trimStart();
      if (trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed.type === "string") {
            if (parsed.type === "terminal_event" && parsed.kind === "output") {
              out.push(String(parsed.data ?? ""));
            }
            return;
          }
        } catch {
          // not JSON — fall through and treat as raw output
        }
      }
      out.push(text);
    };

    return await new Promise((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: { origin: this.baseUrl, "cf-access-jwt-assertion": jwt },
      } as never);
      let opened = false;
      ws.addEventListener("open", () => {
        opened = true;
        setTimeout(() => {
          ws.send(JSON.stringify({ type: "input", data: `${cmd}\n` }));
          setTimeout(() => {
            try {
              ws.close();
            } catch {
              // already closing
            }
            resolve(out.join(""));
          }, settleMs);
        }, primeMs);
      });
      ws.addEventListener("message", (e) =>
        appendFrame((e as MessageEvent).data),
      );
      ws.addEventListener("error", () => {
        if (!opened) reject(new Error(`WS attach denied for ${terminalId}`));
      });
      ws.addEventListener("close", () => {
        if (!opened) reject(new Error(`WS attach denied for ${terminalId}`));
      });
      setTimeout(() => {
        if (!opened) reject(new Error(`WS attach timed out for ${terminalId}`));
      }, 8000);
    });
  }

  /** Read audit_events rows from the SUT's sqlite DB (read-only). */
  readAudit(
    where: string,
    ...params: unknown[]
  ): Array<Record<string, unknown>> {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const db = new Database(join(this.stateDir, "deckterm.db"), {
      readonly: true,
    });
    try {
      return db
        .query(
          `SELECT * FROM audit_events WHERE ${where} ORDER BY created_at DESC`,
        )
        .all(...(params as never[])) as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  }

  /** Read rows from the SUT's sqlite DB (read-only). */
  readDb(sql: string, ...params: unknown[]): Array<Record<string, unknown>> {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const db = new Database(join(this.stateDir, "deckterm.db"), {
      readonly: true,
    });
    try {
      return db.query(sql).all(...(params as never[])) as Array<
        Record<string, unknown>
      >;
    } finally {
      db.close();
    }
  }

  /** Write to the SUT's sqlite DB. Only while the SUT is stopped (inside a
   *  restart's whileStopped), as an administrator would edit it offline. */
  writeDb(sql: string, ...params: unknown[]): void {
    if (this.sut) throw new Error("writeDb: stop the SUT first");
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const db = new Database(join(this.stateDir, "deckterm.db"));
    try {
      db.query(sql).run(...(params as never[]));
    } finally {
      db.close();
    }
  }

  async stop(): Promise<void> {
    if (this.sut) {
      await this.sut.stop();
      this.sut = null;
    }
  }

  /** Full teardown: stop SUT, stop edge, GC broker sessions, remove temp dirs. */
  async teardown(): Promise<void> {
    await this.stop().catch(() => {});
    await this.edge?.stop().catch(() => {});
    // Best-effort broker GC for any leftover isolated sessions (collects all).
    try {
      execFileSync(
        "sudo",
        ["-n", "/usr/local/lib/deckterm/deckterm-broker", "gc"],
        { stdio: "ignore" },
      );
    } catch {
      // ignore — GC is best-effort cleanup
    }
    if (this.tmpRoot) rmSync(this.tmpRoot, { recursive: true, force: true });
  }
}
