/**
 * The whole-pipeline gate: 50,000 pages through every pass this engine has, in
 * ONE process, staying under 512MB of RSS.
 *
 * Phase 1 measured the crawler alone (169.5 MB peak, docs/gates/phase-1.md).
 * Phase 4 added the half that was missing — the rule pass — and this script was
 * written for it. Phase 5 adds the pass BETWEEN them: a budgeted render pass
 * that drives a real Chromium over a selection of the crawl (spec §5). So the
 * script now runs three phases, in the order production runs them:
 *
 *   crawl  →  render  →  rules
 *
 * WHY IT IS THIS SCRIPT AND NOT A SECOND ONE. The gate's only hard memory
 * number is the peak RSS of a process that does all of it, and there is exactly
 * one way to measure that: do all of it in one process. A `scripts/gate-render.ts`
 * beside this one would have to crawl 50,000 pages itself to have anything to
 * render, and would then be this file with a different name — or it would skip
 * the crawl, and measure a render pass against a peak that no longer contains
 * the crawler. The render phase is therefore inserted here, and the consequence
 * is stated rather than hidden: **`docs/gates/phase-4.md`'s reproduction command
 * now runs three phases, not two.** That document is immutable and its numbers
 * stand as the record of the tree they were measured on; the supersession is
 * noted in `docs/gates/phase-5.md`.
 *
 * Run it the way the gate is defined:
 *
 *   ARIADNE_HEAP_MB=384 DATABASE_URL=… node --max-old-space-size=384 --import tsx scripts/gate-rules.ts
 *
 * The cap is load-bearing, exactly as in `gate-crawl.ts`: it is the cap the
 * deployed processes run under (`ARIADNE_HEAP_MB`, asserted first thing here),
 * so the gate measures what ships. Without a cap an unbounded structure merely
 * makes the machine swap, and short-lived garbage piles up before a major GC,
 * inflating peak RSS; with it, the process dies at the boundary and says so.
 *
 * WHEN THE FIXTURE CLOSES, AND WHY IT MOVED. Phase 4 closed the fixture web
 * server the instant the crawl ended, so that a rule reaching for the network
 * (hard rule 2) got a connection refused rather than a page. The render pass
 * *must* fetch — that is what it is — so the fixture now stays up through it and
 * closes immediately after. The rule pass still faces a dead socket, which is
 * the property that was worth having.
 *
 * WHAT IS GATED AND WHAT IS MERELY RECORDED
 *
 *  - **Gated:** peak RSS across the whole process, ≤ 512MB. Over the line is a
 *    non-zero exit; the script itself takes no heap snapshot. Finding the
 *    unbounded structure with one is the operator's next step, and raising the
 *    line is not an option (build plan rule 6). The 512MB contract is about
 *    THIS process — the browser's own processes are children with their own
 *    address spaces, so their RSS is measured and reported beside the gated
 *    number rather than folded into it (see `childRssBytes`).
 *    Also gated: the crawl reaching exactly the fixture's page count; the rule
 *    pass scanning exactly the pages the crawl wrote (a rule pass that silently
 *    judged half a site would otherwise read as a fast one); and the render
 *    pass rendering **no more than `GATE_RENDER_PCT` of the crawled URLs**,
 *    which is the budget contract of spec §5 asserted rather than trusted.
 *  - **Recorded, not gated:** every wall time here, and every number the render
 *    pass produces except the count above. Two rules are printed by name
 *    whatever they rank, for two different reasons:
 *      - `content.near-duplicate` — the simhash banding join, quadratic within
 *        a band. Phase 3's gate doc measured it on a 5k corpus and explicitly
 *        mandated a re-measure here. This is that mandate.
 *      - `content.template-similarity` — a Phase 4 rule, so Phase 3 mandated
 *        nothing about it; its OWN header flags a cost linear in the number of
 *        page types, and that flag has never been measured at scale.
 *    The render phase also records the accessibility run (Phase 29b): the axe
 *    time per page (median and p95 over `pages.render_a11y_ms`) and the pages'
 *    `render_a11y_status` counts, beside the render duration, in `--json-out`'s
 *    `render` block. Recorded, not gated.
 *    And the render pass's own numbers are printed in full — selection stats,
 *    per-render mean, failures by class, and what the fixture server was asked
 *    for while the browser was running (the politeness residual, measured at the
 *    wire rather than argued from the renderer's own counters).
 *
 * `allowPrivate: true` is the same sanctioned use as Phase 1: the site under
 * test is a loopback fixture (test/gate/site-server.ts).
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

import { desc, eq, sql, type SQL } from "drizzle-orm";
import type pg from "pg";
import { closeDb, createDb, type Db } from "../src/db/client.js";
import { CRAWL_DB_LANES, RENDER_RUN_PEAK_CLIENTS, RULES_DB_LANES } from "../src/db/pool-budget.js";
import { assertHeapCap } from "../src/runtime/heap-cap.js";
import { CRAWL_DEFAULTS, resumeCrawl, runCrawl, type CrawlSummary } from "../src/crawl/loop.js";
import { setControlRequest } from "../src/crawl/control.js";
import { crawls } from "../src/db/schema.js";
import { inferPageTemplates } from "../src/crawl/page-type.js";
import {
  RENDER_PASS_DEFAULTS,
  runRenderPass,
  type RenderPassSummary,
} from "../src/crawl/render/run-render.js";
import { buildRegistry } from "../src/rules/index.js";
import {
  Registry,
  type AnyRule,
  type Finding,
  type Metric,
  type PageRecord,
} from "../src/rules/registry/registry.js";
import type { JudgementContext, RuleCaps } from "../src/rules/registry/types.js";
import { runRules } from "../src/rules/run.js";
import { scopeRefusesSql, scopeVerdict, type CrawlScope } from "../src/crawl/url-scope.js";
import { plantSwitch, siteFixture, startSiteServer } from "../test/gate/site-server.js";
import { LOCAL_TENANT } from "../src/tenant.js";
import { deriveChecks, GATE_CLICK_DEPTH_MS, GATE_LINK_DERIVE_MS, TIMED_DERIVED_KEYS } from "./gate-derive-checks.js";

/** The gate's three numbers. All are the build plan's, not this script's. */
const GATE_PAGES = 50_000;
const GATE_PEAK_RSS_BYTES = 512 * 1024 * 1024;
/**
 * The render budget, as a share of the crawled URLs — spec §5's "never more
 * than 5% of the site leaves through a browser". `RENDER_DEFAULTS.renderBudgetPct`
 * is the same number on the production side; it is restated here rather than
 * imported ON PURPOSE, so that a gate assertion cannot be satisfied by editing
 * the constant the code under test reads.
 */
const GATE_RENDER_PCT = 5;

/** How often RSS is sampled — the Phase 1 interval, so the two are comparable. */
const SAMPLE_MS = 2_000;

const MB = 1024 * 1024;

/** How many rules appear in the slowest-rules table. */
const SLOWEST_SHOWN = 12;

/**
 * The two rules whose cost was flagged before this gate ran — one by Phase 3's
 * gate doc (`content.near-duplicate`), one by its own header
 * (`content.template-similarity`); see the module header for which is which.
 * Printed by name whether or not they make the slowest table, because "it did
 * not rank" is not an answer to "how long did it take".
 */
const REMEASURE_RULE_IDS = ["content.near-duplicate", "content.template-similarity"];

/**
 * Headroom between the fixture's page count and `maxPages`, so the *site* ends
 * the crawl rather than the budget: a crawl that ends at its budget reads as
 * capped, and the orphan rule this script times would skip instead of run.
 * (Phase 1's finding 3, the one-page-short budgeting defect the headroom first
 * worked around, is fixed.) See the comment on `budgetHeadroom` in
 * scripts/gate-crawl.ts.
 */
function budgetHeadroom(pages: number): number {
  return Math.max(50, Math.ceil(pages * 0.1));
}

function databaseUrl(): string {
  const url = process.env["DATABASE_URL"];
  if (url === undefined || url === "") {
    throw new Error("DATABASE_URL must be set (no fallback)");
  }
  return url;
}

/**
 * Page count for this run. The gate is 50,000; a smaller value is allowed so the
 * script itself can be exercised in seconds, and is labelled loudly so a
 * 500-page run can never be read as a passed gate.
 */
function pageTarget(): number {
  const raw = process.env["GATE_PAGES"];
  if (raw === undefined || raw === "") return GATE_PAGES;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 3) {
    throw new RangeError(`GATE_PAGES must be an integer ≥ 3, got ${raw}`);
  }
  return value;
}

/**
 * An existing crawl to run the rules over, instead of crawling. A development
 * convenience — the crawl half takes a quarter of an hour — and it is NEVER the
 * gate: without the crawl in the same process there is no whole-pipeline peak
 * RSS to report, so the run says so in its header and in its verdict.
 */
function reusedCrawlId(): string | null {
  const raw = process.env["GATE_CRAWL_ID"];
  return raw === undefined || raw === "" ? null : raw;
}

/**
 * `--pause-at-fraction <0..1>` (Phase 27b): pause the crawl part-way through and
 * resume it, inside the same process, so the peak RSS covers a pause and a
 * resume as well as the crawl. Null when the flag is absent. A malformed value
 * throws (no fallback to "no pause").
 */
function pauseAtFraction(): number | null {
  const args = process.argv.slice(2);
  const at = args.indexOf("--pause-at-fraction");
  if (at < 0) return null;
  const raw = args[at + 1];
  const value = Number(raw);
  if (raw === undefined || raw === "" || !Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new RangeError(`--pause-at-fraction needs a number strictly between 0 and 1, got ${raw}`);
  }
  return value;
}

