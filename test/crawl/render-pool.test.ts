/**
 * A render pass holds at most one main-pool client per render worker (29f G2,
 * Task 11).
 *
 * THE CAUSE THIS PINS. The 1k gate smoke runs read 8 and 6 main-pool clients
 * in the render phase against `renderConcurrency` 4. Labelling every checkout
 * (AsyncLocalStorage, read in a wrapped `pool.connect`) showed all eight
 * holders at the peak were image-size lookups (`resourceImageLookup`): every
 * paused `<img>` request asks the database for its stored size, and each
 * render let `IMAGE_LOOKUP_CONCURRENCY` (then 4) of those wait on the pool at
 * once — two renders with four images each were eight clients. A lookup could
 * also outlive its render (the render failed the paused request and returned
 * while the query still ran), so the worker's next write asked for a second
 * client while its last render's lookup still held one.
 *
 * FIX ROUND 1. What the render waits for at its end is bounded: the shut
 * settles every queued lookup without a query, so only the one running lookup
 * is waited for, and that query runs under a statement timeout that frees its
 * client. A lookup that fails after the shut is thrown by the render, never
 * dropped. Lookups run in the render's (its worker's) async context.
 *
 * Real Chromium against a real `node:http` fixture server and the dev
 * Postgres, as test/crawl/render-close-timeout.test.ts does. The pool count is
 * EXACT: the pool's own `acquire` / `release` events, not a sampler.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";

import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { crawls, pages, resources } from "../../src/db/schema.js";
import { completeUrls, enqueueUrls } from "../../src/crawl/frontier.js";
import { normalizeUrl } from "../../src/crawl/parse/url-utils.js";
import { PageRenderer } from "../../src/crawl/render/renderer.js";
import type { ImageDimensionLookup } from "../../src/crawl/render/image-stand-in.js";
import { resourceImageLookup, runRenderPass } from "../../src/crawl/render/run-render.js";
import { LOCAL_TENANT } from "../../src/tenant.js";
import { hostKeyOf } from "../../src/crawl/host-key.js";

const TEST_TIMEOUT_MS = 120_000;
const SETTLE_MS = 300;
/** Images per fixture page: more than one render's old lookup cap (4), so a cap above one shows. */
const IMAGES_PER_PAGE = 8;
const PAGE_COUNT = 6;
const RENDER_CONCURRENCY = 2;
/** `/flood`: image requests a page makes from script, each a lookup the render must not drain one by one. */
const FLOOD_IMAGES = 3_000;
/** The render deadline the bounded tests hold a render to. */
const DEADLINE_MS = 4_000;

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

interface Site {
  base: string;
  close(): Promise<void>;
}

/**
 * `/gallery/<n>`: a page of `IMAGES_PER_PAGE` same-origin images. `/flood`: a
 * page that asks for `FLOOD_IMAGES` distinct images from script. Images
 * themselves 404 (never fetched: answered with a stand-in, or aborted).
 */
