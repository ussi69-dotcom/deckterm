import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import {
  serveHostSocket,
  until,
  type HostSocketScript,
  type HostSocketServer,
} from "../test-support/host-services-socket";
import {
  HOST_SERVICES_SOCKET_MAX_BYTES,
  connectToHostSocket,
  createSocketProvider,
  type ConnectHostSocket,
  type HostSocketEvents,
  type HostSocketLink,
} from "./host-services-socket";
import type { HostServicesProvider } from "./host-services-types";

// Real bytes over a real socket in a temporary folder. The limit is the test's own: it runs out
// when the test says so, never by itself.

const OWN_UID = process.getuid!();
const LINE = '{"v":1,"verb":"list"}\n';
const TEXT = '{"v":1,"ok":true,"verb":"list","atMs":1,"services":[]}';
const LIMIT_MS = 5_000;
const EXAMPLE_PATH = "/run/example/control.sock";

type Reply = Awaited<ReturnType<HostServicesProvider["ask"]>>;
type Options = Parameters<typeof createSocketProvider>[0];

/** What went over one connection, seen from the client's side. */
type SeenLink = { path: string; pieces: number[]; written: string[]; closes: number };
type Limit = { ms: number; runOut: () => void; cleared: number };

const servers: HostSocketServer[] = [];
/** Every place that was asked and every reply, for the one question at the end of each test. */
const paths: string[] = [];
const replies: Reply[] = [];

afterEach(() => {
  const told = JSON.stringify(replies);
  // Asked as yes or no, so that a failure does not print the path either.
  const isNamed = paths.some((path) => told.includes(path));
  for (const server of servers.splice(0)) server.close();
  paths.length = 0;
  replies.length = 0;
  expect(isNamed).toBe(false);
});

async function serve(script: HostSocketScript, options?: { pathBytes?: number }): Promise<HostSocketServer> {
  const server = await serveHostSocket(script, options);
  servers.push(server);
  return server;
}

/** A provider for a place, with what it did: its connections and its limits. */
function client(path: string, { connect = connectToHostSocket, ...options }: Partial<Options> = {}) {
  paths.push(path);
  const links: SeenLink[] = [];
  const limits: Limit[] = [];
  const watched: ConnectHostSocket = (at, on) => {
    const seen: SeenLink = { path: at, pieces: [], written: [], closes: 0 };
    links.push(seen);
    const watch = (link: HostSocketLink): HostSocketLink => ({
      write(line) {
        seen.written.push(line);
        link.write(line);
      },
      close() {
        seen.closes++;
        link.close();
      },
    });
    return watch(
      connect(at, {
        opened: (link) => on.opened(watch(link)),
        data(bytes) {
          seen.pieces.push(bytes.length);
          on.data(bytes);
        },
        closed: () => on.closed(),
        failed: (err) => on.failed(err),
      }),
    );
  };
  const provider = createSocketProvider({
    path,
    ownerUid: OWN_UID,
    connect: watched,
    setTimer(runOut, ms) {
      const limit: Limit = { ms, runOut, cleared: 0 };
      limits.push(limit);
      return limit;
    },
    clearTimer: (timer) => void (timer as Limit).cleared++,
    ...options,
  });
  return {
    links,
    limits,
    async ask(line = LINE): Promise<Reply> {
      const reply = await provider.ask(line, LIMIT_MS);
      replies.push(reply);
      return reply;
    },
  };
}
type Client = ReturnType<typeof client>;

/** One limit for all of it, and its timer was taken back. */
function expectOneLimit({ limits }: Client): void {
  expect(limits.map(({ ms, cleared }) => ({ ms, cleared }))).toEqual([{ ms: LIMIT_MS, cleared: 1 }]);
}

/** One connection at both ends, closed by the client, with this line on it and no more. */
async function expectOneExchange(asking: Client, server: HostSocketServer): Promise<void> {
  expectOneLimit(asking);
  expect(asking.links.map(({ written, closes }) => ({ written, closes }))).toEqual([{ written: [LINE], closes: 1 }]);
  await until(() => server.connections.length > 0);
  await server.connections[0]!.closed;
  expect(server.connections.map(({ received }) => received)).toEqual([LINE]);
}

function expectNoConnection(asking: Client, server?: HostSocketServer): void {
  expect(asking.links).toEqual([]);
  expect(server?.connections ?? []).toEqual([]);
}

