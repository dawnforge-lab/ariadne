/**
 * The database connection budget (Phase 29f G2). Parsers only here: how many
 * connections one process may hold on the main pool, and how many synchronous
 * judgement or render passes may hold them at once — per API process and per
 * tenant.
 */

/** `ARIADNE_DB_POOL_MAX` when it is not set. */
export const DEFAULT_DB_POOL_MAX = 14;

/** `ARIADNE_API_MAX_RUNS` when it is not set. */
export const DEFAULT_API_MAX_RUNS = 3;

/** `ARIADNE_TENANT_MAX_API_RUNS` when it is not set. */
export const DEFAULT_TENANT_MAX_API_RUNS = 1;

/**
 * `ARIADNE_DB_POOL_MAX`: the size of a process's main connection pool. Unset is
 * the default, 14; anything set must be a positive whole number written plainly
 * (`4`, not `04`, ` 4` or `4e0`), or it is refused naming the variable — never
 * read as the default.
 */
export function parseDbPoolMax(raw: string | undefined): number {
  return parsePositive("ARIADNE_DB_POOL_MAX", raw, DEFAULT_DB_POOL_MAX);
}

/**
 * `ARIADNE_API_MAX_RUNS`: how many synchronous `crawl_rules` / `crawl_render`
 * passes one API (or stdio MCP) process runs at once; one more is refused
 * `SERVER_BUSY` (503). Unset is the default, 3; anything else as
 * `parseDbPoolMax` reads it, refused naming the variable.
 */
export function parseApiMaxRuns(raw: string | undefined): number {
  return parsePositive("ARIADNE_API_MAX_RUNS", raw, DEFAULT_API_MAX_RUNS);
}

/**
 * `ARIADNE_TENANT_MAX_API_RUNS`: how many synchronous `crawl_rules` /
 * `crawl_render` passes one tenant may have running at once across every API
 * process over the database; one more is refused `TENANT_BUSY` (429). A process
 * that runs crawls itself (`mcp:serve`) counts its crawls' chained render and
 * rules links as well (`refuseBusyTenant`, src/worker/jobs.ts). Unset is
 * the default, 1; anything else as `parseDbPoolMax` reads it, refused naming
 * the variable.
 */
export function parseTenantMaxApiRuns(raw: string | undefined): number {
  return parsePositive("ARIADNE_TENANT_MAX_API_RUNS", raw, DEFAULT_TENANT_MAX_API_RUNS);
}

/**
 * Main-pool clients kept free of runs: one HTTP read and the reaper. Heartbeats
 * are on their own pool (`Db.$live`) and are not counted here.
 */
export const POOL_RESERVE = 2;

/**
 * The most main-pool clients one judgement (`runRules`) run holds at once — a
 * CAP BY CONSTRUCTION since 29f Task 12: the run is laned (`withLanes`,
 * src/db/lanes.ts) at `RULES_DB_LANES`, this value. History: before the lanes,
 * test/db/pool-peak.test.ts measured it (a sampler reading `totalCount -
 * idleCount` every 5 ms over the fixture site crawl, pool 14): three runs read
 * 2, 2, 2, and that reading was pinned.
 */
export const RULES_RUN_PEAK_CLIENTS = 2;

/** The lanes a rules run is given (`runRules`): `RULES_RUN_PEAK_CLIENTS`. */
export const RULES_DB_LANES = RULES_RUN_PEAK_CLIENTS;

/**
 * The most main-pool clients one render pass (`runRenderPass`) holds at once at
 * the default `renderConcurrency` (4) — a CAP BY CONSTRUCTION since 29f Task 12:
 * the pass is laned at its `renderConcurrency`, one lane per render worker, and
 * neither the API nor a chain passes any other value. History: measured the
 * same way before the lanes, three runs read 4, 3, 3, and the highest was
 * pinned; it is one client per render worker, each leasing and writing through
 * the main pool on its own.
 *
 * Including its image-size lookups (29f Task 11): the 1k gate smoke runs read
 * 8 and 6 because every render let four lookups wait on the pool at once and
 * returned with one still running. A render now runs one at a time
 * (`IMAGE_LOOKUP_CONCURRENCY`, the queue batched into the next query) and
 * returns only once none is left — queued ones settled without a query at its
 * end, the running one bounded by `IMAGE_LOOKUP_STATEMENT_TIMEOUT_MS`
 * (test/crawl/render-pool.test.ts counts the pool's own checkouts).
 */
export const RENDER_RUN_PEAK_CLIENTS = 4;

/**
 * The lanes a crawl is given (`runCrawl`, `resumeCrawl`, 29f Task 12): the
 * most main-pool clients one crawl holds at once, by construction. History:
 * the 29f gate's first attempt read 14 for a 50k crawl without lanes (the loop
 * keeps up to `maxConcurrency` handlers in flight, each writing through the
 * pool), which is why the cap is enforced rather than measured; with 4 lanes
 * the 50k gate crawl read 4 and ran about 6 % slower (docs/gates/phase-29f.md).
 */
export const CRAWL_DB_LANES = 4;

/**
 * The most main-pool clients one worker job holds at once (a crawl, then its
 * chained render and rules, on a worker of concurrency 1) — a CAP BY
 * CONSTRUCTION since 29f Task 12, and derived, not restated: the links run one
 * after another, each laned, so the job's peak is the largest of their lanes.
 * Raising any of them raises the worker's boot budget with it. History:
 * measured on an eight-page chain before the lanes, three runs read 4, 4, 3.
 */
export const WORKER_JOB_PEAK_CLIENTS = Math.max(CRAWL_DB_LANES, RENDER_RUN_PEAK_CLIENTS, RULES_DB_LANES);

/**
 * Refuse, at boot, settings whose runs cannot fit the main pool. Only the API
 * and the worker call it; the stdio MCP server is not checked (plan ruling).
 * API: `runs` passes at the larger of the rules and render peaks, plus the
 * reserve. Worker: `runs` (its concurrency) jobs at the job peak, plus the
 * reserve. The sentence names both variables and the arithmetic.
 */
export function assertPoolBudget(role: "api" | "worker", input: { runs: number; poolMax: number }): void {
  const peak = role === "api" ? Math.max(RULES_RUN_PEAK_CLIENTS, RENDER_RUN_PEAK_CLIENTS) : WORKER_JOB_PEAK_CLIENTS;
  const name = role === "api" ? "ARIADNE_API_MAX_RUNS" : "ARIADNE_WORKER_CONCURRENCY";
  const need = input.runs * peak + POOL_RESERVE;
  if (need > input.poolMax) {
    throw new Error(
      `${name} (${input.runs}) × ${peak} clients per run + ${POOL_RESERVE} reserved = ${need} ` +
        `exceeds ARIADNE_DB_POOL_MAX (${input.poolMax})`,
    );
  }
}

/** Unset: `documentedDefault`. Set: a plain positive whole number, or a refusal naming `name`. */
function parsePositive(name: string, raw: string | undefined, documentedDefault: number): number {
  if (raw === undefined) return documentedDefault;
  const value = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a positive whole number, got ${JSON.stringify(raw.slice(0, 40))}`);
  }
  return value;
}
