/**
 * Phase 29f gate, G3: measure the closing vacuum on a `pages` table holding
 * many crawls, and apply the design's decision rule to the numbers.
 *
 *   DATABASE_URL=postgresql://…/postgres npx tsx scripts/gate-29f-multi.ts \
 *     --db ariadne_gate29f_multi --out <dir> [--max-big 3] [--big-pages 50000]
 *
 * `DATABASE_URL` names the server and credentials; its database is replaced by
 * `postgres` for the admin connection, by `--db` for the crawls and by each
 * template copy for the judgements. Every child is `scripts/gate-rules.ts`
 * under the gate's heap cap (384 MB), run from this checkout.
 *
 * THE STEPS (design G3; plan Task 10). Each writes one JSON line to
 * `<out>/multi.jsonl` as it finishes, so a run that stops part-way still has
 * its evidence; each child's output goes to `<out>/<step>.log`.
 *   1. Create `--db` and migrate it (`npm run db:migrate`); crawl the 2,000-page
 *      probe with `--stop-before-rules` (kept unjudged).
 *   2. For k = 1..`--max-big`: crawl one more `--big-pages` site with
 *      `--stop-before-rules`; copy `--db` (`create database … template …`),
 *      judge the probe on the copy (`GATE_CRAWL_ID`), record `vacuumPages`,
 *      `derivedWaitMs`, the rules wall time and the size of `pages` (rows,
 *      `pg_total_relation_size`, `pg_indexes_size`); drop the copy.
 *   3. On a copy, judge the last big crawl on the full table.
 *   4. On a copy, judge the probe and the last big crawl at once (two
 *      processes), recording each one's wall time, `derivedWaitMs`,
 *      `vacuumPages` and exit status.
 *
 * THE DECISION RULE (design G3, set before the numbers): the vacuum stays as it
 * is when the probe's `derivedWaitMs` at k = 3 is at most
 * `GATE_DERIVED_WAIT_MS` AND both concurrent judgements exit 0. Otherwise the
 * gate stops for an owner ruling. The verdict is the last line of
 * `multi.jsonl`; a missed rule exits 1. A run with `--max-big` other than 3 or
 * `--big-pages` other than 50,000 is a smoke run and says so: its verdict is
 * not the gate's.
 *
 * SAFETY. Every database it touches must be named `ariadne_gate29f…`. It
 * refuses a `--db` that already exists (it never drops one it did not create),
 * drops only the copies it created in this process, and leaves `--db` in place
 * for the owner. A judgement step whose child fails records the failure and
 * stops the run (no step is skipped silently); only step 4 records exit
 * statuses as data, because the decision rule reads them. It refuses an `--out`
 * that already holds files, so no earlier run's step JSON is read as this run's.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import pg from "pg";

import { describeError } from "../src/errors.js";
import { GATE_DERIVED_WAIT_MS } from "./gate-derive-checks.js";

/** Every database this script names starts with this. */
export const GATE29F_DB_PREFIX = "ariadne_gate29f";
const COPY_PREFIX = "ariadne_gate29f_copy_";
/** The probe crawl's size (design G3). */
const PROBE_PAGES = 2_000;
/** The measured crawls' size and count (design G3); smaller values make a smoke run. */
const BIG_PAGES = 50_000;
const MAX_BIG = 3;
/** The gate's heap cap: `node --max-old-space-size` and `ARIADNE_HEAP_MB` carry the same number. */
const GATE_HEAP_MB = 384;
/** Postgres identifiers are at most 63 bytes. */
const MAX_DB_NAME = 63;
/** A database name the script will quote into SQL. */
const SAFE_DB_NAME = /^[a-z0-9_]+$/;

/** Refuse a name that is not a plain `ariadne_gate29f…` identifier: it is quoted into SQL, and copies are dropped. */
export function assertGate29fDbName(name: string, what: string): void {
  if (!name.startsWith(GATE29F_DB_PREFIX) || !SAFE_DB_NAME.test(name) || name.length > MAX_DB_NAME) {
    throw new Error(
      `gate-29f-multi: refusing ${what} '${name}': it must start with '${GATE29F_DB_PREFIX}', ` +
        `use only [a-z0-9_] and fit ${MAX_DB_NAME} characters`,
    );
  }
}

