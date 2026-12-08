/**
 * Phase 29f gate: the main-pool peak check of `gate-rules.ts --pool-peaks`,
 * kept apart from the script because the script runs `main()` on import.
 *
 * Each phase reports two peaks. The sampled one (`totalCount - idleCount`
 * every few ms) can miss a short peak between samples; the exact one counts
 * checkouts from the pool's own acquire/release events and cannot miss one.
 * Either over the phase's lane fails the run: a peak the sampler missed is
 * still a peak.
 */

export interface PoolPhasePeak {
  /** Highest `totalCount - idleCount` sampled (it counts a client still connecting too). */
  sampledPeak: number;
  /** Highest count of clients checked out at once, from the pool's acquire/release events. */
  exactPeak: number;
  /** Highest `waitingCount` sampled: queries queued for a client (recorded). */
  waitingPeak: number;
  samples: number;
}

export interface PoolPhaseLimit {
  /** The phase's lane count. */
  limit: number;
  /** The constant it comes from, named in the line and in each failure. */
  constant: string;
}

/** The report line for one phase, and a failure for each peak over its lane. */
export function poolPeakVerdict(
  phase: string,
  peak: PoolPhasePeak,
  { limit, constant }: PoolPhaseLimit,
): { line: string; failures: string[] } {
  const line =
    `sampled peak ${peak.sampledPeak}, exact ${peak.exactPeak} (limit ${constant} = ${limit}), ` +
    `waiting ${peak.waitingPeak}, ${peak.samples.toLocaleString()} samples`;
  const failures: string[] = [];
  if (peak.sampledPeak > limit) {
    failures.push(`the ${phase} phase held ${peak.sampledPeak} main-pool clients (sampled), over ${constant} (${limit})`);
  }
  if (peak.exactPeak > limit) {
    failures.push(
      `the ${phase} phase checked out ${peak.exactPeak} main-pool clients at once (pool events), over ${constant} (${limit})`,
    );
  }
  return { line, failures };
}