describe("an answer that is whole", () => {
  test("is the text before the line feed, and the client closes", async () => {
    // Both a server that closes and one that leaves it to the client.
    const scripts: HostSocketScript[] = [
      { does: "answer", bytes: TEXT + "\n" },
      { does: "keep-open", bytes: TEXT + "\n" },
    ];
    for (const script of scripts) {
      const server = await serve(script);
      const asking = client(server.path);
      expect(await asking.ask()).toEqual({ text: TEXT });
      await expectOneExchange(asking, server);
    }
  });

  test("in single bytes", async () => {
    const server = await serve({ does: "single-bytes", bytes: TEXT + "\n" });
    const asking = client(server.path);
    expect(await asking.ask()).toEqual({ text: TEXT });
    await expectOneExchange(asking, server);
  });

  test("a character of several bytes that is cut between two pieces", async () => {
    const bytes = Buffer.from("a\u00e9\u{1f7e2}b\n");
    // Behind the first byte of the first character, then in the middle of the second one.
    const pieces = [bytes.subarray(0, 2), bytes.subarray(2, 5), bytes.subarray(5)];
    const cut: { asking?: Client } = {};
    const server = await serve({
      does: "pieces",
      pieces,
      // Each piece goes out when the one before it has arrived, so none is joined on the way.
      before: (index) => until(() => cut.asking?.links[0]?.pieces.length === index),
    });
    const asking = client(server.path);
    cut.asking = asking;
    expect(await asking.ask()).toEqual({ text: "a\u00e9\u{1f7e2}b" });
    expect(asking.links[0]!.pieces).toEqual(pieces.map((piece) => piece.length));
    await expectOneExchange(asking, server);
  });

  test("that comes late, but within the limit", async () => {
    const late = Promise.withResolvers<void>();
    const server = await serve({ does: "answer-after", when: late.promise, bytes: TEXT + "\n" });
    const asking = client(server.path);
    const reply = asking.ask();
    await until(() => server.connections[0]?.received === LINE);
    late.resolve();
    expect(await reply).toEqual({ text: TEXT });
    await expectOneExchange(asking, server);
  });

  test("of 64 KiB with its line feed, and not of one byte more", async () => {
    const longest = "x".repeat(64 * 1024 - 1);
    const fits = await serve({ does: "answer", bytes: longest + "\n" });
    const asking = client(fits.path);
    const reply = await asking.ask();
    // Compared as yes or no: a failure would print all of it.
    expect("text" in reply && reply.text === longest).toBe(true);
    await expectOneExchange(asking, fits);

    const over = await serve({ does: "answer", bytes: longest + "x\n" });
    const askingOver = client(over.path);
    expect(await askingOver.ask()).toEqual({ fault: "not-understood", sent: true });
    await expectOneExchange(askingOver, over);
  });

  test("with the system's own timer", async () => {
    const server = await serve({ does: "answer", bytes: TEXT + "\n" });
    paths.push(server.path);
    const provider = createSocketProvider({ path: server.path, ownerUid: OWN_UID });
    expect(provider.id).toBe("socket");
    const reply = await provider.ask(LINE, LIMIT_MS);
    replies.push(reply);
    expect(reply).toEqual({ text: TEXT });
  });
});

describe("an answer that is none", () => {
  test("cut before the line feed, too long, more behind the line, no UTF-8", async () => {
    const scripts: HostSocketScript[] = [
      { does: "cut", bytes: TEXT + "\n" },
      { does: "too-long" },
      { does: "keep-open", bytes: TEXT + "\n" + TEXT + "\n" },
      { does: "keep-open", bytes: TEXT + "\n " },
      { does: "keep-open", bytes: Uint8Array.of(0x22, 0xc3, 0x22, 0x0a) },
      // Closed after the line, with nothing said.
      () => ({ does: "close-at-once" }),
    ];
    for (const script of scripts) {
      const server = await serve(script);
      const asking = client(server.path);
      expect(await asking.ask()).toEqual({ fault: "not-understood", sent: true });
      await expectOneExchange(asking, server);
    }
  });

  test("closed as soon as it stood", async () => {
    const server = await serve({ does: "close-at-once" });
    const asking = client(server.path);
    const reply = await asking.ask();
    // The end can be seen before the line was handed over or after it. Both are told as they were.
    const wasSent = asking.links[0]!.written.length > 0;
    expect(reply).toEqual(wasSent ? { fault: "not-understood", sent: true } : { fault: "no-helper", sent: false });
    expectOneLimit(asking);
    expect(asking.links.map(({ closes }) => closes)).toEqual([1]);
    await until(() => server.connections.length > 0);
    await server.connections[0]!.closed;
    expect(server.connections).toHaveLength(1);
  });

  test("nothing until the limit, and what comes later is dropped", async () => {
    for (const isLate of [false, true]) {
      const late = Promise.withResolvers<void>();
      const server = await serve(
        isLate ? { does: "answer-after", when: late.promise, bytes: TEXT + "\n" } : { does: "never-answer" },
      );
      const asking = client(server.path);
      const reply = asking.ask();
      await until(() => server.connections[0]?.received === LINE);
      asking.limits[0]!.runOut();
      late.resolve();
      expect(await reply).toEqual({ fault: "no-answer", sent: true });
      await expectOneExchange(asking, server);
    }
  });
});