/**
 * `--exclude <pattern>` (Phase 27c), repeatable: crawl with `exclude` set to
 * these patterns, so scope admission runs on every discovered URL (the hot
 * path) and the URLs they match become `excluded` rows instead of fetches.
 * Empty when the flag is absent. A flag with no pattern after it throws (no
 * fallback to "no exclude"); so does combining it with `GATE_CRAWL_ID`, where
 * no crawl runs for the patterns to apply to.
 */
function excludePatterns(): string[] {
  const args = process.argv.slice(2);
  const patterns: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "--exclude") continue;
    const raw = args[i + 1];
    if (raw === undefined || raw === "" || raw.startsWith("--")) {
      throw new RangeError(
        `--exclude needs a pattern after it, got ${raw === undefined ? "nothing" : JSON.stringify(raw)}`,
      );
    }
    patterns.push(raw);
    i += 1;
  }
  return patterns;
}

/**
 * `--no-accessibility` (Phase 29b memory diagnosis): run the render pass with
 * `renderAccessibility: false`, so axe never runs and every rendered page
 * records `disabled`. A DIAGNOSTIC, never the gate: it exists to attribute the
 * render phase's RSS growth to the accessibility run or away from it, so the
 * header, the verdict line and `--json-out` all say a run was made with it,
 * and such a run can never print "GATE PASSED". Combining it with
 * `GATE_CRAWL_ID` throws: a rules-only run renders nothing for it to change.
 */
function accessibilityOff(): boolean {
  return process.argv.slice(2).includes("--no-accessibility");
}

/**
 * `--stop-before-rules` (Phase 29e): crawl and render, write `--json-out`, and
 * exit 0 before the rules phase. The crawl stays unjudged so a database holding
 * it can serve as a template: each timed rules run then judges a fresh copy
 * (scripts/gate-first-judgement.ts). NOT the gate. Combining it with
 * `GATE_CRAWL_ID` throws: a reused crawl has no crawl phase to stop after.
 */
function stopBeforeRules(): boolean {
  return process.argv.slice(2).includes("--stop-before-rules");
}

/**
 * `--pool-peaks` (Phase 29f gate): sample the main pool's busy clients
 * (`totalCount - idleCount`) every `POOL_SAMPLE_MS` through the crawl, render
 * and rules phases, and fail the run when a phase's peak exceeds the constant
 * `assertPoolBudget` counts it at (src/db/pool-budget.ts). The constants were
 * measured on an eight-page crawl; this measures them at 50k, where the crawl
 * loop's in-flight window reaches `maxConcurrency`. Opt-in: an unflagged run
 * is the gate every earlier phase ran. Recorded beside the sampled peak, not
 * gated: an exact count of clients checked out (the pool's `acquire` minus
 * `release` events), which a 5 ms sampler can undercount.
 */
function poolPeaksOn(): boolean {
  return process.argv.slice(2).includes("--pool-peaks");
}

/** How often `--pool-peaks` samples the main pool: the interval the pinned constants were measured at. */
const POOL_SAMPLE_MS = 5;

type PoolPhase = "crawl" | "render" | "rules";

/**
 * Each phase's limit: its run's lanes (29f Task 12, src/db/lanes.ts). The crawl
 * is laned at `CRAWL_DB_LANES` (the worker job's cap, of which it is the first
 * link), the render at its `renderConcurrency` — the default here, so
 * `RENDER_RUN_PEAK_CLIENTS` — and the rules at `RULES_DB_LANES`.
 */
const POOL_PHASE_LIMITS: Record<PoolPhase, { limit: number; constant: string }> = {
  crawl: { limit: CRAWL_DB_LANES, constant: "CRAWL_DB_LANES" },
  render: { limit: RENDER_RUN_PEAK_CLIENTS, constant: "RENDER_RUN_PEAK_CLIENTS" },
  rules: { limit: RULES_DB_LANES, constant: "RULES_DB_LANES" },
};

interface PoolPhasePeak {
  /** Highest `totalCount - idleCount` sampled (the gated number). */
  sampledPeak: number;
  /** Highest count of clients checked out, from the pool's events (recorded). */
  exactPeak: number;
  /** Highest `waitingCount` sampled: queries queued for a client. */
  waitingPeak: number;
  samples: number;
}

/**
 * The `--pool-peaks` sampler over the main pool. Samples fall into the phase
 * set by `phase(name)`; between phases (`phase(null)`) nothing is recorded.
 */
function startPoolSampler(pool: pg.Pool): {
  phase: (name: PoolPhase | null) => void;
  peaks: () => Record<PoolPhase, PoolPhasePeak>;
  stop: () => void;
} {
  const fresh = (): PoolPhasePeak => ({ sampledPeak: 0, exactPeak: 0, waitingPeak: 0, samples: 0 });
  const peaks: Record<PoolPhase, PoolPhasePeak> = { crawl: fresh(), render: fresh(), rules: fresh() };
  let current: PoolPhase | null = null;
  let checkedOut = 0;
  const onAcquire = (): void => {
    checkedOut += 1;
    if (current !== null) peaks[current].exactPeak = Math.max(peaks[current].exactPeak, checkedOut);
  };
  const onRelease = (): void => {
    checkedOut -= 1;
  };
  pool.on("acquire", onAcquire);
  pool.on("release", onRelease);
  const sample = (): void => {
    if (current === null) return;
    const peak = peaks[current];
    peak.sampledPeak = Math.max(peak.sampledPeak, pool.totalCount - pool.idleCount);
    peak.waitingPeak = Math.max(peak.waitingPeak, pool.waitingCount);
    peak.samples += 1;
  };
  const timer = setInterval(sample, POOL_SAMPLE_MS);
  timer.unref();
  return {
    phase: (name) => {
      sample();
      current = name;
      if (name !== null) {
        peaks[name].exactPeak = Math.max(peaks[name].exactPeak, checkedOut);
        sample();
      }
    },
    peaks: () => peaks,
    stop: () => {
      clearInterval(timer);
      pool.off("acquire", onAcquire);
      pool.off("release", onRelease);
    },
  };
}

/**
 * `--json-out <path>` (Phase 28c): write the run's result as JSON — on success
 * and on failure — for the CI workflow to read and upload. Null when the flag
 * is absent. A flag with no path after it throws (no fallback to "no file").
 */
function jsonOutPath(): string | null {
  const args = process.argv.slice(2);
  const at = args.indexOf("--json-out");
  if (at < 0) return null;
  const raw = args[at + 1];
  if (raw === undefined || raw === "" || raw.startsWith("--")) {
    throw new RangeError(
      `--json-out needs a path after it, got ${raw === undefined ? "nothing" : JSON.stringify(raw)}`,
    );
  }
  return raw;
}

/** What the exclude patterns do to the fixture, worked out before the crawl. */
interface ScopeCensus {
  /** Fixture pages whose URL the patterns refuse: never fetched. */
  matched: number;
  /**
   * Of those, the ones some fetched page links to: the URLs that can become
   * `excluded` rows. A refused URL whose every linker is refused too is met
   * only in the sitemap, and a refused sitemap entry is skipped, not written
   * (27c Deviation 8), so it has no row and is not a drop either.
   */
  linked: number;
}

