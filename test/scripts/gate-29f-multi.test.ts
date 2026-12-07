import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  assertGate29fDbName,
  decisionVerdict,
  parseMultiArgs,
  prepareOutDir,
  readJudgement,
} from "../../scripts/gate-29f-multi.js";
import { GATE_DERIVED_WAIT_MS } from "../../scripts/gate-derive-checks.js";

describe("gate-29f-multi refuses any database outside ariadne_gate29f", () => {
  it("accepts the gate's names", () => {
    expect(() => assertGate29fDbName("ariadne_gate29f_multi", "--db")).not.toThrow();
    expect(() => assertGate29fDbName("ariadne_gate29f_copy_k1_123_abcdef", "copy")).not.toThrow();
  });

  it.each(["ariadne", "postgres", "ariadne_gate29e_base", "ariadne_gate29", "ariadne_gate29f-multi", 'ariadne_gate29f"x', `ariadne_gate29f_${"x".repeat(60)}`])(
    "refuses %s",
    (name) => {
      expect(() => assertGate29fDbName(name, "--db")).toThrow(/must start with 'ariadne_gate29f'/);
    },
  );

  it("refuses a --db outside the prefix while parsing, before anything connects", () => {
    expect(() => parseMultiArgs(["--db", "ariadne", "--out", "/tmp/x"])).toThrow(/refusing --db 'ariadne'/);
  });
});

describe("parseMultiArgs", () => {
  it("defaults to three 50,000-page crawls", () => {
    expect(parseMultiArgs(["--db", "ariadne_gate29f_multi", "--out", "/tmp/x"])).toMatchObject({
      db: "ariadne_gate29f_multi",
      maxBig: 3,
      bigPages: 50_000,
    });
  });

  it("refuses a malformed count by name", () => {
    expect(() => parseMultiArgs(["--db", "ariadne_gate29f_multi", "--out", "/tmp/x", "--max-big", "0"])).toThrow(/--max-big/);
    expect(() => parseMultiArgs(["--db", "ariadne_gate29f_multi", "--out", "/tmp/x", "--big-pages", "5e4"])).toThrow(/--big-pages/);
    expect(() => parseMultiArgs(["--db", "ariadne_gate29f_multi", "--out", "/tmp/x", "--wat", "1"])).toThrow(/unknown argument/);
  });
});

describe("decisionVerdict (design G3's rule)", () => {
  it("keeps the vacuum at exactly the wait limit with both concurrent judgements green", () => {
    expect(decisionVerdict({ probeDerivedWaitMs: GATE_DERIVED_WAIT_MS, concurrentExitCodes: [0, 0] })).toEqual({
      kept: true,
      reasons: [],
    });
  });

  it("misses one millisecond over the limit", () => {
    const v = decisionVerdict({ probeDerivedWaitMs: GATE_DERIVED_WAIT_MS + 1, concurrentExitCodes: [0, 0] });
    expect(v.kept).toBe(false);
    expect(v.reasons[0]).toMatch(/over GATE_DERIVED_WAIT_MS/);
  });

  it("misses when either concurrent judgement fails, or the wait was never measured", () => {
    expect(decisionVerdict({ probeDerivedWaitMs: 0, concurrentExitCodes: [0, 1] }).kept).toBe(false);
    expect(decisionVerdict({ probeDerivedWaitMs: 0, concurrentExitCodes: [null, 0] }).kept).toBe(false);
    expect(decisionVerdict({ probeDerivedWaitMs: 0, concurrentExitCodes: [] }).kept).toBe(false);
    expect(decisionVerdict({ probeDerivedWaitMs: null, concurrentExitCodes: [0, 0] }).kept).toBe(false);
  });
});

describe("readJudgement", () => {
  it("reads the rules wall, the wait and the vacuum from gate-rules.ts --json-out, null when absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-29f-multi-"));
    try {
      const full = join(dir, "full.json");
      writeFileSync(
        full,
        JSON.stringify({
          durationsMs: { rules: 1234, derivedWait: 0 },
          derivedMs: { vacuumPages: 88.5 },
          passed: true,
          failures: [],
        }),
      );
      expect(readJudgement(full)).toEqual({
        rulesMs: 1234,
        derivedWaitMs: 0,
        vacuumPagesMs: 88.5,
        passed: true,
        failures: [],
      });
      const early = join(dir, "early.json");
      writeFileSync(early, JSON.stringify({ durationsMs: { rules: null }, derivedMs: null, passed: false, failures: ["threw: x"] }));
      expect(readJudgement(early)).toEqual({
        rulesMs: null,
        derivedWaitMs: null,
        vacuumPagesMs: null,
        passed: false,
        failures: ["threw: x"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gate-29f-multi refuses an --out that already holds files (final review, minor 5)", () => {
  it("makes a missing directory and accepts an empty one", () => {
    const root = mkdtempSync(join(tmpdir(), "gate29f-out-"));
    try {
      expect(() => prepareOutDir(join(root, "new", "dir"))).not.toThrow();
      expect(() => prepareOutDir(join(root, "new", "dir"))).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a directory holding an earlier run's step JSON, naming it", () => {
    const root = mkdtempSync(join(tmpdir(), "gate29f-out-"));
    try {
      writeFileSync(join(root, "probe-judge-k3.json"), "{}");
      expect(() => prepareOutDir(root)).toThrow(`refusing --out '${root}': it already holds 1 file(s)`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
