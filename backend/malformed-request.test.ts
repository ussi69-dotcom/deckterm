import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The real server, started the way a release starts it: no NODE_ENV. Without
// its own answers Bun.serve sends its development page for an error nobody
// caught: the error text, lines of source, the file's path, the working
// folder. A request without a host was one way to get it (the first line of
// the server's fetch parsed a bare path as a URL).

/** One raw request on its own connection; the whole answer as text. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let answer = "";
    socket.setTimeout(5_000, () => socket.destroy(new Error("no answer within 5 s")));
    socket.on("connect", () => socket.write(text));
    socket.on("data", (chunk) => {
      answer += chunk.toString("latin1");
    });
    socket.on("close", () => resolve(answer));
    socket.on("error", reject);
  });
}

function parts(answer: string) {
  const [head = "", ...rest] = answer.split("\r\n\r\n");
  return { status: head.split("\r\n")[0] ?? "", head: head.toLowerCase(), body: rest.join("\r\n\r\n") };
}

test("a request without a host gets a plain 400 and an error nobody caught a plain 500: never Bun's page with source and paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deckterm-malformed-"));
  // The second half needs an error inside the server's own fetch, before the
  // routes: reading the path of one marked URL throws. The text of that error
  // must not reach the client.
  const script = `const get = Object.getOwnPropertyDescriptor(URL.prototype, "pathname").get; Object.defineProperty(URL.prototype, "pathname", { configurable: true, get() { const path = get.call(this); if (path === "/__thrown-in-fetch") throw new Error("detail-that-must-stay-inside"); return path; } }); const {startWebServer} = await import(${JSON.stringify(new URL("./server.ts", import.meta.url).pathname)}); try {const server=await startWebServer('127.0.0.1',0); console.log('READY:'+server.port); setInterval(()=>{},1000);} catch(e) {console.error(e);process.exit(1)}`;
  const env: Record<string, string | undefined> = {
    ...process.env,
    DECKTERM_STATE_DIR: join(dir, "state"),
    ALLOWED_FILE_ROOTS: dir,
    HOST: "127.0.0.1",
    PORT: "0",
    DECKTERM_RUNTIME_ENV: "development",
    DECKTERM_PUBLISH_MODE: "local",
    DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
    DECKTERM_OS_ISOLATION: "0",
    CF_ACCESS_REQUIRED: "0",
    TMUX_BACKEND: "0",
    DECKTERM_PREFLIGHT: "0",
  };
  // bun test sets NODE_ENV=test; a release's unit sets none.
  delete env.NODE_ENV;
  const child = Bun.spawn([process.execPath, "-e", script], { env, stdout: "pipe", stderr: "pipe" });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 20_000);
  try {
    const reader = child.stdout.getReader();
    let text = "";
    let port = 0;
    while (!port) {
      const result = await reader.read();
      if (result.done) throw new Error("Fixture server failed to start");
      text += new TextDecoder().decode(result.value);
      port = Number(/READY:(\d+)/.exec(text)?.[1] || 0);
    }
    reader.releaseLock();

    for (const request of [
      "GET /zzz/api/health HTTP/1.0\r\n\r\n",
      "GET /zzz/api/health HTTP/1.1\r\nHost:\r\nConnection: close\r\n\r\n",
      "POST /api/terminals HTTP/1.0\r\nContent-Length: 0\r\n\r\n",
      "GET /ws/terminals/abc HTTP/1.0\r\n\r\n",
    ]) {
      const answer = parts(await raw(port, request));
      expect(answer.status, request).toBe("HTTP/1.1 400 Bad Request");
      expect(answer.head, request).toContain("content-type: text/plain");
      expect(answer.body, request).toBe("Bad Request");
    }

    // The same server still answers a request that names its host.
    const health = await fetch("http://127.0.0.1:" + port + "/api/health");
    expect(health.status).toBe(200);

    const thrown = parts(await raw(port, "GET /__thrown-in-fetch HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"));
    expect(thrown.status).toBe("HTTP/1.1 500 Internal Server Error");
    expect(thrown.head).toContain("content-type: text/plain");
    expect(thrown.body).toBe("Internal Server Error");

    // And after it.
    expect((await fetch("http://127.0.0.1:" + port + "/api/health")).status).toBe(200);
  } finally {
    clearTimeout(deadline);
    child.kill();
    await child.exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

// hono 5 hands a thrown value that is not an Error (a string, a plain object)
// to the app's onError, wrapped in an Error whose message is the string; hono 4
// let it out of app.fetch to Bun's own error answer. Either way the client must
// get DeckTerm's 500 without the thrown text (the debug switch off), and the
// next request must be answered as usual.
test("a value thrown that is not an Error answers DeckTerm's own 500 without its text", async () => {
  const keys = [
    "DECKTERM_STATE_DIR",
    "ALLOWED_FILE_ROOTS",
    "TMUX_BACKEND",
    "CF_ACCESS_REQUIRED",
    "DECKTERM_RUNTIME_ENV",
    "DECKTERM_PUBLISH_MODE",
    "DECKTERM_LEGACY_NO_BOOTSTRAP",
    "DECKTERM_OS_ISOLATION",
    "OPENCODE_WEB_DEBUG",
  ] as const;
  const previous: Record<string, string | undefined> = {};
  for (const key of keys) previous[key] = process.env[key];
  const dir = await mkdtemp(join(tmpdir(), "deckterm-thrown-"));
  try {
    // A state folder that does not exist yet (the server creates it).
    process.env.DECKTERM_STATE_DIR = join(dir, "state");
    process.env.ALLOWED_FILE_ROOTS = dir;
    process.env.TMUX_BACKEND = "0";
    process.env.CF_ACCESS_REQUIRED = "0";
    process.env.DECKTERM_RUNTIME_ENV = "development";
    delete process.env.DECKTERM_PUBLISH_MODE;
    process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
    process.env.DECKTERM_OS_ISOLATION = "0";
    delete process.env.OPENCODE_WEB_DEBUG;
    const { createWebApp } = await import("./server");
    const app = createWebApp();
    app.get("/api/__thrown-string", () => {
      throw "string-that-must-stay-inside";
    });
    app.get("/api/__thrown-object", () => {
      throw { detail: "object-that-must-stay-inside" };
    });
    for (const path of ["/api/__thrown-string", "/api/__thrown-object"]) {
      const res = await app.fetch(new Request("http://deckterm.test" + path));
      const body = await res.text();
      expect(res.status, path).toBe(500);
      expect(res.headers.get("content-type"), path).toContain("application/json");
      expect(JSON.parse(body), path).toEqual({ error: "Internal server error" });
      expect(body, path).not.toContain("must-stay-inside");
    }
    const health = await app.fetch(new Request("http://deckterm.test/api/health"));
    expect(health.status).toBe(200);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