describe("a place at which no helper is", () => {
  test("nobody listens at a socket that was left", async () => {
    const server = await serve({ does: "never-answer" });
    const asking = client(await server.leaveBehind());
    expect(await asking.ask()).toEqual({ fault: "no-helper", sent: false });
    expectOneLimit(asking);
    expect(asking.links.map(({ written, closes }) => ({ written, closes }))).toEqual([{ written: [], closes: 1 }]);
    expect(server.connections).toEqual([]);
  });

  test("nothing there, a file, or a link to a real socket: nothing is connected", async () => {
    const server = await serve({ does: "answer", bytes: TEXT + "\n" });
    for (const place of ["nothing", "plainFile", "link"] as const) {
      const asking = client(server.wrong[place]);
      expect({ place, reply: await asking.ask() }).toEqual({ place, reply: { fault: "no-helper", sent: false } });
      expectOneLimit(asking);
      expectNoConnection(asking, server);
    }
  });

  test("a socket of another owner", async () => {
    const server = await serve({ does: "answer", bytes: TEXT + "\n" });
    const asking = client(server.path, { ownerUid: OWN_UID + 1 });
    expect(await asking.ask()).toEqual({ fault: "no-helper", sent: false });
    expectOneLimit(asking);
    expectNoConnection(asking, server);
  });

  test("without a word about the owner it must be root's", async () => {
    for (const [uid, connections] of [
      [0, 1],
      [1, 0],
    ] as const) {
      const asking = client(EXAMPLE_PATH, {
        ownerUid: undefined,
        lstat: async () => ({ isSocket: () => true, uid }),
        connect: refusing("ECONNREFUSED"),
      });
      expect(await asking.ask()).toEqual({ fault: "no-helper", sent: false });
      expect(asking.links).toHaveLength(connections);
    }
  });

  test("a place of 107 bytes works, one of 108 is not looked at", async () => {
    expect(HOST_SERVICES_SOCKET_MAX_BYTES).toBe(107);
    const server = await serve({ does: "answer", bytes: TEXT + "\n" }, { pathBytes: 107 });
    const asking = client(server.path);
    expect(await asking.ask()).toEqual({ text: TEXT });
    await expectOneExchange(asking, server);

    // The second one has 107 characters and one byte more.
    for (const path of ["/" + "s".repeat(107), "/" + "s".repeat(105) + "\u00e9"]) {
      let looks = 0;
      const tooLong = client(path, {
        lstat: async () => {
          looks++;
          return { isSocket: () => true, uid: OWN_UID };
        },
      });
      expect(await tooLong.ask()).toEqual({ fault: "no-helper", sent: false });
      expect(looks).toBe(0);
      expect(tooLong.limits).toEqual([]);
      expectNoConnection(tooLong);
    }
  });
});

const errorOf = (code: string) => Object.assign(new Error(code + ": " + EXAMPLE_PATH), { code });
const socketThere = async () => ({ isSocket: () => true, uid: OWN_UID });

/** A connection that fails in a later turn, as a real one does. */
function refusing(code: string): ConnectHostSocket {
  return (_path, on) => {
    queueMicrotask(() => on.failed(errorOf(code)));
    return { write() {}, close() {} };
  };
}

describe("what the system refuses", () => {
  const CODES = [
    ["EACCES", "not-allowed"],
    ["EPERM", "not-allowed"],
    ["ENOENT", "no-helper"],
    ["ECONNREFUSED", "no-helper"],
    ["EIO", "no-helper"],
  ] as const;

  test("the look", async () => {
    for (const [code, fault] of CODES) {
      const asking = client(EXAMPLE_PATH, {
        lstat: async () => {
          throw errorOf(code);
        },
      });
      expect({ code, reply: await asking.ask() }).toEqual({ code, reply: { fault, sent: false } });
      expectOneLimit(asking);
      expectNoConnection(asking);
    }
  });

  test("the connection, told in a later turn or thrown at once", async () => {
    for (const [code, fault] of CODES) {
      const throwing: ConnectHostSocket = () => {
        throw errorOf(code);
      };
      for (const connect of [refusing(code), throwing]) {
        const asking = client(EXAMPLE_PATH, { lstat: socketThere, connect });
        expect({ code, reply: await asking.ask() }).toEqual({ code, reply: { fault, sent: false } });
        expectOneLimit(asking);
        expect(asking.links.map(({ written }) => written)).toEqual([[]]);
      }
    }
  });

  test("a real socket without the right to it", async () => {
    const server = await serve({ does: "answer", bytes: TEXT + "\n" });
    chmodSync(server.path, 0o000);
    // Nothing is refused to root.
    const expected: Reply = OWN_UID === 0 ? { text: TEXT } : { fault: "not-allowed", sent: false };
    expect(await client(server.path).ask()).toEqual(expected);
  });
});

