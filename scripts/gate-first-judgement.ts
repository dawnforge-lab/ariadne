/**
 * Phase 29e gate tooling: time FIRST judgements on copies of one unjudged crawl,
 * alternating a main checkout and the branch checkout.
 *
 * A rules run on a crawl that has already been judged is not what an agent
 * waits for after a crawl: the first run derives everything. So the gate keeps
 * ONE unjudged crawl in a template database (`gate-rules.ts --stop-before-rules`)
 * and, for each timed run, creates a fresh copy with
 * `create database … template …`, judges the copy from one checkout, exports
 * its derived columns and judgement, and drops the copy.
 *
 *   DATABASE_URL=postgresql://…/anything npx tsx scripts/gate-first-judgement.ts \
 *     --template ariadne_gate29e_base --crawl <id> \
 *     --main <main checkout> --branch <branch checkout> --out <dir> [--runs <n>]
 *
 * `DATABASE_URL` names the server and credentials; its database is replaced by
 * `postgres` for the admin connection and by each copy for the runs. `--runs`
 * is the number of runs per side (default 2): the order is main, branch, main,
 * branch. Every export is compared with run 1 (a main run), and the verdict
 * (`firstJudgementVerdict`) fails the script on a differing export, a
 * first-judgement saving below the gate's, or a branch run that waited too long
 * for the link chain.
 *
 * SAFETY. The template and every copy must be named `ariadne_gate…`. The script
 * drops only databases it created in this process, each in a `finally`; a drop
 * that fails fails the script. Dropping the template is never done here.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import pg from "pg";

import { GATE_DERIVED_WAIT_MS, GATE_FIRST_JUDGEMENT_SAVING_MS } from "./gate-derive-checks.js";
import { compareDerivedFiles } from "./gate-derived.js";
import { compareJudgementFiles } from "./gate-judgement.js";

const GATE_DB_PREFIX = "ariadne_gate";
const COPY_PREFIX = "ariadne_gate29e_copy_";
/** Runs per side when `--runs` is absent. */
const DEFAULT_RUNS = 2;
/** The gate's heap cap: `node --max-old-space-size` and `ARIADNE_HEAP_MB` carry the same number. */
const GATE_HEAP_MB = 384;
/** Postgres identifiers are at most 63 bytes. */
const MAX_DB_NAME = 63;
/** A database name the script will quote into SQL. */
const SAFE_DB_NAME = /^[a-z0-9_]+$/;

export type Side = "main" | "branch";

export interface RunResult {
  side: Side;
  /** `durationsMs.rules` of the run's `--json-out`. */
  rulesMs: number;
  /** `durationsMs.derivedWait`: null on main, which has no such measurement. */
  derivedWaitMs: number | null;
  /** The run's derived page columns equal run 1's. */
  derivedSame: boolean;
  /** The run's findings and metrics equal run 1's. */
  judgementSame: boolean;
}

/** The sides in the order the runs happen: main, branch, main, branch, … */
export function runOrder(runs: number): Side[] {
  if (!Number.isInteger(runs) || runs < 1) throw new RangeError(`--runs must be a whole number of at least 1, got ${String(runs)}`);
  return Array.from({ length: runs * 2 }, (_, i): Side => (i % 2 === 0 ? "main" : "branch"));
}

/** Names this process's copies apart from any other process's, so a crashed earlier run cannot collide. */
const PROCESS_TAG = `${process.pid}_${randomBytes(3).toString("hex")}`;

/** The database name of run `n`'s copy. */
export function copyName(n: number): string {
  return `${COPY_PREFIX}${n}_${PROCESS_TAG}`;
}

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/** The gate's clauses 4 and 5, over a finished set of runs. Throws on a side with no run. */
export function firstJudgementVerdict(
  results: readonly RunResult[],
): { mainMeanMs: number; branchMeanMs: number; failures: string[] } {
  const mainRuns = results.filter((r) => r.side === "main");
  const branchRuns = results.filter((r) => r.side === "branch");
  if (mainRuns.length === 0) throw new RangeError("gate-first-judgement: no main run to compare against");
  if (branchRuns.length === 0) throw new RangeError("gate-first-judgement: no branch run to compare");
  const mainMeanMs = mean(mainRuns.map((r) => r.rulesMs));
  const branchMeanMs = mean(branchRuns.map((r) => r.rulesMs));
  const failures: string[] = [];
  const savingMs = mainMeanMs - branchMeanMs;
  if (savingMs < GATE_FIRST_JUDGEMENT_SAVING_MS) {
    failures.push(
      `the branch's first judgement saves ${Math.round(savingMs)} ms against main (main mean ${Math.round(mainMeanMs)} ms, ` +
        `branch mean ${Math.round(branchMeanMs)} ms); the gate needs at least ${GATE_FIRST_JUDGEMENT_SAVING_MS} ms`,
    );
  }
  results.forEach((r, i) => {
    const name = `${r.side} run ${i + 1}`;
    if (!r.derivedSame) failures.push(`${name}: the derived columns differ from run 1`);
    if (!r.judgementSame) failures.push(`${name}: the judgement differs from run 1`);
    if (r.side !== "branch") return; // main has no derivedWait to check
    if (r.derivedWaitMs === null) failures.push(`${name} reported no derivedWait`);
    else if (r.derivedWaitMs > GATE_DERIVED_WAIT_MS) {
      failures.push(`${name} waited ${r.derivedWaitMs} ms for the link chain; the gate allows at most ${GATE_DERIVED_WAIT_MS} ms`);
    }
  });
  return { mainMeanMs, branchMeanMs, failures };
}

