// A server on a unix socket in a temporary folder, for tests of what speaks to the host's helper.
// It answers given bytes in a given way and knows nothing of the contract, so that a test sees
// and says exactly what goes over the wire. Beside the socket lie the wrong things that can be
// found at such a place.

import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What the server does with one connection, once it has read a whole line, but for "close-at-once". */
export type HostSocketAct =
  /** Answers these bytes in one piece and closes. */
  | { does: "answer"; bytes: string | Uint8Array }
  /** Answers them one by one, each in a turn of its own, and closes. */
  | { does: "single-bytes"; bytes: string | Uint8Array }
  /** Sends each piece when the test says so, and closes. before gets the number of the piece, from 0. */
  | { does: "pieces"; pieces: ReadonlyArray<string | Uint8Array>; before: (index: number) => Promise<void> }
  /** Answers and never closes. */
  | { does: "keep-open"; bytes: string | Uint8Array }
  /** Sends the bytes before the first line feed and closes. */
  | { does: "cut"; bytes: string | Uint8Array }
  /** Answers when the test resolves the promise, and closes. */
  | { does: "answer-after"; when: Promise<void>; bytes: string | Uint8Array }
  /** Sends one byte more than 64 KiB, without a line feed, and never closes. */
  | { does: "too-long" }
  | { does: "never-answer" }
  /** Closes before it has read anything; when a function chose it, after the line. */
  | { does: "close-at-once" };

/** One act for every connection, or a function that chooses by the line it got (without its line feed). */
export type HostSocketScript = HostSocketAct | ((line: string) => HostSocketAct);

export type HostSocketConnection = {
  /** Everything that came, one character for each byte. */
  received: string;
  /** Resolves when the connection is closed at both ends. */
  closed: Promise<void>;
};

export type HostSocketServer = {
  /** Where it listens. */
  path: string;
  /** Every connection that ever came, the oldest first. */
  connections: HostSocketConnection[];
  /** Places in the same folder at which no socket is. */
  wrong: {
    nothing: string;
    plainFile: string;
    /** A link to the socket that listens. */
    link: string;
  };
  /** Stops to listen. Resolves to the place of a socket that is still there and at which nobody listens. */
  leaveBehind(): Promise<string>;
  /** Closes every connection and the server, and removes the folder. */
  close(): void;
};

const LINE_FEED = 0x0a;
const TOO_LONG_BYTES = 64 * 1024 + 1;

const bytesOf = (bytes: string | Uint8Array): Uint8Array => (typeof bytes === "string" ? Buffer.from(bytes) : bytes);

/** Waits until something is so, without a limit of its own: the test's limit ends it. */
export async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) await new Promise<void>((resolve) => setTimeout(() => resolve(), 1));
}

async function play(socket: Socket, act: HostSocketAct): Promise<void> {
  switch (act.does) {
    case "answer":
      socket.end(bytesOf(act.bytes));
      return;
    case "single-bytes":
      for (const byte of bytesOf(act.bytes)) {
        if (socket.destroyed) return;
        socket.write(Uint8Array.of(byte));
        await new Promise<void>((resolve) => setImmediate(() => resolve()));
      }
      socket.end();
      return;
    case "pieces":
      for (const [index, piece] of act.pieces.entries()) {
        await act.before(index);
        if (socket.destroyed) return;
        socket.write(bytesOf(piece));
      }
      socket.end();
      return;
    case "keep-open":
      socket.write(bytesOf(act.bytes));
      return;
    case "cut": {
      const bytes = bytesOf(act.bytes);
      const end = bytes.indexOf(LINE_FEED);
      socket.end(end === -1 ? bytes : bytes.subarray(0, end));
      return;
    }
    case "answer-after":
      await act.when;
      if (!socket.destroyed) socket.end(bytesOf(act.bytes));
      return;
    case "too-long":
      socket.write(Buffer.alloc(TOO_LONG_BYTES, "x"));
      return;
    case "never-answer":
      return;
    case "close-at-once":
      socket.destroy();
      return;
  }
}

/** Listens in a new temporary folder. pathBytes: the exact length of the socket's path, else a short one. */
export async function serveHostSocket(
  script: HostSocketScript,
  { pathBytes }: { pathBytes?: number } = {},
): Promise<HostSocketServer> {
  const folder = mkdtempSync(join(tmpdir(), "hs-"));
  const nameBytes = pathBytes === undefined ? 1 : pathBytes - Buffer.byteLength(folder) - 1;
  const path = join(folder, "s".repeat(Math.max(1, nameBytes)));
  const wrong = { nothing: join(folder, "nothing"), plainFile: join(folder, "file"), link: join(folder, "link") };
  const connections: HostSocketConnection[] = [];
  const sockets = new Set<Socket>();

  const server = createServer((socket) => {
    const { promise: closed, resolve: isClosed } = Promise.withResolvers<void>();
    const connection: HostSocketConnection = { received: "", closed };
    connections.push(connection);
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      isClosed();
    });
    // The other end may close while something is sent: that is what some of the tests are about.
    socket.on("error", () => {});
    let isRead = false;
    socket.on("data", (chunk) => {
      connection.received += typeof chunk === "string" ? chunk : chunk.toString("latin1");
      const end = connection.received.indexOf("\n");
      if (isRead || end === -1) return;
      isRead = true;
      void play(socket, typeof script === "function" ? script(connection.received.slice(0, end)) : script);
    });
    if (typeof script !== "function" && script.does === "close-at-once") socket.destroy();
  });

  try {
    if (pathBytes !== undefined && Buffer.byteLength(path) !== pathBytes) {
      throw new Error("the temporary folder's own path is too long for a socket's path of this length");
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ path }, () => resolve());
    });
    writeFileSync(wrong.plainFile, "");
    symlinkSync(path, wrong.link);
  } catch (err) {
    rmSync(folder, { recursive: true, force: true });
    throw err;
  }

  return {
    path,
    connections,
    wrong,
    async leaveBehind() {
      // A server that closes removes its socket by the name it was made with. Under another
      // name the socket stays, as after a process that was killed.
      const left = join(folder, "left");
      renameSync(path, left);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      return left;
    },
    close() {
      for (const socket of sockets) socket.destroy();
      if (server.listening) server.close();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
