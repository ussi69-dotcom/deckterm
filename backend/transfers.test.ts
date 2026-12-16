import { expect, test } from "bun:test";
import {
  mkdtemp,
  writeFile,
  rm,
  symlink,
  readdir,
  readlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  boundedRequest,
  FILE_UPLOAD_TOTAL_TIMEOUT_MS,
  IMAGE_UPLOAD_TOTAL_TIMEOUT_MS,
  TransferBudget,
  UPLOAD_IDLE_TIMEOUT_MS,
  UPLOAD_MAX_BYTES,
  MULTIPART_OVERHEAD_BYTES,
  streamLegacyDownload,
  type UploadReadLimits,
} from "./services/transfers";

// Real timers with short limits, counted, so each case can prove that
// boundedRequest leaves no timer behind.
function countedTimers() {
  const live = new Set<unknown>();
  const timers: NonNullable<UploadReadLimits["timers"]> = {
    set(callback, ms) {
      const handle = setTimeout(() => {
        live.delete(handle);
        callback();
      }, ms);
      live.add(handle);
      return handle;
    },
    clear(handle) {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
      live.delete(handle);
    },
  };
  return { timers, live };
}

// A body that sends `count` chunks of `size` bytes, one every `gapMs`
// (the first at once), then ends; `stallAfter` stops sending for good after
// that many chunks. Records whether the reader cancelled it.
function pacedBody({
  count,
  size,
  gapMs,
  stallAfter = Infinity,
}: {
  count: number;
  size: number;
  gapMs: number;
  stallAfter?: number;
}) {
  const state = { cancelled: false, sent: 0 };
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (state.sent >= stallAfter) {
        await new Promise(() => {}); // never sends again
      }
      if (state.sent >= count) {
        c.close();
        return;
      }
      if (state.sent > 0) await Bun.sleep(gapMs);
      if (state.cancelled) return;
      state.sent++;
      c.enqueue(new Uint8Array(size).fill(65));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { body, state };
}

const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  new Request("http://localhost/upload", { method: "POST", body, headers });

test("chunked body without Content-Length is limited before multipart parsing and cancelled", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull(c) {
      c.enqueue(new Uint8Array(8));
    },
    cancel() {
      cancelled = true;
    },
  });
  await expect(
    boundedRequest(
      new Request("http://localhost/upload", { method: "POST", body }),
      10,
      { totalMs: 1000 },
    ),
  ).rejects.toMatchObject({ status: 413 });
  expect(cancelled).toBe(true);
});

test("bounded multipart stays parseable and timeout cancels a stalled body", async () => {
  const form = new FormData();
  form.set("file", new File(["hello"], "a.txt"));
  const request = await boundedRequest(
    new Request("http://localhost/upload", { method: "POST", body: form }),
    2048,
    { totalMs: 1000 },
  );
  expect(await ((await request.formData()).get("file") as File).text()).toBe(
    "hello",
  );
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  await expect(
    boundedRequest(
      new Request("http://localhost/upload", { method: "POST", body }),
      100,
      { idleMs: 5, totalMs: 1000 },
    ),
  ).rejects.toMatchObject({ status: 408 });
  expect(cancelled).toBe(true);
});

test("the upload time limits: idle 30 s on both routes, a total a little over the page's five minutes for a picture, 15 minutes for a file", () => {
  expect(UPLOAD_IDLE_TIMEOUT_MS).toBe(30_000);
  // The Compose sheet gives up after five minutes (web/compose-sheet.js);
  // the server must give up later, never first.
  expect(IMAGE_UPLOAD_TOTAL_TIMEOUT_MS).toBeGreaterThan(5 * 60_000);
  expect(IMAGE_UPLOAD_TOTAL_TIMEOUT_MS).toBeLessThanOrEqual(7 * 60_000);
  // The largest file upload fits at 30 kB/s, the slow link measured.
  const largest = UPLOAD_MAX_BYTES + MULTIPART_OVERHEAD_BYTES;
  expect((largest / 30_000) * 1000).toBeLessThan(FILE_UPLOAD_TOTAL_TIMEOUT_MS);
  expect(FILE_UPLOAD_TOTAL_TIMEOUT_MS).toBe(15 * 60_000);
});

test("a slow steady body that takes longer than the idle limit many times over, but never pauses that long, is accepted whole", async () => {
  const { timers, live } = countedTimers();
  // 12 chunks, 25 ms apart: about 275 ms in all, eleven times the 25 ms
  // gap and well over the 60 ms idle limit, under the 2 s total.
  const { body, state } = pacedBody({ count: 12, size: 100, gapMs: 25 });
  const started = Date.now();
  const request = await boundedRequest(post(body), 10_000, {
    idleMs: 60,
    totalMs: 2_000,
    timers,
  });
  expect(Date.now() - started).toBeGreaterThan(200);
  expect((await request.arrayBuffer()).byteLength).toBe(1200);
  expect(request.headers.get("content-length")).toBe("1200");
  expect(state.cancelled).toBe(false);
  expect(live.size).toBe(0);
});

test("a body that stops sending is cut at the idle limit with 408, long before the total", async () => {
  const { timers, live } = countedTimers();
  const { body, state } = pacedBody({
    count: 10,
    size: 100,
    gapMs: 5,
    stallAfter: 3,
  });
  const started = Date.now();
  const error = await boundedRequest(post(body), 10_000, {
    idleMs: 50,
    totalMs: 5_000,
    timers,
  }).catch((e) => e);
  const took = Date.now() - started;
  expect(error).toMatchObject({ status: 408, message: "Upload timed out" });
  expect(took).toBeGreaterThanOrEqual(45);
  expect(took).toBeLessThan(1_000);
  expect(state.cancelled).toBe(true);
  expect(live.size).toBe(0);
});

