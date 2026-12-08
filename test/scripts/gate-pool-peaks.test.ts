import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { poolPeakVerdict, type PoolPhasePeak } from "../../scripts/gate-pool-peaks.js";

const lane = { limit: 4, constant: "CRAWL_DB_LANES" };
const peak = (sampledPeak: number, exactPeak: number): PoolPhasePeak => ({
  sampledPeak,
  exactPeak,
  waitingPeak: 0,
  samples: 100,
});

describe("poolPeakVerdict (29f gate, --pool-peaks)", () => {
  it("passes both peaks at the lane", () => {
    expect(poolPeakVerdict("crawl", peak(4, 4), lane).failures).toEqual([]);
  });

  it("fails an exact peak over the lane that the sampler missed", () => {
    const { failures } = poolPeakVerdict("render", peak(3, 5), { limit: 4, constant: "RENDER_RUN_PEAK_CLIENTS" });
    expect(failures).toEqual([
      "the render phase checked out 5 main-pool clients at once (pool events), over RENDER_RUN_PEAK_CLIENTS (4)",
    ]);
  });

  it("fails a sampled peak over the lane", () => {
    const { failures } = poolPeakVerdict("crawl", peak(5, 4), lane);
    expect(failures).toEqual(["the crawl phase held 5 main-pool clients (sampled), over CRAWL_DB_LANES (4)"]);
  });

  it("names both when both are over, and prints both numbers in the line", () => {
    const verdict = poolPeakVerdict("crawl", peak(14, 14), lane);
    expect(verdict.failures).toHaveLength(2);
    expect(verdict.line).toContain("sampled peak 14, exact 14 (limit CRAWL_DB_LANES = 4)");
  });
});

describe("gate-rules.ts wires the verdict (the script runs main() on import, so its source is pinned)", () => {
  const SRC = readFileSync(join(import.meta.dirname, "../../scripts/gate-rules.ts"), "utf8");

  it("turns every verdict failure into a run failure, never a warning", () => {
    expect(SRC).toContain("failures.push(...verdict.failures)");
    expect(SRC).not.toMatch(/warnings\.push\([^)]*pool events/s);
  });

  it("checks the crawl and render peaks before --stop-before-rules returns", () => {
    const end = SRC.indexOf("STOP BEFORE RULES — NOT the gate: crawl");
    const stop = SRC.slice(SRC.lastIndexOf("if (stopEarly) {", end), end);
    expect(stop.length).toBeLessThan(800);
    expect(stop).toContain('poolPeakFailures(renderReport === null ? ["crawl"] : ["crawl", "render"])');
    expect(stop).toContain("return 1;");
  });
});