async function startSite(): Promise<Site> {
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const html = (body: string): void => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(body);
    };
    if (path.startsWith("/gallery/")) {
      const n = path.slice("/gallery/".length);
      const images = Array.from(
        { length: IMAGES_PER_PAGE },
        (_, i) => `<img src="/media/${n}-${i}.jpg" alt="view ${i}" width="640" height="480">`,
      ).join("\n");
      return html(
        `<!doctype html><html lang="en"><head><title>Gallery ${n}</title></head>` +
          `<body><p>gallery ${n}</p>${images}</body></html>`,
      );
    }
    if (path === "/flood") {
      return html(
        `<!doctype html><html lang="en"><head><title>Flood</title></head><body><p>flood</p>` +
          `<script>for (var i = 0; i < ${FLOOD_IMAGES}; i++) { new Image().src = "/x.png?" + i; }</script>` +
          `</body></html>`,
      );
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

/** Run `work`, counting the main pool's checked-out clients from its own events; answer the highest. */
async function exactPeakOf(db: Db, work: () => Promise<void>): Promise<number> {
  let out = 0;
  let peak = 0;
  const onAcquire = (): void => {
    out += 1;
    peak = Math.max(peak, out);
  };
  const onRelease = (): void => {
    out -= 1;
  };
  db.$pool.on("acquire", onAcquire);
  db.$pool.on("release", onRelease);
  try {
    await work();
  } finally {
    db.$pool.off("acquire", onAcquire);
    db.$pool.off("release", onRelease);
  }
  return peak;
}

/** A renderer on the test site, held to `DEADLINE_MS`; closed by the caller. */
function launch(site: Site, imageDimensions: ImageDimensionLookup, holdAfterShut?: () => Promise<void>) {
  return PageRenderer.launch({
    origin: site.base,
    htmlDir: null,
    imageDimensions,
    accessibility: false,
    userAgent: "AriadneBot/0.1 (render pool test)",
    perHostDelayMs: 0,
    settleMs: SETTLE_MS,
    allowPrivate: true,
    testFaults: {
      pageDeadlineMs: DEADLINE_MS,
      ...(holdAfterShut === undefined ? {} : { holdAfterShut }),
    },
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("a render pass's main-pool clients (29f G2)", () => {
  let db: Db;
  let site: Site;
  const createdCrawls: string[] = [];

  beforeAll(async () => {
    db = createDb(databaseUrl());
    await runMigrations(db);
    site = await startSite();
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (db !== undefined) {
      for (const id of createdCrawls) await db.delete(crawls).where(eq(crawls.id, id));
      await closeDb(db);
    }
    if (site !== undefined) await site.close();
  });

  /**
   * A finished crawl whose pages are the galleries, all selected (budget
   * 100%), with every gallery image's size stored as the resource pass would.
   */
  async function galleryCrawl(): Promise<string> {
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
    const urls = Array.from({ length: PAGE_COUNT }, (_, i) => `${site.base}/gallery/${i}`);
    await db.insert(pages).values(
      urls.map((url) => ({
        id: `page_${randomUUID()}`,
        crawlId: id,
        url,
        urlNormalised: url,
        pageType: "content",
        fetchClass: "ok" as const,
        statusCode: 200,
        isIndexable: true,
        wordCount: 2,
        htmlBytes: 1_000,
        title: "A gallery",
        depth: 1,
        discoveredVia: "link" as const,
      })),
    );
    await db.insert(resources).values(
      Array.from({ length: PAGE_COUNT }, (_, n) =>
        Array.from({ length: IMAGES_PER_PAGE }, (_, i) => ({
          crawlId: id,
          url: normalizeUrl(`${site.base}/media/${n}-${i}.jpg`)!,
          kind: "image",
          width: 1600,
          height: 1200,
          bytes: 50_000,
        })),
      ).flat(),
    );
    await enqueueUrls(
      db,
      id,
      urls.map((url) => ({ url, depth: 1, discoveredVia: "link" as const })),
    );
    await completeUrls(db, id, urls);
    return id;
  }

  it(
    `never checks out more than renderConcurrency (${RENDER_CONCURRENCY}) clients over pages of ${IMAGES_PER_PAGE} sized images`,
    async () => {
      const crawlId = await galleryCrawl();
      let rendered = 0;
      const peak = await exactPeakOf(db, async () => {
        const summary = await runRenderPass(db, crawlId, {
          siteUrl: site.base,
          userAgent: "AriadneBot/0.1 (render pool test)",
          perHostDelayMs: 0,
          renderBudgetPct: 100,
          allowPrivate: true,
          settleMs: SETTLE_MS,
          renderHtmlDir: null,
          renderAccessibility: false,
          renderConcurrency: RENDER_CONCURRENCY,
          renderUrls: Array.from({ length: PAGE_COUNT }, (_, i) => `${site.base}/gallery/${i}`),
        });
        rendered = summary.rendered;
      });
      expect(rendered).toBe(PAGE_COUNT);
      // The image path ran: every image was answered with a stand-in from its stored size.
      const rows = await db
        .select({ images: pages.renderImages })
        .from(pages)
        .where(and(eq(pages.crawlId, crawlId), eq(pages.rendered, true)));
      expect(rows.map((r) => r.images?.standIns)).toEqual(Array.from({ length: PAGE_COUNT }, () => IMAGES_PER_PAGE));
      expect(peak, "no checkout seen: the counter is on the wrong pool").toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(RENDER_CONCURRENCY);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a render runs one image lookup at a time and returns only once none is still running",
    async () => {
      // A slow database: every lookup answers after the render would have
      // measured the page, so a lookup still running at the render's end shows.
      const LOOKUP_MS = SETTLE_MS + 300;
      let running = 0;
      let maxRunning = 0;
      const lookup: ImageDimensionLookup = async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        try {
          await sleep(LOOKUP_MS);
          return new Map();
        } finally {
          running -= 1;
        }
      };
      const renderer = await launch(site, lookup);
      try {
        const result = await renderer.render(`${site.base}/gallery/0`);
        expect(result.error).toBeNull();
        // At most one client per render: the worker holds nothing else while it renders.
        expect(maxRunning).toBe(1);
        // None left behind: the worker's next write is its only client.
        expect(running).toBe(0);
      } finally {
        await renderer.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    `a page queuing ${FLOOD_IMAGES} lookups: no query after the shut, and the render ends within its deadline plus one query`,
    async () => {
      const LOOKUP_MS = 150;
      let calls = 0;
      let callsAtShut: number | null = null;
      let urlsAsked = 0;
      const lookup: ImageDimensionLookup = async (urls) => {
        calls += 1;
        urlsAsked += urls.length;
        await sleep(LOOKUP_MS);
        return new Map();
      };
      const renderer = await launch(site, lookup, async () => {
        callsAtShut = calls;
      });
      try {
        const started = Date.now();
        const result = await renderer.render(`${site.base}/flood`);
        const elapsed = Date.now() - started;
        expect(result.error).toBeNull();
        expect(callsAtShut).not.toBeNull();
        // The one running at the shut may finish; no other query starts after it.
        expect(calls - callsAtShut!).toBe(0);
        // Batched: far fewer queries than images asked for.
        expect(urlsAsked).toBeGreaterThan(calls);
        expect(elapsed).toBeLessThan(DEADLINE_MS + LOOKUP_MS + 2_000);
      } finally {
        await renderer.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a lookup that fails after the render ended is thrown by the render, not dropped",
    async () => {
      const LOOKUP_MS = SETTLE_MS + 300;
      let thrownAt: number | null = null;
      const lookup: ImageDimensionLookup = async () => {
        await sleep(LOOKUP_MS);
        thrownAt = Date.now();
        throw new Error("the lookup's database went away after the render ended");
      };
      let shutAt: number | null = null;
      const renderer = await launch(site, lookup, async () => {
        shutAt = Date.now();
      });
      try {
        await expect(renderer.render(`${site.base}/gallery/1`)).rejects.toThrow(
          "the lookup's database went away after the render ended",
        );
        // The failure came after the shut: the case where nothing but the
        // render's wait for its lookups would still see it.
        expect(shutAt).not.toBeNull();
        expect(thrownAt).not.toBeNull();
        expect(thrownAt!).toBeGreaterThanOrEqual(shutAt!);
      } finally {
        await renderer.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a hanging lookup query is cancelled by its statement timeout: the render fails loudly and the client is freed",
    async () => {
      // A database whose `resources` never answers: this connection's
      // search_path puts a sleeping view of that name in front of the table.
      // Only this pool sees it; no lock is taken on the shared table.
      const schema = `render_pool_hang_${randomUUID().replaceAll("-", "")}`;
      await db.execute(sql.raw(`create schema ${schema}`));
      try {
        // A plpgsql set-returning function runs whole before anything filters
        // its rows, so no planner shortcut skips the sleep.
        await db.execute(
          sql.raw(
            `create function ${schema}.hang()
               returns table (crawl_id text, url text, width int, height int, bytes int)
               language plpgsql as $$ begin perform pg_sleep(60); end $$`,
          ),
        );
        await db.execute(sql.raw(`create view ${schema}.resources as select * from ${schema}.hang()`));
        const hangingUrl = new URL(databaseUrl());
        hangingUrl.searchParams.set("options", `-c search_path=${schema},public`);
        const hanging = createDb(hangingUrl.toString());
        const TIMEOUT_MS = 1_000;
        const renderer = await launch(site, resourceImageLookup(hanging, "crawl_none", TIMEOUT_MS));
        try {
          const started = Date.now();
          await expect(renderer.render(`${site.base}/gallery/2`)).rejects.toThrow(
            /image dimension lookup over crawl crawl_none's resources failed .*statement timeout 1000 ms.*canceling statement due to statement timeout/,
          );
          expect(Date.now() - started).toBeLessThan(DEADLINE_MS + TIMEOUT_MS + 2_000);
          // The server cancelled the statement and the client went back to the pool.
          expect(hanging.$pool.totalCount - hanging.$pool.idleCount).toBe(0);
        } finally {
          await renderer.close();
          await closeDb(hanging);
        }
      } finally {
        await db.execute(sql.raw(`drop schema ${schema} cascade`));
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "an image lookup runs in the render's own async context (its worker's)",
    async () => {
      const worker = new AsyncLocalStorage<string>();
      const seen: Array<string | undefined> = [];
      const lookup: ImageDimensionLookup = async () => {
        seen.push(worker.getStore());
        return new Map();
      };
      // Launched OUTSIDE the worker's context, as the pass launches the browser.
      const renderer = await launch(site, lookup);
      try {
        const result = await worker.run("worker-7", () => renderer.render(`${site.base}/gallery/3`));
        expect(result.error).toBeNull();
        expect(seen.length).toBeGreaterThan(0);
        expect(new Set(seen)).toEqual(new Set(["worker-7"]));
      } finally {
        await renderer.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
