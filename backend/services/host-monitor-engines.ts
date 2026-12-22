// The engines' own figures: requests, tokens and the wait for the first token, as
// an inference engine publishes them on its own page
// (design: docs/plans/2026-12-22-host-monitor-engines-design.md).
//
// Three parts: parsePage takes the wanted numbers out of a page, figuresOf makes
// figures of two reads, and the reader asks each engine's page after a list of
// holders. Only the engines in the table below are asked: reading their page
// changes nothing for them or for anyone else who reads it.
//
// The page comes from whatever listens on that port. So the request is always
// the same one, to the local address only, and nothing but numbers under known
// names is taken from the answer. What cannot be read is not known, never 0.

import { get } from "node:http";
import type { HostEngineFigures, HostHolder } from "./host-monitor-types";

type Figure = "running" | "waiting" | "cache" | "out" | "in" | "firstSum" | "firstCount";

/** The numbers of one page: per figure one for every series, by a key that says nothing of its labels. */
export type EnginePage = Record<Figure, Map<string, number>>;

type EngineTable = {
  /** What the name of every figure of this engine begins with. */
  prefix: string;
  /**
   * The name of the lines a figure is read from. only: the value a label must
   * have; a label that is not there counts as empty.
   */
  figures: Record<Figure, { name: string; only?: Record<string, string> }>;
  /** Labels that tell apart who reports, not what: such lines are one series. */
  reporters: string[];
  /** A page with another value of this label anywhere is not used. */
  refuseUnless?: { label: string; value: string };
};

const ENGINES = new Map<string, EngineTable>([
  [
    "vLLM",
    {
      prefix: "vllm:",
      figures: {
        running: { name: "vllm:num_requests_running" },
        waiting: { name: "vllm:num_requests_waiting" },
        cache: { name: "vllm:kv_cache_usage_perc" },
        out: { name: "vllm:generation_tokens_total" },
        in: { name: "vllm:prompt_tokens_total" },
        firstSum: { name: "vllm:time_to_first_token_seconds_sum" },
        firstCount: { name: "vllm:time_to_first_token_seconds_count" },
      },
      reporters: [],
    },
  ],
  [
    "SGLang",
    {
      prefix: "sglang:",
      figures: {
        // With priorities the total stands under the empty one, its parts beside it.
        running: { name: "sglang:num_running_reqs", only: { priority: "" } },
        waiting: { name: "sglang:num_queue_reqs", only: { priority: "" } },
        cache: { name: "sglang:token_usage" },
        // The other token counters move only when a request ends.
        out: { name: "sglang:realtime_tokens_total", only: { mode: "decode" } },
        in: { name: "sglang:realtime_tokens_total", only: { mode: "prefill_compute" } },
        firstSum: { name: "sglang:time_to_first_token_seconds_sum" },
        firstCount: { name: "sglang:time_to_first_token_seconds_count" },
      },
      // Every rank of a group can be made to report the group's work.
      reporters: ["tp_rank", "moe_ep_rank"],
      // Whether each stage of a pipeline repeats the same tokens is not known.
      refuseUnless: { label: "pp_rank", value: "0" },
    },
  ],
]);

const FIGURES: Figure[] = ["running", "waiting", "cache", "out", "in", "firstSum", "firstCount"];
/** Those that only grow while the engine lives. */
const COUNTERS: Figure[] = ["out", "in", "firstSum", "firstCount"];

const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_LINES = 50_000;
const MAX_LINE_CHARS = 8 * 1024;
const MAX_SERIES = 1_024;
const PAGE_TIMEOUT_MS = 2_000;
const MAX_AT_ONCE = 8;

const LABEL = /\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"\s*(,|(?=\}))/y;

/** A line's labels, their values as they are written, and what follows them; null when it does not fit. */
function splitLine(line: string, nameEnd: number): { labels: Map<string, string>; rest: string } | null {
  const labels = new Map<string, string>();
  let at = nameEnd;
  while (line[at] === " " || line[at] === "\t") at++;
  if (line[at] !== "{") return { labels, rest: line.slice(nameEnd) };
  at++;
  for (;;) {
    while (line[at] === " ") at++;
    if (line[at] === "}") return { labels, rest: line.slice(at + 1) };
    LABEL.lastIndex = at;
    const label = LABEL.exec(line);
    if (!label) return null;
    labels.set(label[1]!, label[2]!);
    at = LABEL.lastIndex;
  }
}

/** The number a line has behind its labels; NaN for anything that no figure here can be. */
function valueOf(rest: string): number {
  const word = rest.trimStart().split(/\s/, 1)[0]!;
  return /^\+?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(word) ? Number(word) : NaN;
}

/**
 * The wanted numbers of an engine's page, in either form of the text format.
 * Null for a page that is not this engine's, was cut or is too large: a sum
 * over a part of the series would be too low. A wanted line without a usable
 * number is NaN, which makes its figure unknown for the same reason. The type
 * lines are not needed, and their names differ between the two forms.
 */
