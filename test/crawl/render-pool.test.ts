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
 * Real Chromium against a real `node:http` fixture server and the dev
 * Postgres, as test/crawl/render-close-timeout.test.ts does. The count is
 * EXACT: the pool's own `acquire` / `release` events, not a sampler.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { crawls, pages } from "../../src/db/schema.js";
import { completeUrls, enqueueUrls } from "../../src/crawl/frontier.js";
import { PageRenderer } from "../../src/crawl/render/renderer.js";
import type { ImageDimensionLookup } from "../../src/crawl/render/image-stand-in.js";
import { runRenderPass } from "../../src/crawl/render/run-render.js";
import { LOCAL_TENANT } from "../../src/tenant.js";
import { hostKeyOf } from "../../src/crawl/host-key.js";

const TEST_TIMEOUT_MS = 120_000;
const SETTLE_MS = 300;
/** Images per fixture page: more than one render's old lookup cap (4), so a cap above one shows. */
const IMAGES_PER_PAGE = 8;
const PAGE_COUNT = 6;
const RENDER_CONCURRENCY = 2;

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

interface Site {
  base: string;
  close(): Promise<void>;
}

/** `/gallery/<n>`: a page of `IMAGES_PER_PAGE` same-origin images. Images themselves 404 (never fetched: stand-in or aborted). */
async function startSite(): Promise<Site> {
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (path.startsWith("/gallery/")) {
      const n = path.slice("/gallery/".length);
      const images = Array.from(
        { length: IMAGES_PER_PAGE },
        (_, i) => `<img src="/media/${n}-${i}.jpg" alt="view ${i}" width="640" height="480">`,
      ).join("\n");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(
        `<!doctype html><html lang="en"><head><title>Gallery ${n}</title></head>` +
          `<body><p>gallery ${n}</p>${images}</body></html>`,
      );
      return;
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

  /** A finished crawl whose pages are the galleries, all selected (budget 100%). */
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
    await enqueueUrls(
      db,
      id,
      urls.map((url) => ({ url, depth: 1, discoveredVia: "link" as const })),
    );
    await completeUrls(db, id, urls);
    return id;
  }

  it(
    `never checks out more than renderConcurrency (${RENDER_CONCURRENCY}) clients over pages of ${IMAGES_PER_PAGE} images`,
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
      expect(peak, "no checkout seen: the counter is on the wrong pool").toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(RENDER_CONCURRENCY);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a render runs its image lookups one at a time and returns only once none is still running",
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
          await new Promise((resolve) => setTimeout(resolve, LOOKUP_MS));
          return new Map();
        } finally {
          running -= 1;
        }
      };
      const renderer = await PageRenderer.launch({
        origin: site.base,
        htmlDir: null,
        imageDimensions: lookup,
        accessibility: false,
        userAgent: "AriadneBot/0.1 (render pool test)",
        perHostDelayMs: 0,
        settleMs: SETTLE_MS,
        allowPrivate: true,
      });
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
});
