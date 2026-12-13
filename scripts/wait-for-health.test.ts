import { expect, test } from "bun:test";
import { join } from "node:path";

// scripts/wait_for_health.sh is the one wait that the release driver, the
// rollback, CI and the production deploy use: it asks a health address once a
// second until it answers 200 or the time is up. While a server starts, a
// failed try is the normal answer, so the wait prints none of them; if it
// times out it prints the last one, once.
const waiter = join(import.meta.dir, "wait_for_health.sh");

async function wait(url: string, timeoutSeconds: string) {
  const proc = Bun.spawn([waiter, url, timeoutSeconds, "1"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

test("a server that is not ready for the first tries: exit 0 and nothing printed", async () => {
  const readyAt = Date.now() + 1500;
  let refused = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      if (Date.now() >= readyAt) return new Response("ok");
      refused += 1;
      return new Response("starting", { status: 503 });
    },
  });
  try {
    const result = await wait(`http://127.0.0.1:${server.port}/api/health`, "10");
    expect(result).toEqual({ stdout: "", stderr: "", code: 0 });
    // The quiet tries really happened.
    expect(refused).toBeGreaterThan(0);
  } finally {
    void server.stop(true);
  }
}, 30_000);

test("a server that never gets ready: exit 1, the timeout line, and the last try's error once", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 503 }) });
  const url = `http://127.0.0.1:${server.port}/api/health`;
  try {
    const result = await wait(url, "2");
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    const lines = result.stderr.trim().split("\n");
    expect(lines.length).toBe(2);
    expect(lines[0]).toBe(`Timed out waiting for health check: ${url}`);
    expect(lines[1]).toMatch(/^Last error: curl: \(22\) .*503/);
  } finally {
    void server.stop(true);
  }
}, 30_000);

test("the usage line is unchanged", async () => {
  const proc = Bun.spawn([waiter], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "" } });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  expect(code).toBe(1);
  expect(stderr.trim()).toMatch(/^Usage: .*wait_for_health\.sh <url> \[timeout_seconds\] \[interval_seconds\]$/);
});
