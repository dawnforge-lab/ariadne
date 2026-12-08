/**
 * A stuck browser cannot hang the render pass (Phase 29f G5).
 *
 * Real Chromium against a real `node:http` fixture server and the dev
 * Postgres, as test/crawl/renderer.test.ts does — no stub browser. What is
 * injected is only the hang itself (`RenderTestFaults.hangClose`: that close
 * never settles) and a short close bound (`closeTimeoutMs`), so a HUNG close
 * that would take `RENDER_CLOSE_TIMEOUT_MS` in production takes 200 ms here.
 * Every real close keeps the production bound, so a slow machine never turns
 * one into a close timeout the test did not inject.
 *
 * A CONTEXT close happens in a render only when the page's context is
 * discarded — a page whose render deadline ran out (`/spin/*`: a script that
 * never yields, so the document never reaches `domcontentloaded`). A PAGE close
 * happens on every clean render.
 *
 * Every test is bounded (TEST_TIMEOUT_MS): a regression that lets a hung close
 * hang the pass fails here instead of hanging the suite.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { crawls, pages } from "../../src/db/schema.js";
import { completeUrls, enqueueUrls, frontierCounts } from "../../src/crawl/frontier.js";
import {
  PageRenderer,
  RENDER_CLOSE_TIMEOUT_MS,
  RENDER_MAX_RELAUNCHES,
  RENDER_PID_READ_TIMEOUT_MS,
  RenderCloseTimeoutError,
  RenderRelaunchLimitError,
  renderedHtmlFilename,
  type RenderTestFaults,
} from "../../src/crawl/render/renderer.js";
import { runRenderPass } from "../../src/crawl/render/run-render.js";
import { RENDER_PASS_EVIDENCE, renderMetrics } from "../../src/rules/metric/render-metrics.js";
import { LOCAL_TENANT } from "../../src/tenant.js";
import { hostKeyOf } from "../../src/crawl/host-key.js";
import type { HostSpacingEntry } from "../../src/crawl/politeness.js";
import { recordingDb } from "../helpers/recording-db.js";

/** A hung close must fail the test, not hang the suite. */
const TEST_TIMEOUT_MS = 60_000;
/** The injected close bound. */
const CLOSE_MS = 200;
/** A `/spin` page runs out of this; a `/static` page renders well inside it. */
const DEADLINE_MS = 3_000;
const SETTLE_MS = 300;
const CONTEXT_TIMEOUT_TEXT = `close timeout: the browser context did not close within ${CLOSE_MS} ms`;
const PAGE_TIMEOUT_TEXT = `close timeout: the browser page did not close within ${CLOSE_MS} ms`;

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

interface Site {
  base: string;
  hits: Array<{ path: string; at: number }>;
  close(): Promise<void>;
}

async function startSite(): Promise<Site> {
  const hits: Array<{ path: string; at: number }> = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    hits.push({ path, at: Date.now() });
    const html = (body: string): void => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(body);
    };
    if (path.startsWith("/static/")) {
      return html(
        `<!doctype html><html lang="en"><head><title>Static</title></head>` +
          `<body><p>page ${path} body text</p></body></html>`,
      );
    }
    if (path.startsWith("/spin/")) {
      // The parser never gets past this script: no `domcontentloaded`, ever.
      return html(
        `<!doctype html><html lang="en"><head><title>Spin</title></head>` +
          `<body><p>spin</p><script>for (;;) {}</script></body></html>`,
      );
    }
    if (path === "/limited") {
      return html(
        `<!doctype html><html lang="en"><head><title>Limited</title>` +
          `<script src="/limited.js"></script></head><body><p>rate limited asset</p></body></html>`,
      );
    }
    if (path === "/limited.js") {
      res.writeHead(429, { "content-type": "text/plain", "retry-after": "1" });
      res.end("slow down");
      return;
    }
    res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>404</title>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    hits,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

it("pins the close bound and the relaunch cap", () => {
  expect(RENDER_CLOSE_TIMEOUT_MS).toBe(10_000);
  expect(RENDER_MAX_RELAUNCHES).toBe(3);
  const error = new RenderCloseTimeoutError("browser", 10_000);
  expect(error.what).toBe("browser");
  expect(error.message).toBe("close timeout: the browser did not close within 10000 ms");
  expect(new RenderCloseTimeoutError("page", 200).message).toBe(
    "close timeout: the browser page did not close within 200 ms",
  );
  expect(new RenderRelaunchLimitError().message).toBe(
    "the render browser needed more than 3 relaunches after close timeouts",
  );
});

