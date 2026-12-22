import { describe, expect, test } from "bun:test";
import type { GpuReading, HostHolders } from "./host-monitor-types";
import {
  SYNTHETIC_CYCLE_MS,
  createSyntheticGpuProvider,
  syntheticEngineFigures,
  syntheticFlows,
  syntheticGpuReadings,
  syntheticHolders,
  syntheticVolumes,
} from "./host-monitor-synthetic";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const MINUTE = 60_000;
// The start of a cycle.
const START = SYNTHETIC_CYCLE_MS * 1_000;

const wholeCycle = (): GpuReading[][] => {
  const samples: GpuReading[][] = [];
  for (let at = START; at < START + SYNTHETIC_CYCLE_MS; at += 1_000) {
    samples.push(syntheticGpuReadings(at));
  }
  return samples;
};

describe("synthetic card figures", () => {
  test("the same time gives the same figures, another time other ones", () => {
    const at = START + 8 * MINUTE;
    expect(syntheticGpuReadings(at)).toEqual(syntheticGpuReadings(at));
    expect(syntheticGpuReadings(at)).not.toEqual(syntheticGpuReadings(at + 5_000));
  });

  test("four example cards by default, or as many as asked for", () => {
    const gpus = syntheticGpuReadings(START);
    expect(gpus.map((gpu) => gpu.index)).toEqual([0, 1, 2, 3]);
    for (const gpu of gpus) {
      expect(gpu.name).toBe("Example GPU 48GB");
      expect(gpu.memoryTotalBytes).toBe(48 * GIB);
      expect(gpu.powerLimitW).toBe(300);
    }
    expect(syntheticGpuReadings(START, 2)).toHaveLength(2);
    expect(syntheticGpuReadings(START, 0)).toEqual([]);
  });

  test("every figure stays inside its bounds over a whole cycle", () => {
    for (const gpu of wholeCycle().flat()) {
      expect(gpu.utilPercent!).toBeGreaterThanOrEqual(0);
      expect(gpu.utilPercent!).toBeLessThanOrEqual(100);
      expect(gpu.memoryUsedBytes!).toBeGreaterThan(0);
      expect(gpu.memoryUsedBytes!).toBeLessThan(0.9 * 48 * GIB);
      expect(gpu.powerW!).toBeGreaterThan(20);
      expect(gpu.powerW!).toBeLessThan(315);
      expect(gpu.tempC!).toBeGreaterThanOrEqual(30);
      expect(gpu.tempC!).toBeLessThanOrEqual(78);
      expect(gpu.tempMarginC).toBe(90 - gpu.tempC!);
    }
  });

  test("a cycle goes from idle over loading and serving back to cool", () => {
    const idle = syntheticGpuReadings(START + 1 * MINUTE);
    for (const gpu of idle) {
      expect(gpu.utilPercent).toBe(0);
      expect(gpu.memoryUsedBytes!).toBeLessThan(600 * MIB);
      expect(gpu.powerW!).toBeLessThan(40);
      expect(gpu.tempC!).toBeLessThan(40);
    }

    const loadingEarly = syntheticGpuReadings(START + 3.5 * MINUTE);
    const loadingLate = syntheticGpuReadings(START + 4.8 * MINUTE);
    loadingLate.forEach((gpu, i) => {
      expect(gpu.memoryUsedBytes!).toBeGreaterThan(loadingEarly[i]!.memoryUsedBytes!);
      expect(gpu.utilPercent!).toBeLessThan(30);
    });

    const serving = syntheticGpuReadings(START + 14 * MINUTE);
    expect(serving[0]!.utilPercent!).toBeGreaterThanOrEqual(80);
    expect(serving[3]!.utilPercent!).toBeLessThan(80);
    expect(serving[0]!.memoryUsedBytes! / (48 * GIB)).toBeCloseTo(0.85, 1);
    expect(serving[0]!.tempC!).toBeGreaterThan(70);

    const cooled = syntheticGpuReadings(START + 19.9 * MINUTE);
    for (const gpu of cooled) {
      expect(gpu.memoryUsedBytes!).toBeLessThan(600 * MIB);
      expect(gpu.tempC!).toBeLessThan(40);
    }
  });

  test("power crosses the limit now and then, not all the time", () => {
    const first = wholeCycle().map((gpus) => gpus[0]!);
    const above = first.filter((gpu) => gpu.powerW! > gpu.powerLimitW!).length;
    expect(above).toBeGreaterThan(0);
    expect(above).toBeLessThan(first.length / 4);
  });
});

