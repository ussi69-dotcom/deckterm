// Example cards for the host monitor (DECKTERM_HOST_MONITOR=synthetic).
//
// The figures are a fixed function of time: a cycle of 20 minutes in which the
// cards idle, load a model, serve it and cool down. The same moment always
// gives the same figures, so tests and browser tests have fixed data, and the
// monitor can be developed and shown on a machine without cards.

import type { GpuProvider, GpuReading } from "./host-monitor-types";

export const SYNTHETIC_CYCLE_MS = 20 * 60_000;

const MINUTE_MS = 60_000;
const LOAD_FROM_MS = 3 * MINUTE_MS;
const SERVE_FROM_MS = 5 * MINUTE_MS;
const COOL_FROM_MS = 16 * MINUTE_MS;

const MIB = 1024 ** 2;
const MEMORY_TOTAL_MIB = 48 * 1024;
const MEMORY_HELD_MIB = 0.85 * MEMORY_TOTAL_MIB;
const POWER_LIMIT_W = 300;
const SLOWDOWN_C = 90;
const IDLE_C = 35;
const LOADED_C = 42;

// The cards differ while they serve, so that "one card at 100 %" and "all at
// 25 %" can be told apart on the page. Further cards repeat these four.
const SERVING = [
  { util: 94, powerW: 294, tempC: 75 },
  { util: 88, powerW: 278, tempC: 71 },
  { util: 55, powerW: 190, tempC: 62 },
  { util: 25, powerW: 115, tempC: 54 },
] as const;

/** A fixed pseudo-random number from -1 to 1 for a second, a card and a figure. */
function jitter(second: number, card: number, figure: number): number {
  let h = (second % 0x7fffffff) ^ Math.imul(card + 1, 0x9e3779b1) ^ Math.imul(figure + 1, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x297a2d39);
  h ^= h >>> 16;
  return ((h >>> 0) / 0xffffffff) * 2 - 1;
}

const clamp = (value: number, low: number, high: number) =>
  Math.min(high, Math.max(low, value));

/** What a card would show without jitter, at a moment of the cycle. */
function baseFigures(cycleMs: number, card: number) {
  const serving = SERVING[card % SERVING.length]!;
  const idleMib = 320 + 20 * (card % SERVING.length);
  if (cycleMs < LOAD_FROM_MS) {
    return { util: 0, memoryMib: idleMib, powerW: 30, tempC: IDLE_C };
  }
  if (cycleMs < SERVE_FROM_MS) {
    const part = (cycleMs - LOAD_FROM_MS) / (SERVE_FROM_MS - LOAD_FROM_MS);
    return {
      util: 8,
      memoryMib: idleMib + (MEMORY_HELD_MIB - idleMib) * part,
      powerW: 75,
      tempC: IDLE_C + (LOADED_C - IDLE_C) * part,
    };
  }
  if (cycleMs < COOL_FROM_MS) {
    const part = (cycleMs - SERVE_FROM_MS) / (COOL_FROM_MS - SERVE_FROM_MS);
    return {
      util: serving.util,
      memoryMib: MEMORY_HELD_MIB,
      powerW: serving.powerW,
      tempC: LOADED_C + (serving.tempC - LOADED_C) * (1 - Math.exp(-5 * part)),
    };
  }
  const part = (cycleMs - COOL_FROM_MS) / (SYNTHETIC_CYCLE_MS - COOL_FROM_MS);
  return {
    util: 0,
    memoryMib: idleMib,
    powerW: 30 + 30 * Math.exp(-5 * part),
    tempC: IDLE_C + (serving.tempC - IDLE_C) * Math.exp(-5 * part),
  };
}

/** The example cards at one moment: the same time gives the same figures. */
export function syntheticGpuReadings(atMs: number, cards = 4): GpuReading[] {
  const second = Math.floor(atMs / 1000);
  const cycleMs = ((atMs % SYNTHETIC_CYCLE_MS) + SYNTHETIC_CYCLE_MS) % SYNTHETIC_CYCLE_MS;
  return Array.from({ length: Math.max(0, Math.floor(cards)) }, (_, index) => {
    const base = baseFigures(cycleMs, index);
    const busy = base.util > 0;
    const util = busy ? clamp(Math.round(base.util + 6 * jitter(second, index, 0)), 0, 100) : 0;
    const powerW = base.powerW + (base.powerW > 100 ? 10 : 1.5) * jitter(second, index, 1);
    const tempC = Math.round(base.tempC + 0.8 * jitter(second, index, 2));
    return {
      index,
      name: "Example GPU 48GB",
      utilPercent: util,
      memoryUsedBytes: Math.round(base.memoryMib) * MIB,
      memoryTotalBytes: MEMORY_TOTAL_MIB * MIB,
      powerW: Math.round(powerW * 100) / 100,
      powerLimitW: POWER_LIMIT_W,
      tempC,
      tempMarginC: SLOWDOWN_C - tempC,
    };
  });
}

export function createSyntheticGpuProvider({
  cards = 4,
  now = Date.now,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}: {
  cards?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
} = {}): GpuProvider {
  let timer: unknown = null;

  const cancel = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  return {
    id: "synthetic",
    start({ intervalMs, onReading }) {
      cancel();
      const deliver = () => {
        // The next one is set first, so that a stop from inside onReading holds.
        timer = setTimer(deliver, intervalMs);
        const atMs = now();
        onReading(syntheticGpuReadings(atMs, cards), atMs);
      };
      deliver();
    },
    async stop() {
      cancel();
    },
  };
}
