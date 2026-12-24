// The checks behind the health answer (/api/health) and the Setup doctor's
// "server-health" line (audit of 11 December, item R2; plan note
// docs/plans/2026-12-12-operator-visibility.md).
//
// Each check is cheap and bounded in time, so a check can never hang the
// route: the database write probe waits at most HEALTH_DB_BUSY_TIMEOUT_MS for
// another writer, every other check gives up after HEALTH_CHECK_TIMEOUT_MS,
// and the monitor keeps one result for a few seconds and shares one run among
// callers that ask at the same time.
//
// What a check finds has one of four states:
//   ok        the check passed;
//   degraded  DeckTerm still works, but an operator should look (for example
//             free space in the state folder is below the floor, or the tmux
//             server does not answer: the tmux server outlives every release,
//             so rolling one back cannot fix it, and a frozen tmux server
//             must not keep the service from starting, see
//             backend/attach-exit-liveness.test.ts);
//   failing   DeckTerm cannot do its job and a release change is the right
//             answer to wait for (the database cannot be written, the state
//             folder cannot be written, the root helper is missing or speaks
//             another protocol);
//   skipped   the check does not apply (tmux off, isolation off, the state not
//             opened yet in this process).
// The worst state is the summary. Only "failing" changes what /api/health
// answers (HTTP 503 and status "failing"); "degraded" keeps status "ok" so a
// deploy or an upgrade does not roll back because of a warning. Details (the
// `detail` texts) go only to the Setup doctor, which administrators read, and
// to the service journal; they never name a person, a token or file contents.