interface Args {
  template: string;
  crawl: string;
  main: string;
  branch: string;
  out: string;
  runs: number;
}

function parseArgs(argv: readonly string[]): Args {
  const usage =
    "gate-first-judgement: --template <db> --crawl <id> --main <dir> --branch <dir> --out <dir> [--runs <n>]";
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const arg = argv[i] as string;
    const value = argv[i + 1];
    if (!["--template", "--crawl", "--main", "--branch", "--out", "--runs"].includes(arg)) {
      throw new RangeError(`gate-first-judgement: unknown argument ${JSON.stringify(arg)}. ${usage}`);
    }
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new RangeError(`${arg} needs a value, got ${value === undefined ? "nothing" : JSON.stringify(value)}`);
    }
    values.set(arg, value);
  }
  const need = (name: string): string => {
    const v = values.get(name);
    if (v === undefined) throw new RangeError(`${name} is required. ${usage}`);
    return v;
  };
  const runsRaw = values.get("--runs");
  const runs = runsRaw === undefined ? DEFAULT_RUNS : Number(runsRaw);
  runOrder(runs); // validates
  return {
    template: need("--template"),
    crawl: need("--crawl"),
    main: resolve(need("--main")),
    branch: resolve(need("--branch")),
    out: resolve(need("--out")),
    runs,
  };
}

/** Refuse any name that is not a plain `ariadne_gate…` identifier: it is quoted into SQL and may be dropped. */
function assertGateDbName(name: string, what: string): void {
  if (!name.startsWith(GATE_DB_PREFIX) || !SAFE_DB_NAME.test(name) || name.length > MAX_DB_NAME) {
    throw new Error(
      `gate-first-judgement: refusing ${what} '${name}': it must start with '${GATE_DB_PREFIX}', use only [a-z0-9_] and fit ${MAX_DB_NAME} characters`,
    );
  }
}

function serverUrl(): URL {
  const raw = process.env["DATABASE_URL"];
  if (raw === undefined || raw === "") throw new Error("DATABASE_URL must be set (no fallback)");
  return new URL(raw);
}

function urlFor(base: URL, database: string): string {
  const u = new URL(base.href);
  u.pathname = `/${database}`;
  return u.href;
}

/** Run `node --import tsx <script> …args` in `cwd`, appending its output to `log`; reject on a non-zero exit. */
function runNode(
  label: string,
  cwd: string,
  nodeFlags: readonly string[],
  script: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  log: string,
): Promise<void> {
  const fd = openSync(log, "a");
  return new Promise<void>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [...nodeFlags, "--import", "tsx", script, ...args], {
      cwd,
      env,
      stdio: ["ignore", fd, fd],
    });
    child.once("error", (error) => rejectRun(new Error(`gate-first-judgement: ${label} could not start (${error.message}); log ${log}`)));
    child.once("close", (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`gate-first-judgement: ${label} exited ${code === null ? `on ${String(signal)}` : String(code)}; see ${log}`));
    });
  }).finally(() => closeSync(fd));
}

interface RunFiles { json: string; derived: string; judgement: string }

