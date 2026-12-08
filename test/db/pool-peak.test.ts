/**
 * Phase 29f G2: how many clients of the MAIN pool a crawl, a judgement run, a
 * render pass and a worker job really hold at once, measured, not argued. Since
 * Task 12 each run is laned (src/db/lanes.ts) at the constants in
 * src/db/pool-budget.ts, so the cap holds by construction and `assertPoolBudget`
 * (the boot check) is arithmetic over it; this file is the measurement that
 * says so — a run that escaped its lanes (a statement on a Db that is not the
 * run's laned one) would read above its cap here.
 *
 * The sampler reads `totalCount - idleCount` of the main pool every
 * `SAMPLE_MS`. The heartbeat pool (`db.$live`) is separate and not counted.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { ApiService } from "../../src/api/service.js";
import { CredentialVault } from "../../src/crawl/credential-vault.js";
import { closeFetchAgents } from "../../src/crawl/http.js";
import { runCrawl, type CrawlConfig } from "../../src/crawl/loop.js";
import { runRenderLink } from "../../src/crawl/render/render-link.js";
import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import {
  CRAWL_DB_LANES,
  DEFAULT_DB_POOL_MAX,
  RENDER_RUN_PEAK_CLIENTS,
  RULES_DB_LANES,
  RULES_RUN_PEAK_CLIENTS,
  WORKER_JOB_PEAK_CLIENTS,
} from "../../src/db/pool-budget.js";
import { crawlEvents, crawls } from "../../src/db/schema.js";
import { buildRegistry } from "../../src/rules/index.js";
import { runRulesLink } from "../../src/rules/rules-link.js";
import { fireDue } from "../../src/schedule/fire.js";
import { parseTenant, type TenantId } from "../../src/tenant.js";
import { startWorker } from "../../src/worker/main.js";
import { startAssetHost, type AssetHost } from "../fixtures/assets.js";
import { startFixtureApp, type FixtureApp } from "../fixtures/app.js";
import { allFixtures } from "../fixtures/fixture.js";
import { startOffsiteHost, type OffsiteHost } from "../fixtures/pages/render-p5.js";
import { SUITE_TENANT_API_RUNS, TEST_CREDENTIAL_KEYS } from "../helpers/credential-keys.js";
import { acquirePoolLock } from "../helpers/pool-lock.js";

const SAMPLE_MS = 5;
/** How long the worker's chain may take on the eight-page crawl before the test says so. */
const CHAIN_DEADLINE_MS = 200_000;

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

/** A 5 ms sampler can miss a short spike, so the pinned maxima are lower bounds and POOL_RESERVE is the slack. */
/** Run `work`, sampling the main pool's busy clients every 5 ms; answer the highest seen. */
async function peakOf(db: Db, work: () => Promise<void>): Promise<number> {
  let max = 0;
  const sample = (): void => {
    max = Math.max(max, db.$pool.totalCount - db.$pool.idleCount);
  };
  const timer = setInterval(sample, SAMPLE_MS);
  try {
    await work();
  } finally {
    clearInterval(timer);
    sample();
  }
  return max;
}

let db: Db;
let app: FixtureApp;
let offsite: OffsiteHost;
let assetHost: AssetHost;
let vault: CredentialVault;
let crawlId: string;
let renderRoot: string;
const suffix = (): string => Math.random().toString(36).slice(2, 10);
const tenant: TenantId = parseTenant(`pool-peak-${suffix()}`);

beforeAll(async () => {
  // The pool the budget is written for.
  db = createDb(databaseUrl(), { poolMax: DEFAULT_DB_POOL_MAX });
  await runMigrations(db);
  vault = new CredentialVault(db, TEST_CREDENTIAL_KEYS);
  offsite = await startOffsiteHost();
  assetHost = await startAssetHost();
  app = await startFixtureApp(allFixtures());
  renderRoot = await mkdtemp(join(tmpdir(), "ariadne-pool-peak-"));
  // The harness's crawl (test/fixtures/harness.test.ts), the whole fixture site.
  const config: CrawlConfig = {
    siteUrl: app.base,
    maxPages: 500,
    maxDepth: 10,
    userAgent: "AriadneBot-fixture",
    robotsUserAgent: "AriadneBot-fixture",
    userAgentPreset: null,
    perHostDelayMs: 0,
    maxConcurrency: 8,
    legacyHosts: [app.legacyBase],
    allowPrivate: true,
    recheckMinGapMs: 200,
    renderBudgetPct: 100,
  };
  crawlId = (await runCrawl(db, tenant, config)).crawlId;
}, 180_000);