describe("the order of things, on a connection of the test's own", () => {
  /** A connection that does only what the test says. */
  function standIn() {
    const made: { on?: HostSocketEvents } = {};
    const link: HostSocketLink = { write() {}, close() {} };
    const connect: ConnectHostSocket = (_path, on) => {
      made.on = on;
      return link;
    };
    return { made, link, connect };
  }

  test("the limit runs out during the look: nothing is connected afterwards", async () => {
    const look = Promise.withResolvers<{ isSocket(): boolean; uid: number }>();
    const asking = client(EXAMPLE_PATH, { lstat: () => look.promise, connect: standIn().connect });
    const reply = asking.ask();
    asking.limits[0]!.runOut();
    expect(await reply).toEqual({ fault: "no-answer", sent: false });
    look.resolve({ isSocket: () => true, uid: OWN_UID });
    await new Promise<void>((resolve) => setTimeout(() => resolve(), 1));
    expectOneLimit(asking);
    expectNoConnection(asking);
  });

  test("the limit runs out while connecting: nothing is sent when it stands after all", async () => {
    const { made, link, connect } = standIn();
    const asking = client(EXAMPLE_PATH, { lstat: socketThere, connect });
    const reply = asking.ask();
    await until(() => made.on !== undefined);
    asking.limits[0]!.runOut();
    expect(await reply).toEqual({ fault: "no-answer", sent: false });
    made.on!.opened(link);
    made.on!.failed(errorOf("ECONNRESET"));
    expectOneLimit(asking);
    expect(asking.links).toEqual([{ path: EXAMPLE_PATH, pieces: [], written: [], closes: 1 }]);
  });

  test("each byte in a piece of its own, and whatever comes behind the answer", async () => {
    const { made, link, connect } = standIn();
    const asking = client(EXAMPLE_PATH, { lstat: socketThere, connect });
    const reply = asking.ask();
    await until(() => made.on !== undefined);
    made.on!.opened(link);
    const text = "\u00e9\u{1f7e2}";
    for (const byte of Buffer.from(text + "\n")) made.on!.data(Uint8Array.of(byte));
    // The client has closed by now.
    expect(asking.links[0]!.closes).toBe(1);
    made.on!.data(Buffer.from("more\n"));
    made.on!.closed();
    made.on!.failed(errorOf("EPIPE"));
    expect(await reply).toEqual({ text });
    expectOneLimit(asking);
    expect(asking.links[0]).toMatchObject({ written: [LINE], closes: 1 });
  });

  test("an error or an end after the line was handed over is never told as not sent", async () => {
    const ends: Array<(on: HostSocketEvents) => void> = [
      (on) => on.failed(errorOf("EPIPE")),
      (on) => on.failed(errorOf("EACCES")),
      (on) => on.closed(),
    ];
    for (const end of ends) {
      const { made, link, connect } = standIn();
      const asking = client(EXAMPLE_PATH, { lstat: socketThere, connect });
      const reply = asking.ask();
      await until(() => made.on !== undefined);
      made.on!.opened(link);
      end(made.on!);
      expect(await reply).toEqual({ fault: "not-understood", sent: true });
      expectOneLimit(asking);
    }
  });

  test("a line that is none is not sent", async () => {
    for (const line of ["", LINE.trimEnd(), LINE + LINE, "x".repeat(512) + "\n"]) {
      const { made, link, connect } = standIn();
      const asking = client(EXAMPLE_PATH, { lstat: socketThere, connect });
      const reply = asking.ask(line);
      await until(() => made.on !== undefined);
      made.on!.opened(link);
      expect(await reply).toEqual({ fault: "not-understood", sent: false });
      expectOneLimit(asking);
      expect(asking.links.map(({ written, closes }) => ({ written, closes }))).toEqual([{ written: [], closes: 1 }]);
    }
  });
});
