import { describe, expect, it } from "vitest";

import { DEFAULT_DB_POOL_MAX, parseDbPoolMax } from "../../src/db/pool-budget.js";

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
