/**
 * Phase 29e gate constants, each stated once. The gate scripts import them;
 * nothing restates the numbers.
 */

/** `deriveLinkCounts` + `deriveLinkScore` wall time above which the gate warns (a warning, not a failure). */
export const GATE_LINK_DERIVE_MS = 60_000;
/** `deriveClickDepth` wall time above which the gate warns (a warning, not a failure). */
export const GATE_CLICK_DEPTH_MS = 30_000;
/** The longest a branch run may wait for the background link chain at the wait point (a hard failure above it). */
export const GATE_DERIVED_WAIT_MS = 5_000;
/** The least the branch's mean first judgement must undercut main's by (a hard failure below it). */
export const GATE_FIRST_JUDGEMENT_SAVING_MS = 50_000;

/** The `derivedMs` keys the gate reads; a run that reports none of one of them measured nothing. */
export const TIMED_DERIVED_KEYS = ["deriveLinkCounts", "deriveLinkScore", "deriveClickDepth"] as const;

export interface DeriveChecks {
  linkDeriveMs: number;
  clickDepthMs: number;
  failures: string[];
  warnings: string[];
}

/**
 * Judge the link-derivation timings of one rules run. The wait is a hard
 * failure on the gate; the two budgets are warnings (the chain runs in the
 * background now, so only the wait costs the caller). A missing timed key is a
 * failure on any run, never a default.
 */
export function deriveChecks(input: {
  isGate: boolean;
  derivedMs: Record<string, number>;
  derivedWaitMs: number;
}): DeriveChecks {
  const { isGate, derivedMs, derivedWaitMs } = input;
  const missing = TIMED_DERIVED_KEYS.filter((name) => derivedMs[name] === undefined);
  if (missing.length > 0) {
    return {
      linkDeriveMs: 0,
      clickDepthMs: 0,
      failures: [
        `the rules run reported no derivedMs for ${missing.join(", ")} ` +
          `(got ${Object.keys(derivedMs).join(", ") || "none"})`,
      ],
      warnings: [],
    };
  }
  const linkDeriveMs = Math.round(derivedMs["deriveLinkCounts"]! + derivedMs["deriveLinkScore"]!);
  const clickDepthMs = Math.round(derivedMs["deriveClickDepth"]!);
  const failures: string[] = [];
  const warnings: string[] = [];
  if (isGate) {
    const waitMs = Math.round(derivedWaitMs);
    if (waitMs > GATE_DERIVED_WAIT_MS) {
      failures.push(
        `the rules run waited ${waitMs} ms for the background link chain, ` +
          `over the ${GATE_DERIVED_WAIT_MS} ms limit`,
      );
    }
    if (linkDeriveMs > GATE_LINK_DERIVE_MS) {
      warnings.push(`link derivations took ${linkDeriveMs} ms, over the ${GATE_LINK_DERIVE_MS} ms budget`);
    }
    if (clickDepthMs > GATE_CLICK_DEPTH_MS) {
      warnings.push(`deriveClickDepth took ${clickDepthMs} ms, over the ${GATE_CLICK_DEPTH_MS} ms budget`);
    }
  }
  return { linkDeriveMs, clickDepthMs, failures, warnings };
}
