import { describe, expect, it } from "vitest";
import { DESCRIBE_LINK_MAX_CHARS, describeError, detailOf, messageOf } from "../src/errors.js";
import { jobError } from "../src/worker/jobs.js";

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
  it("never throws on hostile inputs", () => {
    const self = new Error("a"); (self as { cause?: unknown }).cause = self;
    expect(describeError(self)).toBe("a ← (cycle)");
    const agg = new AggregateError([], "agg"); (agg as { errors: unknown[] }).errors = [agg];
    expect(describeError(agg)).toBe("agg [(cycle)]");
    expect(describeError(new Error("x", { cause: "line1\nline2" }))).toBe("x ← line1");
    expect(describeError(new Error("x", { cause: Object.create(null) }))).toBe("x ← [unprintable object]");
    expect(describeError(new Error("x", { cause: { toString() { throw new Error("no"); } } }))).toBe("x ← [unprintable object]");
    const odd = new Error("y"); (odd as { message: unknown }).message = 42;
    expect(describeError(odd)).toBe("42");
    const getter = new Error("z"); Object.defineProperty(getter, "cause", { get() { throw new Error("boom"); } });
    expect(describeError(getter)).toBe("z ← [cause unreadable: boom]");
  });
  it("clips each link, so a long first link cannot push the root cause out of a job row", () => {
    // drizzle's first line is `Failed query: <the whole SQL on one line>`.
    const sqlLine = `Failed query: select ${"x, ".repeat(660)}y from pages`;
    expect(sqlLine.length).toBeGreaterThan(2000);
    const e = new Error(`${sqlLine}\nparams: 1,2`, {
      cause: new Error('duplicate key value violates unique constraint "jobs_pkey"'),
    });
    const described = describeError(e);
    const [first] = described.split(" ← ");
    expect(first).toBe(`${sqlLine.slice(0, DESCRIBE_LINK_MAX_CHARS)}…`);
    const stored = jobError(described);
    expect(stored).toBe(described);
    expect(stored.endsWith(' ← duplicate key value violates unique constraint "jobs_pkey"')).toBe(true);
  });
  it("keeps every link whole with clipLinks: false (a boot refusal's sentence is the fix)", () => {
    const sentence = `role 'ariadne' cannot VACUUM/ANALYZE: ${"pages (owner postgres), ".repeat(12)}links (owner postgres)`;
    expect(sentence.length).toBeGreaterThan(DESCRIBE_LINK_MAX_CHARS);
    expect(describeError(new Error(sentence), { clipLinks: false })).toBe(sentence);
  });
  it("messageOf is the message or String()", () => {
    expect(messageOf(new Error("m"))).toBe("m");
    expect(messageOf(42)).toBe("42");
  });
});

describe("detailOf", () => {
  it("shows the cause with its stack", () => {
    expect(detailOf(new Error("outer", { cause: new Error("root") }))).toContain("[cause]: Error: root");
  });

  it("returns a visible marker, never throws, for a value whose inspect throws", () => {
    const hostile = {
      [Symbol.for("nodejs.util.inspect.custom")]() {
        throw new Error("no inspecting me");
      },
    };
    expect(detailOf(hostile)).toBe("[uninspectable object: no inspecting me]");
  });
});
