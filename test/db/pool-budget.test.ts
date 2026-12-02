import { describe, expect, it } from "vitest";

import {
  DEFAULT_API_MAX_RUNS,
  DEFAULT_DB_POOL_MAX,
  DEFAULT_TENANT_MAX_API_RUNS,
  parseApiMaxRuns,
  parseDbPoolMax,
  parseTenantMaxApiRuns,
} from "../../src/db/pool-budget.js";

const BAD = ["0", "04", " 4", "4e0", "x", "", "-1", "1.5"];

describe("parseDbPoolMax", () => {
  it("unset is the default, a plain positive whole number is itself", () => {
    expect(parseDbPoolMax(undefined)).toBe(10);
    expect(DEFAULT_DB_POOL_MAX).toBe(10);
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