export interface MultiArgs {
  db: string;
  out: string;
  maxBig: number;
  bigPages: number;
}

export function parseMultiArgs(argv: readonly string[]): MultiArgs {
  const usage = "gate-29f-multi: --db <ariadne_gate29f…> --out <dir> [--max-big <n>] [--big-pages <n>]";
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const arg = argv[i] as string;
    const value = argv[i + 1];
    if (!["--db", "--out", "--max-big", "--big-pages"].includes(arg)) {
      throw new RangeError(`gate-29f-multi: unknown argument ${JSON.stringify(arg)}. ${usage}`);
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
  const whole = (name: string, fallback: number, min: number): number => {
    const raw = values.get(name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(n) || n < min) {
      throw new RangeError(`${name} must be a whole number of at least ${min}, got ${JSON.stringify(raw)}`);
    }
    return n;
  };
  const db = need("--db");
  assertGate29fDbName(db, "--db");
  return {
    db,
    out: resolve(need("--out")),
    maxBig: whole("--max-big", MAX_BIG, 1),
    // gate-rules.ts needs at least 3 pages; the probe must be the smaller crawl.
    bigPages: whole("--big-pages", BIG_PAGES, 3),
  };
}

/** One judgement's numbers, read from its `--json-out`. */
export interface JudgementNumbers {
  rulesMs: number | null;
  derivedWaitMs: number | null;
  vacuumPagesMs: number | null;
  passed: boolean | null;
  failures: string[];
}

/** Read a judgement's numbers from a `gate-rules.ts --json-out` file. A missing field is null, never 0. */
export function readJudgement(jsonPath: string): JudgementNumbers {
  const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as {
    durationsMs?: { rules?: unknown; derivedWait?: unknown };
    derivedMs?: Record<string, unknown> | null;
    passed?: unknown;
    failures?: unknown;
  };
  const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
  return {
    rulesMs: num(parsed.durationsMs?.rules),
    derivedWaitMs: num(parsed.durationsMs?.derivedWait),
    vacuumPagesMs: num(parsed.derivedMs?.["vacuumPages"]),
    passed: typeof parsed.passed === "boolean" ? parsed.passed : null,
    failures: Array.isArray(parsed.failures) ? parsed.failures.map(String) : [],
  };
}

/** The design's decision rule over the finished numbers. */
export function decisionVerdict(input: {
  probeDerivedWaitMs: number | null;
  concurrentExitCodes: ReadonlyArray<number | null>;
}): { kept: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (input.probeDerivedWaitMs === null) {
    reasons.push("the probe's judgement at the last k reported no derivedWaitMs");
  } else if (input.probeDerivedWaitMs > GATE_DERIVED_WAIT_MS) {
    reasons.push(
      `the probe waited ${Math.round(input.probeDerivedWaitMs)} ms for the link chain at the last k, ` +
        `over GATE_DERIVED_WAIT_MS (${GATE_DERIVED_WAIT_MS} ms)`,
    );
  }
  if (input.concurrentExitCodes.length !== 2) {
    reasons.push(`the concurrent run has ${input.concurrentExitCodes.length} exit statuses, expected 2`);
  }
  input.concurrentExitCodes.forEach((code, i) => {
    if (code !== 0) reasons.push(`concurrent judgement ${i + 1} exited ${code === null ? "on a signal" : String(code)}`);
  });
  return { kept: reasons.length === 0, reasons };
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

/** Run a child in this checkout, appending its output to `log`; resolve with its exit code and wall time. */
function runChild(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  log: string,
): Promise<{ code: number | null; signal: string | null; wallMs: number }> {
  const fd = openSync(log, "a");
  const startedAt = performance.now();
  return new Promise<{ code: number | null; signal: string | null; wallMs: number }>((resolveRun, rejectRun) => {
    const child = spawn(command, [...args], { cwd: process.cwd(), env, stdio: ["ignore", fd, fd] });
    child.once("error", (error) =>
      rejectRun(new Error(`gate-29f-multi: '${command} ${args.join(" ")}' could not start (${error.message}); log ${log}`)),
    );
    child.once("close", (code, signal) => {
      resolveRun({ code, signal: signal === null ? null : String(signal), wallMs: Math.round(performance.now() - startedAt) });
    });
  }).finally(() => closeSync(fd));
}

/** `node --max-old-space-size=384 --import tsx scripts/gate-rules.ts …` against `database`. */
function gateRules(
  base: URL,
  database: string,
  args: readonly string[],
  extraEnv: Record<string, string>,
  log: string,
): Promise<{ code: number | null; signal: string | null; wallMs: number }> {
  const env = {
    ...process.env,
    DATABASE_URL: urlFor(base, database),
    ARIADNE_HEAP_MB: String(GATE_HEAP_MB),
    ...extraEnv,
  };
  return runChild(
    process.execPath,
    [`--max-old-space-size=${GATE_HEAP_MB}`, "--import", "tsx", "scripts/gate-rules.ts", ...args],
    env,
    log,
  );
}

function exitText(run: { code: number | null; signal: string | null }): string {
  return run.code === null ? `on signal ${String(run.signal)}` : String(run.code);
}

interface PagesSize {
  rows: number;
  totalBytes: number;
  indexBytes: number;
  indexes: number;
}

async function pagesSize(base: URL, database: string): Promise<PagesSize> {
  const client = new pg.Client({ connectionString: urlFor(base, database) });
  await client.connect();
  try {
    const result = await client.query<{ rows: string; total: string; idx: string; indexes: string }>(
      `select (select count(*) from pages)::text as rows,
              pg_total_relation_size('pages')::text as total,
              pg_indexes_size('pages')::text as idx,
              (select count(*) from pg_indexes where schemaname = current_schema() and tablename = 'pages')::text as indexes`,
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error(`gate-29f-multi: the size query on '${database}' returned no row`);
    return { rows: Number(row.rows), totalBytes: Number(row.total), indexBytes: Number(row.idx), indexes: Number(row.indexes) };
  } finally {
    await client.end();
  }
}

/**
 * Make `--out`, refusing one that already holds files: each step's JSON is read
 * back by name, so a file left by an earlier run could be read as this run's
 * numbers if its step failed before writing.
 */
export function prepareOutDir(out: string): void {
  mkdirSync(out, { recursive: true });
  const present = readdirSync(out);
  if (present.length > 0) {
    throw new Error(
      `gate-29f-multi: refusing --out '${out}': it already holds ${present.length} file(s), ` +
        "and an earlier run's step JSON could be read as this run's; give a new or empty directory",
    );
  }
}

async function main(): Promise<number> {
  const args = parseMultiArgs(process.argv.slice(2));
  const smoke = args.maxBig !== MAX_BIG || args.bigPages !== BIG_PAGES;
  const base = serverUrl();
  prepareOutDir(args.out);
  const jsonl = join(args.out, "multi.jsonl");
  writeFileSync(jsonl, "");
  const record = (line: Record<string, unknown>): void => {
    appendFileSync(jsonl, `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);
    console.log(JSON.stringify(line));
  };
  const tag = `${process.pid}_${randomBytes(3).toString("hex")}`;
  const admin = new pg.Client({ connectionString: urlFor(base, "postgres") });
  await admin.connect();
  /** Copies this process created and has not yet dropped: the only databases it may drop. */
  const created = new Set<string>();

  /** Copy `--db` to a fresh database, run `work` on it, and drop it — the work's error and the drop's both surface. */
  const onCopy = async <T>(label: string, work: (copy: string) => Promise<T>): Promise<T> => {
    const copy = `${COPY_PREFIX}${label}_${tag}`;
    assertGate29fDbName(copy, "copy name");
    const copyStartedAt = performance.now();
    await admin.query(`create database "${copy}" template "${args.db}"`);
    created.add(copy);
    console.log(`copied ${args.db} to ${copy} in ${Math.round(performance.now() - copyStartedAt)} ms`);
    let result: { value: T } | null = null;
    let workError: unknown = null;
    try {
      result = { value: await work(copy) };
    } catch (error) {
      workError = error;
    }
    let dropError: unknown = null;
    try {
      if (!created.has(copy)) throw new Error(`gate-29f-multi: refusing to drop '${copy}': this process did not create it`);
      await admin.query(`drop database "${copy}"`);
      created.delete(copy);
    } catch (error) {
      dropError = error;
    }
    if (workError !== null && dropError !== null) {
      throw new AggregateError([workError, dropError], `gate-29f-multi: ${label} failed, and so did dropping '${copy}' (left behind)`);
    }
    if (workError !== null) throw workError;
    if (dropError !== null) throw dropError;
    if (result === null) throw new Error(`gate-29f-multi: unreachable: ${label} neither returned nor threw`);
    return result.value;
  };

  /** Crawl and render one site into `--db`, unjudged; answer its crawl id. */
  const crawlUnjudged = async (step: string, pages: number, extra: Record<string, unknown>): Promise<string> => {
    const json = join(args.out, `${step}.json`);
    const run = await gateRules(base, args.db, ["--stop-before-rules", "--json-out", json], { GATE_PAGES: String(pages) }, join(args.out, `${step}.log`));
    if (run.code !== 0) {
      record({ step, ...extra, pages, exit: exitText(run), wallMs: run.wallMs });
      throw new Error(`gate-29f-multi: ${step} (gate-rules.ts --stop-before-rules) exited ${exitText(run)}; see ${join(args.out, `${step}.log`)}`);
    }
    const parsed = JSON.parse(readFileSync(json, "utf8")) as {
      crawlId?: unknown;
      durationsMs?: { crawl?: unknown; render?: unknown };
      peaks?: unknown;
    };
    if (typeof parsed.crawlId !== "string") throw new Error(`gate-29f-multi: ${json} names no crawlId`);
    record({ step, ...extra, pages, crawlId: parsed.crawlId, exit: exitText(run), wallMs: run.wallMs, durationsMs: parsed.durationsMs, peaks: parsed.peaks });
    return parsed.crawlId;
  };

  /** Judge `crawlId` on `copy`; a failed judgement is recorded and thrown. */
  const judge = async (step: string, copy: string, crawlId: string, pages: number, extra: Record<string, unknown>): Promise<JudgementNumbers> => {
    const size = await pagesSize(base, copy);
    const json = join(args.out, `${step}.json`);
    const log = join(args.out, `${step}.log`);
    const run = await gateRules(base, copy, ["--json-out", json], { GATE_CRAWL_ID: crawlId, GATE_PAGES: String(pages) }, log);
    let numbers: JudgementNumbers;
    try {
      numbers = readJudgement(json);
    } catch (error) {
      record({ step, ...extra, crawlId, judgedPages: pages, exit: exitText(run), wallMs: run.wallMs, unreadable: describeError(error), pagesTable: size });
      throw new AggregateError([error], `gate-29f-multi: ${step} exited ${exitText(run)} and left no readable --json-out; see ${log}`);
    }
    record({ step, ...extra, crawlId, judgedPages: pages, exit: exitText(run), wallMs: run.wallMs, ...numbers, pagesTable: size });
    if (run.code !== 0) throw new Error(`gate-29f-multi: ${step} exited ${exitText(run)}; see ${log}`);
    return numbers;
  };

  let probeAtLast: JudgementNumbers | null = null;
  let concurrentExitCodes: Array<number | null> = [];
  try {
    record({ step: "start", db: args.db, maxBig: args.maxBig, bigPages: args.bigPages, probePages: PROBE_PAGES, smoke, heapMb: GATE_HEAP_MB });

    // STEP 1. A database of its own, migrated the one sanctioned way.
    const exists = await admin.query(`select 1 from pg_database where datname = $1`, [args.db]);
    if (exists.rowCount !== 0) {
      throw new Error(`gate-29f-multi: '${args.db}' already exists; it is the owner's to drop, and this run needs it empty`);
    }
    await admin.query(`create database "${args.db}"`);
    const migrateLog = join(args.out, "migrate.log");
    const migrate = await runChild("npm", ["run", "db:migrate"], { ...process.env, DATABASE_URL: urlFor(base, args.db) }, migrateLog);
    if (migrate.code !== 0) throw new Error(`gate-29f-multi: npm run db:migrate exited ${exitText(migrate)}; see ${migrateLog}`);
    record({ step: "migrate", db: args.db, wallMs: migrate.wallMs });
    const probe = await crawlUnjudged("probe-crawl", PROBE_PAGES, {});

    // STEP 2. The table grows one big crawl at a time; the probe is judged on a copy after each.
    let lastBig: string | null = null;
    for (let k = 1; k <= args.maxBig; k++) {
      lastBig = await crawlUnjudged(`big-crawl-${k}`, args.bigPages, { k });
      const numbers = await onCopy(`k${k}`, (copy) => judge(`probe-judge-k${k}`, copy, probe, PROBE_PAGES, { k }));
      if (k === args.maxBig) probeAtLast = numbers;
    }
    if (lastBig === null) throw new Error("gate-29f-multi: unreachable: no big crawl ran");
    const big = lastBig;

    // STEP 3. A big crawl judged on the full table.
    await onCopy("full", (copy) => judge("big-judge-full", copy, big, args.bigPages, {}));

    // STEP 4. The probe and a big crawl judged at once. Exit statuses are data here.
    await onCopy("concurrent", async (copy) => {
      const size = await pagesSize(base, copy);
      const sides = [
        { step: "concurrent-probe", crawlId: probe, pages: PROBE_PAGES },
        { step: "concurrent-big", crawlId: big, pages: args.bigPages },
      ];
      const runs = await Promise.all(
        sides.map((side) =>
          gateRules(
            base,
            copy,
            ["--json-out", join(args.out, `${side.step}.json`)],
            { GATE_CRAWL_ID: side.crawlId, GATE_PAGES: String(side.pages) },
            join(args.out, `${side.step}.log`),
          ),
        ),
      );
      sides.forEach((side, i) => {
        const run = runs[i]!;
        let numbers: JudgementNumbers | { unreadable: string };
        try {
          numbers = readJudgement(join(args.out, `${side.step}.json`));
        } catch (error) {
          // A child that died before writing its JSON still has an exit status;
          // the missing file is recorded beside it, never papered over.
          numbers = { unreadable: describeError(error) };
        }
        record({ step: side.step, crawlId: side.crawlId, judgedPages: side.pages, exit: exitText(run), wallMs: run.wallMs, ...numbers, pagesTable: size });
      });
      concurrentExitCodes = runs.map((run) => run.code);
    });
  } catch (error) {
    record({ step: "stopped", error: describeError(error) });
    throw error;
  } finally {
    await admin.end();
  }

  const verdict = decisionVerdict({ probeDerivedWaitMs: probeAtLast?.derivedWaitMs ?? null, concurrentExitCodes });
  const line = verdict.kept
    ? `DECISION RULE MET — the vacuum stays as it is${smoke ? " (SMOKE RUN: not the gate's verdict)" : ""}`
    : `DECISION RULE MISSED — the gate stops for an owner ruling${smoke ? " (SMOKE RUN: not the gate's verdict)" : ""}`;
  record({ step: "verdict", kept: verdict.kept, reasons: verdict.reasons, smoke, line, keptDatabase: args.db });
  console.log(line);
  for (const reason of verdict.reasons) console.error(`  ${reason}`);
  return verdict.kept ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