test("a trickle that never pauses as long as the idle limit is cut at the total limit with 408", async () => {
  const { timers, live } = countedTimers();
  // A byte every 30 ms against a 60 ms idle limit: the idle rule alone
  // would read it for as long as it lasts (1000 chunks, 30 s).
  const { body, state } = pacedBody({ count: 1000, size: 1, gapMs: 30 });
  const started = Date.now();
  const error = await boundedRequest(post(body), 10_000, {
    idleMs: 60,
    totalMs: 200,
    timers,
  }).catch((e) => e);
  const took = Date.now() - started;
  expect(error).toMatchObject({ status: 408, message: "Upload timed out" });
  expect(took).toBeGreaterThanOrEqual(190);
  expect(took).toBeLessThan(1_000);
  expect(state.sent).toBeGreaterThan(3);
  expect(state.sent).toBeLessThan(20);
  expect(state.cancelled).toBe(true);
  expect(live.size).toBe(0);
});

test("the size limit still cuts a chunked body at the byte where it is crossed", async () => {
  const { timers, live } = countedTimers();
  // 10-byte chunks against a 35-byte limit: the fourth chunk crosses it.
  const { body, state } = pacedBody({ count: 10, size: 10, gapMs: 1 });
  await expect(
    boundedRequest(post(body), 35, { idleMs: 1_000, totalMs: 5_000, timers }),
  ).rejects.toMatchObject({ status: 413, message: "Upload exceeds the size limit" });
  expect(state.sent).toBe(4);
  expect(state.cancelled).toBe(true);
  expect(live.size).toBe(0);
});

test("a Content-Length over the limit is refused before a byte is read and before any timer starts", async () => {
  const { timers, live } = countedTimers();
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled++;
      c.enqueue(new Uint8Array(10));
    },
    cancel() {
      cancelled = true;
    },
  });
  const set = timers.set;
  let started = 0;
  timers.set = (callback, ms) => {
    started++;
    return set(callback, ms);
  };
  await expect(
    boundedRequest(post(body, { "content-length": "101" }), 100, {
      idleMs: 1_000,
      totalMs: 5_000,
      timers,
    }),
  ).rejects.toMatchObject({ status: 413 });
  expect(cancelled).toBe(true);
  // A ReadableStream may pull once to fill its queue when made; what counts
  // is that boundedRequest read nothing and started no clock.
  expect(pulled).toBeLessThanOrEqual(1);
  expect(started).toBe(0);
  expect(live.size).toBe(0);
});

test("an aborted request still ends as 'Upload cancelled' and leaves no timer", async () => {
  const { timers, live } = countedTimers();
  const controller = new AbortController();
  const { body, state } = pacedBody({ count: 1000, size: 10, gapMs: 10 });
  const request = new Request("http://localhost/upload", {
    method: "POST",
    body,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 40);
  await expect(
    boundedRequest(request, 1_000_000, { idleMs: 1_000, totalMs: 5_000, timers }),
  ).rejects.toMatchObject({ status: 408, message: "Upload cancelled" });
  expect(state.cancelled).toBe(true);
  expect(live.size).toBe(0);
});

test("transfer budget enforces per-actor/global limits and idempotent release", () => {
  const budget = new TransferBudget(1, 2);
  const a = budget.acquire("a");
  expect(() => budget.acquire("a")).toThrow("concurrent");
  const b = budget.acquire("b");
  expect(() => budget.acquire("c")).toThrow("concurrent");
  a();
  a();
  const c = budget.acquire("c");
  c();
  b();
  budget.acquire("a")();
});

test("download streams bounded chunks, closes on cancel, and rejects symlinks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deckterm-transfer-"));
  let releases = 0;
  const openFixtureDescriptors = async () => {
    const targets = await Promise.all(
      (await readdir("/proc/self/fd")).map((fd) =>
        readlink(`/proc/self/fd/${fd}`).catch(() => ""),
      ),
    );
    return targets.filter((target) => target.startsWith(`${dir}/`)).length;
  };
  try {
    await writeFile(join(dir, 'a"\n.txt'), Buffer.alloc(256 * 1024, 42));
    const response = await streamLegacyDownload(
      dir,
      'a"\n.txt',
      new AbortController().signal,
      () => releases++,
    );
    expect(response.headers.get("content-disposition")).toContain("%0A");
    const reader = response.body!.getReader();
    expect((await reader.read()).value!.length).toBeLessThanOrEqual(65536);
    await reader.cancel();
    expect(releases).toBe(1);
    expect(await openFixtureDescriptors()).toBe(0);
    await symlink("/etc/passwd", join(dir, "link"));
    await expect(
      streamLegacyDownload(
        dir,
        "link",
        new AbortController().signal,
        () => releases++,
      ),
    ).rejects.toThrow();
    const controller = new AbortController();
    const aborted = await streamLegacyDownload(
      dir,
      'a"\n.txt',
      controller.signal,
      () => releases++,
    );
    const reading = aborted.arrayBuffer();
    controller.abort();
    await expect(reading).rejects.toThrow();
    await Bun.sleep(5);
    expect(releases).toBe(2);
    expect(await openFixtureDescriptors()).toBe(0);
    const complete = await streamLegacyDownload(
      dir,
      'a"\n.txt',
      new AbortController().signal,
      () => releases++,
    );
    expect((await complete.arrayBuffer()).byteLength).toBe(256 * 1024);
    expect(releases).toBe(3);
    expect(await openFixtureDescriptors()).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