describe("example holders", () => {
  test("two containers and one process hold what the example figures say", () => {
    const at = START + 10 * MINUTE;
    const memory = syntheticGpuReadings(at).map((gpu) => gpu.memoryUsedBytes);
    const startedAtS = (START + 3 * MINUTE) / 1000;
    const onCard = (index: number) => ({ index, memoryUsedBytes: memory[index]!, processes: 1 });
    expect(syntheticHolders(at)).toEqual([
      {
        id: expect.stringMatching(/^c:[0-9a-f]{64}$/),
        kind: "container",
        container: expect.stringMatching(/^[0-9a-f]{12}$/),
        account: "root",
        own: false,
        startedAtS,
        engine: "vLLM",
        model: "example-org/example-model-70b",
        program: "vllm",
        settings: [
          { name: "tensor-parallel-size", value: "2" },
          { name: "max-model-len", value: "32768" },
          { name: "gpu-memory-utilization", value: "0.90" },
          { name: "port", value: "8000" },
        ],
        enginePort: 8000,
        enginePage: true,
        cards: [onCard(0), onCard(1)],
      },
      {
        id: expect.stringMatching(/^c:[0-9a-f]{64}$/),
        kind: "container",
        container: expect.stringMatching(/^[0-9a-f]{12}$/),
        account: "root",
        own: false,
        startedAtS,
        engine: "llama.cpp",
        model: "example-model-q4.gguf",
        program: "llama-server",
        settings: [
          { name: "ctx-size", value: "8192" },
          { name: "n-gpu-layers", value: "99" },
          { name: "parallel", value: "4" },
          { name: "port", value: "8001" },
        ],
        enginePort: 8001,
        enginePage: true,
        cards: [onCard(2)],
      },
      {
        id: expect.stringMatching(/^p:\d+:\d+$/),
        kind: "process",
        container: null,
        account: "demo",
        own: true,
        startedAtS,
        engine: null,
        model: null,
        program: "python",
        settings: [],
        enginePort: null,
        enginePage: false,
        cards: [onCard(3)],
      },
    ]);
    for (const { id, container } of syntheticHolders(at)) {
      if (container) expect(id.slice(2, 14)).toBe(container);
    }
  });

  test("a card has a holder exactly while it holds more than when it idles", () => {
    const idle = syntheticGpuReadings(START).map((gpu) => gpu.memoryUsedBytes!);
    for (let at = START; at < START + SYNTHETIC_CYCLE_MS; at += 1_000) {
      const busy = syntheticGpuReadings(at).filter((gpu) => gpu.memoryUsedBytes! > idle[gpu.index]!);
      const held = syntheticHolders(at).flatMap((holder) => holder.cards);
      expect(held.map((card) => [card.index, card.memoryUsedBytes])).toEqual(
        busy.map((gpu) => [gpu.index, gpu.memoryUsedBytes]),
      );
    }
    expect(syntheticHolders(START + 1 * MINUTE)).toEqual([]);
    expect(syntheticHolders(START + 17 * MINUTE)).toEqual([]);
  });

  test("the same holders keep their ids; the next cycle starts them later", () => {
    const [early, late, next] = [4, 15, 30].map((minute) => syntheticHolders(START + minute * MINUTE));
    expect(late!.map((holder) => holder.id)).toEqual(early!.map((holder) => holder.id));
    expect(next![0]!.startedAtS! - early![0]!.startedAtS!).toBe(SYNTHETIC_CYCLE_MS / 1000);
  });

  test("every cycle has holders of its own, whose ids look like real ones", () => {
    const seen = new Set<string>();
    for (let cycle = 0; cycle < 100; cycle++) {
      const holders = syntheticHolders(START + cycle * SYNTHETIC_CYCLE_MS + 10 * MINUTE);
      expect(holders.map((holder) => holder.engine)).toEqual(["vLLM", "llama.cpp", null]);
      for (const { id, container } of holders) {
        expect(id).toMatch(container ? /^c:[0-9a-f]{64}$/ : /^p:\d+:\d+$/);
        if (container) expect(id.slice(2, 14)).toBe(container);
        seen.add(id);
      }
    }
    expect(seen.size).toBe(300);
  });

  test("fewer or more cards than four", () => {
    const at = START + 10 * MINUTE;
    const cardsOf = (cards: number) =>
      syntheticHolders(at, cards).map((holder) => holder.cards.map((card) => card.index));
    expect(cardsOf(1)).toEqual([[0]]);
    expect(cardsOf(6)).toEqual([[0, 1, 4, 5], [2], [3]]);
    expect(cardsOf(0)).toEqual([]);
  });
});

