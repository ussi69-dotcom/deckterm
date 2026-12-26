// The way to the host's helper: one request over a unix socket, and no more (design:
// docs/plans/2026-12-25-host-monitor-services-design.md, part 2, "What the client does with a bad
// answer").
//
// The path of the socket never leaves this module: no answer and no error has it. What went
// wrong is told as one of four words, with whether a byte was sent. That second part decides
// whether a person is told "certainly not begun" or "not known", so it is set right before the
// first byte goes out and never taken back.

import { lstat as lstatOfSystem } from "node:fs/promises";
import { createConnection } from "node:net";
import { HELPER_ANSWER_MAX_BYTES, HELPER_REQUEST_MAX_BYTES } from "./host-services-contract";
import type { HostServicesProvider } from "./host-services-types";

/** What a socket's path can be, in bytes. */
export const HOST_SERVICES_SOCKET_MAX_BYTES = 107;

/** What a connection tells, never before the call that made it has returned. */
export type HostSocketEvents = {
  /** It stands. */
  opened(link: HostSocketLink): void;
  data(bytes: Uint8Array): void;
  /** The other end has closed, or both have. */
  closed(): void;
  failed(err: unknown): void;
};
export type HostSocketLink = {
  write(line: string): void;
  /** Closes this end at once, also while it is still connecting. */
  close(): void;
};
export type ConnectHostSocket = (path: string, on: HostSocketEvents) => HostSocketLink;

type HelperReply = Awaited<ReturnType<HostServicesProvider["ask"]>>;
type HelperFault = Extract<HelperReply, { sent: boolean }>["fault"];

const LINE_FEED = 0x0a;

/** The system says that this account has no right to it. Of an error only its code is looked at. */
function isRefused(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}

/** The real connection. A test wraps it to see what goes over it. */
export const connectToHostSocket: ConnectHostSocket = (path, on) => {
  const socket = createConnection({ path });
  const link: HostSocketLink = {
    write: (line) => void socket.write(line),
    close: () => void socket.destroy(),
  };
  socket.on("connect", () => on.opened(link));
  socket.on("data", (chunk) => on.data(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
  socket.on("end", () => on.closed());
  socket.on("close", () => on.closed());
  // Stays for the socket's whole life: an error without a listener would end the process.
  socket.on("error", (err) => on.failed(err));
  return link;
};

/** One line and nothing behind it, as the contract sends it. */
const isOneLine = (line: string): boolean =>
  line.indexOf("\n") === line.length - 1 && line !== "" && Buffer.byteLength(line) <= HELPER_REQUEST_MAX_BYTES;

/** The bytes as text, or null when they are no UTF-8. A mark at the start stays, so that it is not taken for JSON. */
function textOf(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The provider that asks the host's helper. Before every request it looks whether a socket of
 * the right account stands at the place, itself and no link: whoever could write DeckTerm's
 * settings could still not make one. One limit holds for the look, the connection and the
 * answer. Each request makes at most one connection, and none is ever made again.
 */
export function createSocketProvider({
  path,
  ownerUid = 0,
  lstat = (at) => lstatOfSystem(at),
  connect = connectToHostSocket,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}: {
  /** The absolute path of the helper's socket. It never reaches a text, a log line or an error. */
  path: string;
  /** The account that must own the socket: 0 where nothing is given. A test hands in its own. */
  ownerUid?: number;
  /** Stand-ins for tests; the real calls where nothing is given. */
  lstat?: (path: string) => Promise<{ isSocket(): boolean; uid: number }>;
  connect?: ConnectHostSocket;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}): HostServicesProvider {
  function ask(line: string, limitMs: number): Promise<HelperReply> {
    return new Promise((resolve) => {
      /** It has answered: whatever comes now is dropped. */
      let over = false;
      let sent = false;
      let connection: HostSocketLink | null = null;
      const pieces: Uint8Array[] = [];
      let held = 0;

      const timer = setTimer(() => fail("no-answer"), limitMs);

      function finish(reply: HelperReply): void {
        if (over) return;
        over = true;
        clearTimer(timer);
        connection?.close();
        resolve(reply);
      }
      function fail(fault: HelperFault): void {
        finish({ fault, sent });
      }

      const on: HostSocketEvents = {
        opened(link) {
          if (over) return;
          connection = link;
          if (!isOneLine(line)) return fail("not-understood");
          sent = true;
          try {
            link.write(line);
          } catch {
            fail("not-understood");
          }
        },
        data(bytes) {
          if (over) return;
          const end = bytes.indexOf(LINE_FEED);
          held += end === -1 ? bytes.length : end + 1;
          if (held > HELPER_ANSWER_MAX_BYTES) return fail("not-understood");
          if (end === -1) {
            pieces.push(bytes);
            return;
          }
          // One line is the contract: with more behind it nobody knows which one is meant.
          if (end !== bytes.length - 1) return fail("not-understood");
          // Decoded once and as a whole: a character may be cut between two pieces.
          const text = textOf(Buffer.concat([...pieces, bytes.subarray(0, end)]));
          if (text === null) return fail("not-understood");
          finish({ text });
        },
        closed() {
          fail(sent ? "not-understood" : "no-helper");
        },
        failed(err) {
          if (sent) fail("not-understood");
          else fail(isRefused(err) ? "not-allowed" : "no-helper");
        },
      };

      async function begin(): Promise<void> {
        try {
          const seen = await lstat(path);
          // The limit ran out during the look: then nothing is connected any more.
          if (over) return;
          if (!seen.isSocket() || seen.uid !== ownerUid) return fail("no-helper");
          const link = connect(path, on);
          connection = link;
          if (over) link.close();
        } catch (err) {
          on.failed(err);
        }
      }
      void begin();
    });
  }

  return {
    id: "socket",
    ask(line, limitMs) {
      // The system cannot connect to a longer one, and some would cut it to another place.
      if (Buffer.byteLength(path) > HOST_SERVICES_SOCKET_MAX_BYTES) {
        return Promise.resolve<HelperReply>({ fault: "no-helper", sent: false });
      }
      return ask(line, limitMs);
    },
  };
}
