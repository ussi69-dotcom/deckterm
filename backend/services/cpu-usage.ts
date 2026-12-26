// Host CPU usage for /api/stats.
//
// os.cpus() reports cumulative times since boot, so (busy / total) of a
// single sample is the average since boot — on a long-running host it barely
// moves. The meter instead measures the busy share between two samples: the
// previous request's sample and this one (or, on the very first read and on
// the first one after restart(), a short priming window).

export type CpuTimes = { idle: number; total: number };

type CpuInfo = { times: Record<string, number> };

export function sampleCpuTimes(cpus: readonly CpuInfo[]): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    for (const value of Object.values(cpu.times)) total += value;
    idle += cpu.times.idle || 0;
  }
  return { idle, total };
}

/** Busy percentage between two samples, or null for an empty window. */
export function cpuUsagePercentBetween(
  previous: CpuTimes,
  next: CpuTimes,
): number | null {
  const total = next.total - previous.total;
  if (!(total > 0)) return null;
  const idle = next.idle - previous.idle;
  const percent = ((total - idle) / total) * 100;
  return Math.min(100, Math.max(0, percent));
}

export function createCpuUsageMeter({
  readCpus,
  now = Date.now,
  wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
  primeWindowMs = 200,
  minWindowMs = 1000,
}: {
  readCpus: () => readonly CpuInfo[];
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  primeWindowMs?: number;
  minWindowMs?: number;
}) {
  let previous: { times: CpuTimes; at: number } | null = null;
  /** Null: nothing is known since a restart. */
  let lastPercent: number | null = 0;
  let inflight: Promise<number | null> | null = null;
  /** A measurement that began before the newest of them is told to its callers and not kept. */
  let restarts = 0;

  async function measure(): Promise<number | null> {
    const begunIn = restarts;
    let since = previous;
    if (!since) {
      since = { times: sampleCpuTimes(readCpus()), at: now() };
      previous = since;
      await wait(primeWindowMs);
    } else if (now() - since.at < minWindowMs) {
      // Another tab asked a moment ago; a tiny window is mostly noise.
      return lastPercent;
    }
    const next = { times: sampleCpuTimes(readCpus()), at: now() };
    const percent = cpuUsagePercentBetween(since.times, next.times);
    const told = percent === null ? lastPercent : Math.round(percent);
    if (begunIn === restarts) {
      previous = next;
      lastPercent = told;
    }
    return told;
  }

  /** Rounded busy percentage since the previous read; null only after a restart, until two samples say one. */
  function read(): Promise<number | null> {
    if (inflight) return inflight;
    const own: Promise<number | null> = measure().finally(() => {
      if (inflight === own) inflight = null;
    });
    inflight = own;
    return own;
  }

  /**
   * Forgets the last sample and the last share: the next read measures over a short window of its
   * own, as the very first one does, also beside a measurement that is still under way. For whoever
   * knows that nobody read for a long while, as the share since the last sample would be the mean
   * of all that time.
   */
  function restart(): void {
    restarts++;
    previous = null;
    lastPercent = null;
    inflight = null;
  }

  return { read, restart };
}