describe("example figures of the engines", () => {
  const figuresAt = (at: number, cards = 4) =>
    syntheticEngineFigures({ atMs: at, list: syntheticHolders(at, cards) });

  test("only the example of an engine that is read has them, while it serves", () => {
    const at = START + 10 * MINUTE;
    expect(figuresAt(at)).toEqual([
      {
        holderId: syntheticHolders(at)[0]!.id,
        port: 8000,
        atMs: at,
        requestsRunning: expect.any(Number),
        requestsWaiting: expect.any(Number),
        tokensOutPerS: expect.any(Number),
        tokensInPerS: expect.any(Number),
        firstTokenS: expect.any(Number),
        cachePercent: expect.any(Number),
        tokensOutTotal: expect.any(Number),
        tokensOutGrowth: null,
      },
    ]);
    expect(figuresAt(at)).toEqual(figuresAt(at));
    expect(figuresAt(at + 15_000)).not.toEqual(figuresAt(at));
    // Idle, loading its model, gone: no page.
    for (const minute of [1, 4, 17]) expect(figuresAt(START + minute * MINUTE)).toEqual([]);
    expect(syntheticEngineFigures({ atMs: at, list: [] })).toEqual([]);
  });

  test("the tokens follow the busy share of its cards; a few requests wait at the peak, none at the ends", () => {
    const waiting: number[] = [];
    for (let at = START + 5 * MINUTE; at < START + 16 * MINUTE; at += 1_000) {
      const [figures] = figuresAt(at);
      const [first, second] = syntheticGpuReadings(at);
      const busy = (first!.utilPercent! + second!.utilPercent!) / 2;
      expect(figures!.tokensOutPerS! / busy).toBeCloseTo(24, 5);
      expect(figures!.tokensInPerS!).toBeGreaterThan(figures!.tokensOutPerS!);
      expect(figures!.requestsRunning!).toBeGreaterThan(0);
      expect(Number.isInteger(figures!.requestsRunning)).toBe(true);
      expect(figures!.firstTokenS!).toBeGreaterThan(0.1);
      expect(figures!.firstTokenS!).toBeLessThan(2);
      expect(figures!.cachePercent!).toBeGreaterThan(0);
      expect(figures!.cachePercent!).toBeLessThan(100);
      waiting.push(figures!.requestsWaiting!);
    }
    expect(new Set([...waiting.slice(0, 120), ...waiting.slice(-120)])).toEqual(new Set([0]));
    expect(Math.min(...waiting.slice(300, 360))).toBeGreaterThan(0);
    expect(Math.max(...waiting)).toBeLessThan(10);
  });
});

test("the example engine's count grows with its rate, from nothing, and anew with every cycle", () => {
  const figuresAt = (at: number) => syntheticEngineFigures({ atMs: at, list: syntheticHolders(at) })[0]!;
  const from = START + 5 * MINUTE;
  let written = 0;
  for (let s = 0; s < 11 * 60; s++) {
    const { tokensOutTotal, tokensOutPerS } = figuresAt(from + s * 1_000);
    expect(Number.isInteger(tokensOutTotal)).toBe(true);
    // Within a second or two of what the rates add up to.
    expect(Math.abs(tokensOutTotal! - written)).toBeLessThan(0.02 * written + 5_000);
    written += tokensOutPerS!;
  }
  const count = (at: number) => figuresAt(at).tokensOutTotal!;
  expect(count(from)).toBe(0);
  expect(count(from + 15_000)).toBeGreaterThan(count(from));
  expect(count(from + 60_000)).toBe(4 * count(from + 15_000));
  expect(count(from + 60_000 + 20 * MINUTE)).toBe(count(from + 60_000));
});

