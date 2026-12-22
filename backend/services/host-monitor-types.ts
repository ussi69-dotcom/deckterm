// Host monitor: the shapes shared by its providers, its store, its service and
// the routes under /api/host (design: docs/plans/2026-12-22-host-monitor-design.md).
//
// Two rules hold for every field below:
// - A figure a device does not report is null, never 0. "Not reported" and
//   "zero" are different facts, and a chart keeps a gap for the first.
// - Nothing here identifies hardware beyond a model name: serial numbers and
//   device ids stay out of the shapes that reach the page.

/** One card as a provider read it. */
export type GpuReading = {
  /** The card's position on the host, from 0. */
  index: number;
  /** Model name as the driver reports it, or null. */
  name: string | null;
  /**
   * Share of the last sample window in which the card ran anything, 0 to 100.
   * It says "busy", not "how hard": one small job reads as 100.
   */
  utilPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  /** Power draw in watts; drivers average it over about a second. */
  powerW: number | null;
  /** The limit the card is set to. A reading may exceed it for a moment. */
  powerLimitW: number | null;
  tempC: number | null;
  /** Degrees left before the card slows itself down, when the card reports it. */
  tempMarginC: number | null;
};

/** The server itself, read from the operating system (no card needed). */
export type HostReading = {
  /** Busy share of all cores since the previous sample, 0 to 100. */
  cpuPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  /** Load average over one minute. */
  load1: number | null;
};

export type GpuProviderId = "synthetic" | "nvidia-smi";

/**
 * Where card figures come from. A provider is told when to run and when to
 * stop; it never starts work on its own, so the quiet switch can promise that
 * nothing queries the cards.
 */
export interface GpuProvider {
  readonly id: GpuProviderId;
  /**
   * Starts delivering readings about every intervalMs. Each delivery is the
   * whole set of cards at one moment. onError gets a short plain reason
   * ("no answer", "timeout", "exited"); the provider keeps trying.
   */
  start(opts: {
    intervalMs: number;
    onReading: (gpus: GpuReading[], atMs: number) => void;
    onError: (reason: string) => void;
  }): void;
  /**
   * Stops at once: when it resolves, nothing queries the cards. It rejects when
   * the reader could not be stopped; calling it again tries again.
   */
  stop(): Promise<void>;
}

/** What a series measures; the page picks the unit and the wording from it. */
export type HostSeriesKind = "percent" | "bytes" | "watts" | "celsius" | "load";

/**
 * One line of history. Keys are stable and plain:
 *   gpu.<index>.util | gpu.<index>.mem | gpu.<index>.power | gpu.<index>.temp
 *   gpus.util (mean of the cards) | gpus.mem | gpus.power (sums) | gpus.temp (the hottest)
 *   host.cpu | host.mem | host.load
 */
export type HostSeriesInfo = {
  key: string;
  kind: HostSeriesKind;
  /** A fixed top when one exists (100 for a percent, total memory in bytes). */
  top: number | null;
  /** A line worth drawing that values may cross (power limit, the temperature at which a card slows down). */
  limit: number | null;
};

/**
 * Where the quiet switch stands. Only "on" promises that nothing queries the
 * cards: "stopping" means the reader was told to end and has not ended yet,
 * "failed" that it could not be stopped (it may still run).
 */
export type QuietState = "off" | "stopping" | "on" | "failed";

/**
 * The answer of POST /api/host/quiet and of the monitor's setQuiet. requested
 * and saved are about this one request; the rest is the state at the moment of
 * the answer, which may already come from a newer request.
 */
export type HostQuietResult = {
  /** What this request asked for. */
  requested: boolean;
  /** The switch as it was last asked for. Whether the reader has stopped: quietState. */
  quiet: boolean;
  quietState: QuietState;
  quietSinceMs: number | null;
  /** False when this request's own wish could not be written down: it would not survive a restart. */
  saved: boolean;
};

/** GET /api/host/summary. With enabled false nothing but that field is present. */
export type HostSummary =
  | { enabled: false }
  | {
      enabled: true;
      /** "none": the monitor runs but found no card source on this host. */
      provider: GpuProviderId | "none";
      /** The quiet switch as it was asked for. Whether the reader has really stopped: quietState. */
      quiet: boolean;
      quietState: QuietState;
      quietSinceMs: number | null;
      intervalMs: number;
      /** When the newest card reading was taken; null before the first. */
      atMs: number | null;
      /** True when the newest reading is older than three intervals (and the switch is not the reason). */
      stale: boolean;
      /** Why the last read failed, in a few plain words, or null. */
      error: string | null;
      gpus: Array<
        Omit<GpuReading, "tempMarginC"> & {
          /** tempC + tempMarginC at the reading, when both are known. */
          tempLimitC: number | null;
        }
      >;
      totals: {
        count: number;
        /** Mean of the cards that report it. */
        utilPercent: number | null;
        /** How many cards are busy at all (utilPercent >= 1). */
        busyCount: number | null;
        memoryUsedBytes: number | null;
        memoryTotalBytes: number | null;
        powerW: number | null;
        powerLimitW: number | null;
        hottestC: number | null;
        hottestIndex: number | null;
      };
      host: HostReading;
      /** May this caller flip the quiet switch (owner or administrator)? */
      mayQuiet: boolean;
    };

/**
 * GET /api/host/history?keys=a,b&rangeS=3600. Columns are aligned: every
 * series has one entry per time step, null where nothing was recorded.
 */
export type HostHistory = {
  /** Seconds since the epoch, ascending, one per step. */
  t: number[];
  stepS: number;
  series: Array<
    HostSeriesInfo & {
      avg: Array<number | null>;
      /** Present when a step covers more than one sample. */
      min?: Array<number | null>;
      max?: Array<number | null>;
    }
  >;
};
