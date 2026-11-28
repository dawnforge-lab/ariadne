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
