/**
 * `RunSlots` (29f G2): the per-process cap on synchronous judgement and render
 * passes. A slot is taken before a pass is claimed and released whatever
 * happens; a full set answers null, never a wait.
 */
import { describe, expect, it } from "vitest";

import { BUSY_RETRY_AFTER_SECONDS, RunSlots } from "../../src/api/run-slots.js";

describe("RunSlots", () => {
  it("gives a release function while a slot is free and null when full", () => {
    const slots = new RunSlots(1);
    expect(slots.max).toBe(1);
    const release = slots.tryTake();
    expect(typeof release).toBe("function");
    expect(slots.inUse).toBe(1);
    expect(slots.tryTake()).toBeNull();
    expect(slots.inUse).toBe(1);
  });

  it("after a release (called twice) the next take succeeds", () => {
    const slots = new RunSlots(1);
    const release = slots.tryTake();
    if (release === null) throw new Error("no slot");
    release();
    release();
    expect(slots.inUse).toBe(0);
    expect(typeof slots.tryTake()).toBe("function");
  });

  it("a release is idempotent: called twice it frees its own slot once, never another's", () => {
    const slots = new RunSlots(2);
    const first = slots.tryTake();
    const second = slots.tryTake();
    if (first === null || second === null) throw new Error("two slots of two were not given");
    expect(slots.tryTake()).toBeNull();
    first();
    first();
    expect(slots.inUse).toBe(1);
    const again = slots.tryTake();
    expect(typeof again).toBe("function");
    expect(slots.tryTake()).toBeNull();
    second();
    again?.();
    expect(slots.inUse).toBe(0);
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses a max of %s", (max) => {
    expect(() => new RunSlots(max)).toThrow(/positive whole number/);
  });

  it("asks a refused caller to come back in 30 seconds", () => {
    expect(BUSY_RETRY_AFTER_SECONDS).toBe(30);
  });
});
