/**
 * The per-process cap on synchronous judgement and render passes (Phase 29f
 * G2). `crawl_rules` and `crawl_render` run inside the API process that took
 * the call, each holding database connections for as long as it runs; with no
 * cap, a burst of them from many clients takes the whole pool and every other
 * call waits behind them. A pass takes a slot before it is claimed and gives it
 * back when it ends, whichever way; with every slot taken the call is refused
 * `SERVER_BUSY` (503) at once, never queued.
 *
 * The count is in memory and per process on purpose: it guards THIS process's
 * pool. The cap across processes is per tenant, and lives in the database
 * (`withPinnedJob`'s `maxPerTenant`).
 */

/**
 * The `Retry-After` (seconds) a `SERVER_BUSY` or `TENANT_BUSY` refusal carries:
 * long enough that a refused agent does not spin, short beside a pass.
 */
export const BUSY_RETRY_AFTER_SECONDS = 30;

export class RunSlots {
  readonly max: number;
  #inUse = 0;

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new Error(`RunSlots: max must be a positive whole number, got ${String(max)}`);
    }
    this.max = max;
  }

  /** How many slots are taken now. */
  get inUse(): number {
    return this.#inUse;
  }

  /**
   * A slot, as the function that gives it back, or null when every slot is
   * taken. The release is idempotent: a second call frees nothing, so a
   * `finally` that releases after an earlier release cannot free a slot some
   * other pass holds.
   */
  tryTake(): (() => void) | null {
    if (this.#inUse >= this.max) return null;
    this.#inUse += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#inUse -= 1;
    };
  }
}
