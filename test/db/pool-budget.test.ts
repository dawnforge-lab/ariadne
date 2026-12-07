import { describe, expect, it } from "vitest";

import {
  CRAWL_DB_LANES,
  DEFAULT_API_MAX_RUNS,
  DEFAULT_DB_POOL_MAX,
  DEFAULT_TENANT_MAX_API_RUNS,
  POOL_RESERVE,
  RENDER_RUN_PEAK_CLIENTS,
  RULES_DB_LANES,
  RULES_RUN_PEAK_CLIENTS,
  WORKER_JOB_PEAK_CLIENTS,
  assertPoolBudget,
  parseApiMaxRuns,
  parseDbPoolMax,
  parseTenantMaxApiRuns,
} from "../../src/db/pool-budget.js";

const BAD = ["0", "04", " 4", "4e0", "x", "", "-1", "1.5"];

describe("parseDbPoolMax", () => {
  it("unset is the default, a plain positive whole number is itself", () => {
    expect(parseDbPoolMax(undefined)).toBe(14);
    expect(DEFAULT_DB_POOL_MAX).toBe(14);
    expect(parseDbPoolMax("4")).toBe(4);
  });

  it.each(["0", "04", " 4", "4e0", "x", ""])("refuses %j by name", (raw) => {
    expect(() => parseDbPoolMax(raw)).toThrow(/ARIADNE_DB_POOL_MAX must be a positive whole number/);
  });
});

describe("parseApiMaxRuns (29f G2)", () => {
  it("unset is the default, 3; a plain positive whole number is itself", () => {
    expect(DEFAULT_API_MAX_RUNS).toBe(3);
    expect(parseApiMaxRuns(undefined)).toBe(3);
    expect(parseApiMaxRuns("1")).toBe(1);
    expect(parseApiMaxRuns("12")).toBe(12);
  });

  it.each(BAD)("refuses %j by name", (raw) => {
    expect(() => parseApiMaxRuns(raw)).toThrow(/ARIADNE_API_MAX_RUNS must be a positive whole number/);
  });
});

describe("parseTenantMaxApiRuns (29f G2)", () => {
  it("unset is the default, 1; a plain positive whole number is itself", () => {
    expect(DEFAULT_TENANT_MAX_API_RUNS).toBe(1);
    expect(parseTenantMaxApiRuns(undefined)).toBe(1);
    expect(parseTenantMaxApiRuns("2")).toBe(2);
  });

  it.each(BAD)("refuses %j by name", (raw) => {
    expect(() => parseTenantMaxApiRuns(raw)).toThrow(
      /ARIADNE_TENANT_MAX_API_RUNS must be a positive whole number/,
    );
  });
});

describe("assertPoolBudget (29f G2)", () => {
  it("pins the caps and the reserve", () => {
    expect([RULES_RUN_PEAK_CLIENTS, RENDER_RUN_PEAK_CLIENTS, WORKER_JOB_PEAK_CLIENTS, POOL_RESERVE]).toEqual([2, 4, 4, 2]);
  });

  it("lanes the runs at those caps (Task 12): a crawl at the job's, a rules run at the rules run's", () => {
    expect([CRAWL_DB_LANES, RULES_DB_LANES]).toEqual([WORKER_JOB_PEAK_CLIENTS, RULES_RUN_PEAK_CLIENTS]);
    // The worker job's peak is derived from its links' lanes, so the budget cannot drift from them.
    expect(WORKER_JOB_PEAK_CLIENTS).toBe(Math.max(CRAWL_DB_LANES, RENDER_RUN_PEAK_CLIENTS, RULES_DB_LANES));
  });

  it("the defaults fit: the API at 3 runs needs exactly the default pool of 14, and 13 does not", () => {
    expect(() => assertPoolBudget("api", { runs: DEFAULT_API_MAX_RUNS, poolMax: DEFAULT_DB_POOL_MAX })).not.toThrow();
    expect(() => assertPoolBudget("api", { runs: 3, poolMax: 13 })).toThrow(
      "ARIADNE_API_MAX_RUNS (3) × 4 clients per run + 2 reserved = 14 exceeds ARIADNE_DB_POOL_MAX (13)",
    );
  });

  it("the API refuses runs that cannot fit, naming both variables", () => {
    expect(() => assertPoolBudget("api", { runs: 5, poolMax: 14 })).toThrow(
      /ARIADNE_API_MAX_RUNS \(5\).*ARIADNE_DB_POOL_MAX \(14\)/,
    );
  });

  it("the worker needs concurrency x the job peak + the reserve", () => {
    expect(() => assertPoolBudget("worker", { runs: 3, poolMax: 14 })).not.toThrow();
    expect(() => assertPoolBudget("worker", { runs: 4, poolMax: 14 })).toThrow(
      "ARIADNE_WORKER_CONCURRENCY (4) × 4 clients per run + 2 reserved = 18 exceeds ARIADNE_DB_POOL_MAX (14)",
    );
  });
});
