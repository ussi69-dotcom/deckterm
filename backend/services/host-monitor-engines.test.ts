import { afterEach, describe, expect, test } from "bun:test";
import type { HostHolder } from "./host-monitor-types";
import {
  createEngineReader,
  enginePortOf,
  fetchEnginePage,
  figuresOf,
  parsePage,
} from "./host-monitor-engines";
import { createHostReadsLedger, type HostReadsLedger } from "./host-monitor-reads";

// Every page here is constructed, and every request goes to a server of the
// test's own on the local address, on a port the system picks.

const T0 = 1_800_000_000_000;

/** A vLLM page as its Python part writes it: _total on the type line, floats, _created lines. */
const VLLM_TEXT = `# HELP python_info Platform information.
# TYPE python_info gauge
python_info{implementation="CPython",version="3.12"} 1.0
# HELP vllm:num_requests_running Requests in execution batches.
# TYPE vllm:num_requests_running gauge
vllm:num_requests_running{engine="0",model_name="example-model"} 6.0
# TYPE vllm:num_requests_waiting gauge
vllm:num_requests_waiting{engine="0",model_name="example-model"} 2.0
# TYPE vllm:num_requests_waiting_by_reason gauge
vllm:num_requests_waiting_by_reason{engine="0",model_name="example-model",reason="capacity"} 2.0
# TYPE vllm:kv_cache_usage_perc gauge
vllm:kv_cache_usage_perc{engine="0",model_name="example-model"} 0.25
# TYPE vllm:prompt_tokens_total counter
vllm:prompt_tokens_total{engine="0",model_name="example-model"} 9000.0
# TYPE vllm:prompt_tokens_created gauge
vllm:prompt_tokens_created{engine="0",model_name="example-model"} 1.7e+09
# TYPE vllm:generation_tokens_total counter
vllm:generation_tokens_total{engine="0",model_name="example-model"} 4000.0
# TYPE vllm:generation_tokens_created gauge
vllm:generation_tokens_created{engine="0",model_name="example-model"} 1.7e+09
# TYPE vllm:time_to_first_token_seconds histogram
vllm:time_to_first_token_seconds_bucket{engine="0",le="0.5",model_name="example-model"} 30.0
vllm:time_to_first_token_seconds_bucket{engine="0",le="+Inf",model_name="example-model"} 40.0
vllm:time_to_first_token_seconds_count{engine="0",model_name="example-model"} 40.0
vllm:time_to_first_token_seconds_sum{engine="0",model_name="example-model"} 12.5
# TYPE vllm:time_to_first_token_seconds_created gauge
vllm:time_to_first_token_seconds_created{engine="0",model_name="example-model"} 1.7e+09
`;

/** The same figures in the OpenMetrics form: other label order, no _total on the type line, whole numbers. */
const VLLM_OPENMETRICS = `# TYPE vllm:num_requests_running gauge
vllm:num_requests_running{model_name="example-model",engine="0"} 6
# TYPE vllm:num_requests_waiting gauge
vllm:num_requests_waiting{model_name="example-model",engine="0"} 2
# TYPE vllm:kv_cache_usage_perc gauge
vllm:kv_cache_usage_perc{model_name="example-model",engine="0"} 0.25
# TYPE vllm:prompt_tokens counter
vllm:prompt_tokens_total{model_name="example-model",engine="0"} 9000
# TYPE vllm:generation_tokens counter
vllm:generation_tokens_total{model_name="example-model",engine="0"} 4000 # {trace="a"} 1 1.7e9
# TYPE vllm:time_to_first_token_seconds histogram
vllm:time_to_first_token_seconds_sum{model_name="example-model",engine="0"} 12.5
vllm:time_to_first_token_seconds_count{model_name="example-model",engine="0"} 40
vllm:time_to_first_token_seconds_bucket{le="+Inf",model_name="example-model",engine="0"} 40
# EOF
`;

const RANK = 'engine_type="unified",model_name="example-model",moe_ep_rank="0",pp_rank="0",tp_rank="0"';
const SGLANG_TEXT = `# TYPE sglang:num_running_reqs gauge
sglang:num_running_reqs{${RANK}} 5.0
# TYPE sglang:num_queue_reqs gauge
sglang:num_queue_reqs{${RANK}} 3.0
# TYPE sglang:token_usage gauge
sglang:token_usage{${RANK}} 0.5
# TYPE sglang:gen_throughput gauge
sglang:gen_throughput{${RANK}} 812.0
# TYPE sglang:realtime_tokens_total counter
sglang:realtime_tokens_total{mode="prefill_compute",${RANK}} 7000.0
sglang:realtime_tokens_total{mode="prefill_cache",${RANK}} 555.0
sglang:realtime_tokens_total{mode="decode",${RANK}} 2000.0
# TYPE sglang:generation_tokens_total counter
sglang:generation_tokens_total{engine_type="unified",model_name="example-model"} 1900.0
# TYPE sglang:time_to_first_token_seconds histogram
sglang:time_to_first_token_seconds_sum{engine_type="unified",is_streaming="true",model_name="example-model"} 4.0
sglang:time_to_first_token_seconds_sum{engine_type="unified",is_streaming="false",model_name="example-model"} 1.0
sglang:time_to_first_token_seconds_count{engine_type="unified",is_streaming="true",model_name="example-model"} 8.0
sglang:time_to_first_token_seconds_count{engine_type="unified",is_streaming="false",model_name="example-model"} 2.0
`;

/** The figures of a page, every series' number in the order of the page. */
const numbers = (text: string, engine = "vLLM") => {
  const page = parsePage(text, engine);
  return page && Object.fromEntries(Object.entries(page).map(([figure, series]) => [figure, [...series.values()]]));
};
const VLLM_NUMBERS = {
  running: [6],
  waiting: [2],
  cache: [0.25],
  out: [4000],
  in: [9000],
  firstSum: [12.5],
  firstCount: [40],
};

const NOTHING = {
  requestsRunning: null,
  requestsWaiting: null,
  tokensOutPerS: null,
  tokensInPerS: null,
  firstTokenS: null,
  cachePercent: null,
  tokensOutTotal: null,
  tokensOutGrowth: null,
};

