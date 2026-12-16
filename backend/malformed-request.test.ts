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

/** Like raw(), but what arrived within 2 s is the answer: some answers the
 *  server routed by a shifted path leave the connection open. */
function rawAnswer(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let answer = "";
    socket.setTimeout(2_000, () => {
      socket.destroy();
      resolve(answer);
    });
    socket.on("connect", () => socket.write(text));
    socket.on("data", (chunk) => {
      answer += chunk.toString("latin1");
    });
    socket.on("close", () => resolve(answer));
    socket.on("error", reject);
  });
}

// A Host header is part of the URL Bun hands the server: `GET /health` with
// `Host: x/api` arrives as http://x/api/health, so the router sees a path
// the request line never named, and a "?" or "#" in the host turns any path
// into "/". A proxy or a filter in front of DeckTerm that decides by the
// request line would then disagree with DeckTerm about the path. Only a
// client that writes raw HTTP can send such a host (a browser cannot), and
// it gets the same plain 400 as a request without a host.
test("a Host header that is not a host or host:port gets the plain 400 before any routing; a real host still works", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deckterm-badhost-"));
  const script = `const {startWebServer} = await import(${JSON.stringify(new URL("./server.ts", import.meta.url).pathname)}); try {const server=await startWebServer('127.0.0.1',0); console.log('READY:'+server.port); setInterval(()=>{},1000);} catch(e) {console.error(e);process.exit(1)}`;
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
    const get = (path: string, host: string) =>
      rawAnswer(port, `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`).then(parts);

    // None of these is a host. Before the rule each was routed (the comment
    // says how) except the joined pair, which the URL check already refused.
    for (const [path, host] of [
      ["/health", "x/api"], // routed as /api/health
      ["/health", "127.0.0.1:" + port + "/../api"], // routed as /api/health
      ["/health", "x\\api"], // a backslash is a slash in an http URL: /api/health
      ["/api/health", "x?"], // routed as / (the page)
      ["/api/health", "x#"], // routed as / (the page)
      ["/api/health", "u@127.0.0.1:" + port], // a user name in the host: routed
      ["/api/health", "a\tb"], // a tab inside the value: routed (the URL drops it)
      ["/api/health", "a, b"], // two Host lines arrive joined like this
      ["/api/health", "a".repeat(300)], // longer than any DNS name: routed
    ]) {
      const answer = await get(path, host);
      const label = JSON.stringify(host.slice(0, 40));
      expect(answer.status, label).toBe("HTTP/1.1 400 Bad Request");
      expect(answer.head, label).toContain("content-type: text/plain");
      // The same constant body as a request without a host: nothing of the
      // value comes back.
      expect(answer.body, label).toBe("Bad Request");
    }

    // A host, a host with its port, a bracketed IPv6 address with and
    // without a port, a name with an underscore (real names have them) and
    // capital letters keep working.
    for (const host of [
      "127.0.0.1:" + port,
      "127.0.0.1",
      "localhost:" + port,
      "[::1]:" + port,
      "[::1]",
      "deckterm_dev.example.test",
      "DeckTerm.Example.Test:443",
    ]) {
      const answer = await get("/api/health", host);
      expect(answer.status, host).toBe("HTTP/1.1 200 OK");
      expect(answer.body, host).toContain('"status":"ok"');
    }
  } finally {
    clearTimeout(deadline);
    child.kill();
    await child.exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
