import { describe, expect, test } from "bun:test";
import { createHostReadsLedger } from "./host-monitor-reads";
import type { GpuReading, HostHolder, HostHolders } from "./host-monitor-types";
import {
  SYNTHETIC_CYCLE_MS,
  createSyntheticGpuProvider,
  createSyntheticRunRecords,
  syntheticEngineFigures,
  syntheticFlows,
  syntheticGpuReadings,
  syntheticGroups,
  syntheticHealth,
  syntheticHolders,
  syntheticHost,
  syntheticRunRecord,
  syntheticRunsUntil,
  syntheticSlot,
  syntheticVolumes,
  type SyntheticServiceCards,
} from "./host-monitor-synthetic";
import { createExampleHelper, createExampleHost, exampleServiceCards } from "./host-services-example";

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
      expect(gpu.tempC!).toBeLessThanOrEqual(gpu.index === 0 ? 88 : 78);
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

  test("once in a cycle, for about two minutes, the first card is within 5 degrees of slowing down", () => {
    const close = wholeCycle().map((gpus) => gpus.filter((gpu) => gpu.tempMarginC! <= 5).map((gpu) => gpu.index));
    const from = close.findIndex((cards) => cards.length > 0);
    const seconds = close.findLastIndex((cards) => cards.length > 0) - from;
    expect(from).toBeGreaterThan(13.5 * 60);
    expect(seconds).toBeGreaterThan(110);
    expect(seconds).toBeLessThan(140);
    expect([...new Set(close.flat())]).toEqual([0]);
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
          { name: "max-num-seqs", value: "128" },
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

describe("example records of the runs", () => {
  const holdersIn = (cycle: number) => syntheticHolders(START + cycle * SYNTHETIC_CYCLE_MS + 10 * MINUTE);
  const recordIn = (cycle: number) => syntheticRunRecord(holdersIn(cycle)[0]!)!;

  test("every run of the first engine has one, the others have none", () => {
    expect(recordIn(0)).toEqual({
      label: "8-00",
      kind: "measured",
      final: true,
      valid: true,
      why: [],
      marks: [],
      axis: "batch-size",
      value: "8",
      reference: true,
      numbers: [{ name: "tokens_per_s", value: expect.any(Number) }, { name: "first_token_s", value: expect.any(Number) }],
    });
    expect(recordIn(1)).toMatchObject({ label: "16-00", value: "16", reference: false, final: true, valid: true });
    expect([recordIn(6).label, recordIn(7).label]).toEqual(["8-03", "16-03"]);
    // The same run, the same record.
    expect(recordIn(3)).toEqual(recordIn(3));
    for (const holder of holdersIn(0).slice(1)) expect(syntheticRunRecord(holder)).toBeNull();
    for (const id of ["c:a", `c:${"0a1b".repeat(16)}`]) expect(syntheticRunRecord({ id, kind: "container" })).toBeNull();
  });

  test("one in seven is a warm-up; the others of one value differ by a few percent, and the changed one is faster", () => {
    const records = Array.from({ length: 70 }, (_, cycle) => recordIn(cycle));
    expect(records.filter(({ kind }) => kind === "warm-up")).toHaveLength(10);
    const figures = (value: string, place: number) =>
      records.flatMap((record) => (record.kind === "measured" && record.value === value ? [record.numbers[place]!.value] : []));
    const spread = (all: number[]) => Math.max(...all) / Math.min(...all);
    for (const value of ["8", "16"]) for (const place of [0, 1]) {
      expect(new Set(figures(value, place)).size).toBeGreaterThan(5);
      expect(spread(figures(value, place))).toBeLessThan(1.04);
    }
    expect(Math.min(...figures("16", 0))).toBeGreaterThan(Math.max(...figures("8", 0)));
    expect(Math.max(...figures("16", 1))).toBeLessThan(Math.min(...figures("8", 1)));
  });
});

describe("example runs that are known from their records alone", () => {
  const HOUR_S = 3_600;
  const recordedAt = (atMs: number, rangeS: number) => createSyntheticRunRecords(() => atMs).recordedIn(atMs / 1000 - rangeS, atMs / 1000);

  test("two on the axis of the others: the newer one is not valid and says why, and none is that of an example run", () => {
    const [notValid, valid, ...more] = recordedAt(START, 24 * HOUR_S);
    expect(more).toEqual([]);
    expect(valid!.record).toMatchObject({ axis: "batch-size", kind: "measured", final: true, valid: true, why: [], reference: false });
    expect(notValid!.record).toMatchObject({ axis: "batch-size", kind: "measured", final: true, valid: false, why: [expect.any(String)] });
    for (const { id, container, startedAtS, endedAtS } of [valid!, notValid!]) {
      expect(container).toMatch(/^[0-9a-f]{12}$/);
      expect(id).toBe(`r:c:${container}`);
      // No example engine's container.
      expect(container).not.toMatch(/^(0a1b|1b2c)/);
      expect(endedAtS! - startedAtS!).toBeGreaterThan(60);
    }
    expect(valid!.endedAtS!).toBeLessThan(notValid!.startedAtS!);
    expect(valid!.id).not.toBe(notValid!.id);
  });

  test("a day always has both, the last hour never one, and a moment always the same", () => {
    for (let at = START; at < START + 26 * HOUR_S * 1000; at += 7 * MINUTE) {
      expect([at, recordedAt(at, 24 * HOUR_S).length, recordedAt(at, HOUR_S).length]).toEqual([at, 2, 0]);
    }
    expect(recordedAt(START, 24 * HOUR_S)).toEqual(recordedAt(START, 24 * HOUR_S));
    expect(recordedAt(START + MINUTE, 24 * HOUR_S)).toEqual(recordedAt(START, 24 * HOUR_S));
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
  // In the next cycle it begins at nothing again, and grows by that cycle's own rate.
  expect(count(from + 20 * MINUTE)).toBe(0);
  expect(count(from + 60_000 + 20 * MINUTE) / count(from + 60_000)).toBeCloseTo(1, 0);
});

describe("one cycle beside another", () => {
  const CYCLES = 40;
  /** The mean over the serving time of a cycle. */
  const meanOf = (cycle: number, figure: (at: number) => number) => {
    const from = START + cycle * SYNTHETIC_CYCLE_MS;
    let sum = 0;
    for (let s = 6 * 60; s < 15 * 60; s += 15) sum += figure(from + s * 1_000);
    return sum / 36;
  };
  const engineAt = (at: number) => syntheticEngineFigures({ atMs: at, list: syntheticHolders(at) })[0]!;
  const cycles = Array.from({ length: CYCLES }, (_, cycle) => {
    const settings = syntheticHolders(START + cycle * SYNTHETIC_CYCLE_MS + 10 * MINUTE)[0]!.settings;
    return {
      setting: settings.find(({ name }) => name === "max-num-seqs")?.value ?? "not set",
      others: settings.filter(({ name }) => name !== "max-num-seqs"),
      tokens: meanOf(cycle, (at) => engineAt(at).tokensOutPerS!),
      powerW: meanOf(cycle, (at) => syntheticGpuReadings(at).reduce((sum, gpu) => sum + gpu.powerW!, 0)),
    };
  });
  const middle = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

  test("the example engine is started with one of two values of one setting, mixed in time, each as often", () => {
    const settings = cycles.map(({ setting }) => setting);
    expect(new Set(settings)).toEqual(new Set(["128", "256"]));
    expect(settings.filter((setting) => setting === "128")).toHaveLength(CYCLES / 2);
    // The same order again, and not simply in turns.
    expect(settings.slice(10, 20)).toEqual(settings.slice(0, 10));
    const changes = settings.slice(1, 10).filter((setting, i) => setting !== settings[i]).length;
    expect(changes).toBeGreaterThan(3);
    expect(changes).toBeLessThan(9);
    expect(new Set(cycles.map(({ others }) => JSON.stringify(others))).size).toBe(1);
    // The setting stands for as long as the engine does.
    for (const minute of [4, 15.9]) {
      expect(syntheticHolders(START + SYNTHETIC_CYCLE_MS + minute * MINUTE)[0]!.settings).toContainEqual({
        name: "max-num-seqs",
        value: settings[1]!,
      });
    }
  });

  test("the cycles of one value scatter a little, and one cycle in ten is well apart", () => {
    const apart = cycles.map(({ setting, tokens, powerW }) => {
      const same = cycles.filter((cycle) => cycle.setting === setting);
      const [ofTokens, ofPower] = [tokens / middle(same.map((c) => c.tokens)), powerW / middle(same.map((c) => c.powerW))];
      for (const share of [ofTokens, ofPower]) expect(Math.abs(share - 1)).toBeLessThan(0.25);
      if (ofTokens < 0.9 && ofPower < 0.95) return true;
      for (const share of [ofTokens, ofPower]) expect(Math.abs(share - 1)).toBeLessThan(0.03);
      return false;
    });
    expect(apart.filter(Boolean)).toHaveLength(CYCLES / 10);
    expect(new Set(cycles.slice(0, 10).map(({ tokens }) => tokens)).size).toBe(10);
  });

  test("the count of tokens follows the same factor as the rate, in every cycle", () => {
    for (let cycle = 0; cycle < 10; cycle++) {
      const from = START + cycle * SYNTHETIC_CYCLE_MS + 5 * MINUTE;
      let written = 0;
      for (let s = 0; s < 600; s++) written += engineAt(from + s * 1_000).tokensOutPerS!;
      expect(engineAt(from + 600_000).tokensOutTotal! / written).toBeCloseTo(1, 2);
    }
  });

  test("the power stays within what the example cards can draw", () => {
    for (let cycle = 0; cycle < 10; cycle++) {
      for (let s = 5 * 60; s < 16 * 60; s += 5) {
        for (const gpu of syntheticGpuReadings(START + cycle * SYNTHETIC_CYCLE_MS + s * 1_000)) {
          expect(gpu.powerW!).toBeLessThan(315);
          expect(gpu.powerW!).toBeGreaterThan(80);
        }
      }
    }
  });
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

describe("who uses the example server", () => {
  const at = (minute: number) => syntheticGroups(START + minute * MINUTE);
  const busy = (minute: number, label: string) =>
    at(minute).groups.find((group) => group.label === label)!.processorsBusy!;

  const inContainers = (minute: number) =>
    at(minute).groups.filter(({ kind }) => kind === "container").reduce((sum, group) => sum + group.processorsBusy!, 0);

  test("two accounts, three services and the engines' containers, the same at the same time", () => {
    expect(at(8)).toEqual(at(8));
    expect(at(8)).toMatchObject({ atMs: START + 8 * MINUTE, processors: 64, truncated: false });
    const [first, second] = syntheticHolders(START + 8 * MINUTE).map(({ container }) => container!);
    const names = (minute: number) => at(minute).groups.map(({ id, kind, label, family }) => [id, kind, label, family]);
    const accounts = [
      ["account:user-1000.slice", "account", "dev", "account-dev"],
      ["account:user-1001.slice", "account", "lab", "account-lab"],
    ];
    const services = [
      ["service:docker.service", "service", "docker.service", "unit-docker-service"],
      ["service:ssh.service", "service", "ssh.service", "unit-ssh-service"],
      ["service:web.service", "service", "web.service", "unit-web-service"],
    ];
    expect(names(8)).toEqual([
      ...accounts,
      [`container:${first}`, "container", first, "containers"],
      [`container:${second}`, "container", second, "containers"],
      ...services,
    ]);
    expect(names(1)).toEqual([...accounts, ...services]);
  });

  test("the containers are those that hold the example cards, for as long as they hold them", () => {
    for (let second = 0; second < 1_200; second += 5) {
      const atMs = START + second * 1_000;
      const holding = syntheticHolders(atMs).flatMap(({ container }) => container ?? []);
      const groups = syntheticGroups(atMs).groups.filter(({ kind }) => kind === "container");
      expect(groups.map(({ label }) => label)).toEqual(holding);
    }
  });

  test("they work while the cards serve; a build of a minute comes outside that time", () => {
    for (const minute of [5, 10, 15.9]) expect(inContainers(minute)).toBeGreaterThan(5);
    for (const minute of [3.5, 4.9]) {
      expect(inContainers(minute)).toBeGreaterThan(0);
      expect(inContainers(minute)).toBeLessThan(2);
    }
    for (const minute of [0, 16, 19.9]) expect(inContainers(minute)).toBe(0);
    const building: number[] = [];
    for (let second = 0; second < 1_200; second++) if (busy(second / 60, "dev") > 7) building.push(second);
    expect([building.length, building.at(-1)! - building[0]!]).toEqual([60, 59]);
    // Outside the busy time of the cards.
    expect(building[0]!).toBeGreaterThanOrEqual(16 * 60);
    expect(busy(building[30]! / 60, "dev")).toBeCloseTo(9, 0);
  });

  test("the server's own figures fit them, over a whole cycle", () => {
    const loads: number[] = [];
    for (let second = 0; second < 1_200; second += 5) {
      const atMs = START + second * 1_000;
      const { groups, restProcessorsBusy } = syntheticGroups(atMs);
      const host = syntheticHost(atMs);
      expect(host).toEqual(syntheticHost(atMs));
      const inUse = groups.reduce((sum, group) => sum + group.processorsBusy!, 0) + restProcessorsBusy!;
      expect(host.cpuPercent!).toBeCloseTo((inUse / 64) * 100, 1);
      const held = groups.reduce((sum, group) => sum + group.memoryBytes!, 0);
      expect(host.memoryTotalBytes).toBe(512 * GIB);
      expect(host.memoryUsedBytes!).toBeGreaterThan(held);
      expect(host.memoryUsedBytes!).toBeLessThan(256 * GIB);
      expect(Math.abs(host.load1! - inUse)).toBeLessThan(1);
      loads.push(host.load1!);
      for (const group of groups) {
        expect(group.processorsBusy!).toBeGreaterThanOrEqual(0);
        expect(group.tasks!).toBeGreaterThan(0);
      }
    }
    expect(Math.max(...loads)).toBeGreaterThan(3 * Math.min(...loads));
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

describe("cards that only services hold", () => {
  /** What the provider delivers at one moment. */
  function deliveredAt(atMs: number, services?: SyntheticServiceCards): { gpus: GpuReading[]; list: HostHolder[] } {
    let gpus: GpuReading[] = [];
    let list: HostHolder[] = [];
    const provider = createSyntheticGpuProvider({ now: () => atMs, setTimer: () => 0, clearTimer: () => {}, services });
    provider.start({
      intervalMs: 5_000,
      onReading: (read) => void (gpus = read),
      onError: () => {},
      holdersEveryMs: 15_000,
      onHolders: (holders) => void (list = holders?.list ?? []),
    });
    return { gpus, list };
  }

  const holderOn = (...cards: number[]): HostHolder => ({
    ...syntheticHolders(START + 10 * MINUTE)[0]!,
    id: "c:service",
    cards: cards.map((index) => ({ index, memoryUsedBytes: 8 * GIB, processes: 1 })),
  });

  test("without the option there are four cards, as ever", () => {
    for (let second = 0; second < 1_200; second += 60) {
      const at = START + second * 1_000;
      expect(deliveredAt(at)).toEqual({ gpus: syntheticGpuReadings(at), list: syntheticHolders(at) });
    }
  });

  test("with it the first four are as without it, and the ones behind idle but for what is told of them", () => {
    const told = new Map<number, Partial<GpuReading>>([[5, { memoryUsedBytes: 8 * GIB, utilPercent: 50, tempC: 60 }]]);
    for (const minute of [1, 4, 10, 17]) {
      const at = START + minute * MINUTE;
      const { gpus, list } = deliveredAt(at, { cards: 2, at: () => ({ holders: [holderOn(5)], readings: told }) });
      expect(gpus.map(({ index }) => index)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(gpus.slice(0, 4)).toEqual(syntheticGpuReadings(at));
      expect(gpus[4]).toMatchObject({ name: "Example GPU 48GB", utilPercent: 0, memoryTotalBytes: 48 * GIB, powerLimitW: 300 });
      expect(gpus[4]!.memoryUsedBytes!).toBeLessThan(600 * MIB);
      expect(gpus[4]!.powerW!).toBeLessThan(40);
      expect(gpus[5]).toMatchObject({ utilPercent: 50, memoryUsedBytes: 8 * GIB, tempC: 60, tempMarginC: 30 });
      expect(list).toEqual([...syntheticHolders(at), holderOn(5)]);
    }
  });

  test("a figure that is told as not reported stays so", () => {
    const told = new Map<number, Partial<GpuReading>>([[4, { tempC: null, powerW: null }]]);
    const { gpus } = deliveredAt(START, { cards: 1, at: () => ({ holders: [], readings: told }) });
    expect(gpus[4]).toMatchObject({ tempC: null, tempMarginC: null, powerW: null });
  });

  test("a service never gets a card of the example's runs, whatever is told", () => {
    const told = new Map<number, Partial<GpuReading>>([[0, { memoryUsedBytes: 8 * GIB }], [6, { memoryUsedBytes: 8 * GIB }]]);
    const { gpus, list } = deliveredAt(START, {
      cards: 2,
      at: () => ({ holders: [holderOn(0, 1), holderOn(3, 4), holderOn(6)], readings: told }),
    });
    expect(gpus).toHaveLength(6);
    expect(gpus.slice(0, 4)).toEqual(syntheticGpuReadings(START));
    expect(list).toEqual([holderOn(4)]);
  });

  test("through a whole cycle no service and no example run are on one card; a service is there with its container", () => {
    let now = START;
    const host = createExampleHost({ now: () => now });
    const helper = createExampleHelper({ host, now: () => now });
    const services = { cards: 2, at: exampleServiceCards(host) };
    const large = host.service("chat-large").instance!.container;
    const press = (verb: "start" | "stop", name: string) => {
      const looked = JSON.parse(helper.ask(JSON.stringify({ v: 1, verb: "preview", name }))) as { preview: { id: string } };
      const answer = JSON.parse(helper.ask(JSON.stringify({ v: 1, verb, name, preview: looked.preview.id }))) as { result: string };
      expect([verb, name, answer.result]).toEqual([verb, name, "begun"]);
    };
    press("start", "embed-small");
    const embed = host.service("embed-small").instance!.container;
    let runs = 0;
    for (let second = 0; second < 1_200; second += 5) {
      now = START + second * 1_000;
      if (second === 60) press("stop", "chat-large");
      const { gpus, list } = deliveredAt(now, services);
      const ofServices = list.filter(({ container }) => container === large || container === embed);
      expect([second, ofServices.map(({ container, cards }) => [container, cards.map(({ index }) => index)])]).toEqual([
        second,
        second < 75 ? [[large, [4]], [embed, [5]]] : [[embed, [5]]],
      ]);
      const ofRuns = list.filter((holder) => !ofServices.includes(holder));
      expect(ofRuns).toEqual(syntheticHolders(now));
      runs += ofRuns.length;
      const held = list.flatMap(({ cards }) => cards);
      expect(new Set(held.map(({ index }) => index)).size).toBe(held.length);
      // The tiles and the table of holders tell the same memory.
      for (const { index, memoryUsedBytes } of held) expect(gpus[index]!.memoryUsedBytes).toBe(memoryUsedBytes);
    }
    expect(runs).toBeGreaterThan(0);
  });

  test("the example's runs hold their cards from minute 3 to minute 16 of every cycle, and it is known until when", () => {
    for (const cycle of [0, 7]) {
      const from = START + cycle * SYNTHETIC_CYCLE_MS;
      for (let second = 0; second < 1_200; second++) {
        const at = from + second * 1_000;
        const until = second >= 180 && second < 960 ? from + 16 * MINUTE : null;
        expect([second, syntheticRunsUntil(at)]).toEqual([second, until]);
        if (syntheticHolders(at).length > 0) expect(until).not.toBeNull();
      }
    }
  });
});

describe("the example server's health", () => {
  const cycle = Array.from({ length: 1_200 }, (_, second) => syntheticHealth(START + second * 1_000));

  test("two processors, three NVMe devices with limits, one network card, one array in order, no memory errors", () => {
    const { temperatures, arrays, memoryErrors, incomplete, atMs } = cycle[0]!;
    expect(temperatures.map(({ id, kind, name, limitC }) => [id, kind, name, limitC !== null])).toEqual([
      ["cpu-0", "cpu", "CPU 1", false],
      ["cpu-1", "cpu", "CPU 2", false],
      ["nvme-nvme0", "nvme", "NVMe nvme0", true],
      ["nvme-nvme1", "nvme", "NVMe nvme1", true],
      ["nvme-nvme2", "nvme", "NVMe nvme2", true],
      ["nic-0", "nic", "Network card 1", true],
    ]);
    expect(arrays).toEqual([
      { name: "md0", level: "raid1", devices: 2, missing: 0, running: true, action: "idle", progress: null },
    ]);
    expect([memoryErrors, incomplete, atMs]).toEqual([{ corrected: 0, uncorrected: 0 }, false, START]);
  });

  test("the same time gives the same figures; over a cycle they move, and nothing needs a look", () => {
    expect(syntheticHealth(START + 61_000)).toEqual(cycle[61]!);
    const of = (id: string) => cycle.map(({ temperatures }) => temperatures.find((each) => each.id === id)!);
    for (const { id } of cycle[0]!.temperatures) {
      const figures = of(id).map(({ celsius }) => celsius!);
      expect(Math.min(...figures)).toBeGreaterThan(25);
      expect(Math.max(...figures) - Math.min(...figures)).toBeGreaterThan(3);
      for (const { celsius, limitC } of of(id)) expect((limitC ?? 90) - celsius!).toBeGreaterThan(10);
    }
    for (const { pressure } of cycle) {
      const { cpu, memory, io } = pressure!;
      for (const share of [cpu.some, memory.some, memory.full, io.some, io.full]) {
        expect(share!).toBeGreaterThanOrEqual(0);
        expect(share!).toBeLessThan(10);
      }
      expect(memory.some!).toBeGreaterThanOrEqual(memory.full!);
      expect(io.some!).toBeGreaterThanOrEqual(io.full!);
    }
  });
});

test("the example's reservation is of the cards of its two engines, began some time ago and goes on for some time", () => {
  for (let at = START; at < START + 24 * 60 * MINUTE; at += 7 * MINUTE) {
    const slot = syntheticSlot(at);
    if (!slot.taken) throw new Error("the example's cards are always reserved");
    expect([slot.who, slot.job, slot.readAtMs]).toEqual(["lab", expect.any(String), at]);
    expect(at - slot.sinceMs!).toBeGreaterThanOrEqual(40 * MINUTE);
    expect(slot.untilMs! - at).toBeGreaterThanOrEqual(40 * MINUTE);
    expect(syntheticSlot(at)).toEqual(slot);
  }
  const holders = syntheticHolders(START + 8 * MINUTE);
  const ofEngines = holders.filter(({ engine }) => engine !== null).flatMap(({ cards }) => cards.map(({ index }) => index));
  expect(syntheticSlot(START + 8 * MINUTE)).toMatchObject({ cards: ofEngines });
});

test("the turns of the example are counted as the reads they stand for", async () => {
  // While the example model loads: its holders are there from the first list on.
  let now = START + 4 * MINUTE;
  let timers: Array<{ fn: () => void; ms: number }> = [];
  const ledger = createHostReadsLedger({ now: () => now });
  const provider = createSyntheticGpuProvider({
    now: () => now,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    clearTimer: () => {},
    ledger,
  });
  const delivered = { cards: 0, lists: 0 };
  const start = () => {
    timers = [];
    provider.start({
      intervalMs: 5_000,
      onReading: () => delivered.cards++,
      onError: () => {},
      holdersEveryMs: 15_000,
      onHolders: () => delivered.lists++,
    });
  };
  const holders = syntheticHolders(now).length;
  expect(holders).toBe(3);
  start();
  // No program runs for the example, so none was started.
  const noReader = { pid: null, startedAtMs: null, starts: 0 };
  expect(ledger.reader()).toEqual(noReader);
  expect(ledger.of("processes")).toMatchObject({ times: 1, files: 5 * holders });
  now += 15_000;
  for (const { fn } of timers.splice(0)) fn();
  expect([ledger.of("cards").times, ledger.of("card-list").times]).toEqual([delivered.cards, delivered.lists]);
  expect(delivered).toEqual({ cards: 2, lists: 2 });
  // The same ones: nothing would be read of them.
  expect(ledger.of("processes").times).toBe(1);
  await provider.stop();
  expect(ledger.reader()).toEqual(noReader);
  expect(ledger.of("cards").failures).toBe(0);
  // After a pause each is checked by one file.
  start();
  expect(ledger.of("processes")).toMatchObject({ times: 2, files: 6 * holders });
  expect(ledger.reader()).toEqual(noReader);
  expect(ledger.unwritten().map(({ key }) => key)).not.toContain("reads.cards.starts");
  await provider.stop();

  const records = createSyntheticRunRecords(() => now, ledger);
  await records.read();
  expect(ledger.of("records")).toMatchObject({ times: 1, lastOutcome: "whole" });
});