describe("runRenderPass with a browser that stops closing (29f G5)", () => {
  let db: Db;
  let site: Site;
  let htmlRoot: string;
  const createdCrawls: string[] = [];

  beforeAll(async () => {
    db = createDb(databaseUrl());
    await runMigrations(db);
    site = await startSite();
    htmlRoot = await mkdtemp(join(tmpdir(), "ariadne-render-close-"));
  }, 120_000);

  afterAll(async () => {
    for (const id of createdCrawls) await db.delete(crawls).where(eq(crawls.id, id));
    await closeDb(db);
    await site.close();
    await rm(htmlRoot, { recursive: true, force: true });
  });

  function passConfig(
    faults: RenderTestFaults,
    overrides: Record<string, unknown> = {},
  ): Parameters<typeof runRenderPass>[2] {
    return {
      siteUrl: site.base,
      userAgent: "AriadneBot/0.1 (render close timeout test)",
      perHostDelayMs: 0,
      renderBudgetPct: 100,
      allowPrivate: true,
      settleMs: SETTLE_MS,
      renderHtmlDir: htmlRoot,
      renderAccessibility: false,
      renderConcurrency: 2,
      renderTestFaults: { closeTimeoutMs: CLOSE_MS, pageDeadlineMs: DEADLINE_MS, ...faults },
      ...overrides,
    } as Parameters<typeof runRenderPass>[2];
  }

  /** A crawl whose pages are all selected (no outgoing links, budget 100%). */
  async function newCrawl(paths: string[]): Promise<string> {
    const id = `crawl_${randomUUID()}`;
    await db.insert(crawls).values({
      tenantId: LOCAL_TENANT,
      id,
      siteUrl: site.base,
      hostKey: hostKeyOf(site.base),
      config: {},
      rulesetVersion: "test",
      status: "finished",
    });
    createdCrawls.push(id);
    await db.insert(pages).values(
      paths.map((path) => ({
        id: `page_${randomUUID()}`,
        crawlId: id,
        url: `${site.base}${path}`,
        urlNormalised: `${site.base}${path}`,
        pageType: "content",
        fetchClass: "ok" as const,
        statusCode: 200,
        isIndexable: true,
        wordCount: 2,
        htmlBytes: 1_000,
        title: "A page",
        depth: 1,
        discoveredVia: "link" as const,
      })),
    );
    const urls = paths.map((path) => `${site.base}${path}`);
    await enqueueUrls(
      db,
      id,
      urls.map((url) => ({ url, depth: 1, discoveredVia: "link" as const })),
    );
    await completeUrls(db, id, urls);
    return id;
  }

  async function pageRow(crawlId: string, path: string) {
    const rows = await db
      .select({ rendered: pages.rendered, renderError: pages.renderError })
      .from(pages)
      .where(and(eq(pages.crawlId, crawlId), eq(pages.url, `${site.base}${path}`)));
    return rows[0]!;
  }

  async function crawlRow(crawlId: string) {
    const rows = await db
      .select({
        renderRelaunches: crawls.renderRelaunches,
        renderLaunchError: crawls.renderLaunchError,
        renderPassCount: crawls.renderPassCount,
      })
      .from(crawls)
      .where(eq(crawls.id, crawlId));
    return rows[0]!;
  }

  async function coverage(crawlId: string): Promise<Record<string, unknown>> {
    const rule = renderMetrics.find((r) => r.id === "render.coverage")!;
    const rows = await rule.run(db, crawlId);
    return rows[0]!.value as Record<string, unknown>;
  }

  it(
    "a hanging context close yields a close timeout render error, one relaunch, and a finished pass",
    async () => {
      const statics = ["/static/1", "/static/2", "/static/3"];
      const crawlId = await newCrawl([...statics, "/spin/1"]);
      let contextCloses = 0;
      const summary = await runRenderPass(
        db,
        crawlId,
        passConfig({
          hangClose: (what) => what === "context" && ++contextCloses === 1,
        }),
      );

      expect(contextCloses).toBeGreaterThanOrEqual(1);
      expect(summary.relaunches).toBe(1);
      expect(summary.rendered).toBe(3);
      expect(summary.failures).toBe(1);
      expect(summary.unrendered).toBe(0);
      // A row, not a skipped URL (rule 7).
      expect(await pageRow(crawlId, "/spin/1")).toEqual({
        rendered: false,
        renderError: CONTEXT_TIMEOUT_TEXT,
      });
      for (const path of statics) {
        expect(await pageRow(crawlId, path), path).toEqual({ rendered: true, renderError: null });
      }
      expect(await crawlRow(crawlId)).toEqual({
        renderRelaunches: 1,
        renderLaunchError: null,
        renderPassCount: 3,
      });
      const value = await coverage(crawlId);
      expect(value.relaunches).toBe(1);
      expect(value.renderPassEvidence).toBe(RENDER_PASS_EVIDENCE.ran);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a fourth hang fails the pass loudly",
    async () => {
      const spins = ["/spin/1", "/spin/2", "/spin/3", "/spin/4"];
      const crawlId = await newCrawl(spins);
      const error = await runRenderPass(
        db,
        crawlId,
        passConfig({ hangClose: (what) => what === "context" }, { renderConcurrency: 1 }),
      ).then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(RenderRelaunchLimitError);
      // Every hang was recorded as its page's row before the next relaunch.
      for (const path of spins) {
        expect(await pageRow(crawlId, path), path).toEqual({
          rendered: false,
          renderError: CONTEXT_TIMEOUT_TEXT,
        });
      }
      const row = await crawlRow(crawlId);
      expect(row.renderLaunchError).toBe(
        "the render browser stopped responding to close and could not be relaunched (3 relaunches)",
      );
      expect(row.renderLaunchError).toMatch(/could not be relaunched \(3 relaunches\)/);
      expect(row.renderRelaunches).toBe(3);
      const value = await coverage(crawlId);
      expect(value.renderPassEvidence).toBe(RENDER_PASS_EVIDENCE.failed);
      expect(value.renderLaunchError).toBe(row.renderLaunchError);
      expect(value.relaunches).toBe(3);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a pass over the relaunch cap at concurrency 2 writes no row after it rejects",
    async () => {
      // Fix round 1, Important 1. Every context close hangs, and every second
      // render is held 1 s after its traffic is shut, so when the fourth close
      // timeout reaches the cap the other worker is still rendering on the old
      // browser. That render must finish and write its honest row BEFORE the
      // pass rejects — never after, on a closed browser, as a failure that is
      // not the page's.
      const paths = Array.from({ length: 10 }, (_, i) => `/spin/${String(i).padStart(2, "0")}`);
      const crawlId = await newCrawl(paths);
      let held = 0;
      const error = await runRenderPass(
        db,
        crawlId,
        passConfig(
          {
            hangClose: (what) => what === "context",
            holdAfterShut: async () => {
              held += 1;
              if (held % 2 === 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
            },
          },
          { renderConcurrency: 2 },
        ),
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(RenderRelaunchLimitError);

      const snapshot = async () => ({
        rows: await Promise.all(paths.map((path) => pageRow(crawlId, path))),
        frontier: await frontierCounts(db, crawlId),
      });
      const atRejection = await snapshot();
      // Longer than the held render plus its close bound: anything still
      // running when the pass rejected would have written by now.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(await snapshot()).toEqual(atRejection);

      const written = atRejection.rows.filter((row) => row.renderError !== null);
      expect(written.length).toBeGreaterThanOrEqual(RENDER_MAX_RELAUNCHES + 1);
      // Every row is one that honestly timed out on its close; none rendered.
      for (const row of atRejection.rows) {
        expect([null, CONTEXT_TIMEOUT_TEXT]).toContain(row.renderError);
        expect(row.rendered).toBe(false);
      }
      // The pages it had not reached stay pending, and nothing is left leased.
      expect(atRejection.frontier.renderPending).toBe(paths.length - written.length);
      expect(atRejection.frontier.leased).toBe(0);
      const row = await crawlRow(crawlId);
      expect(row.renderRelaunches).toBe(RENDER_MAX_RELAUNCHES);
      expect(row.renderLaunchError).toMatch(/could not be relaunched \(3 relaunches\)/);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "two workers hanging at once share one relaunch",
    async () => {
      // Review Focus 3. Both renders are held after their traffic is shut until
      // the other one is there too, so both contexts' closes start together and
      // both hang before either render can come back and ask for a relaunch.
      const crawlId = await newCrawl(["/spin/1", "/spin/2"]);
      let held = 0;
      let openBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        openBarrier = resolve;
      });
      let contextCloses = 0;
      /** Every close the renderer started, in order: a relaunch is a "browser" close. */
      const closes: string[] = [];
      const summary = await runRenderPass(
        db,
        crawlId,
        passConfig(
          {
            holdAfterShut: async () => {
              held += 1;
              if (held === 2) openBarrier();
              if (held <= 2) await barrier;
            },
            hangClose: (what) => {
              closes.push(what);
              return what === "context" && ++contextCloses <= 2;
            },
          },
          { renderConcurrency: 2 },
        ),
      );

      // Both contexts hung before the one relaunch closed the old browser; the
      // last "browser" is the pass's own final close.
      expect(closes).toEqual(["context", "context", "browser", "browser"]);
      expect(summary.relaunches).toBe(1);
      expect(summary.failures).toBe(2);
      for (const path of ["/spin/1", "/spin/2"]) {
        expect(await pageRow(crawlId, path), path).toEqual({
          rendered: false,
          renderError: CONTEXT_TIMEOUT_TEXT,
        });
      }
      expect((await crawlRow(crawlId)).renderRelaunches).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a relaunch whose close of the old browser times out fails the pass loudly",
    async () => {
      // Owner ruling: the old browser is not left running beside a new one.
      const crawlId = await newCrawl(["/spin/1", "/static/1"]);
      const error = await runRenderPass(
        db,
        crawlId,
        passConfig(
          { hangClose: (what) => what === "context" || what === "browser" },
          { renderConcurrency: 1 },
        ),
      ).then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(RenderCloseTimeoutError);
      expect((error as RenderCloseTimeoutError).what).toBe("browser");
      expect(await pageRow(crawlId, "/spin/1")).toEqual({
        rendered: false,
        renderError: CONTEXT_TIMEOUT_TEXT,
      });
      // Never rendered: still pending for a later pass.
      expect(await pageRow(crawlId, "/static/1")).toEqual({ rendered: false, renderError: null });
      expect((await frontierCounts(db, crawlId)).renderPending).toBe(1);
      const row = await crawlRow(crawlId);
      expect(row.renderLaunchError).toBe(
        "the render browser stopped responding to close and could not be relaunched (0 relaunches)",
      );
      expect(row.renderRelaunches).toBe(0);
      expect((await coverage(crawlId)).renderPassEvidence).toBe(RENDER_PASS_EVIDENCE.failed);
    },
    TEST_TIMEOUT_MS,
  );

  /**
   * Two renders that both reach their navigation before either goes on, so
   * both URLs are leased before anything fails; `second` then decides when the
   * later one continues.
   */
  function navigationBarrier(second: () => Promise<void>): RenderTestFaults["beforePhase"] {
    let arrivals = 0;
    let open!: () => void;
    const both = new Promise<void>((resolve) => {
      open = resolve;
    });
    return async (phase) => {
      if (phase !== "navigation") return;
      const me = ++arrivals;
      if (me === 2) open();
      if (me > 2) return;
      await both;
      if (me === 2) await second();
    };
  }

  it(
    "a close timeout after another worker's failure relaunches nothing, and the pass throws that failure",
    async () => {
      // 29f final review, finding 3a. The first render fails on a release of
      // ours; the other render is in hand and finishes afterwards with its page
      // close hung. The pass has stopped: it must not relaunch a browser it is
      // about to close, and render_launch_error is not a relaunch sentence.
      const crawlId = await newCrawl(["/static/1", "/static/2"]);
      const broken = new Error("injected: Fetch.continueRequest refused (the first worker's own failure)");
      let failedFirst!: () => void;
      const firstFailed = new Promise<void>((resolve) => {
        failedFirst = resolve;
      });
      let armed = true;
      let hangNextPage = false;
      const closes: string[] = [];
      const error = await runRenderPass(
        db,
        crawlId,
        passConfig({
          beforePhase: navigationBarrier(async () => {
            await firstFailed;
            // The failed worker's own cleanup is done; the pass has stopped.
            await new Promise((resolve) => setTimeout(resolve, 500));
            hangNextPage = true;
          }),
          failRelease: () => {
            if (!armed) return null;
            armed = false;
            failedFirst();
            return broken;
          },
          hangClose: (what) => {
            closes.push(what);
            if (what !== "page" || !hangNextPage) return false;
            hangNextPage = false;
            return true;
          },
        }),
      ).then(
        () => null,
        (e: unknown) => e,
      );

      // One cause: the bare error, not an aggregate of one.
      expect(error).toBe(broken);
      const rows = await Promise.all(["/static/1", "/static/2"].map((path) => pageRow(crawlId, path)));
      // The render in hand finished and kept its honest row.
      expect(rows.map((row) => row.renderError)).toContain(PAGE_TIMEOUT_TEXT);
      // No relaunch: the only browser close is the pass's own final one.
      expect(closes.filter((what) => what === "browser")).toEqual(["browser"]);
      expect(await crawlRow(crawlId)).toEqual({
        renderRelaunches: 0,
        renderLaunchError: null,
        renderPassCount: 0,
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a relaunch that fails after another worker stopped the pass is joined to that failure, not recorded as the pass's",
    async () => {
      // 29f final review, findings 3b and 3c. One render's page close hangs
      // and its worker asks for a relaunch, which waits for the other render
      // in flight; that render then fails on a release of ours, stopping the
      // pass. The relaunch's close of the old browser times out after it.
      const crawlId = await newCrawl(["/static/1", "/static/2"]);
      const broken = new Error("injected: Fetch.continueRequest refused (the pass's first failure)");
      let askedPageClose!: () => void;
      const pageCloseAsked = new Promise<void>((resolve) => {
        askedPageClose = resolve;
      });
      let armed = false;
      let pageCloses = 0;
      const error = await runRenderPass(
        db,
        crawlId,
        passConfig({
          beforePhase: navigationBarrier(async () => {
            await pageCloseAsked;
            // The close bound, the row and the relaunch request, with room.
            await new Promise((resolve) => setTimeout(resolve, CLOSE_MS + 800));
            armed = true;
          }),
          failRelease: () => {
            if (!armed) return null;
            armed = false;
            return broken;
          },
          hangClose: (what) => {
            if (what === "browser") return true;
            if (what !== "page" || ++pageCloses !== 1) return false;
            askedPageClose();
            return true;
          },
        }),
      ).then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(AggregateError);
      // The members carry the causes; the message only counts them.
      expect((error as Error).message).toBe("runRenderPass: 2 render workers failed");
      const members = (error as AggregateError).errors;
      expect(members).toHaveLength(2);
      expect(members[0]).toBe(broken);
      expect(members[1]).toBeInstanceOf(RenderCloseTimeoutError);
      expect((members[1] as RenderCloseTimeoutError).what).toBe("browser");
      const row = await crawlRow(crawlId);
      expect(row.renderLaunchError).toBeNull();
      expect(row.renderRelaunches).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a close timeout on an aborted pass relaunches nothing",
    async () => {
      // 29f gate follow-up: an aborted pass (shutdown) is about to close the
      // browser, so a close that times out then must not relaunch one.
      const crawlId = await newCrawl(["/static/1"]);
      const controller = new AbortController();
      const closes: string[] = [];
      const summary = await runRenderPass(
        db,
        crawlId,
        passConfig(
          {
            hangClose: (what) => {
              closes.push(what);
              if (what !== "page") return false;
              controller.abort();
              return true;
            },
          },
          { renderConcurrency: 1 },
        ),
        { signal: controller.signal },
      );

      expect(await pageRow(crawlId, "/static/1")).toEqual({ rendered: false, renderError: PAGE_TIMEOUT_TEXT });
      // The only browser close is the pass's own final one.
      expect(closes).toEqual(["page", "browser"]);
      expect(summary.relaunches).toBe(0);
      expect((await crawlRow(crawlId)).renderRelaunches).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a pass that stops on a worker failure leaves no earlier pass's relaunch count on the crawl",
    async () => {
      // 29f gate follow-up: render_relaunches describes the last pass. An
      // earlier pass's count must not survive a pass that launched and then
      // stopped before its own counts were written.
      const crawlId = await newCrawl(["/static/1"]);
      await db.update(crawls).set({ renderRelaunches: 2 }).where(eq(crawls.id, crawlId));
      const broken = new Error("injected: Fetch.continueRequest refused (the only worker's failure)");
      let armed = true;
      const error = await runRenderPass(
        db,
        crawlId,
        passConfig({
          failRelease: () => {
            if (!armed) return null;
            armed = false;
            return broken;
          },
        }),
      ).then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toBe(broken);
      expect(await crawlRow(crawlId)).toEqual({
        renderRelaunches: 0,
        renderLaunchError: null,
        renderPassCount: 0,
      });
    },
    TEST_TIMEOUT_MS,
  );

  /**
   * A pass that relaunched once and then stopped on a worker failure that is
   * not a relaunch failure (29f final review). Concurrency 1, two pages: the
   * first page's close hangs (one relaunch); the second page's first request
   * release fails after it.
   */
  function relaunchThenFail(broken: Error): RenderTestFaults {
    let pageCloses = 0;
    let armed = true;
    return {
      hangClose: (what) => what === "page" && ++pageCloses === 1,
      failRelease: () => {
        if (pageCloses === 0 || !armed) return null;
        armed = false;
        return broken;
      },
    };
  }

  it(
    "a pass that relaunched and then failed for another reason records its relaunches",
    async () => {
      const crawlId = await newCrawl(["/static/1", "/static/2"]);
      const broken = new Error("injected: Fetch.continueRequest refused after a relaunch");
      const error = await runRenderPass(
        db,
        crawlId,
        passConfig(relaunchThenFail(broken), { renderConcurrency: 1 }),
      ).then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toBe(broken);
      // Not the relaunch sentence: the relaunch succeeded; something else stopped the pass.
      expect(await crawlRow(crawlId)).toEqual({
        renderRelaunches: 1,
        renderLaunchError: null,
        renderPassCount: 0,
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a relaunch count that cannot be recorded on a failed pass joins the pass's error",
    async () => {
      const crawlId = await newCrawl(["/static/1", "/static/2"]);
      const broken = new Error("injected: Fetch.continueRequest refused after a relaunch");
      const refused = new Error("injected: the relaunch-count write is refused");
      const rigged = recordingDb(db, (text) => {
        if (/^update "crawls" set "render_relaunches" = \$1 where/.test(text)) throw refused;
      });
      const error = await runRenderPass(
        rigged,
        crawlId,
        passConfig(relaunchThenFail(broken), { renderConcurrency: 1 }),
      ).then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(AggregateError);
      const aggregate = error as AggregateError;
      expect(aggregate.message).toBe(
        "runRenderPass: the pass failed, and closing the render browser, releasing its leases or recording its relaunch count failed too",
      );
      expect(aggregate.errors).toHaveLength(2);
      expect(aggregate.errors[0]).toBe(broken);
      expect((aggregate.errors[1] as Error).cause).toBe(refused);
      expect((await crawlRow(crawlId)).renderRelaunches).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a relaunch failure that cannot be recorded on the crawl still writes the pass's throttle record",
    async () => {
      // 29f follow-up: the refused failure write used to throw at once, so the
      // throttle record the pass had earned was never written (rule 9).
      const spins = ["/spin/1", "/spin/2", "/spin/3", "/spin/4"];
      const crawlId = await newCrawl(spins);
      const host = new URL(site.base).host;
      // A stored record, so the pass keeps one (a crawl without one has nothing to write).
      const seeded: HostSpacingEntry = {
        spacingMs: 0,
        baseMs: 0,
        responses429: 0,
        retryAfterSeen: 0,
        escalations: 0,
        recoveries: 0,
        recoveryLocked: false,
        peakSpacingMs: 0,
      };
      await db
        .update(crawls)
        .set({ hostSpacingMs: 0, hostSpacingJsonb: { [host]: seeded } })
        .where(eq(crawls.id, crawlId));
      const refused = new Error("injected: the relaunch-failure write is refused");
      const statements: string[] = [];
      let launchErrorWrites = 0;
      let refusedAt = -1;
      const rigged = recordingDb(db, (text) => {
        statements.push(text);
        // The first such write clears the columns as the pass starts; the second records the failure.
        // drizzle writes the columns in table order, not in the order `set` names them.
        if (/^update "crawls" set "render_relaunches" = \$1, "render_launch_error" = \$2 where/.test(text)) {
          launchErrorWrites += 1;
          if (launchErrorWrites === 2) {
            refusedAt = statements.length - 1;
            throw refused;
          }
        }
      });
      // A throttle change the per-render checkpoint has not written: one 429
      // counted without the spacing moving, which only `final()` persists.
      // The spin pages make no such answer, so the snapshot reports one.
      const snapshotOf = PageRenderer.prototype.throttleSnapshot;
      const spy = vi.spyOn(PageRenderer.prototype, "throttleSnapshot").mockImplementation(function (this: PageRenderer) {
        const snapshot = snapshotOf.call(this);
        const entry = snapshot[host]!;
        return { ...snapshot, [host]: { ...entry, responses429: entry.responses429 + 1 } };
      });
      let error: unknown;
      try {
        error = await runRenderPass(
          rigged,
          crawlId,
          passConfig({ hangClose: (what) => what === "context" }, { renderConcurrency: 1 }),
        ).then(
          () => null,
          (e: unknown) => e,
        );
      } finally {
        spy.mockRestore();
      }

      expect(error).toBeInstanceOf(AggregateError);
      const aggregate = error as AggregateError;
      expect(aggregate.message).toBe(
        "runRenderPass: the render browser could not be relaunched and the failure could not be recorded on the crawl either",
      );
      expect(aggregate.errors).toHaveLength(2);
      expect(aggregate.errors[0]).toBeInstanceOf(RenderRelaunchLimitError);
      expect((aggregate.errors[1] as Error).cause).toBe(refused);
      const throttleAt = statements.findIndex((text) => /update crawls set\s+host_spacing_jsonb/.test(text));
      expect(refusedAt).toBeGreaterThan(-1);
      expect(throttleAt).toBeGreaterThan(refusedAt);
      const [row] = await db.select({ hostSpacingJsonb: crawls.hostSpacingJsonb }).from(crawls).where(eq(crawls.id, crawlId));
      expect((row!.hostSpacingJsonb as Record<string, HostSpacingEntry>)[host]!.responses429).toBe(1);
      // The count still reaches the crawl through the failed pass's own write.
      expect((await crawlRow(crawlId)).renderRelaunches).toBe(RENDER_MAX_RELAUNCHES);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a final close that times out throws after the pass's rows and counts are written",
    async () => {
      const crawlId = await newCrawl(["/static/1"]);
      const error = await runRenderPass(
        db,
        crawlId,
        passConfig({ hangClose: (what) => what === "browser" }),
      ).then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(RenderCloseTimeoutError);
      expect((error as Error).message).toBe(
        `close timeout: the browser did not close within ${CLOSE_MS} ms`,
      );
      expect(await pageRow(crawlId, "/static/1")).toEqual({ rendered: true, renderError: null });
      expect(await crawlRow(crawlId)).toEqual({
        renderRelaunches: 0,
        renderLaunchError: null,
        renderPassCount: 1,
      });
    },
    TEST_TIMEOUT_MS,
  );
});

/** Whether a process is still there (`kill(pid, 0)`); a zombie reaped by its parent is not. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** Poll until `pid` is gone, failing after `deadlineMs`. */
async function expectGone(pid: number, deadlineMs = 5_000): Promise<void> {
  const until = Date.now() + deadlineMs;
  while (alive(pid)) {
    if (Date.now() > until) throw new Error(`process ${pid} is still alive ${deadlineMs} ms after its kill`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("a browser whose close times out is killed (fix round 1, Important 2)", () => {
  let site: Site;

  beforeAll(async () => {
    site = await startSite();
  }, 120_000);

  afterAll(async () => {
    await site.close();
  });

  function launch(hangClose: RenderTestFaults["hangClose"]) {
    return PageRenderer.launch({
      origin: site.base,
      htmlDir: null,
      imageDimensions: null,
      accessibility: false,
      userAgent: "AriadneBot/0.1 (render kill test)",
      perHostDelayMs: 0,
      settleMs: SETTLE_MS,
      allowPrivate: true,
      testFaults: { closeTimeoutMs: CLOSE_MS, hangClose },
    });
  }

  it(
    "kills the browser process when the final close times out",
    async () => {
      const renderer = await launch((what) => what === "browser");
      const pid = renderer.browserProcessId!;
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      expect(alive(pid)).toBe(true);
      expect((await renderer.render(`${site.base}/static/k`)).rendered).toBe(true);

      const error = await renderer.close().then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(RenderCloseTimeoutError);
      expect((error as RenderCloseTimeoutError).what).toBe("browser");
      await expectGone(pid);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "kills the old browser process when a relaunch's close times out",
    async () => {
      let hangPage = true;
      const renderer = await launch((what) => {
        if (what === "page" && hangPage) {
          hangPage = false;
          return true;
        }
        return what === "browser";
      });
      const pid = renderer.browserProcessId!;
      try {
        const hung = await renderer.render(`${site.base}/static/r`);
        expect(hung.error).toBe(PAGE_TIMEOUT_TEXT);

        const error = await renderer.relaunch().then(
          () => null,
          (e: unknown) => e,
        );

        expect(error).toBeInstanceOf(RenderCloseTimeoutError);
        expect(renderer.relaunchFailed).toBe(true);
        expect(renderer.browserProcessId).toBeNull();
        await expectGone(pid);
      } finally {
        // Nothing left to close but the fence: the abandoned browser is not closed twice.
        await renderer.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("the injected close bound ends only an injected hang (29f finish)", () => {
  // A full `npm test` on a loaded machine failed "a pass over the relaunch cap
  // at concurrency 2" with `RenderCloseTimeoutError("browser")`: the shortened
  // test bound also bounded every REAL close, and a relaunch's real
  // `browser.close()` that took 202–353 ms under load timed out — an honest
  // failed relaunch, but one the test had made, not one it injected. A bound
  // of 1 ms makes that deterministic: no real page or browser close finishes
  // in 1 ms, so every one of them would time out if the bound reached it.
  let site: Site;

  beforeAll(async () => {
    site = await startSite();
  }, 120_000);

  afterAll(async () => {
    await site.close();
  });

  it(
    "a real page and browser close are bounded by RENDER_CLOSE_TIMEOUT_MS, never by closeTimeoutMs",
    async () => {
      const closes: string[] = [];
      const renderer = await PageRenderer.launch({
        origin: site.base,
        htmlDir: null,
        imageDimensions: null,
        accessibility: false,
        userAgent: "AriadneBot/0.1 (render close bound test)",
        perHostDelayMs: 0,
        settleMs: SETTLE_MS,
        allowPrivate: true,
        testFaults: {
          closeTimeoutMs: 1,
          hangClose: (what) => {
            closes.push(what);
            return false;
          },
        },
      });
      const result = await renderer.render(`${site.base}/static/real-close`);
      expect(result.error).toBeNull();
      expect(result.rendered).toBe(true);
      await renderer.close();
      // Both real closes ran, and neither was cut off by the 1 ms bound.
      expect(closes).toEqual(["page", "browser"]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("the launch's process-id read is bounded (29f final review, finding 4)", () => {
  let site: Site;
  /** The injected read bound. */
  const PID_READ_MS = 200;
  const UNREAD_TEXT =
    "the render browser launched but its process id could not be read " +
    `(SystemInfo.getProcessInfo did not answer within ${PID_READ_MS} ms)`;

  beforeAll(async () => {
    site = await startSite();
  }, 120_000);

  afterAll(async () => {
    await site.close();
  });

  function launch(faults: RenderTestFaults) {
    return PageRenderer.launch({
      origin: site.base,
      htmlDir: null,
      imageDimensions: null,
      accessibility: false,
      userAgent: "AriadneBot/0.1 (render pid read test)",
      perHostDelayMs: 0,
      settleMs: SETTLE_MS,
      allowPrivate: true,
      testFaults: { closeTimeoutMs: CLOSE_MS, pidReadTimeoutMs: PID_READ_MS, ...faults },
    });
  }

  it("pins the read bound", () => {
    expect(RENDER_PID_READ_TIMEOUT_MS).toBe(10_000);
  });

  it(
    "a browser that never answers the read is a failed launch, not a hang",
    async () => {
      const error = await launch({ hangPidRead: () => true }).then(
        (renderer) => renderer,
        (e: unknown) => e,
      );
      if (error instanceof PageRenderer) {
        await error.close();
        throw new Error("the launch succeeded with a process-id read that never answered");
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(UNREAD_TEXT);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a relaunch whose read never answers fails the relaunch, not hangs it",
    async () => {
      let hangPage = true;
      let hangRead = false;
      const renderer = await launch({
        hangPidRead: () => hangRead,
        hangClose: (what) => {
          if (what !== "page" || !hangPage) return false;
          hangPage = false;
          return true;
        },
      });
      try {
        const hung = await renderer.render(`${site.base}/static/p`);
        expect(hung.error).toBe(PAGE_TIMEOUT_TEXT);
        hangRead = true;

        const error = await renderer.relaunch().then(
          () => null,
          (e: unknown) => e,
        );

        expect((error as Error).message).toBe(UNREAD_TEXT);
        expect(renderer.relaunchFailed).toBe(true);
        expect(renderer.browserProcessId).toBeNull();
      } finally {
        await renderer.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("PageRenderer.relaunch keeps politeness (rule 9)", () => {
  let site: Site;
  let htmlDir: string;

  beforeAll(async () => {
    site = await startSite();
    htmlDir = await mkdtemp(join(tmpdir(), "ariadne-render-relaunch-"));
  }, 120_000);

  afterAll(async () => {
    await site.close();
    await rm(htmlDir, { recursive: true, force: true });
  });

  it(
    "the host gate's spacing survives a relaunch",
    async () => {
      // Base 2000 ms; the 429 on `/limited.js` escalates the host to 4000 ms.
      // The relaunch takes well under 4 s, so a gate reset by it would let the
      // next document out early.
      const baseMs = 2_000;
      const escalatedMs = 4_000;
      const releases: Array<{ url: string; at: number }> = [];
      let hangNextPage = false;
      const renderer = await PageRenderer.launch({
        origin: site.base,
        htmlDir,
        imageDimensions: null,
        accessibility: false,
        userAgent: "AriadneBot/0.1 (render relaunch test)",
        perHostDelayMs: baseMs,
        settleMs: SETTLE_MS,
        allowPrivate: true,
        testFaults: {
          closeTimeoutMs: CLOSE_MS,
          onRelease: (url, at) => releases.push({ url, at }),
          hangClose: (what) => {
            if (what !== "page" || !hangNextPage) return false;
            hangNextPage = false;
            return true;
          },
        },
      });
      try {
        const limited = await renderer.render(`${site.base}/limited`);
        expect(limited.rendered).toBe(true);
        expect(renderer.effectiveDelayMs()).toBe(escalatedMs);

        hangNextPage = true;
        const hung = await renderer.render(`${site.base}/static/a`);
        expect(hung.rendered).toBe(false);
        expect(hung.error).toBe(PAGE_TIMEOUT_TEXT);
        // A failed render has no document: the one it saved before the close went.
        expect(await readdir(htmlDir)).not.toContain(renderedHtmlFilename(`${site.base}/static/a`));
        const before = renderer.throttleSnapshot();
        const lastRelease = releases.at(-1)!;
        expect(lastRelease.url).toBe(`${site.base}/static/a`);

        await renderer.relaunch();

        expect(renderer.relaunches).toBe(1);
        expect(renderer.throttleSnapshot()).toEqual(before);
        expect(renderer.effectiveDelayMs()).toBe(escalatedMs);

        const after = await renderer.render(`${site.base}/static/b`);
        expect(after.rendered).toBe(true);
        expect(after.error).toBeNull();
        const next = releases.find((r) => r.url === `${site.base}/static/b`)!;
        // The gate's own clock, as the pacing suite measures it.
        expect(next.at - lastRelease.at).toBeGreaterThanOrEqual(escalatedMs - 5);
      } finally {
        await renderer.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
