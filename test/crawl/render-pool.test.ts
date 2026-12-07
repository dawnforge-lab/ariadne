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
import {
  IMAGE_LOOKUP_MAX_URLS_PER_RENDER,
  type ImageDimensionLookup,
  type StoredImage,
} from "../../src/crawl/render/image-stand-in.js";
import { resourceImageLookup, runRenderPass } from "../../src/crawl/render/run-render.js";
import { LOCAL_TENANT } from "../../src/tenant.js";
import { hostKeyOf } from "../../src/crawl/host-key.js";

const TEST_TIMEOUT_MS = 120_000;
const SETTLE_MS = 300;
/** Images per fixture page: more than one render's old lookup cap (4), so a cap above one shows. */
const IMAGES_PER_PAGE = 8;
const PAGE_COUNT = 6;
const RENDER_CONCURRENCY = 2;
/** `/flood`: image requests a page makes from script, under the lookup cap: the shut must settle what queued. */
const FLOOD_IMAGES = 1_500;
/** `/cap`: script image requests past the per-render lookup cap, before the late `<img>`. */
const CAP_FLOOD_IMAGES = IMAGE_LOOKUP_MAX_URLS_PER_RENDER + 50;
/** `/cap`: `<img>` elements inserted once every flood request was answered: all past the cap. */
const LATE_IMAGES = 5;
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
    if (path === "/cap") {
      // Every flood request settles (each is answered or aborted) before the
      // late images exist, so they are asked for after the whole flood.
      return html(
        `<!doctype html><html lang="en"><head><title>Cap</title></head><body><p>cap</p>` +
          `<script>var left = ${CAP_FLOOD_IMAGES};` +
          `function done() { if (--left === 0) { for (var j = 0; j < ${LATE_IMAGES}; j++) {` +
          `var img = document.createElement("img"); img.src = "/late-" + j + ".png"; img.alt = "late";` +
          `img.width = 100; img.height = 100; document.body.appendChild(img); } } }` +
          `for (var i = 0; i < ${CAP_FLOOD_IMAGES}; i++) {` +
          `var im = new Image(); im.onload = done; im.onerror = done; im.src = "/c.png?" + i; }</script>` +
          `</body></html>`,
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

/** A renderer on the test site, held to `deadlineMs` (`DEADLINE_MS`); closed by the caller. */
function launch(
  site: Site,
  imageDimensions: ImageDimensionLookup,
  holdAfterShut?: () => Promise<void>,
  timing: { settleMs: number; deadlineMs: number } = { settleMs: SETTLE_MS, deadlineMs: DEADLINE_MS },
  log?: (line: string) => void,
) {
  return PageRenderer.launch({
    ...(log === undefined ? {} : { log }),
    origin: site.base,
    htmlDir: null,
    imageDimensions,
    accessibility: false,
    userAgent: "AriadneBot/0.1 (render pool test)",
    perHostDelayMs: 0,
    settleMs: timing.settleMs,
    allowPrivate: true,
    testFaults: {
      pageDeadlineMs: timing.deadlineMs,
      ...(holdAfterShut === undefined ? {} : { holdAfterShut }),
    },
  });
}

/** A promise and the function that resolves it: a gate a test opens at the shut. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** `render` must reject with exactly `message` — one error, not an AggregateError of several. */
async function expectOnlyError(rendering: Promise<unknown>, message: RegExp | string): Promise<void> {
  let thrown: unknown = null;
  try {
    await rendering;
  } catch (error) {
    thrown = error;
  }
  expect(thrown, "the render resolved: the lookup's failure was dropped").toBeInstanceOf(Error);
  expect(thrown).not.toBeInstanceOf(AggregateError);
  if (typeof message === "string") expect((thrown as Error).message).toBe(message);
  else expect((thrown as Error).message).toMatch(message);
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
    `a page queuing ${FLOOD_IMAGES} lookups: the shut settles the queue unsent, and the render ends within its deadline plus one query`,
    async () => {
      // The first call answers after the page's requests have queued behind
      // it; the second (a batch) runs across the shut, so the rest of the
      // queue can only be settled by the shut, never drained.
      const FIRST_MS = 300;
      const shut = gate();
      const batches: number[] = [];
      let callsAtShut: number | null = null;
      const lookup: ImageDimensionLookup = async (urls) => {
        batches.push(urls.length);
        if (batches.length === 1) await sleep(FIRST_MS);
        else await shut.opened;
        return new Map();
      };
      const renderer = await launch(site, lookup, async () => {
        callsAtShut = batches.length;
        shut.open();
      });
      try {
        const started = Date.now();
        const result = await renderer.render(`${site.base}/flood`);
        const elapsed = Date.now() - started;
        expect(result.error).toBeNull();
        // Two queries: the first, then one batch of what queued behind it.
        expect(batches.length).toBe(2);
        expect(batches[1]!).toBeGreaterThan(1);
        // None after the shut, and the rest of the page's URLs never sent.
        expect(callsAtShut).toBe(2);
        const urlsAsked = batches.reduce((a, b) => a + b, 0);
        expect(urlsAsked).toBeLessThan(FLOOD_IMAGES);
        expect(elapsed).toBeLessThan(DEADLINE_MS + FIRST_MS + 2_000);
      } finally {
        await renderer.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    `a page past the lookup cap: at most ${IMAGE_LOOKUP_MAX_URLS_PER_RENDER} URLs looked up, and the <img> past it counted noDimensions`,
    async () => {
      const asked = new Set<string>();
      const lookup: ImageDimensionLookup = async (urls) => {
        for (const url of urls) asked.add(url);
        // Every late image HAS a stored size: only the cap can keep it from a stand-in.
        const found = new Map<string, StoredImage>();
        for (const url of urls) if (url.includes("/late-")) found.set(url, { width: 400, height: 400, bytes: 1 });
        return found;
      };
      // Long enough for every flood request to settle before the page is measured.
      const logged: string[] = [];
      const renderer = await launch(site, lookup, undefined, { settleMs: 3_000, deadlineMs: 20_000 }, (line) =>
        logged.push(line),
      );
      try {
        const result = await renderer.render(`${site.base}/cap`);
        expect(result.error).toBeNull();
        // Reaching the cap is said once for the render, with the cap and no URL (29f final review).
        const capLines = logged.filter((line) => line.startsWith("render image lookup:"));
        expect(capLines).toEqual([
          `render image lookup: a render asked for more than ${IMAGE_LOOKUP_MAX_URLS_PER_RENDER} distinct image URLs ` +
            "(IMAGE_LOOKUP_MAX_URLS_PER_RENDER); the rest are not looked up, and their <img> count as noDimensions",
        ]);
        expect(capLines[0]).not.toContain(site.base);
        expect(asked.size).toBe(IMAGE_LOOKUP_MAX_URLS_PER_RENDER);
        expect([...asked].some((url) => url.includes("/late-"))).toBe(false);
        // Never guessed, never dropped: each late <img> is in the evidence as size-unknown.
        expect(result.images).toMatchObject({
          total: LATE_IMAGES,
          examined: LATE_IMAGES,
          measured: 0,
          noDimensions: LATE_IMAGES,
          standIns: 0,
        });
      } finally {
        await renderer.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a lookup that fails after the render ended is thrown by the render, not dropped",
    async () => {
      // The one lookup waits for the shut, then fails: the failure exists only
      // after the render's body is over, whatever the machine's load.
      const shut = gate();
      let calls = 0;
      const lookup: ImageDimensionLookup = async () => {
        calls += 1;
        await shut.opened;
        throw new Error("the lookup's database went away after the render ended");
      };
      const renderer = await launch(site, lookup, async () => {
        shut.open();
      });
      try {
        await expectOnlyError(
          renderer.render(`${site.base}/gallery/1`),
          "the lookup's database went away after the render ended",
        );
        expect(calls).toBe(1);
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
        const query = resourceImageLookup(hanging, "crawl_none", TIMEOUT_MS);
        // The first call reaches the hanging query only at the shut: it is the
        // one running across it, whatever the machine's load.
        const shut = gate();
        let calls = 0;
        const lookup: ImageDimensionLookup = async (urls) => {
          calls += 1;
          await shut.opened;
          return await query(urls);
        };
        const renderer = await launch(site, lookup, async () => {
          shut.open();
        });
        try {
          const started = Date.now();
          await expectOnlyError(
            renderer.render(`${site.base}/gallery/2`),
            /^image dimension lookup over crawl crawl_none's resources failed .*statement timeout 1000 ms.*canceling statement due to statement timeout/,
          );
          expect(calls).toBe(1);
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