afterAll(async () => {
  if (db !== undefined) {
    // Only rows this file made: its two tenants' crawls (events and jobs cascade).
    if (crawlId !== undefined) await db.delete(crawls).where(eq(crawls.id, crawlId));
    await closeDb(db);
  }
  if (renderRoot !== undefined) await rm(renderRoot, { recursive: true, force: true });
  await closeFetchAgents();
  if (app !== undefined) await app.close();
  if (offsite !== undefined) await offsite.close();
  if (assetHost !== undefined) await assetHost.close();
});

/**
 * A site of `pages` pages whose every response waits `delayMs`, counting the
 * most requests it held open at once — the crawl's window, read at the wire.
 * Page n links to the next ten, so the frontier always has a full batch.
 */
async function startSlowSite(pages: number, delayMs: number): Promise<{
  base: string;
  maxInFlight: () => number;
  close: () => Promise<void>;
}> {
  let inFlight = 0;
  let max = 0;
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (path === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" }).end("User-agent: *\nAllow: /\n");
      return;
    }
    const match = path === "/" ? ["", "0"] : /^\/p\/(\d+)$/.exec(path);
    const n = match === null ? null : Number(match[1]);
    if (n === null || n >= pages) {
      res.writeHead(404, { "content-type": "text/html" }).end("<!doctype html><title>404</title>");
      return;
    }
    inFlight += 1;
    max = Math.max(max, inFlight);
    setTimeout(() => {
      inFlight -= 1;
      const links = Array.from({ length: 10 }, (_, i) => n + 1 + i)
        .filter((k) => k < pages)
        .map((k) => `<a href="/p/${k}">page ${k}</a>`)
        .join(" ");
      res
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(`<!doctype html><html lang="en"><head><title>Page ${n}</title></head><body><h1>Page ${n}</h1>${links}</body></html>`);
    }, delayMs);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    maxInFlight: () => max,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error === undefined || error === null ? resolve() : reject(error)));
      }),
  };
}