describe("example disks and network", () => {
  test("three volumes with plausible sizes, one of them filling slowly", () => {
    const at = START + 8 * MINUTE;
    const now = syntheticVolumes(at);
    expect(now).toEqual(syntheticVolumes(at));
    expect(now.atMs).toBe(at);
    expect(now.list.map(({ id, mount }) => [id, mount])).toEqual([
      ["root", "/"],
      ["data", "/data"],
      ["mnt-models", "/mnt/models"],
    ]);
    const changed = new Set<string>();
    let before = now.list;
    for (let minute = 0; minute < 24 * 60; minute++) {
      const { list } = syntheticVolumes(START + minute * MINUTE);
      list.forEach((volume, i) => {
        expect(volume.usedBytes).toBeGreaterThan(0);
        expect(volume.usedBytes).toBeLessThan(volume.totalBytes);
        expect(volume.fillPercent).toBeGreaterThan(5);
        expect(volume.fillPercent).toBeLessThan(95);
        if (volume.fillPercent !== before[i]!.fillPercent) changed.add(volume.id);
      });
      before = list;
    }
    expect([...changed]).toEqual(["data"]);
    const fill = (minute: number) => syntheticVolumes(START + minute * MINUTE).list[1]!.fillPercent;
    expect(fill(60)).toBeGreaterThan(fill(0));
    expect(fill(60) - fill(0)).toBeLessThan(10);
  });

  test("much is read while the example model loads, little else", () => {
    const mean = (from: number, to: number, pick: (flows: ReturnType<typeof syntheticFlows>) => number | null) => {
      let sum = 0;
      for (let at = START + from * MINUTE; at < START + to * MINUTE; at += 1_000) sum += pick(syntheticFlows(at))!;
      return sum / ((to - from) * 60);
    };
    const read = (from: number, to: number) => mean(from, to, (flows) => flows.diskReadBytesPerS);
    // What is read is what the cards then hold.
    const held = syntheticGpuReadings(START + 6 * MINUTE).reduce((sum, gpu) => sum + gpu.memoryUsedBytes!, 0);
    expect((read(3, 5) * 120) / held).toBeCloseTo(1, 1);
    expect([read(0, 3), read(5, 20)]).toEqual([0, 0]);
    for (let at = START; at < START + SYNTHETIC_CYCLE_MS; at += 1_000) {
      const flows = syntheticFlows(at);
      expect(flows).toEqual(syntheticFlows(at));
      for (const value of Object.values(flows)) expect(value!).toBeGreaterThanOrEqual(0);
      expect(flows.diskWrittenBytesPerS!).toBeLessThan(10 * MIB);
      expect(flows.netReceivedBytesPerS!).toBeLessThan(10 * MIB);
      expect(flows.netSentBytesPerS!).toBeLessThan(10 * MIB);
    }
    // It answers requests while it serves.
    const sent = (from: number, to: number) => mean(from, to, (flows) => flows.netSentBytesPerS);
    expect(sent(6, 15)).toBeGreaterThan(3 * sent(0, 3));
  });
});

describe("synthetic provider", () => {
  function harness() {
    let now = START;
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let nextId = 1;
    const provider = createSyntheticGpuProvider({
      cards: 2,
      now: () => now,
      setTimer: (fn, ms) => {
        timers.set(nextId, { fn, ms });
        return nextId++;
      },
      clearTimer: (id) => {
        timers.delete(id as number);
      },
    });
    const fire = () => {
      const due = [...timers.values()];
      timers.clear();
      for (const timer of due) {
        now += timer.ms;
        timer.fn();
      }
    };
    return { provider, timers, fire };
  }

  test("delivers at once and then every interval", () => {
    const h = harness();
    const seen: Array<{ at: number; gpus: GpuReading[] }> = [];
    expect(h.provider.id).toBe("synthetic");
    expect(h.timers.size).toBe(0);
    h.provider.start({
      intervalMs: 5_000,
      onReading: (gpus, at) => seen.push({ at, gpus }),
      onError: () => {},
    });
    h.fire();
    h.fire();
    expect(seen.map((s) => s.at)).toEqual([START, START + 5_000, START + 10_000]);
    expect(seen[1]!.gpus).toEqual(syntheticGpuReadings(START + 5_000, 2));
  });

  test("after stop nothing is delivered and no timer is left", async () => {
    const h = harness();
    let count = 0;
    h.provider.start({ intervalMs: 5_000, onReading: () => count++, onError: () => {} });
    await h.provider.stop();
    expect(h.timers.size).toBe(0);
    h.fire();
    expect(count).toBe(1);
  });

  test("a stop from inside a delivery is final", async () => {
    const h = harness();
    h.provider.start({
      intervalMs: 5_000,
      onReading: () => void h.provider.stop(),
      onError: () => {},
    });
    expect(h.timers.size).toBe(0);
  });

  test("holders come at once and then in their own rhythm, until the stop", async () => {
    const h = harness();
    const readings: number[] = [];
    const holders: Array<HostHolders | null> = [];
    h.provider.start({
      intervalMs: 5_000,
      onReading: (_gpus, at) => readings.push(at),
      onError: () => {},
      holdersEveryMs: 15_000,
      onHolders: (seen) => holders.push(seen),
    });
    expect(holders).toEqual([{ atMs: START, list: syntheticHolders(START, 2) }]);
    expect([...h.timers.values()].map((timer) => timer.ms)).toEqual([5_000, 15_000]);
    h.fire();
    expect(readings).toHaveLength(2);
    expect(holders).toHaveLength(2);
    await h.provider.stop();
    expect(h.timers.size).toBe(0);
  });

  test("a stop from inside a reading lets no holders follow", () => {
    const h = harness();
    let count = 0;
    h.provider.start({
      intervalMs: 5_000,
      onReading: () => void h.provider.stop(),
      onError: () => {},
      holdersEveryMs: 15_000,
      onHolders: () => count++,
    });
    expect(count).toBe(0);
    expect(h.timers.size).toBe(0);
  });
});