export function parsePage(text: string, engine: string): EnginePage | null {
  const table = ENGINES.get(engine);
  if (!table) return null;
  const { prefix, reporters, refuseUnless } = table;
  const page = Object.fromEntries(FIGURES.map((figure) => [figure, new Map()])) as EnginePage;
  let known = false;
  let series = 0;
  let lines = 0;
  for (let start = 0; start < text.length; ) {
    if (++lines > MAX_LINES) return null;
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline;
    const from = start;
    start = end + 1;
    if (text.startsWith("# EOF", from) && text.slice(from, Math.min(end, from + 8)).trimEnd() === "# EOF") break;
    // Every line has its end; one without was cut, and more may be missing.
    if (newline < 0) return null;
    if (!text.startsWith(prefix, from)) continue;
    known = true;
    const line = text.slice(from, Math.min(end, from + MAX_LINE_CHARS));
    const nameEnd = /^[^\s{]*/.exec(line)![0].length;
    const name = line.slice(0, nameEnd);
    const wanted = FIGURES.filter((figure) => table.figures[figure].name === name);
    if (wanted.length === 0 && !refuseUnless) continue;
    const parts = end - from > MAX_LINE_CHARS ? null : splitLine(line, nameEnd);
    if (parts && refuseUnless) {
      const { label, value } = refuseUnless;
      if ((parts.labels.get(label) ?? value) !== value) return null;
    }
    for (const figure of wanted) {
      if (!parts) {
        page[figure].set("", NaN);
        continue;
      }
      const only = Object.entries(table.figures[figure].only ?? {});
      if (only.some(([label, value]) => (parts.labels.get(label) ?? "") !== value)) continue;
      const labels = [...parts.labels].filter(([label]) => !reporters.includes(label)).sort();
      const key = Bun.hash(JSON.stringify(labels)).toString(36);
      if (!page[figure].has(key) && ++series > MAX_SERIES) return null;
      page[figure].set(key, valueOf(parts.rest));
    }
  }
  return known ? page : null;
}

/** One read of a page and when it was made, by a clock that does not jump. */
export type EngineRead = { page: EnginePage; clockMs: number };

const usable = (value: number) => (Number.isFinite(value) ? value : null);
const sumOf = (values: number[]) =>
  values.length === 0 ? null : usable(values.reduce((a, b) => a + b, 0));

/** What a counter grew by over all its series; one that is new counts from zero. */
const growthOf = (before: Map<string, number>, after: Map<string, number>) =>
  sumOf([...after].map(([key, value]) => value - (before.get(key) ?? 0)));

/** A counter that went down, or is gone: the engine was started again. */
const startedAgain = (before: EnginePage, after: EnginePage) =>
  COUNTERS.some((figure) =>
    [...before[figure]].some(([key, value]) => {
      const now = after[figure].get(key);
      return now === undefined || now < value;
    }),
  );

/**
 * The figures of the newest read: what is true at its moment, and the rates over
 * the time since the previous one. No rate without a previous read, over a
 * restart of the engine, or when no time went by.
 */
export function figuresOf(
  previous: EngineRead | null,
  { page, clockMs }: EngineRead,
): Omit<HostEngineFigures, "holderId" | "port" | "atMs"> {
  const cache = page.cache.size === 0 ? null : usable(Math.max(...page.cache.values()) * 100);
  const figures = {
    requestsRunning: sumOf([...page.running.values()]),
    requestsWaiting: sumOf([...page.waiting.values()]),
    tokensOutPerS: null,
    tokensInPerS: null,
    firstTokenS: null,
    // Several engines behind one page have a cache each: the fullest.
    cachePercent: cache,
  };
  if (!previous || clockMs <= previous.clockMs || startedAgain(previous.page, page)) return figures;
  const passedS = (clockMs - previous.clockMs) / 1000;
  const grown = (figure: Figure) => growthOf(previous.page[figure], page[figure]);
  const perSecond = (tokens: number | null) => (tokens === null ? null : tokens / passedS);
  const waitedS = grown("firstSum");
  const requests = grown("firstCount");
  return {
    ...figures,
    tokensOutPerS: perSecond(grown("out")),
    tokensInPerS: perSecond(grown("in")),
    firstTokenS: waitedS === null || !requests ? null : waitedS / requests,
  };
}

/**
 * The port on this server where the page of a holder's or a run's engine is.
 * Null for an engine that is not read, and when that port is not known: its
 * port setting may be one of a container's own network.
 */
export function enginePortOf({
  engine,
  enginePort,
}: Pick<HostHolder, "engine" | "enginePort">): number | null {
  return engine !== null && ENGINES.has(engine) ? enginePort : null;
}

/**
 * Reads the page of an engine on this server: one GET, no redirect followed.
 * Null for any other answer than a whole page within the limits, and when the
 * signal ends it. Never rejects. Not fetch(): that would hand the request to
 * the proxy of the server's environment, also for the local address.
 */
export function fetchEnginePage(
  port: number,
  signal: AbortSignal,
  { timeoutMs = PAGE_TIMEOUT_MS, maxBytes = MAX_PAGE_BYTES }: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<string | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const finish = (page: string | null) => {
      clearTimeout(limit);
      signal.removeEventListener("abort", abandon);
      resolve(page);
      request.destroy();
    };
    const abandon = () => finish(null);
    const limit = setTimeout(abandon, timeoutMs);
    signal.addEventListener("abort", abandon);
    const request = get(
      // No agent: no connection is kept open to an engine between two reads.
      { host: "127.0.0.1", port, path: "/metrics", headers: { Accept: "text/plain" }, agent: false },
      (answer) => {
        answer.on("error", abandon);
        answer.on("close", abandon);
        if (answer.statusCode !== 200) return abandon();
        const parts: Buffer[] = [];
        let bytes = 0;
        answer.on("data", (part: Buffer) => {
          bytes += part.length;
          if (bytes > maxBytes) abandon();
          else parts.push(part);
        });
        answer.on("end", () => finish(answer.complete ? Buffer.concat(parts).toString("utf8") : null));
      },
    );
    request.on("error", abandon);
  });
}