/** `a⁻¹ mod n`, or a throw when `gcd(a, n) ≠ 1` (there is none). */
function modularInverse(a: number, n: number): number {
  let [oldR, r] = [a % n, n];
  let [oldS, s] = [1, 0];
  while (r !== 0) {
    const q = Math.floor(oldR / r);
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  if (oldR !== 1) {
    throw new RangeError(
      `gate: the exclude census inverts the fixture's link stride ${a}, which shares a factor ` +
        `with the page count ${n}; pick a page count coprime with it`,
    );
  }
  return ((oldS % n) + n) % n;
}

/**
 * The exclude census, from the fixture's pure functions and the crawler's own
 * matcher (`scopeVerdict`). O(1) memory: each refused page's linkers are
 * computed by inverting the link map `i -> (stride·i + k) mod n`, never held
 * as a set of URLs, so the census adds nothing to the peak it is measured
 * beside. Every linker found this way is cross-checked against `linkTargets`,
 * so a fixture whose link map changed fails here instead of mis-counting.
 */
function fixtureScopeCensus(base: string, pages: number, scope: CrawlScope): ScopeCensus {
  const site = siteFixture.layout(pages);
  const refused = (index: number): boolean =>
    !scopeVerdict(`${base}${siteFixture.pathOfIndex(index, site)}`, scope).admitted;
  if (refused(0)) {
    throw new RangeError(`gate: the exclude patterns refuse the seed ${base}/, so the crawl cannot start`);
  }
  // Every page's nav links to these three; the seed is fetched, so each is linked.
  const nav = ["/", "/products/p0", "/blog/0"].map((path) => siteFixture.indexOfPath(path, site));
  const inverse = modularInverse(siteFixture.linkStride, pages);
  let matched = 0;
  let linked = 0;
  for (let j = 0; j < pages; j++) {
    if (!refused(j)) continue;
    matched += 1;
    let isLinked = nav.includes(j);
    for (let k = 1; k <= siteFixture.linksPerPage && !isLinked; k++) {
      const linker = (((((j - k) % pages) + pages) % pages) * inverse) % pages;
      if (!siteFixture.linkTargets(linker, site).includes(j)) {
        throw new Error(`gate: the census's inverse link map is wrong at page ${j} (linker ${linker})`);
      }
      if (!refused(linker)) isLinked = true;
    }
    if (isLinked) linked += 1;
  }
  return { matched, linked };
}

/**
 * Watches a crawl started by `runCrawl` (whose id the script cannot know until
 * the row exists) and, once `done >= fraction x pages`, asks it to pause through
 * the same `setControlRequest` the API's crawl_pause uses. Resolves with the
 * moment the request was recorded, or null if `ended.value` was set first (the
 * run ended without being paused: the caller reports that). Polls every 2 s;
 * the dedicated gate database holds one crawl, and the newest row for this site
 * URL is it.
 */
async function requestPauseAtFraction(
  db: Db,
  siteUrl: string,
  fraction: number,
  pages: number,
  ended: { value: boolean },
): Promise<PauseWatch | null> {
  const threshold = Math.ceil(fraction * pages);
  for (;;) {
    await new Promise((r) => setTimeout(r, SAMPLE_MS));
    if (ended.value) return null;
    const rows = await db
      .select({ id: crawls.id })
      .from(crawls)
      .where(eq(crawls.siteUrl, siteUrl))
      .orderBy(desc(crawls.startedAt))
      .limit(1);
    const id = rows[0]?.id;
    if (id === undefined) continue;
    const done = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from frontier where crawl_id = ${id} and state = 'done'`,
    );
    const n = done.rows[0]?.n;
    if (n === undefined) throw new Error(`gate: done-count over crawl '${id}' returned no row`);
    if (n < threshold) continue;
    const requested = await setControlRequest(db, id, "pause");
    if (!requested) {
      throw new Error(`gate: crawl ${id} was not running when the pause was requested at ${n} done`);
    }
    const requestedAt = Date.now();
    // The spec's bound is on the STATUS CHANGE, so sample `crawls.status` every
    // 100 ms from the request until it is no longer `running`. The run's own
    // summary arrives later: the loop infers page templates and writes the close
    // before it returns, so request-to-summary is a different, longer interval.
    // The status flips in `closeCrawl`, which runs AFTER the loop's whole-crawl
    // template inference; the inference result is written in that same closing
    // UPDATE, so this sampler cannot split abort/drain from inference.
    let flippedAt: number | null = null;
    let flippedTo = "running";
    for (;;) {
      const status = await db.select({ status: crawls.status }).from(crawls).where(eq(crawls.id, id));
      const current = status[0]?.status;
      if (current === undefined) throw new Error(`gate: crawl ${id} vanished while pausing`);
      if (current !== "running") {
        flippedAt = Date.now();
        flippedTo = current;
        break;
      }
      // The run has ended (returned or thrown) and the last read said
      // `running`. The flip may have landed between that read and the run
      // returning (the sampler sleeps 100 ms), so take ONE final read before
      // deciding it was never observed (27c T11). Its timestamp is the moment
      // the flip was seen, at most one sample late. Still `running` after it:
      // stop polling, and the caller reports that the flip was never observed.
      if (ended.value) {
        const last = await db.select({ status: crawls.status }).from(crawls).where(eq(crawls.id, id));
        const final = last[0]?.status;
        if (final === undefined) throw new Error(`gate: crawl ${id} vanished while pausing`);
        if (final !== "running") {
          flippedAt = Date.now();
          flippedTo = final;
        }
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return { requestedAt, flippedAt, flippedTo, done: n };
  }
}

interface PauseWatch {
  requestedAt: number;
  /** When `crawls.status` was first read as something other than `running`. */
  flippedAt: number | null;
  flippedTo: string;
  done: number;
}

interface PhaseRss {
  peakBytes: number;
  /** Milliseconds from the start of the phase to its peak. */
  peakAtMs: number;
  /** Peak summed RSS of this process's descendants. See `childRssBytes`. */
  childPeakBytes: number;
  /** How many descendants were alive at that peak. */
  childPeakCount: number;
}

/**
 * The RSS of every descendant of this process, summed, with a count.
 *
 * WHY THIS EXISTS AND WHAT IT IS WORTH. The 512MB contract is about the Node
 * process (build plan rule 6), and `process.memoryUsage.rss()` reports exactly
 * that — it cannot see Chromium, which Playwright runs as a child with its own
 * address space and its own renderer/GPU/zygote children under it. Reporting
 * only the gated number would let the phase-5 gate doc say "the render pass cost
 * 12MB" about a pass that ran half a gigabyte of browser next door. So the
 * browser tree is measured, and reported BESIDE the gated figure rather than
 * added to it.
 *
 * **It is an upper bound, not a total.** RSS counts every resident page a
 * process maps, and Chromium's processes share a great deal — the binary, the
 * zygote's heap, shared memory buffers — so summing their RSS counts those pages
 * once per process. The honest statement of the number is "no more than this",
 * and that is how the gate doc must quote it. A true figure would need PSS
 * (`/proc/<pid>/smaps_rollup`), which costs a kernel page walk per process per
 * sample; that is too expensive to run every 2s next to the thing being timed.
 *
 * `/proc` is a live directory: a process can exit between `readdir` and the read
 * of its `stat`. `ENOENT` and `ESRCH` — the two errnos the kernel reports for
 * exactly that — are the only thing skipped here, BY NAME, and every other errno
 * is rethrown. Skipping those two is not a fallback hiding a failure (hard rule
 * 7): a process that no longer exists has no RSS, and a sample that threw for it
 * would report the browser as costing nothing. Anything else — `EACCES` under a
 * `hidepid` mount, say — means this reader cannot see the machine it claims to
 * be measuring, and that must stop the gate rather than quietly shrink its
 * browser figure.
 */
function childRssBytes(rootPid: number): { bytes: number; count: number } {
  const pageSize = 4096;
  /** pid → ppid, for every process on the machine. */
  const parents = new Map<number, number>();
  /** pid → resident pages, for the same. */
  const resident = new Map<number, number>();

  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    let stat: string;
    let statm: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      statm = readFileSync(`/proc/${pid}/statm`, "utf8");
    } catch (error) {
      // The process exited between the readdir and here — and ONLY that. See
      // the header: any other errno is this reader failing, not a pid vanishing.
      if (!isVanishedProcessError(error)) throw error;
      continue;
    }
    // `comm` is parenthesised and may itself contain spaces and parentheses, so
    // the fields after it are found from the LAST ')' rather than by splitting
    // the whole line — the classic /proc/stat parsing trap.
    const close = stat.lastIndexOf(")");
    if (close < 0) continue;
    const after = stat.slice(close + 2).split(" ");
    // After `comm` the fields are: state, ppid, … — ppid is the second.
    const ppid = Number(after[1]);
    const pages = Number(statm.split(" ")[1]);
    if (!Number.isInteger(ppid) || !Number.isInteger(pages)) continue;
    parents.set(pid, ppid);
    resident.set(pid, pages);
  }

  let bytes = 0;
  let count = 0;
  for (const pid of parents.keys()) {
    if (pid === rootPid) continue;
    // Walk up to the root. The hop limit is not a guess about depth: /proc can
    // hand back a cycle if a pid was reused mid-scan, and an unbounded walk
    // would hang the sampler on it.
    let cursor = pid;
    for (let hop = 0; hop < 64; hop++) {
      const parent = parents.get(cursor);
      if (parent === undefined || parent <= 1) break;
      if (parent === rootPid) {
        bytes += (resident.get(pid) ?? 0) * pageSize;
        count += 1;
        break;
      }
      cursor = parent;
    }
  }
  return { bytes, count };
}

/**
 * Whether a `/proc` read failed because its process is gone.
 *
 * The two errnos the kernel uses for a pid that vanished between the `readdir`
 * and the read: `ENOENT` (the directory entry is already unlinked) and `ESRCH`
 * (the entry survives but the task behind it does not). Nothing else counts —
 * see `childRssBytes`'s header.
 */
function isVanishedProcessError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

/**
 * A sampler that keeps the highest RSS it has seen — for the process as a whole,
 * which is what the contract is about, and for the current named phase, which is
 * what says whether the crawl or the rules is the expensive half.
 *
 * The phase peak is seeded with a fresh reading at `startPhase`, so a phase
 * inherits the level it starts at rather than pretending memory begins at zero.
 */
function startRssSampler(): {
  peakBytes: () => number;
  peakAtMs: () => number;
  /**
   * `children` turns on the /proc walk for this phase. Off by default: only the
   * render phase has children, and walking every process on the machine every
   * two seconds beside a crawl that is being timed is work the measurement does
   * not need.
   */
  startPhase: (opts?: { children?: boolean }) => void;
  endPhase: () => PhaseRss;
  stop: () => void;
} {
  const startedAt = Date.now();
  let peak = process.memoryUsage.rss();
  let peakAt = 0;
  let phasePeak = peak;
  let phaseStartedAt = startedAt;
  let phasePeakAt = 0;
  let watchChildren = false;
  let childPeak = 0;
  let childPeakCount = 0;

  const sample = (): void => {
    const rss = process.memoryUsage.rss();
    if (rss > peak) {
      peak = rss;
      peakAt = Date.now() - startedAt;
    }
    if (rss > phasePeak) {
      phasePeak = rss;
      phasePeakAt = Date.now() - phaseStartedAt;
    }
    if (watchChildren) {
      const children = childRssBytes(process.pid);
      if (children.bytes > childPeak) {
        childPeak = children.bytes;
        childPeakCount = children.count;
      }
    }
  };
  const timer = setInterval(sample, SAMPLE_MS);
  // The sampler must never be the reason the process stays alive.
  timer.unref();

  return {
    peakBytes: () => {
      sample();
      return peak;
    },
    peakAtMs: () => peakAt,
    startPhase: (opts = {}) => {
      phaseStartedAt = Date.now();
      phasePeak = process.memoryUsage.rss();
      phasePeakAt = 0;
      watchChildren = opts.children === true;
      childPeak = 0;
      childPeakCount = 0;
      sample();
    },
    endPhase: () => {
      sample();
      const phase = {
        peakBytes: phasePeak,
        peakAtMs: phasePeakAt,
        childPeakBytes: childPeak,
        childPeakCount,
      };
      watchChildren = false;
      return phase;
    },
    stop: () => clearInterval(timer),
  };
}

interface RuleTiming {
  id: string;
  kind: AnyRule["kind"];
  /** How many times the runner called it — 1 per page for a page rule. */
  calls: number;
  ms: number;
}

/**
 * The registry the gate hands the runner: the real ruleset, with each rule's
 * `run` wrapped in a stopwatch and each phase's first `byKind` call timestamped.
 *
 * Wrapping rather than instrumenting `runRules` is deliberate — the pipeline
 * under measurement has to be the pipeline that ships, so nothing in `src/`
 * gains a hook it only ever uses here. The cost of the wrapper is two
 * `performance.now()` calls per rule invocation (1.3M of them at 50k pages ×
 * 26 page rules, tens of milliseconds in total), which is inside the noise of
 * the numbers being reported and is stated in the gate doc rather than hidden.
 */
class TimedRegistry extends Registry {
  readonly timings = new Map<string, RuleTiming>();
  /** When the runner first asked for each kind — i.e. when that phase began. */
  readonly phaseStartedAt = new Map<AnyRule["kind"], number>();
  /** When the last rule of each kind returned. */
  readonly phaseEndedAt = new Map<AnyRule["kind"], number>();

  override byKind<K extends AnyRule["kind"]>(kind: K): Extract<AnyRule, { kind: K }>[] {
    if (!this.phaseStartedAt.has(kind)) this.phaseStartedAt.set(kind, performance.now());
    return super.byKind(kind);
  }

  private record(rule: AnyRule, elapsedMs: number): void {
    const existing = this.timings.get(rule.id);
    if (existing === undefined) {
      this.timings.set(rule.id, { id: rule.id, kind: rule.kind, calls: 1, ms: elapsedMs });
    } else {
      existing.calls += 1;
      existing.ms += elapsedMs;
    }
    this.phaseEndedAt.set(rule.kind, performance.now());
  }

  /** Register the real rule behind a stopwatch of the same kind and signature. */
  wrap(rule: AnyRule): void {
    switch (rule.kind) {
      case "page":
        this.register({
          ...rule,
          run: (page: PageRecord, ctx?: JudgementContext): Finding[] => {
            const started = performance.now();
            try {
              return rule.run(page, ctx);
            } finally {
              this.record(rule, performance.now() - started);
            }
          },
        });
        return;
      case "query":
        this.register({
          ...rule,
          run: async (
            db: Db,
            crawlId: string,
            caps?: RuleCaps,
            ctx?: JudgementContext,
          ): Promise<Finding[]> => {
            const started = performance.now();
            try {
              return await rule.run(db, crawlId, caps, ctx);
            } finally {
              this.record(rule, performance.now() - started);
            }
          },
        });
        return;
      case "metric":
        this.register({
          ...rule,
          run: async (db: Db, crawlId: string, ctx?: JudgementContext): Promise<Metric[]> => {
            const started = performance.now();
            try {
              return await rule.run(db, crawlId, ctx);
            } finally {
              this.record(rule, performance.now() - started);
            }
          },
        });
        return;
    }
  }
}

function timedRegistry(): TimedRegistry {
  const timed = new TimedRegistry();
  // Insertion order carries through `all()`, so the rules run in exactly the
  // order the shipped registry runs them.
  for (const rule of buildRegistry().all()) timed.wrap(rule);
  return timed;
}

async function countRows(db: Db, table: string, crawlId: string): Promise<number> {
  const res = await db.execute(
    sql`select count(*)::int as n from ${sql.identifier(table)} where crawl_id = ${crawlId}`,
  );
  const row = res.rows[0];
  if (row === undefined) {
    // An aggregate with no GROUP BY returns exactly one row over any input,
    // including none. No row is therefore not "this table is empty for this
    // crawl" — it is a statement that did not run the way it reads, and a gate
    // that reported it as 0 would fail the page-count check for the wrong
    // reason (hard rule 7, and the metric rules' own idiom).
    throw new Error(`gate: count over '${table}' for crawl '${crawlId}' returned no row`);
  }
  return Number(row["n"]);
}

/** One `count(*)::int as n` query's answer; a missing row throws (no zero fallback). */
async function countWhere(db: Db, query: SQL): Promise<number> {
  const result = await db.execute<{ n: number }>(query);
  const n = result.rows[0]?.n;
  if (n === undefined) throw new Error("gate: a count query returned no row");
  return n;
}

/**
 * What the render pass's accessibility run cost and how it ended (Phase 29b).
 * RECORDED, NOT GATED: the 29b gate asks for the numbers, and the process peak
 * RSS stays the only gated one.
 *
 * `ms` is over `pages.render_a11y_ms`, which is set for every page whose run
 * started (`ran`, `timeout`, `interrupted`, `error`) and null for `disabled`
 * and for a page with no run. `runs` is how many pages the percentiles are
 * over, and `medianMs` / `p95Ms` are null, never 0, when that is zero: a gate
 * that printed a median of 0 ms for a pass that ran no axe would read as a very
 * fast one (hard rule 7).
 *
 * `byStatus` counts pages by `render_a11y_status`, only the values the column
 * holds. `renderedWithoutStatus` counts RENDERED pages whose status is null: the
 * render writer sets a status on every capture-3 page it finishes, so a
 * non-zero there is a defect the gate should show, and it is said rather than
 * folded into a status that does not exist.
 *
 * FROM PHASE 29d both queries also see FAILED pages of one kind: a render whose
 * deadline ran out during the run is `rendered = false` with status `timeout`
 * and its `ms` set (ruling R5). So `byStatus.timeout` counts axe timeouts on
 * rendered pages and deadline-in-axe failed pages together, and the `ms`
 * percentiles include those failed pages' run times. Neither query filters on
 * `rendered`, deliberately: those runs started and were stopped by the page,
 * which is what the gate records.
 */
interface AxeReport {
  runs: number;
  medianMs: number | null;
  p95Ms: number | null;
  byStatus: Record<string, number>;
  renderedWithoutStatus: number;
}

async function axeReport(db: Db, crawlId: string): Promise<AxeReport> {
  const timing = await db.execute<{ runs: number; median: number | null; p95: number | null }>(sql`
    select count(render_a11y_ms)::int as runs,
           percentile_cont(0.5) within group (order by render_a11y_ms) as median,
           percentile_cont(0.95) within group (order by render_a11y_ms) as p95
    from pages
    where crawl_id = ${crawlId} and render_a11y_ms is not null`);
  const row = timing.rows[0];
  if (row === undefined) throw new Error("gate: the axe timing query returned no row");
  const statuses = await db.execute<{ status: string; n: number }>(sql`
    select render_a11y_status as status, count(*)::int as n
    from pages
    where crawl_id = ${crawlId} and render_a11y_status is not null
    group by render_a11y_status order by render_a11y_status`);
  const missing = await countWhere(
    db,
    sql`select count(*)::int as n from pages
        where crawl_id = ${crawlId} and rendered and render_a11y_status is null`,
  );
  return {
    runs: row.runs,
    // `percentile_cont` is double precision, which node-postgres parses as a number.
    medianMs: row.median === null ? null : Number(row.median),
    p95Ms: row.p95 === null ? null : Number(row.p95),
    byStatus: Object.fromEntries(statuses.rows.map((r) => [r.status, r.n])),
    renderedWithoutStatus: missing,
  };
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function megabytes(bytes: number): string {
  return `${(bytes / MB).toFixed(1)} MB`;
}

/** `label` padded so the printed block lines up like gate-crawl.ts's. */
function line(label: string, value: string): string {
  return `${label.padEnd(Math.max(16, label.length + 1))}${value}`;
}

async function main(): Promise<number> {
  const heapCapMb = assertHeapCap();
  const pages = pageTarget();
  const reuse = reusedCrawlId();
  const noAccessibility = accessibilityOff();
  // A run without axe is a diagnostic: the gate's render phase includes it.
  // A planted run (GATE_PLANT=1, Phase 29c) serves a different site: never the gate.
  const planted = plantSwitch();
  const stopEarly = stopBeforeRules();
  const isGate = pages === GATE_PAGES && reuse === null && !noAccessibility && !planted && !stopEarly;
  const exclude = excludePatterns();
  const jsonOut = jsonOutPath();
  /** Every failure the run recorded, for the exit code and for `--json-out`. */
  const recorded: string[] = [];
  const fail = (message: string): number => {
    console.error(`FAIL: ${message}`);
    recorded.push(message);
    return 1;
  };
  /**
   * Phase wall times, kept as they are measured so a failed run reports what
   * it reached: null for a phase it never reached (never 0, which reads as a
   * phase that took no time). `inferPageTemplatesRescanMs` is the re-run below
   * the crawl phase — a rescan of the collapsed population, not the crawl's own
   * inference with its retype.
   */
  const durationsMs: {
    crawl: number | null;
    inferPageTemplatesRescanMs: number | null;
    render: number | null;
    rules: number | null;
    /** `deriveLinkCounts` + `deriveLinkScore`, from the rules run's `derivedMs`. */
    linkDerive: number | null;
    /** `deriveClickDepth`, from the rules run's `derivedMs`. */
    clickDepth: number | null;
    /** How long the rules run waited for the background link chain (`RunSummary.derivedWaitMs`); null until the rules phase. */
    derivedWait: number | null;
  } = {
    crawl: null,
    inferPageTemplatesRescanMs: null,
    render: null,
    rules: null,
    linkDerive: null,
    clickDepth: null,
    derivedWait: null,
  };
  if (exclude.length > 0 && reuse !== null) {
    throw new RangeError("gate: --exclude needs a crawl in this process; GATE_CRAWL_ID runs none");
  }
  if (planted && exclude.length > 0) {
    throw new RangeError("gate: --exclude and GATE_PLANT=1 cannot combine; the exclude census assumes the plain site");
  }
  if (stopEarly && reuse !== null) {
    throw new RangeError("gate: --stop-before-rules needs a crawl in this process; GATE_CRAWL_ID runs none, so there is nothing to stop before");
  }
  if (noAccessibility && reuse !== null) {
    throw new RangeError("gate: --no-accessibility needs a render pass in this process; GATE_CRAWL_ID runs none");
  }
  const scope: CrawlScope = { exclude, include: [] };

  if (stopEarly) {
    console.log("STOP BEFORE RULES — NOT the gate (the crawl is kept unjudged for template copies)");
  } else if (reuse !== null) {
    console.log(`RULES-ONLY RUN over crawl ${reuse} — NOT the gate (no crawl in this process).`);
  } else if (noAccessibility) {
    console.log(
      `DIAGNOSTIC RUN — crawl + render + rules over ${pages.toLocaleString()} pages with ` +
        `--no-accessibility (renderAccessibility: false, axe never runs). NOT the gate: ` +
        `the gate's render phase runs axe.`,
    );
  } else {
    console.log(
      isGate
        ? `PHASE 5 GATE — crawl + render + rules over ${GATE_PAGES.toLocaleString()} pages, ` +
            `peak RSS must stay under ${GATE_PEAK_RSS_BYTES / MB}MB and the render pass ` +
            `under ${GATE_RENDER_PCT}% of them`
        : `SMOKE RUN — ${pages.toLocaleString()} pages. NOT the gate (set GATE_PAGES=${GATE_PAGES} for that).`,
    );
  }
  if (planted) {
    console.log("PLANTED SITE (GATE_PLANT=1) — titles, 410 statuses and removed pages differ from the baseline. NOT the gate.");
  }
  console.log(`node ${process.version}, flags ${process.execArgv.join(" ") || "(none)"}`);
  console.log(line("heap cap", `${heapCapMb} MB (ARIADNE_HEAP_MB, verified against V8)`));
  console.log(line("accessibility", noAccessibility ? "OFF (--no-accessibility)" : "on (axe runs)"));

  const registry = timedRegistry();
  const counts = {
    page: registry.byKind("page").length,
    query: registry.byKind("query").length,
    metric: registry.byKind("metric").length,
  };
  // Asking for the counts above already timestamped every phase start. Clear
  // them so the phase boundaries below are the runner's, not this line's.
  registry.phaseStartedAt.clear();
  console.log(
    line(
      "ruleset",
      `${registry.all().length} rules — ${counts.page} page, ${counts.query} query, ${counts.metric} metric`,
    ),
  );

  const db = createDb(databaseUrl());
  const sampler = startRssSampler();
  // Attached before the first query, so the event count starts at zero.
  const poolSampler = poolPeaksOn() ? startPoolSampler(db.$pool) : null;
  if (poolSampler !== null) {
    console.log(line("pool peaks", `on (--pool-peaks: main pool sampled every ${POOL_SAMPLE_MS} ms)`));
  }
  const site = reuse === null ? await startSiteServer(pages) : null;
  let siteOpen = site !== null;
  /** The rules run's per-derivation wall times (ms), null until the rules phase ran. */
  let derivedMs: Record<string, number> | null = null;
  // Budget warnings from the rules phase; empty until it has run.
  let warnings: string[] = [];
  /**
   * What the render phase measured, or null on a rules-only run — where there
   * is no fixture to render and the numbers would be another run's.
   */
  let renderReport: { summary: RenderPassSummary; ms: number; rss: PhaseRss } | null = null;
  /** The axe numbers of the render phase (recorded, not gated); null on a run with no render phase. */
  let axe: AxeReport | null = null;
  /** The crawl phase's own peak, kept for the three-phase summary at the end; null until that phase ends. */
  let crawlPeakBytes: number | null = null;
  /** The exclude census, or null when no `--exclude` was given. */
  let census: ScopeCensus | null = null;
  /** The render phase's own peak (this process, not the browser); null until that phase ends. */
  let renderPeakBytes: number | null = null;
  /** The rules phase's own peak; null until that phase ends. */
  let rulesPeakBytes: number | null = null;
  /** The crawl this process judged or kept, for `--json-out`; null until it is known. */
  let reportedCrawlId: string | null = null;

  try {
    let crawlId: string;

    if (site === null) {
      if (reuse === null) {
        throw new Error("unreachable: no fixture site was started and no crawl id was given");
      }
      crawlId = reuse;
    } else {
      const budget = pages + budgetHeadroom(pages);
      console.log(
        line("fixture site", `${pages.toLocaleString()} URLs, crawl budget ${budget.toLocaleString()}`),
      );
      // Phase 26c: which fixture shape ran (GATE_SITEMAP_HREFLANG, read by the fixture).
      console.log(
        line("sitemap hreflang", site.sitemapHreflang ? "on (xhtml:link alternates)" : "off"),
      );
      if (exclude.length > 0) {
        const censusStartedAt = Date.now();
        census = fixtureScopeCensus(site.base, pages, scope);
        console.log(line("exclude", exclude.map((p) => `'${p}'`).join(", ")));
        console.log(
          line(
            "exclude census",
            `${census.matched.toLocaleString()} fixture URLs refused (never fetched), ` +
              `${census.linked.toLocaleString()} of them linked from a fetched page ` +
              `(${Date.now() - censusStartedAt} ms to count)`,
          ),
        );
        if (census.matched === 0) {
          // A scope gate whose patterns refuse nothing writes no `excluded` row,
          // and its census would pass by being empty (rule 1).
          throw new RangeError(
            `gate: the exclude patterns match none of the fixture's ${pages.toLocaleString()} URLs ` +
              `(/, /products/pN, /blog/N), so the excluded census would be vacuous`,
          );
        }
      }
      console.log("");
      console.log("— crawl phase —");

      // ONE CONFIG OBJECT, TWO PASSES. `RenderPassConfig` is satisfied
      // structurally by a `CrawlConfig`, deliberately (run-render.ts's header):
      // the render pass inherits the crawl's user agent and its per-host
      // spacing, so a site cannot see two differently-behaved clients from one
      // audit (rule 9). Handing both passes the same object is that design
      // used rather than described.
      //
      // THE THREE RENDER KNOBS ARE DELIBERATELY ABSENT. `renderBudgetPct`,
      // `renderMaxPages` and `renderSamplePerType` are left unset, so the pass
      // resolves `RENDER_DEFAULTS` — and `crawls.config_jsonb` records a crawl
      // that named none of them. That is the shape a default-configured
      // production crawl has, and it is the shape `render.coverage` re-resolves
      // its numbers from; the gate runs it rather than a configuration nobody
      // ships. The drift that shape exposes is disclosed in docs/gates/phase-5.md.
      const config = {
        siteUrl: `${site.base}/`,
        maxPages: budget,
        maxDepth: CRAWL_DEFAULTS.maxDepth,
        userAgent: CRAWL_DEFAULTS.userAgent,
        robotsUserAgent: CRAWL_DEFAULTS.robotsUserAgent,
        userAgentPreset: CRAWL_DEFAULTS.userAgentPreset,
        // The fixture is ours and its robots.txt says `Crawl-delay: 0`. Nothing
        // about this waiver applies to a real origin (rule 9).
        perHostDelayMs: 0,
        maxConcurrency: 16,
        allowPrivate: true,
        // Left at its default (on) deliberately: the host rules read the probe,
        // and Phase 1's gate crawl ran with it on too.
        // Phase 27c: set only with `--exclude`, so an unflagged run is the config
        // every earlier gate ran.
        ...(exclude.length > 0 ? { exclude } : {}),
        // Phase 29b: set only with `--no-accessibility` (a diagnostic run), so
        // an unflagged run is the default-configured crawl the gate measures.
        ...(noAccessibility ? { renderAccessibility: false } : {}),
      };

      sampler.startPhase();
      poolSampler?.phase("crawl");
      const crawlStartedAt = Date.now();
      const pauseFraction = pauseAtFraction();
      let summary: CrawlSummary;
      if (pauseFraction === null) {
        summary = await runCrawl(db, LOCAL_TENANT, config);
      } else {
        const ended = { value: false };
        // The watcher's failure is held, not left to reject unhandled while the
        // run is still going: it is rethrown below as the script's own error.
        const watcher = requestPauseAtFraction(db, config.siteUrl, pauseFraction, pages, ended).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        let first: CrawlSummary;
        try {
          first = await runCrawl(db, LOCAL_TENANT, config);
        } catch (runError) {
          // The run threw: stop the watcher (its loops check `ended`), wait for
          // it to let go of the database, and surface the RUN's error — a
          // watcher failure beside it is reported, never in its place.
          ended.value = true;
          const settled = await watcher;
          if ("error" in settled) {
            throw new AggregateError(
              [runError, settled.error],
              "gate: the paused crawl run threw, and its pause watcher failed too",
            );
          }
          throw runError;
        }
        ended.value = true;
        const watched = await watcher;
        if ("error" in watched) throw watched.error;
        const requested = watched.value;
        if (requested === null) {
          return fail(`the crawl ended '${first.status}' before the pause was requested`);
        }
        const summaryMs = Date.now() - requested.requestedAt;
        if (requested.flippedAt === null) {
          throw new Error(
            `gate: the run returned '${first.status}' but crawls.status still read 'running' ` +
              `when the sampler stopped; the status flip was never observed`,
          );
        }
        const flipMs = requested.flippedAt - requested.requestedAt;
        if (first.status !== "paused" || first.pauseReason !== "request") {
          return fail(
            `the pause at ${requested.done} done ended the run '${first.status}' ` +
              `(reason ${first.pauseReason}), expected paused/request`,
          );
        }
        console.log(
          line(
            "pause",
            `requested at ${requested.done.toLocaleString()} done (fraction ${pauseFraction}), ` +
              `${first.pagesCrawled.toLocaleString()} pages written`,
          ),
        );
        console.log(line("pause→paused", `${flipMs} ms (crawls.status read '${requested.flippedTo}', 100 ms sampling)`));
        console.log(line("pause→summary", `${summaryMs} ms (the run returned)`));
        console.log(line("close wind-down", `${summaryMs - flipMs} ms (status flip to summary)`));
        // Same config object, exactly as before: allowPrivate is never stored, so
        // the resume re-states it (ResumeOpts.config).
        summary = await resumeCrawl(db, first.crawlId, { config });
      }
      const crawlMs = Date.now() - crawlStartedAt;
      durationsMs.crawl = crawlMs;
      const crawlRss = sampler.endPhase();
      poolSampler?.phase(null);
      crawlPeakBytes = crawlRss.peakBytes;
      crawlId = summary.crawlId;

      // 27d open item: how long the crawl-end template inference takes at this
      // size. The crawl loop runs it inside its close and does not report a
      // time, so it is re-run here, over the crawl's now-collapsed population
      // (a no-op retype, the same population scan). The re-run restamps
      // `crawls.template_inference_jsonb` with a zero-retype record, so the real
      // record is read first and put back: the row ends as the crawl left it.
      // It runs after the crawl phase's RSS reading, so it is in no phase peak.
      // The time is the RESCAN's alone: the crawl's own inference also retyped
      // pages, which this re-run, over a population already collapsed, must not
      // — a re-run that retypes anything means the crawl's close left pages
      // uncollapsed, and the number would time different work.
      const stamped = await db
        .select({ record: crawls.templateInferenceJsonb })
        .from(crawls)
        .where(eq(crawls.id, crawlId));
      if (stamped.length === 0) throw new Error(`gate: crawl ${crawlId} vanished before the inference timing`);
      const inferStartedAt = performance.now();
      const rescan = await inferPageTemplates(db, crawlId);
      durationsMs.inferPageTemplatesRescanMs = Math.round(performance.now() - inferStartedAt);
      await db
        .update(crawls)
        .set({ templateInferenceJsonb: stamped[0]?.record ?? null })
        .where(eq(crawls.id, crawlId));
      if (rescan.pagesRetyped !== 0) {
        return fail(
          `the inference re-run retyped ${rescan.pagesRetyped} page(s) of crawl ${crawlId}; over the ` +
            "population the crawl's close collapsed it must retype none",
        );
      }

      console.log(line("crawl id", summary.crawlId));
      console.log(
        `inferPageTemplates rescan of the collapsed population (excludes the retype)   ` +
          `${durationsMs.inferPageTemplatesRescanMs} ms`,
      );
      console.log(
        line("status", `${summary.status}${summary.note === null ? "" : ` (${summary.note})`}`),
      );
      console.log(line("pages crawled", summary.pagesCrawled.toLocaleString()));
      console.log(
        line(
          "frontier",
          `pending ${summary.frontier.pending}, leased ${summary.frontier.leased}, ` +
            `done ${summary.frontier.done}, failed ${summary.frontier.failed}`,
        ),
      );
      console.log(line("elapsed", seconds(crawlMs)));
      console.log(
        line("throughput", `${(summary.pagesCrawled / (crawlMs / 1000)).toFixed(1)} pages/sec`),
      );
      console.log(
        line("peak RSS", `${megabytes(crawlRss.peakBytes)} (at +${(crawlRss.peakAtMs / 1000).toFixed(0)}s)`),
      );

      // With `--exclude`, the refused URLs are never fetched: the crawl must
      // reach exactly the rest.
      // A planted site's removed pages are linked from nowhere, so never fetched.
      const plantedRemoved = planted ? siteFixture.plantedSets(pages).removed.length : 0;
      const expectedFetched = pages - (census?.matched ?? 0) - plantedRemoved;
      if (summary.pagesCrawled !== expectedFetched) {
        return fail(
          `crawled ${summary.pagesCrawled} pages, expected exactly ${expectedFetched}` +
            (census === null ? "" : ` (${pages} less the ${census.matched} the exclude patterns refuse)`),
        );
      }

      if (census !== null) {
        // THE EXCLUDED CENSUS, read off the rows. The budget is the crawl's
        // never-requested budget (`maxBlockedUrls`, default `maxPages`), shared
        // with robots-blocked rows, of which this fixture has none.
        const blockedBudget = config.maxPages;
        const excludedRows = await db.execute<{ fetch_reason: string | null; n: number }>(sql`
          select fetch_reason, count(*)::int as n from pages
          where crawl_id = ${summary.crawlId} and fetch_class = 'excluded'
          group by fetch_reason order by fetch_reason`);
        const disallowed = await countWhere(
          db,
          sql`select count(*)::int as n from pages
              where crawl_id = ${summary.crawlId} and fetch_class = 'disallowed'`,
        );
        const dropped = await db
          .select({ excludedDropped: crawls.excludedDropped })
          .from(crawls)
          .where(eq(crawls.id, summary.crawlId));
        const excludedDropped = dropped[0]?.excludedDropped;
        if (excludedDropped === undefined || excludedDropped === null) {
          throw new Error(`gate: crawl ${summary.crawlId} has no excluded_dropped count to read`);
        }
        // A fetched row the patterns refuse would be admission letting one through.
        const fetchedRefused = await countWhere(
          db,
          sql`select count(*)::int as n from pages
              where crawl_id = ${summary.crawlId} and fetch_class <> 'excluded'
                and ${scopeRefusesSql(sql`url`, scope)}`,
        );
        const excludedTotal = excludedRows.rows.reduce((total, row) => total + row.n, 0);
        const reasons = new Set(exclude.map((p) => `crawl scope: matches exclude pattern '${p}'`));
        console.log(line("excluded rows", excludedTotal.toLocaleString()));
        for (const row of excludedRows.rows) {
          console.log(line(`  ${row.n.toLocaleString()}`, String(row.fetch_reason)));
        }
        console.log(line("excl. dropped", excludedDropped.toLocaleString()));
        console.log(line("disallowed rows", disallowed.toLocaleString()));
        console.log(line("blocked budget", blockedBudget.toLocaleString()));
        console.log(line("refused fetched", `${fetchedRefused} (fetched rows the patterns refuse)`));

        const expectedRows = Math.min(census.linked, blockedBudget - disallowed);
        const censusFailures: string[] = [];
        for (const row of excludedRows.rows) {
          if (row.fetch_reason === null || !reasons.has(row.fetch_reason)) {
            censusFailures.push(`${row.n} excluded rows carry the reason ${JSON.stringify(row.fetch_reason)}`);
          }
        }
        if (excludedTotal !== expectedRows) {
          censusFailures.push(
            `${excludedTotal} excluded rows, expected ${expectedRows} ` +
              `(${census.linked} linked refused URLs, budget ${blockedBudget} less ${disallowed} disallowed)`,
          );
        }
        // Under the budget nothing is turned away; over it, every linked URL
        // without a row was turned away at least once (the column counts
        // discoveries, so it may exceed the URL count: src/db/schema.ts).
        const overflow = census.linked - expectedRows;
        if (overflow === 0 ? excludedDropped !== 0 : excludedDropped < overflow) {
          censusFailures.push(`excluded_dropped is ${excludedDropped} with ${overflow} linked URLs over the budget`);
        }
        if (fetchedRefused !== 0) censusFailures.push(`${fetchedRefused} fetched rows match the exclude patterns`);
        if (censusFailures.length > 0) {
          for (const failure of censusFailures) fail(failure);
          return 1;
        }
      }

      // ——— render phase ———
      //
      // The fixture is still up, and must be: this pass drives a real browser
      // at it. The crawl's own `status` is `finished` by now, which is what
      // `runRenderPass` requires before it will touch the frontier.
      console.log("");
      console.log("— render phase —");

      const servedBefore = site.served();
      sampler.startPhase({ children: true });
      poolSampler?.phase("render");
      const renderStartedAt = Date.now();
      // `onRequestBlocked` counts THIRD-PARTY aborts. On this fixture the
      // number is expected to be zero — every URL the pages reference is
      // same-origin — and zero is the point: it is the one number that can
      // distinguish "the third-party block worked" from "there was nothing to
      // block", once read beside the server's own request counters below.
      let thirdPartyBlocked = 0;
      const render = await runRenderPass(db, crawlId, config, {
        onRequestBlocked: () => {
          thirdPartyBlocked += 1;
        },
      });
      const renderMs = Date.now() - renderStartedAt;
      durationsMs.render = renderMs;
      const renderRss = sampler.endPhase();
      poolSampler?.phase(null);
      renderPeakBytes = renderRss.peakBytes;
      const servedAfter = site.served();

      const attempted = render.rendered + render.failures;
      // The gate always renders the AUTOMATIC selection — it names no URLs —
      // and the suspicion/sample numbers it reports exist only in that mode.
      // Asserted rather than assumed: printing "null suspect + null sampled"
      // would be a gate line nobody could act on (hard rule 7).
      const selection = render.selection;
      if (
        selection.mode !== "auto" ||
        selection.budget === null ||
        selection.suspects === null ||
        selection.sampled === null
      ) {
        throw new Error(
          `gate: the render pass reported a '${selection.mode}' selection — the gate ` +
            `names no URLs, so it must be 'auto' with its numbers present`,
        );
      }
      console.log(line("budget", `${selection.budget} of ${pages.toLocaleString()} URLs`));
      console.log(
        line(
          "candidates",
          `${selection.suspects} suspect + ${selection.sampled} sampled = ` +
            `${selection.suspects + selection.sampled}` +
            `${selection.truncated === true ? " (truncated to the budget)" : ""}`,
        ),
      );
      console.log(line("selected", render.selection.selected.length.toLocaleString()));
      console.log(line("rendered", render.rendered.toLocaleString()));
      console.log(line("failures", render.failures.toLocaleString()));
      console.log(line("unrendered", render.unrendered.toLocaleString()));
      console.log(line("elapsed", seconds(renderMs)));
      // Wall ÷ renders, which at `renderConcurrency` workers is a THROUGHPUT
      // figure and not one render's latency: four workers each spending ~3.4s
      // (a navigation plus the 3s settle) produce a mean near 0.85s. Labelled
      // with the concurrency so the two are never read as the same number.
      const concurrency = RENDER_PASS_DEFAULTS.renderConcurrency;
      console.log(
        line(
          "per render",
          attempted === 0
            ? "n/a (nothing rendered)"
            : `${(renderMs / attempted).toFixed(0)}ms wall/render at concurrency ${concurrency} ` +
              `(≈${((renderMs * concurrency) / attempted).toFixed(0)}ms per render latency)`,
        ),
      );
      console.log(
        line("peak RSS", `${megabytes(renderRss.peakBytes)} (at +${(renderRss.peakAtMs / 1000).toFixed(0)}s)`),
      );
      console.log(
        line(
          "browser RSS",
          `${megabytes(renderRss.childPeakBytes)} across ${renderRss.childPeakCount} child ` +
            `process(es) at its peak — NOT gated, and an upper bound (shared pages ` +
            `counted once per process)`,
        ),
      );
      console.log(
        line(
          "fixture served",
          `${(servedAfter.total - servedBefore.total).toLocaleString()} requests during this ` +
            `phase — ${servedAfter.html - servedBefore.html} html, ` +
            `${servedAfter.meta - servedBefore.meta} meta, ` +
            `${servedAfter.notFound - servedBefore.notFound} 404`,
        ),
      );
      console.log(line("third-party", `${thirdPartyBlocked} request(s) aborted`));
      // Phase 29b: what the accessibility run cost and how each page's run
      // ended. Recorded, not gated (header). The render duration is `elapsed` above.
      axe = await axeReport(db, crawlId);
      console.log(
        line(
          "axe time",
          axe.medianMs === null || axe.p95Ms === null
            ? "n/a (no page recorded an axe run)"
            : `median ${axe.medianMs.toFixed(0)}ms, p95 ${axe.p95Ms.toFixed(0)}ms over ` +
              `${axe.runs.toLocaleString()} run(s)`,
        ),
      );
      console.log(
        line(
          "axe status",
          Object.keys(axe.byStatus).length === 0
            ? "none recorded"
            : Object.entries(axe.byStatus)
                .map(([status, n]) => `${status} ${n.toLocaleString()}`)
                .join(", "),
        ),
      );
      if (axe.renderedWithoutStatus > 0) {
        console.log(
          line("axe status", `WARNING: ${axe.renderedWithoutStatus} rendered page(s) have no status`),
        );
      }

      // The pass's own invariant, checked rather than trusted: a URL is leased
      // once, rendered once and completed once, so nothing may be left over.
      if (attempted !== render.selection.selected.length || render.unrendered !== 0) {
        return fail(
          `render pass attempted ${attempted} of ${render.selection.selected.length} ` +
            `selected URLs and left ${render.unrendered} in render_pending`,
        );
      }
      // THE BUDGET CONTRACT, asserted on the count the pass was ALLOWED to make
      // rather than the count it happened to make — a pass that selected 3,000
      // pages and crashed after 400 has still broken the contract.
      // `ceil`, because that is the arithmetic the selection itself does:
      // `min(ceil(pages × pct/100), renderMaxPages)` in select.ts. Comparing
      // against the un-rounded product fails a pass that obeyed its budget
      // exactly — a 30-page smoke run is allowed ceil(1.5) = 2 seats and would
      // be reported here as over a ceiling of 1.5. At 50,000 pages the two
      // agree, so this is a hole in the small sizes, not in the gate run.
      const renderCeiling = Math.ceil((summary.pagesCrawled * GATE_RENDER_PCT) / 100);
      if (render.selection.selected.length > renderCeiling) {
        return fail(
          `render pass selected ${render.selection.selected.length} URLs, over the ` +
            `${GATE_RENDER_PCT}% ceiling of ${renderCeiling} for a ${summary.pagesCrawled}-page crawl`,
        );
      }
      renderReport = { summary: render, ms: renderMs, rss: renderRss };

      // NOW the fixture closes — after the pass that is supposed to fetch and
      // before the pass that is not. Nothing in the rule pass may fetch (hard
      // rule 2), and a site still listening would leave that claim untested. If
      // a rule reaches for the network below, it gets a connection refused
      // rather than a page.
      await site.close();
      siteOpen = false;
      console.log("");
      console.log(line("fixture", "closed — the rule pass has no site to fetch from"));
    }

    reportedCrawlId = crawlId;
    if (stopEarly) {
      console.log("");
      console.log(line("crawl id", crawlId));
      console.log(
        `STOP BEFORE RULES — NOT the gate: crawl ${crawlId} is kept unjudged; copy its database with ` +
          "`create database … template …` for each timed rules run.",
      );
      return 0;
    }

    const pageRows = await countRows(db, "pages", crawlId);
    const linkRows = await countRows(db, "links", crawlId);
    console.log(line("pages rows", pageRows.toLocaleString()));
    console.log(line("links rows", linkRows.toLocaleString()));

    console.log("");
    console.log("— rules phase —");
    sampler.startPhase();
    poolSampler?.phase("rules");
    const rulesStartedAt = performance.now();
    const run = await runRules(db, crawlId, registry);
    const rulesMs = performance.now() - rulesStartedAt;
    durationsMs.rules = Math.round(rulesMs);
    const rulesRss = sampler.endPhase();
    poolSampler?.phase(null);
    rulesPeakBytes = rulesRss.peakBytes;

    // The phase boundaries, as the runner walked them. The runner asks the
    // registry for a kind exactly once per phase, and every rule reports when it
    // returned, so three of the four boundaries are exact:
    //
    //   page   — from the runner's first `byKind("page")` to the last page rule
    //            returning. Includes the page cursor's selects and the issue
    //            flushes between batches, which are part of what a page pass
    //            costs.
    //   derive — from the last page rule to the runner asking for the query
    //            rules. This is the one figure with company: it also carries the
    //            loop's final (empty) page select and its last flush. Both are
    //            single round trips; the derivations are two full-table passes.
    //   query  — between the runner's `byKind("query")` and `byKind("metric")`,
    //            exact.
    //   metric — from `byKind("metric")` to `runRules` returning, exact.
    //
    // Their sum is short of the total by the runner's preamble (the `crawls`
    // existence check), printed as the residual rather than folded into a phase.
    const pageStart = registry.phaseStartedAt.get("page") ?? rulesStartedAt;
    const pageEnd = registry.phaseEndedAt.get("page") ?? pageStart;
    const queryStart = registry.phaseStartedAt.get("query") ?? pageEnd;
    const metricStart = registry.phaseStartedAt.get("metric") ?? queryStart;
    const rulesEndedAt = rulesStartedAt + rulesMs;
    const phases = [
      { name: "page rules", ms: pageEnd - pageStart },
      { name: "foreground derivations", ms: queryStart - pageEnd },
      { name: "query rules", ms: metricStart - queryStart },
      { name: "metric rules", ms: rulesEndedAt - metricStart },
    ];
    const accounted = phases.reduce((total, phase) => total + phase.ms, 0);

    console.log(line("pages scanned", run.pagesScanned.toLocaleString()));
    console.log(line("findings", run.findings.toLocaleString()));
    console.log(line("metric rows", run.metrics.toLocaleString()));
    console.log(line("wall total", seconds(rulesMs)));
    for (const phase of phases) {
      console.log(
        line(`  ${phase.name}`, `${seconds(phase.ms)}  (${((phase.ms / rulesMs) * 100).toFixed(1)}%)`),
      );
    }
    console.log(line("  unaccounted", seconds(rulesMs - accounted)));
    // Not a phase of its own: the wait for the background link chain happens
    // inside the query phase's span (at the first deferred link rule), so it is
    // part of "query rules" above, not an addition to the total.
    console.log(line("  wait for link chain", seconds(run.derivedWaitMs)));
    // Per derivation, as the runner timed each one (RunSummary.derivedMs).
    for (const [name, ms] of Object.entries(run.derivedMs)) {
      console.log(`  ${name.padEnd(24)}${seconds(ms)}`);
    }
    derivedMs = run.derivedMs;
    durationsMs.derivedWait = Math.round(run.derivedWaitMs);
    const derive = deriveChecks({ isGate, derivedMs: run.derivedMs, derivedWaitMs: run.derivedWaitMs });
    if (TIMED_DERIVED_KEYS.some((name) => run.derivedMs[name] === undefined)) {
      return fail(derive.failures.join("; "));
    }
    const countsMs = run.derivedMs["deriveLinkCounts"]!;
    const scoreMs = run.derivedMs["deriveLinkScore"]!;
    warnings = derive.warnings;
    durationsMs.linkDerive = derive.linkDeriveMs;
    durationsMs.clickDepth = derive.clickDepthMs;
    console.log(
      line(
        "link derive",
        `${seconds(durationsMs.linkDerive)} (deriveLinkCounts ${seconds(countsMs)} + ` +
          `deriveLinkScore ${seconds(scoreMs)}), warn above ${seconds(GATE_LINK_DERIVE_MS)}`,
      ),
    );
    console.log(
      line("click depth", `${seconds(durationsMs.clickDepth)}, warn above ${seconds(GATE_CLICK_DEPTH_MS)}`),
    );
    console.log(
      line("peak RSS", `${megabytes(rulesRss.peakBytes)} (at +${(rulesRss.peakAtMs / 1000).toFixed(0)}s)`),
    );

    const issueRows = await countRows(db, "issues", crawlId);
    const metricRows = await countRows(db, "metrics", crawlId);
    console.log(line("issues rows", issueRows.toLocaleString()));
    console.log(line("metrics rows", metricRows.toLocaleString()));

    console.log("");
    console.log(`— slowest ${SLOWEST_SHOWN} rules —`);
    const timings = [...registry.timings.values()].sort((a, b) => b.ms - a.ms);
    for (const timing of timings.slice(0, SLOWEST_SHOWN)) {
      console.log(
        line(
          `${(timing.ms / 1000).toFixed(2)}s`,
          `${timing.id} (${timing.kind}${timing.calls === 1 ? "" : `, ${timing.calls.toLocaleString()} calls`})`,
        ),
      );
    }

    console.log("");
    console.log("— the two flagged rules —");
    for (const id of REMEASURE_RULE_IDS) {
      const timing = registry.timings.get(id);
      if (timing === undefined) {
        // A rule id that has moved on cannot be reported as "fast": it was never
        // measured (hard rule 7).
        return fail(`'${id}' is not in the registry — this gate cannot re-measure it`);
      }
      const rank = timings.findIndex((t) => t.id === id) + 1;
      console.log(line(`${(timing.ms / 1000).toFixed(2)}s`, `${id} (rank ${rank} of ${timings.length})`));
    }

    console.log("");
    console.log("— metric rows per metric rule —");
    for (const [id, rows] of Object.entries(run.byMetric).sort(([a], [b]) => a.localeCompare(b))) {
      console.log(line(String(rows), id));
    }

    // ——— the four render checks, answered from the rows this run wrote ———
    //
    // The point of printing them is that a ZERO here is a real answer and has
    // to be readable as one. Three of the four rules speak only about pages
    // that were rendered, so "no findings" means either "this site's HTML holds
    // everything" or "nothing was rendered" — and `render.coverage`, printed
    // beside them, is the row that tells the two apart (its own header says so).
    // The gate doc quotes both together for exactly that reason.
    console.log("");
    console.log("— the render checks on this crawl —");
    const renderIssues = await db.execute<{ rule_id: string; n: number }>(sql`
      select rule_id, count(*)::int as n from issues
      where crawl_id = ${crawlId}
        and rule_id in ('content.csr-dependent', 'nav.js-only', 'filters.js-only', 'redirect.js')
      group by rule_id order by rule_id`);
    const byRule = new Map(renderIssues.rows.map((row) => [row.rule_id, row.n]));
    for (const [id, check] of [
      ["content.csr-dependent", "CHECK-01"],
      ["filters.js-only", "CHECK-02"],
      ["nav.js-only", "CHECK-34"],
      ["redirect.js", "CHECK-10"],
    ] as const) {
      console.log(line(String(byRule.get(id) ?? 0), `${id} (${check}) findings`));
    }
    const coverage = await db.execute<{ value_jsonb: unknown }>(sql`
      select value_jsonb from metrics
      where crawl_id = ${crawlId} and metric_id = 'render.coverage' and scope = 'site'`);
    const coverageRow = coverage.rows[0];
    if (coverageRow === undefined) {
      // A gate that printed nothing here would be a gate whose render evidence
      // has no denominator, and every zero above would be unreadable.
      return fail("render.coverage wrote no site row for this crawl");
    }
    console.log(line("render.coverage", JSON.stringify(coverageRow.value_jsonb)));

    const peak = sampler.peakBytes();
    console.log("");
    if (renderReport !== null) {
      // A render phase runs only after a crawl phase in this process.
      if (crawlPeakBytes === null) throw new Error("gate: a render phase ran with no crawl phase peak recorded");
      console.log(
        line(
          "phase peaks",
          `crawl ${megabytes(crawlPeakBytes)}, render ${megabytes(renderReport.rss.peakBytes)} ` +
            `(+ browser ${megabytes(renderReport.rss.childPeakBytes)}, not gated), ` +
            `rules ${megabytes(rulesRss.peakBytes)}`,
        ),
      );
    }
    console.log(
      line(
        "PEAK RSS",
        `${megabytes(peak)} across every phase (at +${(sampler.peakAtMs() / 1000).toFixed(0)}s), ` +
          `contract ${GATE_PEAK_RSS_BYTES / MB} MB`,
      ),
    );
    console.log("");

    const failures: string[] = [];
    if (peak > GATE_PEAK_RSS_BYTES) {
      failures.push(`peak RSS ${megabytes(peak)} exceeds the ${GATE_PEAK_RSS_BYTES / MB}MB contract`);
    }
    // A rule pass that judged fewer pages than the crawl wrote is a fast pass
    // over a partial site, which would otherwise read as a good number.
    if (run.pagesScanned !== pageRows) {
      failures.push(`rules scanned ${run.pagesScanned} pages, but the crawl wrote ${pageRows} rows`);
    }
    // Every metric rule must have run. `byMetric` names every rule the metric
    // phase drove, including the ones that produced no rows, so a metric rule
    // skipped entirely is visible here and a metric rule that legitimately
    // emitted nothing is not mistaken for one.
    const metricRuleIds = registry.byKind("metric").map((rule) => rule.id);
    const missing = metricRuleIds.filter((id) => !(id in run.byMetric));
    if (missing.length > 0) failures.push(`metric rules that never ran: ${missing.join(", ")}`);

    failures.push(...derive.failures);
    if (poolSampler !== null) {
      // Only the phases this process ran: a rules-only run has no crawl or render peak.
      const ran: PoolPhase[] = renderReport === null ? ["rules"] : ["crawl", "render", "rules"];
      const peaks = poolSampler.peaks();
      for (const name of ran) {
        const peak = peaks[name];
        const { limit, constant } = POOL_PHASE_LIMITS[name];
        console.log(
          line(
            `pool ${name}`,
            `sampled peak ${peak.sampledPeak} (limit ${constant} = ${limit}), exact ${peak.exactPeak}, ` +
              `waiting ${peak.waitingPeak}, ${peak.samples.toLocaleString()} samples`,
          ),
        );
        if (peak.sampledPeak > limit) {
          failures.push(`the ${name} phase held ${peak.sampledPeak} main-pool clients, over ${constant} (${limit})`);
        }
        if (peak.exactPeak > limit) {
          warnings.push(
            `the ${name} phase checked out ${peak.exactPeak} main-pool clients at once (pool events), over ${constant} (${limit})`,
          );
        }
      }
    }
    for (const warning of warnings) console.warn(`WARN: ${warning}`);

    if (failures.length > 0) {
      for (const failure of failures) fail(failure);
      return 1;
    }
    console.log(
      isGate ? "GATE PASSED" : "run passed — NOT the gate (see the header for why)",
    );
    // The rows stay: the crawl id above identifies them for inspection. Drop
    // them with `delete from crawls where id = '<crawl id>'` (cascades).
    return 0;
  } catch (error) {
    // The run threw: record it for the JSON, then let it surface unchanged.
    recorded.push(`threw: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  } finally {
    // Written on success and on failure, with what the run had measured by
    // then (a phase it never reached reads null). In its own try: a write that
    // fails is said, loudly, and fails the run (`jsonOutFailed`, read where the
    // exit code is set) — and the cleanup below runs regardless.
    if (jsonOut !== null) {
      try {
        writeFileSync(
          jsonOut,
          `${JSON.stringify(
            {
              node: process.version,
              crawlId: reportedCrawlId,
              pages,
              isGate,
              planted,
              derivedMs,
              warnings,
              // False only on a `--no-accessibility` diagnostic run.
              accessibility: !noAccessibility,
              passed: recorded.length === 0,
              failures: recorded,
              peaks: {
                crawlBytes: crawlPeakBytes,
                renderBytes: renderPeakBytes,
                rulesBytes: rulesPeakBytes,
                overallBytes: sampler.peakBytes(),
              },
              durationsMs,
              // Phase 29f: null unless `--pool-peaks`.
              poolPeaks: poolSampler === null ? null : poolSampler.peaks(),
              // Recorded, not gated (Phase 29b). Null on a run with no render phase.
              render:
                axe === null
                  ? null
                  : {
                      durationMs: durationsMs.render,
                      axeRuns: axe.runs,
                      axeMedianMs: axe.medianMs,
                      axeP95Ms: axe.p95Ms,
                      axeStatus: axe.byStatus,
                      renderedWithoutAxeStatus: axe.renderedWithoutStatus,
                    },
            },
            null,
            2,
          )}\n`,
        );
        console.log(line("json out", jsonOut));
      } catch (error) {
        jsonOutFailed = true;
        console.error(
          `FAIL: writing --json-out ${jsonOut} failed — ` +
            `${error instanceof Error ? error.message : String(error)}; the run fails with it`,
        );
      }
    }
    sampler.stop();
    poolSampler?.stop();
    await closeDb(db);
    // The happy path closed the fixture after the render pass — the last phase
    // that is allowed to fetch — and before the rule pass, which is not. This is
    // the error path, where the crawl, the render pass or the rule pass threw
    // before that close was reached. Guarded by a flag rather than by swallowing
    // the second close's error, which would be a fallback hiding a real one
    // (hard rule 7).
    if (site !== null && siteOpen) await site.close();
  }
}

/**
 * Set when `--json-out` could not be written. The run's own verdict is
 * overridden to a failure: CI reads that file, and a run whose result it
 * cannot read has not passed. (A run that threw exits non-zero already.)
 */
let jsonOutFailed = false;

const code = await main();
process.exitCode = jsonOutFailed ? 1 : code;
