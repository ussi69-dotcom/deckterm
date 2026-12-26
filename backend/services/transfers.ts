import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import {
  basename,
  join,
  sep,
  relative as relativePath,
  isAbsolute,
} from "node:path";

export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
export const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
export class TransferError extends Error {
  constructor(
    public status: 413 | 429 | 408,
    message: string,
  ) {
    super(message);
  }
}

export class TransferBudget {
  private actors = new Map<string, number>();
  private total = 0;
  constructor(
    private perActor = 2,
    private global = 8,
  ) {}
  acquire(actor: string): () => void {
    const count = this.actors.get(actor) || 0;
    if (count >= this.perActor || this.total >= this.global)
      throw new TransferError(429, "Too many concurrent file transfers");
    this.actors.set(actor, count + 1);
    this.total++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.actors.get(actor) || 1) - 1;
      if (remaining) this.actors.set(actor, remaining);
      else this.actors.delete(actor);
      this.total--;
    };
  }
}
export const transferBudget = new TransferBudget();

// How long the server keeps reading one upload's body (the two POST routes
// that take a file: /api/files/upload and /api/clipboard/image). Two rules,
// both answered with 408 "Upload timed out":
//
// - Idle: no byte of the body for 30 s ends the upload. A connection that has
//   stopped sending is given up as before, whatever the route.
// - Total: an upload still arriving, however slowly, ends at its route's
//   total. Until 2026-12-16 the whole body had 30 s, so a 1.5 MB photo sent
//   at 30 kB/s (a weak phone uplink) was cut after 32 s although it was
//   arriving steadily; the totals below let a slow but honest link finish.
//
// Why this is still safe. Each upload holds one slot of the transfer budget
// (TransferBudget below: two at once per person, eight in all) and keeps the
// bytes read so far in memory, never more than the route's size limit (the
// limit cuts a body at the byte that crosses it, chunked or not). Neither of
// those changed: before, one person held at most 2 slots and 2 x 25 MiB for at
// most 30 s; now the same 2 slots and the same bytes for at most the route's
// total. A trickle that sends one byte every 29 s keeps the idle rule happy,
// but still ends at the total (6 or 15 minutes), and while it lasts it holds
// only its own person's two slots. (Bun.serve's own idle rule, 10 s by
// default and not set in server.ts, would close a connection whose body pauses
// for that long before this rule fires: measured 2026-12-16, a body paused for
// 15 s was dropped after 12 s with no answer. So the two upload routes give
// their request a limit of 35 s instead (services/slow-answers.ts, set in
// the upload middleware in server.ts), and this 30 s rule answers first.)
// The body is read only after the route's own checks (the folder's grant,
// the path, the clipboard writer, the content type), which are made again
// once it has arrived, right before the write; so an upload the route
// refuses is answered at once, holds no bytes and gives its slot back at
// once; only an upload the person may make can trickle.
// Holding all eight slots takes four actors: four people signed in
// (Cloudflare Access, or company sign-in, whose gate runs before this one),
// each sending two trickles to a folder they may write to; they would then
// refuse everyone else's transfers with 429 for up to 15 minutes where one
// request lasted 30 s before. A server without sign-in gives every caller the
// same actor ("anonymous" or "tunnel"), so all of them share two slots. Note
// too that the 30 s never bounded a determined caller: it could start a new
// upload the moment the old one was cut. The totals bound one request.
export const UPLOAD_IDLE_TIMEOUT_MS = 30_000;
// The Compose sheet gives up a photo after five minutes without an answer
// (web/compose-sheet.js COMPOSE_IMAGE_UPLOAD_TIMEOUT_MS) and says so as a lost
// connection. One more minute here, so on a slow link the page's own notice
// always comes first; the server's clock also starts later (when the request
// reaches this route), never earlier. Six minutes take the route's largest
// body (10 MiB + 64 KiB of form = 10,551,296 bytes) at 29.3 kB/s (234 kbit/s).
export const IMAGE_UPLOAD_TOTAL_TIMEOUT_MS = 6 * 60_000;
// The largest file upload is 25 MiB + 64 KiB of form = 26,279,936 bytes.
// Fifteen minutes take it at 26,279,936 / 900 s = 29.2 kB/s (234 kbit/s),
// the rate measured for the slow photo above; a 1 Mbit/s link needs 3.5
// minutes, a 300 kbit/s one 11.7 minutes. Longer would let one stalled-but-
// trickling upload hold a slot for longer without helping a real link much.
export const FILE_UPLOAD_TOTAL_TIMEOUT_MS = 15 * 60_000;

export type UploadReadLimits = {
  /** No byte for this long ends the upload (default 30 s). */
  idleMs?: number;
  /** The whole body must have arrived by then. */
  totalMs: number;
  /** Stand-ins for tests; the real timers otherwise. */
  timers?: {
    set: (callback: () => void, ms: number) => unknown;
    clear: (handle: unknown) => void;
  };
};