/** How a page is fetched: its text, or null when there is none. */
export type FetchEnginePage = (port: number, signal: AbortSignal) => Promise<string | null>;

export type EngineReader = {
  /**
   * Reads the pages of these holders' engines, once each. Those without a
   * figure are left out. Null when nothing was asked, because the round before
   * has not ended, and after a stop.
   */
  read(holders: HostHolder[]): Promise<HostEngineFigures[] | null>;
  /** Abandons what is in flight; nothing is asked after it. */
  stop(): void;
};

/**
 * The ports to ask, each with the holders its page speaks for. Processes outside
 * a container with one engine and one port are the parts of that engine. Of any
 * others with one port only one can have it, and nobody knows which.
 */
function pagesToAsk(holders: HostHolder[]): Array<{ port: number; engine: string; of: HostHolder[] }> {
  const byPort = new Map<number, HostHolder[]>();
  for (const holder of holders) {
    const port = enginePortOf(holder);
    if (port !== null) byPort.set(port, [...(byPort.get(port) ?? []), holder]);
  }
  return [...byPort].flatMap(([port, of]) => {
    const engine = of[0]!.engine!;
    const one = of.length === 1 || of.every((each) => each.kind === "process" && each.engine === engine);
    return one ? [{ port, engine, of }] : [];
  });
}

export function createEngineReader({
  fetchPage = fetchEnginePage,
  now = Date.now,
  clock = () => performance.now(),
  maxWindowMs = Infinity,
}: {
  fetchPage?: FetchEnginePage;
  /** The time of day, told with the figures. */
  now?: () => number;
  /** For the time between two reads: a clock that nobody sets. */
  clock?: () => number;
  /** A previous read older than this gives no rate: its mean would not be about now. */
  maxWindowMs?: number;
} = {}): EngineReader {
  const stopping = new AbortController();
  const { signal } = stopping;
  const stopped = new Promise<null>((resolve) => {
    signal.addEventListener("abort", () => resolve(null));
  });
  let reading = false;
  /** The last good read of each holder's page. */
  const last = new Map<string, EngineRead>();

  async function readPage({ port, engine, of }: ReturnType<typeof pagesToAsk>[number]) {
    let text: string | null = null;
    try {
      text = await fetchPage(port, signal);
    } catch {
      // Not known, then.
    }
    if (signal.aborted) return [];
    const clockMs = clock();
    const atMs = now();
    const page = text === null ? null : parsePage(text, engine);
    if (!page) return [];
    return of.map(({ id }): HostEngineFigures => {
      const before = last.get(id);
      const previous = before && clockMs - before.clockMs <= maxWindowMs ? before : null;
      last.set(id, { page, clockMs });
      return { holderId: id, port, atMs, ...figuresOf(previous, { page, clockMs }) };
    });
  }

  async function round(holders: HostHolder[]): Promise<HostEngineFigures[]> {
    const here = new Set(holders.map((holder) => holder.id));
    for (const id of last.keys()) if (!here.has(id)) last.delete(id);
    const pages = pagesToAsk(holders);
    const found: HostEngineFigures[][] = pages.map(() => []);
    let next = 0;
    const work = async () => {
      while (next < pages.length && !signal.aborted) {
        const place = next++;
        found[place] = await readPage(pages[place]!);
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_AT_ONCE, pages.length) }, work));
    return found.flat();
  }

  return {
    async read(holders) {
      if (reading || signal.aborted) return null;
      reading = true;
      const ended = round(holders).finally(() => {
        reading = false;
      });
      return Promise.race([ended, stopped]);
    },
    stop: () => stopping.abort(),
  };
}