function readDurations(jsonPath: string, side: Side, n: number): { rulesMs: number; derivedWaitMs: number | null } {
  const where = `run ${n} (${side}) ${jsonPath}`;
  const parsed: unknown = JSON.parse(readFileSync(jsonPath, "utf8"));
  const durations = (parsed as { durationsMs?: Record<string, unknown> } | null)?.durationsMs;
  if (durations === undefined || durations === null || typeof durations !== "object") {
    throw new Error(`gate-first-judgement: ${where} has no durationsMs`);
  }
  const rules = durations["rules"];
  if (typeof rules !== "number") throw new Error(`gate-first-judgement: ${where} has no durationsMs.rules (the rules phase did not finish)`);
  const wait = durations["derivedWait"];
  if (wait !== undefined && wait !== null && typeof wait !== "number") {
    throw new Error(`gate-first-judgement: ${where} durationsMs.derivedWait is neither a number nor null`);
  }
  return { rulesMs: rules, derivedWaitMs: wait ?? null };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  assertGateDbName(args.template, "--template");
  const base = serverUrl();
  mkdirSync(args.out, { recursive: true });
  const order = runOrder(args.runs);
  const admin = new pg.Client({ connectionString: urlFor(base, "postgres") });
  await admin.connect();
  /** Every database this process created and has not yet dropped: the only ones it may drop. */
  const created = new Set<string>();
  const files: RunFiles[] = [];
  const sides: Side[] = [];
  try {
    for (const [i, side] of order.entries()) {
      const n = i + 1;
      const copy = copyName(n);
      assertGateDbName(copy, "copy name");
      const stem = join(args.out, `run-${n}-${side}`);
      const run: RunFiles = { json: `${stem}.json`, derived: `${stem}.derived.jsonl`, judgement: `${stem}.judgement.jsonl` };
      const log = `${stem}.log`;
      writeFileSync(log, "");
      console.log(`run ${n}/${order.length} (${side}): copying ${args.template} to ${copy}`);
      let runError: unknown = null;
      await admin.query(`create database "${copy}" template "${args.template}"`);
      created.add(copy);
      try {
        const env = { ...process.env, DATABASE_URL: urlFor(base, copy), GATE_CRAWL_ID: args.crawl, ARIADNE_HEAP_MB: String(GATE_HEAP_MB) };
        const cwd = side === "main" ? args.main : args.branch;
        await runNode(
          `run ${n} (${side}) scripts/gate-rules.ts`,
          cwd,
          [`--max-old-space-size=${GATE_HEAP_MB}`],
          "scripts/gate-rules.ts",
          ["--json-out", run.json],
          env,
          log,
        );
        // Exports always come from the branch checkout, so both sides are read by one reader.
        await runNode(`run ${n} (${side}) scripts/gate-derived.ts --export`, args.branch, [], "scripts/gate-derived.ts",
          ["--export", "--crawl", args.crawl, "--out", run.derived], env, log);
        await runNode(`run ${n} (${side}) scripts/gate-judgement.ts --export`, args.branch, [], "scripts/gate-judgement.ts",
          ["--export", "--crawl", args.crawl, "--out", run.judgement], env, log);
      } catch (error) {
        runError = error;
      }
      let dropError: unknown = null;
      try {
        if (!created.has(copy)) throw new Error(`gate-first-judgement: refusing to drop '${copy}': this process did not create it`);
        await admin.query(`drop database "${copy}"`);
        created.delete(copy);
      } catch (error) {
        dropError = error;
      }
      if (runError !== null && dropError !== null) {
        throw new AggregateError([runError, dropError], `run ${n} (${side}) failed, and so did dropping '${copy}' (left behind)`);
      }
      if (runError !== null) throw runError;
      if (dropError !== null) throw dropError;
      files.push(run);
      sides.push(side);
    }
  } finally {
    await admin.end();
  }

  // Compare every export with run 1, a main run.
  const first = files[0] as RunFiles;
  const results: RunResult[] = [];
  const diffNotes: string[] = [];
  for (const [i, run] of files.entries()) {
    const side = sides[i] as Side;
    const { rulesMs, derivedWaitMs } = readDurations(run.json, side, i + 1);
    let derivedSame = true;
    let judgementSame = true;
    if (i > 0) {
      const d = await compareDerivedFiles(first.derived, run.derived);
      derivedSame = d.total === 0;
      for (const m of d.differences) diffNotes.push(`run ${i + 1} (${side}) derived: ${m}`);
      const j = await compareJudgementFiles(first.judgement, run.judgement);
      judgementSame = j.differences === 0;
      for (const m of j.listed) diffNotes.push(`run ${i + 1} (${side}) judgement: ${m}`);
    }
    results.push({ side, rulesMs, derivedWaitMs, derivedSame, judgementSame });
  }
  const verdict = firstJudgementVerdict(results);

  console.log("");
  console.log("run  side    rules ms  derivedWait ms  derived  judgement");
  results.forEach((r, i) => {
    console.log(
      `${String(i + 1).padStart(3)}  ${r.side.padEnd(6)}  ${String(Math.round(r.rulesMs)).padStart(8)}  ` +
        `${(r.derivedWaitMs === null ? "-" : String(Math.round(r.derivedWaitMs))).padStart(14)}  ` +
        `${(i === 0 ? "ref" : r.derivedSame ? "same" : "DIFFERS").padEnd(7)}  ${i === 0 ? "ref" : r.judgementSame ? "same" : "DIFFERS"}`,
    );
  });
  console.log(`main mean ${Math.round(verdict.mainMeanMs)} ms, branch mean ${Math.round(verdict.branchMeanMs)} ms, saving ${Math.round(verdict.mainMeanMs - verdict.branchMeanMs)} ms (gate: at least ${GATE_FIRST_JUDGEMENT_SAVING_MS})`);
  writeFileSync(
    join(args.out, "summary.json"),
    `${JSON.stringify(
      {
        template: args.template,
        crawlId: args.crawl,
        runs: results,
        mainMeanMs: verdict.mainMeanMs,
        branchMeanMs: verdict.branchMeanMs,
        savingMs: verdict.mainMeanMs - verdict.branchMeanMs,
        failures: verdict.failures,
        differences: diffNotes,
        passed: verdict.failures.length === 0,
      },
      null,
      2,
    )}\n`,
  );
  for (const note of diffNotes) console.error(`  ${note}`);
  if (verdict.failures.length > 0) {
    for (const f of verdict.failures) console.error(`FAIL: ${f}`);
    console.error("FIRST JUDGEMENT FAILED");
    return 1;
  }
  console.log("first judgement passed");
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
