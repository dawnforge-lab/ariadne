import { describe, expect, it } from "vitest";

import { copyName, firstJudgementVerdict, runOrder, type RunResult } from "../../scripts/gate-first-judgement.js";

function run(side: "main" | "branch", rulesMs: number, over: Partial<RunResult> = {}): RunResult {
  return {
    side, rulesMs,
    derivedWaitMs: side === "main" ? null : 0,
    derivedSame: true, judgementSame: true, ...over,
  };
}

describe("runOrder", () => {
  it("alternates main and branch, main first", () => {
    expect(runOrder(2)).toEqual(["main", "branch", "main", "branch"]);
  });
});

describe("copyName", () => {
  it("starts with the 29e copy prefix, contains the run number and differs per run", () => {
    const name = copyName(3);
    expect(name.startsWith("ariadne_gate29e_copy_")).toBe(true);
    expect(name).toContain("3");
    expect(name).not.toBe(copyName(4));
    expect(name).toMatch(/^[a-z0-9_]+$/);
    expect(name.length).toBeLessThanOrEqual(63);
  });
});

describe("firstJudgementVerdict", () => {
  it("passes when the branch mean is exactly 40 000 ms below main's", () => {
    const v = firstJudgementVerdict([run("main", 200_000), run("branch", 160_000)]);
    expect(v.failures).toEqual([]);
    expect(v.mainMeanMs).toBe(200_000);
    expect(v.branchMeanMs).toBe(160_000);
  });

  it("averages every run of a side", () => {
    const v = firstJudgementVerdict([
      run("main", 190_000), run("branch", 100_000), run("main", 210_000), run("branch", 100_000),
    ]);
    expect(v.mainMeanMs).toBe(200_000);
    expect(v.branchMeanMs).toBe(100_000);
    expect(v.failures).toEqual([]);
  });

  it("fails, naming the saving and both means, when the branch is 39 999 ms below", () => {
    const v = firstJudgementVerdict([run("main", 200_000), run("branch", 160_001)]);
    expect(v.failures).toHaveLength(1);
    expect(v.failures[0]).toContain("39999");
    expect(v.failures[0]).toContain("200000");
    expect(v.failures[0]).toContain("160001");
  });

  it("fails naming the run when a run's derived columns or judgement differ", () => {
    const v = firstJudgementVerdict([
      run("main", 200_000), run("branch", 100_000, { derivedSame: false }),
      run("main", 200_000), run("branch", 100_000, { judgementSame: false }),
    ]);
    expect(v.failures).toHaveLength(2);
    expect(v.failures[0]).toContain("branch run 2");
    expect(v.failures[0]).toContain("derived");
    expect(v.failures[1]).toContain("branch run 4");
    expect(v.failures[1]).toContain("judgement");
  });

  it("fails when a branch run waited more than 5 000 ms, and allows exactly 5 000", () => {
    const slow = firstJudgementVerdict([run("main", 200_000), run("branch", 100_000, { derivedWaitMs: 5_001 })]);
    expect(slow.failures).toHaveLength(1);
    expect(slow.failures[0]).toContain("branch run 2");
    expect(slow.failures[0]).toContain("5001");
    const edge = firstJudgementVerdict([run("main", 200_000), run("branch", 100_000, { derivedWaitMs: 5_000 })]);
    expect(edge.failures).toEqual([]);
  });

  it("ignores derivedWaitMs on main runs, which report null", () => {
    const v = firstJudgementVerdict([run("main", 200_000, { derivedWaitMs: 999_999 }), run("branch", 100_000)]);
    expect(v.failures).toEqual([]);
  });

  it("fails a branch run that reported no derivedWait", () => {
    const v = firstJudgementVerdict([run("main", 200_000), run("branch", 100_000, { derivedWaitMs: null })]);
    expect(v.failures).toEqual(["branch run 2 reported no derivedWait"]);
  });

  it("refuses a result set with no run on one side rather than averaging nothing", () => {
    expect(() => firstJudgementVerdict([run("main", 1)])).toThrow(/branch/);
    expect(() => firstJudgementVerdict([run("branch", 1)])).toThrow(/main/);
  });
});