describe("a page", () => {
  test("of vLLM gives the same numbers in both of its forms", () => {
    expect(numbers(VLLM_TEXT)).toEqual(VLLM_NUMBERS);
    expect(numbers(VLLM_OPENMETRICS)).toEqual(VLLM_NUMBERS);
    // The same series, whatever the order of its labels.
    const [text, open] = [VLLM_TEXT, VLLM_OPENMETRICS].map((page) => parsePage(page, "vLLM"));
    expect([...open!.out.keys()]).toEqual([...text!.out.keys()]);
  });

  test("of SGLang: tokens by their mode, both kinds of request in the first token's figures", () => {
    expect(numbers(SGLANG_TEXT, "SGLang")).toEqual({
      running: [5],
      waiting: [3],
      cache: [0.5],
      out: [2000],
      in: [7000],
      firstSum: [4, 1],
      firstCount: [8, 2],
    });
  });

  test("of another engine, or of an engine that is not read, gives nothing", () => {
    expect(parsePage(VLLM_TEXT, "SGLang")).toBeNull();
    expect(parsePage(SGLANG_TEXT, "vLLM")).toBeNull();
    for (const engine of ["llama.cpp", "TGI", "constructor", ""]) {
      expect(parsePage(VLLM_TEXT, engine)).toBeNull();
    }
    for (const text of ["", "\n", "<html>vllm:</html>\n", "# TYPE vllm:x gauge\n", "other 1\n"]) {
      expect(parsePage(text, "vLLM")).toBeNull();
    }
  });

  test("with the engine's prefix and none of the figures yet is a page all the same", () => {
    const page = parsePage("sglang:cache_hit_rate 0.0\n", "SGLang");
    expect(Object.values(page!).map((series) => series.size)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  test("labels may hold escaped quotes, braces, commas and spaces", () => {
    const label = String.raw`model_name="a \"b\", {c} \\",engine="0"`;
    expect(numbers(`vllm:num_requests_running{${label}} 7\n`)).toMatchObject({ running: [7] });
    // Text inside a value is no label.
    const inside = String.raw`sglang:num_running_reqs{model_name="pp_rank=\"1\"",pp_rank="0"} 4`;
    expect(numbers(`${inside}\n`, "SGLang")).toMatchObject({ running: [4] });
  });

  test("no label value leaves it", () => {
    const page = parsePage(VLLM_TEXT.replaceAll("example-model", "/srv/private/path"), "vLLM");
    const kept = JSON.stringify(Object.values(page!).map((series) => [...series]));
    expect(kept).not.toContain("private");
    expect(kept).not.toContain("engine");
  });

  test("a wanted figure that is no usable number is not a number, never left out of a sum", () => {
    for (const value of ["NaN", "+Inf", "-Inf", "-1", "0x10", "", "abc", "1_000"]) {
      const page = `vllm:num_requests_running{engine="0"} ${value}\nvllm:num_requests_running{engine="1"} 4\n`;
      expect([value, numbers(page)!.running]).toEqual([value, [NaN, 4]]);
    }
    expect(numbers('vllm:num_requests_running{engine="0} 4\n')!.running).toEqual([NaN]);
    expect(numbers(`vllm:num_requests_running{engine="${"x".repeat(20_000)}"} 4\n`)!.running).toEqual([NaN]);
    expect(numbers("vllm:num_requests_running 1.5e1 1700000000\r\n")!.running).toEqual([15]);
  });

  test("a number is looked at once, however long: a page of such lines takes no time", () => {
    const line = `vllm:num_requests_running ${"1".repeat(8_000)}x\n`;
    const page = line.repeat(250) + 'vllm:num_requests_waiting{engine="0"} 2\n';
    const started = performance.now();
    expect(numbers(page)).toMatchObject({ running: [NaN], waiting: [2] });
    expect(performance.now() - started).toBeLessThan(500);
  });

  test("a number in every form the page may use, and nothing that only looks like one", () => {
    const value = (text: string) => numbers(`vllm:num_requests_running ${text}\n`)!.running[0];
    expect(["7", "+7", "7.", ".5", "7.25", "1e3", "1E+3", "25e-1", "1.5e1"].map(value)).toEqual([
      7, 7, 7, 0.5, 7.25, 1000, 1000, 2.5, 15,
    ]);
    for (const text of [".", "+", "++7", "7..", "7.2.5", "e3", ".e3", "1e", "1e+", "1e3.5", "7x", "1e3x", "-7", "- 7"]) {
      expect([text, value(text)]).toEqual([text, NaN]);
    }
  });

  test("ends at the end mark", () => {
    expect(numbers(VLLM_OPENMETRICS + 'vllm:num_requests_running{engine="1"} 9\n')).toEqual(VLLM_NUMBERS);
    expect(numbers(VLLM_OPENMETRICS.trimEnd())).toEqual(VLLM_NUMBERS);
  });

  test("that was cut gives nothing: what is missing is not known", () => {
    for (const cut of [1, 20, 700]) {
      expect(parsePage(VLLM_TEXT.slice(0, -cut), "vLLM")).toBeNull();
    }
  });

  test("a thousand unwanted lines do not matter", () => {
    const more = Array.from({ length: 1_000 }, (_, i) => `vllm:other_bucket{le="${i}"} ${i}\n`).join("");
    expect(numbers(more + VLLM_TEXT)).toEqual(VLLM_NUMBERS);
  });

  test("too many lines or too many series give nothing, and soon", () => {
    const started = performance.now();
    expect(parsePage("\n".repeat(2 * 1024 * 1024) + VLLM_TEXT, "vLLM")).toBeNull();
    const many = Array.from({ length: 20_000 }, (_, i) => `vllm:num_requests_running{e="${i}"} 1\n`);
    expect(parsePage(many.join(""), "vLLM")).toBeNull();
    expect(parsePage(`vllm:num_requests_running{${'a="'.repeat(500_000)}\n`, "vLLM")).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("SGLang's ranks and priorities", () => {
  const line = (name: string, labels: string, value: number) => `sglang:${name}{${labels}} ${value}\n`;

  test("a pipeline of more than one stage has no figures", () => {
    const second = RANK.replace('pp_rank="0"', 'pp_rank="1"');
    expect(parsePage(SGLANG_TEXT + line("num_running_reqs", second, 5), "SGLang")).toBeNull();
    // On any of its lines, wanted or not.
    expect(parsePage(SGLANG_TEXT + line("cache_hit_rate", second, 0), "SGLang")).toBeNull();
  });

  test("the total stands under the empty priority; its parts are not added to it", () => {
    const page =
      line("num_queue_reqs", 'priority="",tp_rank="0"', 5) +
      line("num_queue_reqs", 'priority="1",tp_rank="0"', 3) +
      line("num_queue_reqs", 'priority="2",tp_rank="0"', 2);
    expect(numbers(page, "SGLang")!.waiting).toEqual([5]);
    // A request's own priority on the first token's figures is a part of the whole.
    const first =
      line("time_to_first_token_seconds_count", 'priority="1"', 3) +
      line("time_to_first_token_seconds_count", 'priority="2"', 2);
    expect(numbers(first, "SGLang")!.firstCount).toEqual([3, 2]);
  });

  test("ranks that tell of the same work count once, groups with work of their own each", () => {
    const decode = (labels: string, value: number) => line("realtime_tokens_total", `mode="decode",${labels}`, value);
    const page =
      decode('dp_rank="0",moe_ep_rank="0",tp_rank="0"', 100) +
      decode('dp_rank="0",moe_ep_rank="1",tp_rank="1"', 100) +
      decode('dp_rank="1",moe_ep_rank="2",tp_rank="2"', 40);
    expect(numbers(page, "SGLang")!.out).toEqual([100, 40]);
  });

  test("of ranks that differ the highest counts, whoever comes first; one without a usable number makes it unknown", () => {
    const rank = (tp: number, value: string) => `sglang:num_running_reqs{tp_rank="${tp}"} ${value}\n`;
    const running = (...values: string[]) => numbers(values.map((value, tp) => rank(tp, value)).join(""), "SGLang")!.running;
    expect(running("100", "97")).toEqual([100]);
    expect(running("97", "100")).toEqual([100]);
    expect(running("NaN", "100")).toEqual([NaN]);
    expect(running("100", "NaN", "3")).toEqual([NaN]);
  });
});

describe("two reads", () => {
  const vllm = (lines: Record<string, number>) =>
    parsePage(Object.entries(lines).map(([series, value]) => `vllm:${series} ${value}\n`).join(""), "vLLM")!;
  const at = (clockMs: number, lines: Record<string, number>) => ({ clockMs, page: vllm(lines) });
  const rates = (...reads: [ReturnType<typeof at>, ReturnType<typeof at>]) => {
    const { tokensOutPerS, tokensInPerS, firstTokenS } = figuresOf(...reads);
    return [tokensOutPerS, tokensInPerS, firstTokenS];
  };
  const FIRST = {
    generation_tokens_total: 4000,
    prompt_tokens_total: 9000,
    time_to_first_token_seconds_sum: 12,
    time_to_first_token_seconds_count: 40,
  };

  test("give rates over the time that was measured between them", () => {
    const second = {
      generation_tokens_total: 6500,
      prompt_tokens_total: 9100,
      time_to_first_token_seconds_sum: 14,
      time_to_first_token_seconds_count: 48,
    };
    expect(rates(at(1_000, FIRST), at(11_000, second))).toEqual([250, 10, 0.25]);
    expect(rates(at(1_000, FIRST), at(26_000, second))).toEqual([100, 4, 0.25]);
  });

  test("the first one has what is true at once, and no rate", () => {
    const page = parsePage(VLLM_TEXT, "vLLM")!;
    expect(figuresOf(null, { page, clockMs: 0 })).toEqual({
      ...NOTHING,
      requestsRunning: 6,
      requestsWaiting: 2,
      cachePercent: 25,
      tokensOutTotal: 4000,
    });
  });

  test("the count of written tokens is the newest read's, over all series, also after a restart", () => {
    const total = (lines: Record<string, number>) => figuresOf(at(0, FIRST), at(10_000, lines)).tokensOutTotal;
    expect(total({ ...FIRST, generation_tokens_total: 100 })).toBe(100);
    expect(total({ 'generation_tokens_total{engine="0"}': 100, 'generation_tokens_total{engine="1"}': 40 })).toBe(140);
    expect(total({ 'generation_tokens_total{engine="0"}': 100, 'generation_tokens_total{engine="1"}': NaN })).toBeNull();
    expect(total({ prompt_tokens_total: 5 })).toBeNull();
    expect(total({ generation_tokens_total: 0 })).toBe(0);
  });

  test("what the count of written tokens grew by is worked out series by series, also over a restart", () => {
    const series = (values: number[]) => ({
      ...FIRST,
      generation_tokens_total: 0,
      ...Object.fromEntries(values.map((value, i) => [`generation_tokens_total{engine="${i}"}`, value])),
    });
    const growth = (before: number[], after: number[], ms = 10_000) =>
      figuresOf(at(0, series(before)), at(ms, series(after))).tokensOutGrowth;
    expect(growth([100, 1000], [160, 1040])).toBe(100);
    // One of two that was started again counts its whole new value, the other its difference.
    expect(growth([100, 1000], [110, 5])).toBe(15);
    expect(growth([100, 100], [250, 10])).toBe(160);
    // One that is new, and one that is gone.
    expect(growth([100], [130, 40])).toBe(70);
    expect(growth([100, 1000], [130])).toBe(30);
    expect(growth([100], [100])).toBe(0);
    for (const [before, after] of [[[NaN], [100]], [[100], [NaN]], [[100, 5], [130, NaN]]] as const) {
      expect(growth([...before], [...after])).toBeNull();
    }
    // It is no rate: the time between the reads does not matter to it.
    expect(growth([100], [130], 0)).toBe(30);
    expect(figuresOf(null, at(0, series([100]))).tokensOutGrowth).toBeNull();
    expect(figuresOf(at(0, FIRST), at(1, { prompt_tokens_total: 5 })).tokensOutGrowth).toBeNull();
  });

  test("a counter that went down: the engine was started again, the window has no value", () => {
    expect(rates(at(0, FIRST), at(10_000, { ...FIRST, generation_tokens_total: 100 }))).toEqual([null, null, null]);
    // Also when the other counters have passed their old value already.
    expect(
      rates(at(0, FIRST), at(10_000, { ...FIRST, prompt_tokens_total: 1, generation_tokens_total: 9_999 })),
    ).toEqual([null, null, null]);
  });

  test("and so has one in which a series is gone", () => {
    const two = { ...FIRST, 'generation_tokens_total{engine="1"}': 5 };
    expect(rates(at(0, two), at(10_000, { ...FIRST, generation_tokens_total: 9_000 }))).toEqual([null, null, null]);
  });

  test("a restart is seen in one series, also when the sum over all went up", () => {
    const before = { 'generation_tokens_total{engine="0"}': 100, 'generation_tokens_total{engine="1"}': 50 };
    const after = { 'generation_tokens_total{engine="0"}': 900, 'generation_tokens_total{engine="1"}': 10 };
    expect(rates(at(0, before), at(10_000, after))[0]).toBeNull();
  });

  test("a series that appeared counts from zero, and the series are added up", () => {
    const before = { 'generation_tokens_total{engine="0"}': 100 };
    const after = { 'generation_tokens_total{engine="0"}': 160, 'generation_tokens_total{engine="1"}': 40 };
    expect(rates(at(0, before), at(10_000, after))[0]).toBe(10);
  });

  test("no request in the window: rates of zero, and no time to the first token", () => {
    expect(rates(at(0, FIRST), at(10_000, FIRST))).toEqual([0, 0, null]);
  });

  test("a figure the page does not have is not known, and the others are", () => {
    expect(rates(at(0, { generation_tokens_total: 1 }), at(1_000, { generation_tokens_total: 3 }))).toEqual([
      2,
      null,
      null,
    ]);
    const unusable = { ...FIRST, generation_tokens_total: NaN };
    expect(rates(at(0, FIRST), at(10_000, unusable))).toEqual([null, 0, null]);
    expect(rates(at(0, unusable), at(10_000, FIRST))).toEqual([null, 0, null]);
  });

  test("a clock that did not go on gives no rate", () => {
    const more = { ...FIRST, generation_tokens_total: 5_000 };
    expect(rates(at(5_000, FIRST), at(5_000, more))).toEqual([null, null, null]);
    expect(rates(at(5_000, FIRST), at(4_000, more))).toEqual([null, null, null]);
  });

  test("several engines behind one page: requests added up, the fullest cache", () => {
    const both = at(0, {
      'num_requests_running{engine="0"}': 4,
      'num_requests_running{engine="1"}': 3,
      'num_requests_waiting{engine="0"}': 0,
      'num_requests_waiting{engine="1"}': 2,
      'kv_cache_usage_perc{engine="0"}': 0.25,
      'kv_cache_usage_perc{engine="1"}': 0.75,
    });
    expect(figuresOf(null, both)).toEqual({ ...NOTHING, requestsRunning: 7, requestsWaiting: 2, cachePercent: 75 });
    const one = at(0, { 'num_requests_running{engine="0"}': 4, 'num_requests_running{engine="1"}': NaN });
    expect(figuresOf(null, one).requestsRunning).toBeNull();
  });

  test("numbers too large to add up are not known", () => {
    const huge = at(0, { 'num_requests_running{e="0"}': 1.7e308, 'num_requests_running{e="1"}': 1.7e308 });
    expect(figuresOf(null, huge).requestsRunning).toBeNull();
  });
});

/** What its command line says of a port is another one: that says nothing of this server. */
const holder = (id: string, enginePort: number | null, over: Partial<HostHolder> = {}): HostHolder => ({
  id,
  kind: "container",
  container: id.slice(2),
  account: "root",
  own: false,
  startedAtS: null,
  engine: "vLLM",
  model: "example-org/example-model",
  program: "vllm",
  settings: [{ name: "port", value: "8999" }],
  enginePort,
  enginePage: true,
  cards: [{ index: 0, memoryUsedBytes: 1, processes: 1 }],
  ...over,
});

test("the port of an engine that is read is the one on this server, never its setting", () => {
  const port = (enginePort: number | null, engine: string | null = "vLLM") =>
    enginePortOf(holder("c:a", enginePort, { engine }));
  expect(port(8000)).toBe(8000);
  expect(port(8000, "SGLang")).toBe(8000);
  expect(port(null)).toBeNull();
  for (const engine of ["llama.cpp", "TGI", "Ollama", "toString", null]) {
    expect([engine, port(8000, engine)]).toEqual([engine, null]);
  }
});

describe("the reader", () => {
  /** Pages by port; every request is remembered and answered by hand, or at once from pages. */
  function harness(pages: Record<number, string | null | (() => string)> = {}, opts: { maxWindowMs?: number; roundMs?: number; ledger?: HostReadsLedger } = {}) {
    let clockMs = 0;
    let nowMs = T0;
    const asked: number[] = [];
    const signals: AbortSignal[] = [];
    const open = new Map<number, { signal: AbortSignal; answer: (page: string | null) => void }>();
    let most = 0;
    const reader = createEngineReader({
      now: () => nowMs,
      clock: () => clockMs,
      ...opts,
      fetchPage: (port, signal) => {
        asked.push(port);
        signals.push(signal);
        if (port in pages) {
          const page = pages[port]!;
          return Promise.resolve(typeof page === "function" ? page() : page);
        }
        return new Promise((resolve) => {
          open.set(port, {
            signal,
            answer: (page) => {
              open.delete(port);
              resolve(page);
            },
          });
          most = Math.max(most, open.size);
        });
      },
    });
    return {
      reader,
      asked,
      signals,
      open,
      most: () => most,
      /** The clock that does not jump, and the time of day, which may. */
      pass(ms: number, dayMs = ms) {
        clockMs += ms;
        nowMs += dayMs;
      },
    };
  }
  const tokens = (count: number) => `vllm:generation_tokens_total{engine="0"} ${count}\n`;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  test("asks each engine's page and works out the rates from its last read", async () => {
    let count = 1000;
    const h = harness({ 8000: () => tokens(count), 8001: SGLANG_TEXT });
    const list = [holder("c:a", 8000), holder("c:b", 8001, { engine: "SGLang" })];
    expect(await h.reader.read(list)).toEqual([
      { ...NOTHING, holderId: "c:a", port: 8000, atMs: T0, tokensOutTotal: 1000 },
      {
        ...NOTHING,
        holderId: "c:b",
        port: 8001,
        atMs: T0,
        requestsRunning: 5,
        requestsWaiting: 3,
        cachePercent: 50,
        tokensOutTotal: 2000,
      },
    ]);
    count = 4000;
    // The time of day was set back meanwhile: that changes no rate.
    h.pass(15_000, -3_600_000);
    expect(await h.reader.read(list)).toMatchObject([
      { holderId: "c:a", atMs: T0 - 3_600_000, tokensOutPerS: 200 },
      { holderId: "c:b", tokensOutPerS: 0 },
    ]);
    expect(h.asked).toEqual([8000, 8001, 8000, 8001]);
  });

  test("asks nothing of an engine outside the table, or whose port on this server is not known", async () => {
    const h = harness({ 8000: VLLM_TEXT });
    expect(
      await h.reader.read([
        holder("c:a", 8000, { engine: "llama.cpp" }),
        holder("c:b", 8000, { engine: null }),
        holder("c:c", null),
      ]),
    ).toEqual([]);
    expect(await h.reader.read([])).toEqual([]);
    expect(h.asked).toEqual([]);
  });

  test("a page that cannot be read or is another engine's leaves out that engine only", async () => {
    const h = harness({
      8000: null,
      8001: SGLANG_TEXT,
      8002: () => {
        throw new Error("broken");
      },
      8003: VLLM_TEXT,
    });
    const list = [8000, 8001, 8002, 8003].map((port) => holder(`c:${port}`, port));
    expect(await h.reader.read(list)).toMatchObject([{ holderId: "c:8003", requestsRunning: 6 }]);
  });

  test("a read that failed in between makes the window longer, up to its limit", async () => {
    let page: string | null = tokens(1000);
    const h = harness({ 8000: () => page! }, { maxWindowMs: 45_000 });
    const list = [holder("c:a", 8000)];
    const next = async (ms: number, answer: string | null) => {
      h.pass(ms);
      page = answer;
      return (await h.reader.read(list))?.map((each) => each.tokensOutPerS);
    };
    await next(0, tokens(1000));
    expect(await next(15_000, null)).toEqual([]);
    expect(await next(15_000, tokens(4000))).toEqual([100]);
    // Longer than that, the mean would say nothing about now.
    expect(await next(45_001, tokens(9000))).toEqual([null]);
    expect(await next(10_000, tokens(9500))).toEqual([50]);
  });

  test("what a count grew by is told from the last read, however long ago that was", async () => {
    let count = 1000;
    const h = harness({ 8000: () => tokens(count) }, { maxWindowMs: 45_000 });
    const list = [holder("c:a", 8000)];
    await h.reader.read(list);
    h.pass(600_000);
    count = 40;
    expect(await h.reader.read(list)).toMatchObject([{ tokensOutPerS: null, tokensOutTotal: 40, tokensOutGrowth: 40 }]);
  });

  test("forgets a holder that is gone, and never mixes two that follow each other on one port", async () => {
    let count = 1000;
    const h = harness({ 8000: () => tokens(count) });
    const rate = async (...list: HostHolder[]) => {
      h.pass(10_000);
      count += 1000;
      return (await h.reader.read(list))!.map((each) => each.tokensOutPerS);
    };
    expect(await rate(holder("c:a", 8000))).toEqual([null]);
    expect(await rate(holder("c:a", 8000))).toEqual([100]);
    expect(await rate(holder("c:b", 8000))).toEqual([null]);
    expect(await rate(holder("c:a", 8000))).toEqual([null]);
  });

  describe("the processes of one engine share its page", () => {
    const process = (id: string, port = 8000) => holder(id, port, { kind: "process", container: null });
    function shared() {
      let count = 1000;
      const h = harness({ 8000: () => tokens(count), 8001: () => tokens(count) });
      const rates = async (...list: HostHolder[]) => {
        h.pass(10_000);
        count += 1000;
        return (await h.reader.read(list))!.map((each) => [each.holderId, each.tokensOutPerS, each.tokensOutTotal]);
      };
      return { ...h, rates };
    }

    test("it is asked for once, and each is told the same figures", async () => {
      const h = shared();
      expect(await h.rates(process("p:1:1"), process("p:2:1"))).toEqual([["p:1:1", null, 2000], ["p:2:1", null, 2000]]);
      // Whatever their order in the list.
      expect(await h.rates(process("p:2:1"), process("p:1:1"))).toEqual([["p:1:1", 100, 3000], ["p:2:1", 100, 3000]]);
      expect(h.asked).toEqual([8000, 8000]);
    });

    test("one that joins or leaves makes the read a first one for all of them", async () => {
      const h = shared();
      await h.rates(process("p:1:1"));
      expect(await h.rates(process("p:1:1"))).toEqual([["p:1:1", 100, 3000]]);
      expect(await h.rates(process("p:1:1"), process("p:2:1"))).toEqual([["p:1:1", null, 4000], ["p:2:1", null, 4000]]);
      expect(await h.rates(process("p:1:1"), process("p:2:1"))).toEqual([["p:1:1", 100, 5000], ["p:2:1", 100, 5000]]);
      expect(await h.rates(process("p:2:1"))).toEqual([["p:2:1", null, 6000]]);
    });

    test("a holder seen on another port starts anew there, and again when it comes back", async () => {
      const h = shared();
      await h.rates(process("p:1:1"));
      expect(await h.rates(process("p:1:1", 8001))).toEqual([["p:1:1", null, 3000]]);
      expect(await h.rates(process("p:1:1", 8001))).toEqual([["p:1:1", 100, 4000]]);
      expect(await h.rates(process("p:1:1"))).toEqual([["p:1:1", null, 5000]]);
    });

    test("and so does one whose port was somebody else's too meanwhile", async () => {
      const h = shared();
      await h.rates(holder("c:a", 8000));
      expect(await h.rates(holder("c:a", 8000), holder("c:b", 8000))).toEqual([]);
      expect(await h.rates(holder("c:a", 8000))).toEqual([["c:a", null, 4000]]);
    });
  });

  test("a port that an engine shares with one that is not read is not asked at all", async () => {
    const h = harness({ 8000: VLLM_TEXT });
    for (const kind of ["container", "process"] as const) {
      const both = [holder("x:1", 8000, { kind }), holder("x:2", 8000, { kind, engine: "llama.cpp" })];
      expect(await h.reader.read(both)).toEqual([]);
      expect(await h.reader.read(both.reverse())).toEqual([]);
    }
    expect(h.asked).toEqual([]);
  });

  test("it says whose page was asked and did not come, and of no other holder", async () => {
    const h = harness({ 8000: VLLM_TEXT, 8001: null, 8002: "<html>", 8003: null, 8005: null });
    const process = (id: string) => holder(id, 8005, { kind: "process", container: null });
    await h.reader.read([
      holder("c:good", 8000), holder("c:silent", 8001), holder("c:other", 8002),
      holder("c:one", 8003), holder("c:two", 8003), holder("c:noport", null),
      holder("c:nopage", 8004, { engine: "SGLang", enginePage: false }), process("p:1:1"), process("p:2:1"),
    ]);
    expect(h.reader.unanswered()).toEqual(["c:silent", "p:1:1", "p:2:1"]);
    await h.reader.read([holder("c:good", 8000)]);
    expect(h.reader.unanswered()).toEqual([]);
  });

  test("nor is one whose page the end of the round took away told so", async () => {
    const h = harness({}, { roundMs: 20 });
    expect(await h.reader.read([holder("c:a", 8000)])).toEqual([]);
    expect(h.reader.unanswered()).toEqual([]);
  });

  test("nor one that is shared with an engine whose command line rules out a page", async () => {
    const h = harness({ 8000: VLLM_TEXT, 8001: SGLANG_TEXT });
    const process = (id: string, over: Partial<HostHolder>) => holder(id, 8000, { kind: "process", container: null, ...over });
    const without = { engine: "SGLang", enginePage: false };
    expect(await h.reader.read([holder("c:a", 8000), holder("c:b", 8000, without)])).toEqual([]);
    expect(await h.reader.read([process("p:1:1", {}), process("p:2:1", without)])).toEqual([]);
    expect(await h.reader.read([process("p:1:1", { engine: "SGLang" }), process("p:2:1", without)])).toEqual([]);
    expect(await h.reader.read([holder("c:b", 8001, without)])).toEqual([]);
    expect(h.asked).toEqual([]);
    expect(await h.reader.read([holder("c:b", 8001, { engine: "SGLang" })])).toHaveLength(1);
    expect(h.asked).toEqual([8001]);
  });

  test("any other two with one port: whose page it is is not known", async () => {
    const h = harness({ 8000: VLLM_TEXT, 8001: VLLM_TEXT });
    const list = [holder("c:a", 8000), holder("c:b", 8000), holder("c:c", 8001)];
    expect((await h.reader.read(list))!.map((each) => each.holderId)).toEqual(["c:c"]);
    expect(h.asked).toEqual([8001]);
    const process = (id: string, engine: string) => holder(id, 8000, { kind: "process", container: null, engine });
    expect(await h.reader.read([holder("c:a", 8000), process("p:1:1", "vLLM")])).toEqual([]);
    expect(await h.reader.read([process("p:1:1", "vLLM"), process("p:2:1", "SGLang")])).toEqual([]);
    expect(h.asked).toEqual([8001]);
  });

  test("never more than eight at once, and all in the end", async () => {
    const h = harness();
    const list = Array.from({ length: 20 }, (_, i) => holder(`c:${i}`, 9000 + i));
    const reading = h.reader.read(list);
    await settle();
    expect(h.open.size).toBe(8);
    while (h.open.size > 0) {
      [...h.open.values()][0]!.answer(VLLM_TEXT);
      await settle();
    }
    expect(await reading).toHaveLength(20);
    expect(h.most()).toBe(8);
  });

  test("a new list ends the round that is under way: its requests are abandoned, and what it had queued is never asked", async () => {
    const h = harness();
    const first = h.reader.read(Array.from({ length: 12 }, (_, i) => holder(`c:${i}`, 9000 + i)));
    await settle();
    const requests = [...h.open.values()];
    expect(requests).toHaveLength(8);
    const second = h.reader.read([holder("c:0", 9000)]);
    expect(requests.every(({ signal }) => signal.aborted)).toBe(true);
    // At once, also when a request does not let go.
    expect(await first).toBeNull();
    for (const { answer } of requests) answer(VLLM_TEXT);
    await settle();
    expect(h.asked).toEqual([9000, 9001, 9002, 9003, 9004, 9005, 9006, 9007, 9000]);
    expect(h.signals.at(-1)!.aborted).toBe(false);
    h.reader.stop();
    expect(await second).toBeNull();
  });

  test("nothing of a round that a new list ended is kept as the read before", async () => {
    let count = 1000;
    const pages: Record<number, string | (() => string)> = { 9000: () => tokens(count), 9001: tokens(7) };
    const h = harness(pages);
    const list = [holder("c:a", 9000), holder("c:b", 9001)];
    await h.reader.read(list);
    // This one reads the first page and waits for the second.
    delete pages[9001];
    h.pass(10_000);
    count = 1200;
    const ended = h.reader.read(list);
    await settle();
    pages[9001] = tokens(7);
    h.pass(10_000);
    count = 3000;
    expect(await h.reader.read(list)).toMatchObject([{ tokensOutPerS: 100, tokensOutGrowth: 2000 }, {}]);
    expect(await ended).toBeNull();
    expect(h.asked).toHaveLength(6);
  });

  test("a holder that joined a port for one list and left again leaves no rate across that change", async () => {
    let count = 1000;
    const pages: Record<number, () => string> = { 8000: () => tokens(count) };
    const h = harness(pages);
    const [one, two] = ["p:1:1", "p:2:1"].map((id) => holder(id, 8000, { kind: "process", container: null }));
    const next = (...list: HostHolder[]) => {
      h.pass(5_000);
      count += 500;
      return h.reader.read(list);
    };
    await next(one!);
    expect(await next(one!)).toMatchObject([{ tokensOutPerS: 100 }]);
    // Both lists come while a page is waited for.
    const { 8000: page } = pages;
    delete pages[8000];
    const under = [next(one!), next(one!, two!)];
    pages[8000] = page!;
    expect(await next(one!)).toMatchObject([{ tokensOutPerS: null, tokensOutGrowth: null }]);
    expect(await Promise.all(under)).toEqual([null, null]);
    expect(await next(one!)).toMatchObject([{ tokensOutPerS: 100 }]);
  });

  test("a round can be abandoned without a new list; the reads before stay as they were", async () => {
    const pages: Record<number, string> = { 8000: tokens(1000) };
    const h = harness(pages);
    const list = [holder("c:a", 8000)];
    await h.reader.read(list);
    delete pages[8000];
    const reading = h.reader.read(list);
    await settle();
    h.reader.abandon();
    expect(h.signals.at(-1)!.aborted).toBe(true);
    expect(await reading).toBeNull();
    pages[8000] = tokens(4000);
    h.pass(30_000);
    expect(await h.reader.read(list)).toMatchObject([{ tokensOutPerS: 100 }]);
  });

  test("a round that was cut is followed by one that starts behind the last page asked: none waits for ever", async () => {
    // Twenty that never answer in front of the one that does.
    const h = harness({ 9020: tokens(5) }, { roundMs: 20 });
    const list = Array.from({ length: 21 }, (_, i) => holder(`c:${i}`, 9000 + i));
    const read: string[][] = [];
    const asked: number[][] = [];
    for (let i = 0; i < 3; i++) {
      h.asked.length = 0;
      // The order of the list says nothing.
      read.push((await h.reader.read(i === 1 ? [...list].reverse() : list))!.map((each) => each.holderId));
      asked.push([...h.asked]);
    }
    const ports = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    // Eight at once; behind the last port the first ones follow.
    expect(asked).toEqual([ports(9000, 9007), ports(9008, 9015), [...ports(9016, 9020), ...ports(9000, 9003)]]);
    expect(read).toEqual([[], [], ["c:20"]]);
  });

  test("a round ends by itself: nothing more is asked, what is under way is abandoned, what was read counts", async () => {
    const h = harness({ 9000: tokens(1000) }, { roundMs: 40 });
    const list = Array.from({ length: 20 }, (_, i) => holder(`c:${i}`, 9000 + i));
    const started = performance.now();
    // Also when a request does not let go.
    expect((await h.reader.read(list))!.map((each) => each.holderId)).toEqual(["c:0"]);
    expect(performance.now() - started).toBeGreaterThanOrEqual(35);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(h.asked).toHaveLength(9);
    const abandoned = [...h.open.values()];
    expect(abandoned.map(({ signal }) => signal.aborted)).toEqual(Array(8).fill(true));
    // An answer that comes after all is not taken, and nothing follows it.
    for (const { answer } of abandoned) answer(tokens(5));
    await settle();
    expect(h.asked).toHaveLength(9);
    // The next round is one like any other; only the page that was read has a read before.
    h.pass(10_000);
    const next = h.reader.read(list.slice(0, 2));
    await settle();
    h.open.get(9001)!.answer(tokens(7));
    expect((await next)!.map((each) => each.tokensOutPerS)).toEqual([0, null]);
    h.reader.stop();
  });

  test("a round that ended leaves nothing behind that a later stop would reach", async () => {
    const h = harness({ 8000: VLLM_TEXT });
    for (let i = 0; i < 3_000; i++) await h.reader.read([holder("c:a", 8000)]);
    const last = h.reader.read([holder("c:b", 8001)]);
    await settle();
    // Each round has a signal of its own, so nothing is added to one that lives longer.
    expect(new Set(h.signals).size).toBe(3_001);
    h.reader.stop();
    expect(await last).toBeNull();
    expect(h.signals.flatMap(({ aborted }, i) => (aborted ? [i] : []))).toEqual([3_000]);
  });

  describe("what is counted", () => {
    test("one read for each request; no page, another engine's page and an error are failures", async () => {
      const ledger = createHostReadsLedger();
      const h = harness({ 8000: VLLM_TEXT, 8001: null, 8002: SGLANG_TEXT }, { ledger });
      const list = [holder("c:a", 8000), holder("c:b", 8001), holder("c:c", 8002), holder("c:d", 8003, { engine: "TGI" })];
      expect(await h.reader.read(list)).toHaveLength(1);
      expect(h.asked).toEqual([8000, 8001, 8002]);
      expect(ledger.of("engines")).toMatchObject({ times: 3, failures: 2, open: 0 });
      const broken = createEngineReader({ ledger, fetchPage: () => Promise.reject(new Error("refused")) });
      expect(await broken.read([holder("c:a", 8000)])).toEqual([]);
      expect(ledger.of("engines")).toMatchObject({ times: 4, failures: 3, open: 0 });
      await h.reader.read([]);
      expect(ledger.of("engines").times).toBe(4);
    });

    test("a request that a pause or a newer list ends is no failure, and is open until it lets go", async () => {
      const ledger = createHostReadsLedger();
      const h = harness({}, { ledger });
      const first = h.reader.read([holder("c:a", 9000)]);
      await settle();
      expect(ledger.of("engines")).toMatchObject({ times: 0, open: 1 });
      const second = h.reader.read([holder("c:b", 9001)]);
      expect(await first).toBeNull();
      h.reader.stop();
      expect(await second).toBeNull();
      expect(ledger.of("engines")).toMatchObject({ times: 0, open: 2 });
      for (const { answer } of [...h.open.values()]) answer(null);
      await settle();
      // Counted, and no word about the state of the engines: the round was cut short.
      expect(ledger.of("engines")).toMatchObject({ times: 2, failures: 0, open: 0, lastOutcome: null, failingSinceMs: null });
    });

    test("one that the end of its round finds under way has failed, once", async () => {
      const ledger = createHostReadsLedger();
      const h = harness({ 9000: tokens(5) }, { roundMs: 20, ledger });
      expect(await h.reader.read([holder("c:a", 9000), holder("c:b", 9001)])).toHaveLength(1);
      expect(ledger.of("engines")).toMatchObject({ times: 2, failures: 1, open: 1 });
      h.open.get(9001)!.answer(tokens(7));
      await settle();
      expect(ledger.of("engines")).toMatchObject({ times: 2, failures: 1, open: 0 });
    });

    test("the state is that of the whole round, whichever engine answers last, and stays when a round asks nothing", async () => {
      let nowMs = T0;
      const ledger = createHostReadsLedger({ now: () => nowMs });
      const h = harness({}, { ledger });
      const round = async (...answers: Array<[port: number, page: string | null]>) => {
        nowMs += 15_000;
        const reading = h.reader.read([holder("c:a", 9000), holder("c:b", 9001)]);
        for (const [port, page] of answers) {
          h.open.get(port)!.answer(page);
          await settle();
        }
        await reading;
        return ledger.of("engines");
      };
      const failing = { failingSinceMs: T0 + 15_000, lastOutcome: "failed" };
      expect(await round([9000, tokens(1)], [9001, null])).toMatchObject({ times: 2, failures: 1, ...failing });
      expect(await round([9001, null], [9000, tokens(2)])).toMatchObject({ times: 4, failures: 2, ...failing });
      expect(await round([9000, tokens(3)], [9001, null])).toMatchObject({ times: 6, failures: 3, ...failing });
      const good = { failingSinceMs: null, lastOutcome: "whole" };
      expect(await round([9001, tokens(1)], [9000, tokens(4)])).toMatchObject({ times: 8, failures: 3, ...good });
      const again = { times: 10, failures: 5, failingSinceMs: T0 + 75_000, lastOutcome: "failed" };
      expect(await round([9001, null], [9000, null])).toMatchObject(again);
      // Then no engine is left to ask: that is no word about the last answers, which failed.
      await h.reader.read([]);
      expect(ledger.of("engines")).toMatchObject(again);
    });
  });

  test("a stop abandons what is in flight, and nothing starts after it", async () => {
    const h = harness();
    const list = Array.from({ length: 12 }, (_, i) => holder(`c:${i}`, 9000 + i));
    const reading = h.reader.read(list);
    await settle();
    const requests = [...h.open.values()];
    expect(requests).toHaveLength(8);
    h.reader.stop();
    expect(requests.every(({ signal }) => signal.aborted)).toBe(true);
    // At once, also when a request does not let go.
    expect(await reading).toBeNull();
    for (const { answer } of requests) answer(VLLM_TEXT);
    await settle();
    expect(h.asked).toHaveLength(8);
    expect(await h.reader.read(list)).toBeNull();
    expect(h.asked).toHaveLength(8);
  });
});

describe("the request", () => {
  type Socket = import("bun").Socket<{ text: string }>;
  const servers: Array<{ stop: (closeActive?: boolean) => void }> = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
  });

  /** A server that answers in raw bytes, so that the test sees and says exactly what goes over the wire. */
  function standIn(answer: (socket: Socket) => void) {
    const requests: string[] = [];
    let closed = 0;
    const server = Bun.listen<{ text: string }>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open: (socket) => {
          socket.data = { text: "" };
        },
        data: (socket, bytes) => {
          socket.data.text += bytes.toString("latin1");
          if (!socket.data.text.endsWith("\r\n\r\n")) return;
          requests.push(socket.data.text);
          answer(socket);
        },
        close: () => {
          closed++;
        },
      },
    });
    servers.push(server);
    return { port: server.port, requests, closed: () => closed };
  }
  const head = (status: string, headers = "") => `HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\n${headers}\r\n`;
  const page = (body: string) => (socket: Socket) =>
    void socket.end(head("200 OK", `Content-Length: ${body.length}\r\nConnection: close\r\n`) + body);
  const ask = (port: number, limits?: Parameters<typeof fetchEnginePage>[2]) =>
    fetchEnginePage(port, new AbortController().signal, limits);

  test("is one GET of /metrics that says only what it wants", async () => {
    const server = standIn(page(VLLM_TEXT));
    expect(await ask(server.port)).toBe(VLLM_TEXT);
    expect(server.requests).toHaveLength(1);
    const [first, ...headers] = server.requests[0]!.trimEnd().split("\r\n");
    expect(first).toBe("GET /metrics HTTP/1.1");
    const sent = new Map(headers.map((line) => [line.split(":", 1)[0]!.toLowerCase(), line.replace(/^[^:]*:\s*/, "")]));
    expect(sent.get("accept")).toBe("text/plain");
    expect(sent.get("host")).toBe(`127.0.0.1:${server.port}`);
    // The rest may only be how the connection is handled: no key, no cookie, no name.
    expect([...sent.keys()].filter((name) => !["accept", "host", "connection"].includes(name))).toEqual([]);
  });

  test("goes straight to the local address, whatever proxy the server's environment names", async () => {
    const proxy = standIn(page("from the proxy\n"));
    const engine = standIn(page(VLLM_TEXT));
    const url = `http://127.0.0.1:${proxy.port}`;
    const module = JSON.stringify(new URL("./host-monitor-engines.ts", import.meta.url).pathname);
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { fetchEnginePage } = await import(${module});
         console.log((await fetchEnginePage(${engine.port}, new AbortController().signal))?.length);`,
      ],
      {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, HTTP_PROXY: url, http_proxy: url, ALL_PROXY: url },
        stdout: "pipe",
      },
    );
    expect((await new Response(child.stdout).text()).trim()).toBe(String(VLLM_TEXT.length));
    expect(proxy.requests).toEqual([]);
    expect(engine.requests).toHaveLength(1);
  });

  test("an answer other than 200 is no page, and a redirect is not followed", async () => {
    const target = standIn(page(VLLM_TEXT));
    for (const answer of [
      head("302 Found", `Location: http://127.0.0.1:${target.port}/metrics\r\nContent-Length: 0\r\n`),
      head("307 Temporary Redirect", `Location: http://127.0.0.1:${target.port}/metrics\r\nContent-Length: 0\r\n`),
      head("401 Unauthorized", `Content-Length: ${VLLM_TEXT.length}\r\n`) + VLLM_TEXT,
      head("503 Service Unavailable", "Content-Length: 0\r\n"),
    ]) {
      const server = standIn((socket) => void socket.end(answer));
      expect(await ask(server.port)).toBeNull();
      expect(server.requests).toHaveLength(1);
    }
    expect(target.requests).toEqual([]);
  });

  test("a page of 5 MiB is cut and gives nothing, whether or not it says its length", async () => {
    const line = "# " + "x".repeat(1021) + "\n";
    const body = line.repeat(5 * 1024) + VLLM_TEXT;
    let sent = 0;
    for (const length of [`Content-Length: ${body.length}\r\n`, ""]) {
      const server = standIn((socket) => {
        socket.write(head("200 OK", length));
        // As fast as it is taken, so that the test sees where the reader stops.
        const timer = setInterval(() => {
          const wrote = socket.write(line.repeat(64));
          if (wrote <= 0 || (sent += wrote) >= body.length) clearInterval(timer);
        }, 1);
        servers.push({ stop: () => clearInterval(timer) });
      });
      sent = 0;
      expect(await ask(server.port)).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sent).toBeLessThan(4 * 1024 * 1024);
      expect(server.closed()).toBe(1);
    }
    // The reader makes "not known" of it.
    const large = standIn(page(body));
    expect(await createEngineReader().read([holder("c:a", large.port)])).toEqual([]);
    const within = standIn(page(line.repeat(1024) + VLLM_TEXT));
    expect(await ask(within.port)).toHaveLength(1024 * 1024 + VLLM_TEXT.length);
  });

  test("a server that never answers, or never ends, is abandoned after the limit", async () => {
    for (const start of ["", head("200 OK"), head("200 OK", "Content-Length: 900\r\n") + VLLM_TEXT.slice(0, 300)]) {
      const server = standIn((socket) => {
        if (start) socket.write(start);
      });
      const started = performance.now();
      expect(await ask(server.port, { timeoutMs: 60 })).toBeNull();
      expect(performance.now() - started).toBeGreaterThanOrEqual(50);
      expect(performance.now() - started).toBeLessThan(1_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server.closed()).toBe(1);
    }
  });

  test("the limit is two seconds when nothing else is said", async () => {
    const server = standIn(() => {});
    const started = performance.now();
    expect(await ask(server.port)).toBeNull();
    expect(performance.now() - started).toBeGreaterThan(1_900);
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  test("a connection that ends too early is no page", async () => {
    const server = standIn(
      (socket) => void socket.end(head("200 OK", `Content-Length: ${VLLM_TEXT.length + 10}\r\n`) + VLLM_TEXT),
    );
    expect(await ask(server.port)).toBeNull();
  });

  test("nobody there is no page", async () => {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    server.stop(true);
    expect(await ask(server.port)).toBeNull();
  });

  test("a stop closes the connection at once", async () => {
    const server = standIn(() => {});
    const stopping = new AbortController();
    const reading = fetchEnginePage(server.port, stopping.signal);
    while (server.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    stopping.abort();
    expect(await reading).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.closed()).toBe(1);
    // Stopped before it began: nothing is sent.
    expect(await fetchEnginePage(server.port, stopping.signal)).toBeNull();
    expect(server.requests).toHaveLength(1);
  });
});