describe("peak main-pool clients per run (29f G2)", () => {
  it("a crawl whose window grows past its lanes never holds more than CRAWL_DB_LANES clients", async () => {
    const site = await startSlowSite(400, 30);
    let slowCrawlId: string | undefined;
    try {
      const max = await peakOf(db, async () => {
        slowCrawlId = (
          await runCrawl(db, tenant, {
            siteUrl: `${site.base}/`,
            maxPages: 400,
            maxDepth: 1_000,
            userAgent: "AriadneBot-fixture",
            robotsUserAgent: "AriadneBot-fixture",
            userAgentPreset: null,
            perHostDelayMs: 0,
            maxConcurrency: 16,
            allowPrivate: true,
            probeHosts: false,
          })
        ).crawlId;
      });
      console.log(`[pool-peak] crawl: ${max} client(s) at most (lanes ${CRAWL_DB_LANES}), ${site.maxInFlight()} fetches in flight at most`);
      // The window really did outgrow the lanes: more fetches in flight at
      // once than the crawl may hold clients, each one's writes waiting a turn.
      expect(site.maxInFlight(), "the crawl's window never grew past its lanes").toBeGreaterThan(CRAWL_DB_LANES);
      expect(max, "the sampler saw no busy client: it is reading the wrong pool").toBeGreaterThan(0);
      expect(max).toBeLessThanOrEqual(CRAWL_DB_LANES);
    } finally {
      if (slowCrawlId !== undefined) await db.delete(crawls).where(eq(crawls.id, slowCrawlId));
      await site.close();
    }
  }, 180_000);

  it("a rules run never holds more than RULES_RUN_PEAK_CLIENTS clients", async () => {
    const max = await peakOf(db, async () => {
      await runRulesLink(db, tenant, crawlId, buildRegistry());
    });
    console.log(`[pool-peak] rules: ${max} client(s) at most (lanes ${RULES_DB_LANES})`);
    expect(max, "the sampler saw no busy client: it is reading the wrong pool").toBeGreaterThan(0);
    expect(max).toBeLessThanOrEqual(RULES_RUN_PEAK_CLIENTS);
  }, 180_000);

  it("a render pass never holds more than RENDER_RUN_PEAK_CLIENTS", async () => {
    const max = await peakOf(db, async () => {
      await runRenderLink(db, vault, tenant, crawlId, {
        renderHtmlDir: renderRoot,
        allowPrivate: true,
        hostAllowed: () => true,
        log: () => undefined,
        where: "crawl_render",
      });
    });
    console.log(`[pool-peak] render: ${max} client(s) at most (lanes ${RENDER_RUN_PEAK_CLIENTS})`);
    expect(max, "the sampler saw no busy client: it is reading the wrong pool").toBeGreaterThan(0);
    expect(max).toBeLessThanOrEqual(RENDER_RUN_PEAK_CLIENTS);
  }, 180_000);

  it("a worker job (crawl, then its chained render and rules) never holds more than WORKER_JOB_PEAK_CLIENTS", async () => {
    const pool = await acquirePoolLock(databaseUrl());
    const watch = createDb(databaseUrl(), { poolMax: 1 });
    const workerTenant = parseTenant(`pool-peak-w-${suffix()}`);
    const planner = new ApiService(db, {
      credentialKeys: TEST_CREDENTIAL_KEYS,
      maxApiRunsPerTenant: SUITE_TENANT_API_RUNS,
      allowedDomains: ["127.0.0.1"],
      crawlDefaults: { allowPrivate: true, probeHosts: false, perHostDelayMs: 0 },
      log: () => undefined,
    });
    const worker = await startWorker({
      db,
      credentialKeys: TEST_CREDENTIAL_KEYS,
      concurrency: 1,
      maxRunningPerTenant: 1,
      httpPort: 0,
      httpHost: "127.0.0.1",
      metricsToken: null,
      allowedDomains: ["127.0.0.1"],
      processTrust: { allowPrivate: true },
      timing: { claimPoll: 50 },
      log: () => undefined,
      reaperOnlyInstances: (id) => [id],
    });
    try {
      const made = await planner.createSchedule(workerTenant, {
        crawl: { siteUrl: `${app.base}/`, maxPages: 8, maxDepth: 2 },
        cron: "0 0 1 1 *",
        timezone: "UTC",
        render: {},
      });
      if (made.nextRunAt === null) throw new Error("an enabled schedule with no next slot");
      const max = await peakOf(db, async () => {
        const fired = await fireDue(
          db,
          { vault, hostAllowed: () => true, pin: null, log: () => undefined, onlyTenants: [workerTenant] },
          new Date(new Date(made.nextRunAt as string).getTime() + 30_000),
        );
        expect(fired).toEqual({ fired: 1, skipped: 0 });
        const deadline = Date.now() + CHAIN_DEADLINE_MS;
        for (;;) {
          // On a pool of the test's own, so the poll is not counted as the job's.
          const kinds = (
            await watch.select({ kind: crawlEvents.kind }).from(crawlEvents).where(eq(crawlEvents.tenantId, workerTenant))
          ).map((r) => r.kind);
          if (kinds.includes("schedule_chain_failed")) throw new Error("the chain failed");
          if (kinds.includes("rules_finished")) return;
          if (Date.now() > deadline) throw new Error("timed out waiting for the chain to end");
          await new Promise((r) => setTimeout(r, 50));
        }
      });
      console.log(`[pool-peak] worker job: ${max} client(s) at most (cap ${WORKER_JOB_PEAK_CLIENTS})`);
      expect(max, "the sampler saw no busy client: it is reading the wrong pool").toBeGreaterThan(0);
      expect(max).toBeLessThanOrEqual(WORKER_JOB_PEAK_CLIENTS);
    } finally {
      await worker.stop();
      await planner.close();
      await closeDb(watch);
      await pool.release();
    }
  }, 300_000);
});