import type { Database } from "bun:sqlite";
import { statfs, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { countHostRead } from "./host-read-counter";

export type HealthCheckId =
  | "database"
  | "state-folder"
  | "disk-space"
  | "tmux"
  | "helper";
export type HealthCheckState = "ok" | "degraded" | "failing" | "skipped";
export type HealthCheck = {
  id: HealthCheckId;
  state: HealthCheckState;
  /** One plain sentence; for the Setup doctor and the journal only. */
  detail: string;
};
export type HealthStatus = "ok" | "degraded" | "failing";
export type HealthReport = {
  status: HealthStatus;
  checks: HealthCheck[];
  /** Epoch milliseconds of the run that produced this report. */
  checkedAt: number;
};

/** Longest wait of any one check that does not touch the database. */
export const HEALTH_CHECK_TIMEOUT_MS = 2_000;
/** Longest wait of the database write probe for another writer. */
export const HEALTH_DB_BUSY_TIMEOUT_MS = 250;
/** How often the health checks run for the journal (audit item R2). */
export const HEALTH_JOURNAL_INTERVAL_MS = 60_000;
/** How long one result is reused. */
export const HEALTH_CACHE_MS = 5_000;

const STATE_RANK: Record<HealthCheckState, number> = {
  skipped: 0,
  ok: 0,
  degraded: 1,
  failing: 2,
};

/** The worst state among the checks; skipped counts as ok. */
export function summarizeHealth(checks: HealthCheck[]): HealthStatus {
  let worst = 0;
  for (const check of checks) worst = Math.max(worst, STATE_RANK[check.state]);
  return worst === 2 ? "failing" : worst === 1 ? "degraded" : "ok";
}

/**
 * Runs `work`; when it has not settled after `ms`, resolves with
 * `onTimeout()` instead (the work is left to finish on its own). A throw
 * from `work` is turned into a result by `onError`.
 */
export async function withTimeLimit<T>(
  work: () => Promise<T>,
  ms: number,
  onTimeout: () => T,
  onError: (err: unknown) => T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
  });
  try {
    return await Promise.race([
      (async () => {
        try {
          return await work();
        } catch (err) {
          return onError(err);
        }
      })(),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The first line of an error's message, at most 160 characters. */
export function shortError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  const line = text.split(/\r?\n/, 1)[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

/**
 * The database answers a read and accepts a write. The write is a row in a
 * savepoint that is rolled back at once, so nothing is kept. bun:sqlite is
 * synchronous, so the probe cannot be cut off by a timer: instead the
 * connection's busy wait is lowered to HEALTH_DB_BUSY_TIMEOUT_MS for the
 * probe and put back afterwards. Another writer holding the database for
 * longer is "degraded" (it is busy, not broken); any other error is
 * "failing".
 */
export function checkDatabase(
  db: Database | null,
  busyTimeoutMs: number = HEALTH_DB_BUSY_TIMEOUT_MS,
): HealthCheck {
  if (!db) {
    return {
      id: "database",
      state: "skipped",
      detail: "the database is not open in this process yet",
    };
  }
  let previousBusy: number | null = null;
  try {
    const row = db.query("PRAGMA busy_timeout").get() as Record<string, unknown> | null;
    const value = row ? Number(Object.values(row)[0]) : NaN;
    previousBusy = Number.isFinite(value) ? value : null;
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`);
    db.query("SELECT 1").get();
    db.exec("SAVEPOINT deckterm_health_probe");
    try {
      db.query(
        "INSERT OR REPLACE INTO user_settings (user_id, key, value_json, updated_at) VALUES ('', 'deckterm.health-probe', 'null', '')",
      ).run();
    } finally {
      db.exec("ROLLBACK TO deckterm_health_probe");
      db.exec("RELEASE deckterm_health_probe");
    }
    return {
      id: "database",
      state: "ok",
      detail: "the database answers and accepts a write",
    };
  } catch (err) {
    const message = shortError(err);
    if (/\b(busy|locked)\b/i.test(message)) {
      return {
        id: "database",
        state: "degraded",
        detail: `the database was busy for ${busyTimeoutMs} ms (another writer holds it): ${message}`,
      };
    }
    return {
      id: "database",
      state: "failing",
      detail: `the database cannot be written: ${message}`,
    };
  } finally {
    if (previousBusy !== null) {
      try {
        db.exec(`PRAGMA busy_timeout = ${previousBusy}`);
      } catch {
        // The connection is gone; the failure above already says so.
      }
    }
  }
}

/** The state folder accepts a new file (written, then removed). */
export async function checkStateFolder(
  stateDir: string | null,
  timeoutMs: number = HEALTH_CHECK_TIMEOUT_MS,
): Promise<HealthCheck> {
  if (!stateDir) {
    return {
      id: "state-folder",
      state: "skipped",
      detail: "the state folder is not open in this process yet",
    };
  }
  const probe = join(stateDir, `.health-probe-${process.pid}`);
  return withTimeLimit<HealthCheck>(
    async () => {
      await writeFile(probe, "ok\n", { mode: 0o600 });
      await unlink(probe);
      return {
        id: "state-folder",
        state: "ok",
        detail: "the state folder accepts a new file",
      };
    },
    timeoutMs,
    () => ({
      id: "state-folder",
      state: "failing",
      detail: `writing a file in the state folder took longer than ${timeoutMs} ms`,
    }),
    (err) => ({
      id: "state-folder",
      state: "failing",
      detail: `the state folder cannot be written: ${shortError(err)}`,
    }),
  );
}

export type StatfsReader = (
  path: string,
) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;

const MIB = 1024 * 1024;

/**
 * Free space for DeckTerm in the state folder's file system is at least
 * `minFreeMb` MiB. Below the floor is "degraded": DeckTerm still works, and
 * a full disk shows up as a failing database or state folder. 0 turns the
 * floor off.
 */
export async function checkFreeSpace(
  stateDir: string | null,
  minFreeMb: number,
  {
    timeoutMs = HEALTH_CHECK_TIMEOUT_MS,
    read = statfs as unknown as StatfsReader,
  }: { timeoutMs?: number; read?: StatfsReader } = {},
): Promise<HealthCheck> {
  if (!stateDir) {
    return {
      id: "disk-space",
      state: "skipped",
      detail: "the state folder is not open in this process yet",
    };
  }
  if (minFreeMb <= 0) {
    return {
      id: "disk-space",
      state: "skipped",
      detail: "the free-space floor is off (DECKTERM_HEALTH_MIN_FREE_MB=0)",
    };
  }
  return withTimeLimit<HealthCheck>(
    async () => {
      const stats = await read(stateDir);
      const freeMb = Math.floor(
        (Number(stats.bavail) * Number(stats.bsize)) / MIB,
      );
      if (freeMb < minFreeMb) {
        return {
          id: "disk-space",
          state: "degraded",
          detail: `${freeMb} MiB free for the state folder, below the floor of ${minFreeMb} MiB (DECKTERM_HEALTH_MIN_FREE_MB)`,
        };
      }
      return {
        id: "disk-space",
        state: "ok",
        detail: `${freeMb} MiB free for the state folder (floor ${minFreeMb} MiB)`,
      };
    },
    timeoutMs,
    () => ({
      id: "disk-space",
      state: "degraded",
      detail: `reading the free space took longer than ${timeoutMs} ms`,
    }),
    (err) => ({
      id: "disk-space",
      state: "degraded",
      detail: `the free space could not be read: ${shortError(err)}`,
    }),
  );
}

/** What asking the tmux server found (backend/tmux-version.ts
 *  askTmuxServerVersion, which never starts a server). */
export type TmuxServerAnswer =
  | { status: "answered"; version: string }
  | { status: "none" }
  | { status: "no_answer" }
  | { status: "unreachable" }
  | { status: "missing_client" };

/**
 * DeckTerm's own tmux server answers within the time limit. No server yet
 * (no terminal was opened since the machine started) is fine. Only asked when
 * the tmux backend is on. A server that does not answer is "degraded", never
 * "failing": the tmux server runs outside the service and outlives every
 * release (KillMode=process), so a deploy or a rollback cannot fix it, and
 * the service stays reachable so an operator sees the problem (a frozen tmux
 * server must not keep the service from starting).
 */
export async function checkTmuxServer(
  enabled: boolean,
  ask: (timeoutMs: number) => Promise<TmuxServerAnswer>,
  timeoutMs: number = HEALTH_CHECK_TIMEOUT_MS,
): Promise<HealthCheck> {
  if (!enabled) {
    return {
      id: "tmux",
      state: "skipped",
      detail: "the tmux backend is off (TMUX_BACKEND)",
    };
  }
  return withTimeLimit<HealthCheck>(
    async () => {
      const answer = await ask(timeoutMs);
      switch (answer.status) {
        case "answered":
          return {
            id: "tmux",
            state: "ok",
            detail: `the tmux server answers (tmux ${answer.version.slice(0, 40)})`,
          };
        case "none":
          return {
            id: "tmux",
            state: "ok",
            detail: "no tmux server is running yet; the first terminal starts it",
          };
        case "no_answer":
          return {
            id: "tmux",
            state: "degraded",
            detail: `the tmux server did not answer within ${timeoutMs} ms`,
          };
        case "missing_client":
          return {
            id: "tmux",
            state: "degraded",
            detail: "tmux is not on the service's PATH",
          };
        default:
          return {
            id: "tmux",
            state: "degraded",
            detail: "the tmux server's socket exists but the server cannot be reached",
          };
      }
    },
    // The ask has its own limit; this one is the backstop.
    timeoutMs + 500,
    () => ({
      id: "tmux",
      state: "degraded",
      detail: `the tmux server did not answer within ${timeoutMs} ms`,
    }),
    (err) => ({
      id: "tmux",
      state: "degraded",
      detail: `asking the tmux server failed: ${shortError(err)}`,
    }),
  );
}

/** What reading the root helper found, in the start-up check's terms
 *  (backend/services/broker-client.ts decideBrokerCompatibility). */
export type HelperReading =
  | { kind: "fits"; protocol: number; required: number }
  | { kind: "files_differ"; protocol: number; required: number; differing: string[] }
  | { kind: "wrong_protocol"; protocol: number; required: number; reason: string }
  | { kind: "missing" }
  | { kind: "not_checked"; why: string };

/**
 * Under per-user isolation, the root helper (the launch broker) is present
 * and speaks the protocol this release needs: the start-up check's reading,
 * asked again. Isolation off: skipped.
 */
export async function checkHelper(
  enabled: boolean,
  read: () => Promise<HelperReading>,
  timeoutMs: number = HEALTH_CHECK_TIMEOUT_MS,
): Promise<HealthCheck> {
  if (!enabled) {
    return {
      id: "helper",
      state: "skipped",
      detail: "per-user isolation is off (DECKTERM_OS_ISOLATION)",
    };
  }
  return withTimeLimit<HealthCheck>(
    async () => {
      const reading = await read();
      switch (reading.kind) {
        case "fits":
          return {
            id: "helper",
            state: "ok",
            detail: `the root helper speaks protocol ${reading.protocol} (this release needs ${reading.required})`,
          };
        case "files_differ":
          return {
            id: "helper",
            state: "degraded",
            detail: `the root helper speaks protocol ${reading.protocol}, which fits, but its installed files differ from this release's copy (${reading.differing.join(", ")})`,
          };
        case "wrong_protocol":
          return {
            id: "helper",
            state: "failing",
            detail: `the root helper speaks protocol ${reading.protocol}; this release needs ${reading.required} (${reading.reason})`,
          };
        case "missing":
          return {
            id: "helper",
            state: "failing",
            detail: "the root helper's self-check failed: it is missing or cannot be run through sudo",
          };
        default:
          return { id: "helper", state: "skipped", detail: reading.why };
      }
    },
    timeoutMs,
    () => ({
      id: "helper",
      state: "failing",
      detail: `the root helper did not answer within ${timeoutMs} ms`,
    }),
    (err) => ({
      id: "helper",
      state: "failing",
      detail: `asking the root helper failed: ${shortError(err)}`,
    }),
  );
}

export type HealthMonitor = {
  /** The cached report, or a new run when it is older than the cache time. */
  get(): Promise<HealthReport>;
};

/**
 * One cached health result shared by every caller. `run` gathers the
 * checks (each bounded on its own); callers that ask while a run is in
 * progress wait for that run instead of starting another. Every change of a
 * check's state is logged once: failing as an error, degraded as a warning,
 * back to ok as a plain line.
 */
export function createHealthMonitor({
  run,
  cacheMs = HEALTH_CACHE_MS,
  now = () => Date.now(),
  log = {
    error: (line: string) => console.error(line),
    warn: (line: string) => console.warn(line),
    info: (line: string) => console.log(line),
  },
}: {
  run: () => Promise<HealthCheck[]>;
  cacheMs?: number;
  now?: () => number;
  log?: {
    error(line: string): void;
    warn(line: string): void;
    info(line: string): void;
  };
}): HealthMonitor {
  let cached: HealthReport | null = null;
  let inFlight: Promise<HealthReport> | null = null;
  const lastState = new Map<HealthCheckId, HealthCheckState>();

  const record = (checks: HealthCheck[]) => {
    for (const check of checks) {
      const before = lastState.get(check.id);
      lastState.set(check.id, check.state);
      if (before === check.state) continue;
      if (check.state === "failing") {
        log.error(`[health] ${check.id} failing: ${check.detail}`);
      } else if (check.state === "degraded") {
        log.warn(`[health] ${check.id} degraded: ${check.detail}`);
      } else if (before === "failing" || before === "degraded") {
        log.info(`[health] ${check.id} ok again: ${check.detail}`);
      }
    }
  };

  /** One run is one read; a check that finds a fault has read all the same. */
  const counted = async (): Promise<HealthCheck[]> => {
    const read = countHostRead("self-check");
    let outcome: "whole" | "failed" = "failed";
    try {
      const checks = await run();
      outcome = "whole";
      return checks;
    } finally {
      read?.end(outcome);
    }
  };

  return {
    get() {
      const at = now();
      if (cached && at - cached.checkedAt < cacheMs) return Promise.resolve(cached);
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try {
          const checks = await counted();
          record(checks);
          cached = { status: summarizeHealth(checks), checks, checkedAt: now() };
          return cached;
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
  };
}

/** The Setup doctor's line for a health report (administrators only). */
export function healthDoctorCheck(report: HealthReport): {
  id: string;
  status: "ok" | "warning" | "failed";
  message: string;
  raw: string;
  source: "config";
} {
  const status =
    report.status === "failing"
      ? "failed"
      : report.status === "degraded"
        ? "warning"
        : "ok";
  const problems = report.checks.filter(
    (check) => check.state === "failing" || check.state === "degraded",
  );
  const message =
    problems.length === 0
      ? `server checks pass: ${report.checks
          .filter((check) => check.state === "ok")
          .map((check) => check.id)
          .join(", ")}`
      : problems.map((check) => `${check.id} ${check.state}: ${check.detail}`).join("; ");
  return {
    id: "server-health",
    status,
    message,
    raw: `${status.toUpperCase()}: ${message}`,
    source: "config",
  };
}