const realTimers = {
  set: (callback: () => void, ms: number): unknown => setTimeout(callback, ms),
  clear: (handle: unknown) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Count actual bytes before formData(), including chunked requests. This
 *  reads the whole body into memory, so the upload routes call it (through
 *  readUploadBody in server.ts) only after their own checks have passed. */
export async function boundedRequest(
  request: Request,
  limit: number,
  {
    idleMs = UPLOAD_IDLE_TIMEOUT_MS,
    totalMs,
    timers = realTimers,
  }: UploadReadLimits,
): Promise<Request> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await request.body?.cancel();
    throw new TransferError(413, "Upload exceeds the size limit");
  }
  if (!request.body) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let expired = false;
  const expire = () => {
    expired = true;
    void reader.cancel();
  };
  const totalTimer = timers.set(expire, totalMs);
  let idleTimer = timers.set(expire, idleMs);
  const abort = () => {
    void reader.cancel();
  };
  request.signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      if (request.signal.aborted)
        throw new TransferError(408, "Upload cancelled");
      const { value, done } = await reader.read();
      if (expired) throw new TransferError(408, "Upload timed out");
      if (request.signal.aborted)
        throw new TransferError(408, "Upload cancelled");
      if (done) break;
      if (value.byteLength > 0) {
        // Bytes arrived: the idle clock starts again, the total one does not.
        timers.clear(idleTimer);
        idleTimer = timers.set(expire, idleMs);
      }
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new TransferError(413, "Upload exceeds the size limit");
      }
      chunks.push(value);
    }
    const body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.length;
    }
    const headers = new Headers(request.headers);
    headers.delete("transfer-encoding");
    headers.set("content-length", String(length));
    return new Request(request.url, {
      method: request.method,
      headers,
      body,
      signal: request.signal,
    });
  } finally {
    timers.clear(totalTimer);
    timers.clear(idleTimer);
    request.signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

export function downloadHeaders(filename: string, size: number): Headers {
  return new Headers({
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
    "Content-Length": String(size),
    "X-Content-Type-Options": "nosniff",
  });
}

// Without O_NONBLOCK the open of a named pipe waits for a writer; with it the
// pipe is opened at once and then refused as "not a regular file".
const DOWNLOAD_OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** The size of an opened file, or an error when it may not be downloaded. */
async function checkedDownloadSize(
  file: FileHandle,
  root: string,
): Promise<number> {
  const resolvedRoot = await realpath(root);
  const actual = await realpath(`/proc/self/fd/${file.fd}`);
  const child = relativePath(resolvedRoot, actual);
  if (
    !child ||
    isAbsolute(child) ||
    child === ".." ||
    child.startsWith(".." + sep) ||
    actual.split(sep).includes(".deckterm-trash")
  )
    throw new Error("File escaped its allowed root");
  const stat = await file.stat();
  if (!stat.isFile()) throw new Error("Not a regular file");
  return stat.size;
}

/** What streamLegacyDownload would answer, without a body: the same open and
 *  the same checks, then the file is closed again and nothing is read. */
export async function legacyDownloadHead(
  root: string,
  relative: string,
): Promise<Response> {
  const file = await open(join(root, relative), DOWNLOAD_OPEN_FLAGS);
  try {
    const size = await checkedDownloadSize(file, root);
    return new Response(null, {
      headers: downloadHeaders(basename(relative), size),
    });
  } finally {
    await file.close();
  }
}

/** Fixed-size, fd-bound reads; no whole-file buffering or file-growth loop. */
export async function streamLegacyDownload(
  root: string,
  relative: string,
  signal: AbortSignal,
  release: () => void,
): Promise<Response> {
  const file = await open(join(root, relative), DOWNLOAD_OPEN_FLAGS);
  let closed = false;
  let activeRead: Promise<unknown> | undefined;
  let closing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const close = () => {
    if (closing) return closing;
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    const pendingRead = activeRead;
    // Bun 1.3.5 can leave the descriptor open if FileHandle.close races read.
    // Drain the one bounded read before closing; concurrent callers share it.
    closing = (async () => {
      try {
        await pendingRead?.catch(() => {});
        await file.close();
      } finally {
        release();
      }
    })();
    return closing;
  };
  const abort = () => {
    try {
      controller?.error(new Error("Download cancelled"));
    } catch {}
    void close();
  };
  try {
    const size = await checkedDownloadSize(file, root);
    if (signal.aborted) throw new Error("Download cancelled");
    let position = 0;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      async pull(c) {
        try {
          if (closed) return;
          clearTimeout(timer);
          if (position >= size) {
            await close();
            c.close();
            return;
          }
          const buffer = Buffer.allocUnsafe(
            Math.min(64 * 1024, size - position),
          );
          const reading = file.read(buffer, 0, buffer.length, position);
          activeRead = reading;
          let bytesRead: number;
          try {
            ({ bytesRead } = await reading);
          } finally {
            if (activeRead === reading) activeRead = undefined;
          }
          if (closed) return;
          if (!bytesRead) throw new Error("File changed during download");
          position += bytesRead;
          c.enqueue(buffer.subarray(0, bytesRead));
          timer = setTimeout(abort, 30_000);
        } catch (error) {
          await close();
          try {
            c.error(error);
          } catch {}
        }
      },
      cancel: close,
    });
    signal.addEventListener("abort", abort, { once: true });
    timer = setTimeout(abort, 30_000);
    return new Response(body, {
      headers: downloadHeaders(basename(relative), size),
    });
  } catch (error) {
    await close();
    throw error;
  }
}
