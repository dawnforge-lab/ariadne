import { describe, expect, it } from "vitest";

import { deriveChecks } from "../../scripts/gate-derive-checks.js";

const timings = { deriveLinkCounts: 1_000, deriveLinkScore: 2_000, deriveClickDepth: 3_000 };

describe("deriveChecks", () => {
  it("passes a 5 000 ms wait on the gate and fails 5 001 ms, naming both numbers", () => {
    expect(deriveChecks({ isGate: true, derivedMs: timings, derivedWaitMs: 5_000 }).failures).toEqual([]);
    const { failures } = deriveChecks({ isGate: true, derivedMs: timings, derivedWaitMs: 5_001 });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("5001");
    expect(failures[0]).toContain("5000");
  });

  it("warns, without failing, when the link derive and click depth exceed their budgets on the gate", () => {
    const result = deriveChecks({
      isGate: true,
      derivedMs: { deriveLinkCounts: 30_000, deriveLinkScore: 30_001, deriveClickDepth: 30_001 },
      derivedWaitMs: 0,
    });
    expect(result.failures).toEqual([]);
    expect(result.warnings).toHaveLength(2);
  });

  it("neither fails nor warns off the gate", () => {
    const result = deriveChecks({
      isGate: false,
      derivedMs: { deriveLinkCounts: 90_000, deriveLinkScore: 90_000, deriveClickDepth: 90_000 },
      derivedWaitMs: 60_000,
    });
    expect(result.failures).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("fails on a missing timed key, naming it and the keys present", () => {
    const { failures } = deriveChecks({
      isGate: false,
      derivedMs: { deriveLinkCounts: 1, deriveClickDepth: 2 },
      derivedWaitMs: 0,
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("deriveLinkScore");
    expect(failures[0]).toContain("deriveLinkCounts, deriveClickDepth");
  });

  it("reports linkDeriveMs as counts plus score, rounded, and clickDepthMs rounded", () => {
    const result = deriveChecks({
      isGate: false,
      derivedMs: { deriveLinkCounts: 1_000.4, deriveLinkScore: 2_000.4, deriveClickDepth: 3_000.6 },
      derivedWaitMs: 0,
    });
    expect(result.linkDeriveMs).toBe(3_001);
    expect(result.clickDepthMs).toBe(3_001);
  });
});
