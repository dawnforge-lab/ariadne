import { describe, expect, it } from "vitest";
import { describeError, messageOf } from "../src/errors.js";

describe("describeError", () => {
  it("walks a three-deep cause chain, outermost first", () => {
    const e = new Error("derivation 'linkScore' threw", {
      cause: new Error("query failed\nat line 2", { cause: new Error("canceling statement due to statement timeout") }),
    });
    expect(describeError(e)).toBe(
      "derivation 'linkScore' threw ← query failed ← canceling statement due to statement timeout",
    );
  });
  it("lists an aggregate's members in brackets", () => {
    const e = new AggregateError([new Error("a", { cause: new Error("a1") }), "b"], "both failed");
    expect(describeError(e)).toBe("both failed [a ← a1; b]");
  });
  it("cuts a cycle and caps depth", () => {
    const a = new Error("a"); const b = new Error("b", { cause: a }); (a as { cause?: unknown }).cause = b;
    expect(describeError(a)).toBe("a ← b ← (cycle)");
    let deep: Error = new Error("e6");
    for (const m of ["e5", "e4", "e3", "e2", "e1"]) deep = new Error(m, { cause: deep });
    expect(describeError(deep, { maxDepth: 3 })).toBe("e1 ← e2 ← e3 ← …");
  });
  it("handles non-Error values and empty messages", () => {
    expect(describeError(null)).toBe("null");
    expect(describeError(new Error("x", { cause: { code: 7 } }))).toBe("x ← [object Object]");
    expect(describeError(new TypeError(""))).toBe("TypeError");
  });
  it("messageOf is the message or String()", () => {
    expect(messageOf(new Error("m"))).toBe("m");
    expect(messageOf(42)).toBe("42");
  });
});
