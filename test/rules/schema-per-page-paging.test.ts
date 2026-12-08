/**
 * The per-page schema rules read their selected pages in keyset batches under
 * the 8 MiB read budget (29f G6; hard rules 3 and 6). Findings must not depend
 * on how the pages were batched: the budget only bounds what one select holds.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";

import { hostKeyOf } from "../../src/crawl/host-key.js";
import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { crawls, pages, structuredData } from "../../src/db/schema.js";
import { SCHEMA_VALIDATION_READ_CHARS, deriveSchemaValidation } from "../../src/rules/derive/schema-validation.js";
import { perPageFindingsForTest, perPageSpecsForTest } from "../../src/rules/query/schema-validation.js";
import { MAX_BLOCK_ID_CHARS } from "../../src/rules/schema-org/validate.js";
import { LOCAL_TENANT } from "../../src/tenant.js";
import { mkDiscovery } from "./mk-discovery.js";
import type { PageRecord } from "../../src/rules/registry/types.js";
import { mkPage } from "./mk-page.js";

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

const SITE = "https://schema-paging.example";
const PLAIN_PAGES = 30;
const SMALL_BUDGET = 64 * 1024;
const refs = (n: number, prefix: string): { "@id": string }[] =>
  Array.from({ length: n }, (_, i) => ({ "@id": `#${prefix}${i.toString(36)}` }));
/** One property ItemList does not take, and bare references nothing defines. */
const itemList = (n: number, prefix: string): Record<string, unknown> => ({
  "@context": "https://schema.org",
  "@type": "ItemList",
  bogusProperty: 1,
  itemListElement: refs(n, prefix),
});

describe("perPageFindings pages through its selection within a read budget (29f G6)", () => {
  let db: Db;
  const crawlId = `crawl_sd_paging_${randomUUID()}`;
  const ATLIMIT = `${SITE}/${"l".repeat(1500)}`;
  const BIG = `${SITE}/big`;
  const spec = perPageSpecsForTest;
  const others: string[] = [];

  async function addPage(
    url: string,
    blocks: Record<string, unknown>[],
    forCrawl = crawlId,
    page: Partial<PageRecord> = {},
  ): Promise<string> {
    const id = `page_${randomUUID()}`;
    await db.insert(pages).values(mkPage({ id, crawlId: forCrawl, url, urlNormalised: url, extractionVersion: 4, ...page }));
    await db.insert(structuredData).values(
      blocks.map((raw) => ({ crawlId: forCrawl, pageId: id, schemaType: "ItemList", format: "jsonld" as const, raw })),
    );
    return id;
  }

  async function newCrawl(): Promise<string> {
    const id = `crawl_sd_paging_${randomUUID()}`;
    await db.insert(crawls).values({
      tenantId: LOCAL_TENANT,
      id,
      siteUrl: `${SITE}/`,
      hostKey: hostKeyOf(`${SITE}/`),
      config: { siteUrl: `${SITE}/`, maxPages: 100, userAgent: "AriadneBot-test" },
      discovery: mkDiscovery(),
      rulesetVersion: "test",
      status: "finished",
    });
    others.push(id);
    return id;
  }

  beforeAll(async () => {
    db = createDb(databaseUrl());
    await runMigrations(db);
    await db.insert(crawls).values({
      tenantId: LOCAL_TENANT,
      id: crawlId,
      siteUrl: `${SITE}/`,
      hostKey: hostKeyOf(`${SITE}/`),
      config: { siteUrl: `${SITE}/`, maxPages: 100, userAgent: "AriadneBot-test" },
      discovery: mkDiscovery(),
      rulesetVersion: "test",
      status: "finished",
      pagesCrawled: PLAIN_PAGES + 2,
    });
    for (let i = 0; i < PLAIN_PAGES; i++) await addPage(`${SITE}/p${String(i).padStart(2, "0")}`, [itemList(2, "a")]);
    // A block whose ids fill the per-block id limit (a long URL makes each id long).
    await addPage(ATLIMIT, [itemList(7000, "h")]);
    // Blocks that together exceed 64 KiB of verdict.
    await addPage(BIG, [itemList(1500, "x"), itemList(1500, "y")]);
    // Two pages the selection leaves out: a clean block, and a problem on a page that is not judged.
    await addPage(`${SITE}/clean`, [{ "@context": "https://schema.org", "@type": "Organization", name: "Estuary" }]);
    await addPage(`${SITE}/gone`, [itemList(2, "g")], crawlId, { statusCode: 404 });
    await deriveSchemaValidation(db, crawlId);
  }, 120_000);

  afterAll(async () => {
    await db.delete(crawls).where(eq(crawls.id, crawlId));
    for (const id of others) await db.delete(crawls).where(eq(crawls.id, id));
    await closeDb(db);
  });

  const caps = { listing: null };
  const rules = ["unresolved", "unknownProperty"] as const;

  it("the fixture holds a block at the id limit and a page over 64 KiB", async () => {
    const rows = await db.execute<{ ids: number; page_chars: number }>(sql`
      select max(octet_length((validation_jsonb -> 'unresolved')::text)) as ids,
             max(octet_length(validation_jsonb::text)) as page_chars
      from structured_data where crawl_id = ${crawlId}`);
    expect(rows.rows[0]!.ids).toBeGreaterThan(MAX_BLOCK_ID_CHARS / 2);
    const limited = await db.execute<{ truncated: string }>(sql`
      select sd.validation_jsonb ->> 'idsTruncated' as truncated
      from structured_data sd join pages p on p.id = sd.page_id and p.crawl_id = sd.crawl_id
      where sd.crawl_id = ${crawlId} and p.url = ${ATLIMIT}`);
    expect(limited.rows.map((r) => r.truncated)).toEqual(["true"]);
    expect(rows.rows[0]!.page_chars).toBeGreaterThan(SMALL_BUDGET);
  });

  it.each(rules)("findings are byte-identical whatever the read budget (%s)", async (name) => {
    const results = [];
    for (const budget of [SCHEMA_VALIDATION_READ_CHARS, SMALL_BUDGET, 1]) {
      results.push(JSON.stringify(await perPageFindingsForTest(db, crawlId, caps, spec[name], budget)));
    }
    expect(results[1]).toBe(results[0]);
    expect(results[2]).toBe(results[0]);
    const urls = (JSON.parse(results[0]!) as { pageUrl: string }[]).map((f) => f.pageUrl);
    expect(urls).toHaveLength(PLAIN_PAGES + 2);
    expect(urls).toEqual([...urls].sort());
  });

  it("a page larger than the budget on its own is still judged", async () => {
    const found = await perPageFindingsForTest(db, crawlId, caps, spec.unresolved, 1);
    expect(found.map((f) => f.pageUrl)).toContain(ATLIMIT);
    expect(found.map((f) => f.pageUrl)).toContain(BIG);
  });

  it("the budget sets the number of selects: one batch at 8 MiB, one page a select at 1", async () => {
    const executeSpy = vi.spyOn(db, "execute");
    try {
      await perPageFindingsForTest(db, crawlId, caps, spec.unknownProperty, SCHEMA_VALIDATION_READ_CHARS);
      const wide = executeSpy.mock.calls.length;
      executeSpy.mockClear();
      await perPageFindingsForTest(db, crawlId, caps, spec.unknownProperty, 1);
      const narrow = executeSpy.mock.calls.length;
      expect(narrow - wide).toBeGreaterThanOrEqual(PLAIN_PAGES);
    } finally {
      executeSpy.mockRestore();
    }
  });

  it("the listing cap and its truncation note are unchanged", async () => {
    const direct = await db.execute<{ n: number }>(sql`
      select count(distinct page_id)::int as n from structured_data where crawl_id = ${crawlId}`);
    // Two pages hold blocks and are not selected (clean; not judged), so the
    // total is the selection's, not the table's: it fails if the count drops its filters.
    expect(direct.rows[0]!.n).toBe(PLAIN_PAGES + 4);
    const total = PLAIN_PAGES + 2;
    for (const name of rules) {
      const all = await perPageFindingsForTest(db, crawlId, caps, spec[name], SCHEMA_VALIDATION_READ_CHARS);
      for (const budget of [SCHEMA_VALIDATION_READ_CHARS, SMALL_BUDGET, 1]) {
        const capped = await perPageFindingsForTest(db, crawlId, { listing: 5 }, spec[name], budget);
        expect(capped).toHaveLength(5);
        expect(capped.map((f) => f.pageUrl)).toEqual(all.slice(0, 5).map((f) => f.pageUrl));
        expect(capped[4]!.evidence["truncated"]).toEqual({ reported: 5, total });
        expect(capped.slice(0, 4).every((f) => f.evidence["truncated"] === undefined)).toBe(true);
      }
    }
  });
});

describe("perPageFindings validates its budget and builds findings per batch (29f G6 review)", () => {
  let db: Db;
  const created: string[] = [];
  const url = (i: number): string => `${SITE}/q${String(i).padStart(2, "0")}`;

  beforeAll(async () => {
    db = createDb(databaseUrl());
    await runMigrations(db);
  });

  afterAll(async () => {
    for (const id of created) await db.delete(crawls).where(eq(crawls.id, id));
    await closeDb(db);
  });

  async function crawlOf(pageCount: number, undrivedAt: number): Promise<string> {
    const id = `crawl_sd_paging_${randomUUID()}`;
    created.push(id);
    await db.insert(crawls).values({
      tenantId: LOCAL_TENANT,
      id,
      siteUrl: `${SITE}/`,
      hostKey: hostKeyOf(`${SITE}/`),
      config: { siteUrl: `${SITE}/`, maxPages: 100, userAgent: "AriadneBot-test" },
      discovery: mkDiscovery(),
      rulesetVersion: "test",
      status: "finished",
    });
    for (let i = 0; i < pageCount; i++) {
      const pageId = `page_${randomUUID()}`;
      await db.insert(pages).values(mkPage({ id: pageId, crawlId: id, url: url(i), urlNormalised: url(i), extractionVersion: 4 }));
      await db.insert(structuredData).values({
        crawlId: id, pageId, schemaType: "ItemList", format: "jsonld", raw: itemList(2, "a"),
      });
    }
    await deriveSchemaValidation(db, id);
    // One block loses its verdict: the reader must throw on its page.
    await db.execute(sql`
      update structured_data set validation_jsonb = null
      where crawl_id = ${id} and page_id = (select id from pages where crawl_id = ${id} and url = ${url(undrivedAt)})`);
    return id;
  }

  it.each([0, -1, 1.5, Number.NaN])("a read budget of %s is refused, not read as no pages", async (budget) => {
    const id = await crawlOf(1, 0);
    await expect(
      perPageFindingsForTest(db, id, { listing: null }, perPageSpecsForTest.unknownProperty, budget),
    ).rejects.toThrow(/read budget must be a whole number of at least 1/);
  });

  it("a finding is built from each batch before the next is read: a bad page ends the read early", async () => {
    const id = await crawlOf(10, 1);
    const executeSpy = vi.spyOn(db, "execute");
    try {
      await expect(
        perPageFindingsForTest(db, id, { listing: null }, perPageSpecsForTest.unknownProperty, 1),
      ).rejects.toThrow(/has no validation/);
      // assertCrawl, the count, then one page a select: the throw on the second
      // page comes before the other eight are read. Holding every batch first
      // would have issued all ten selects.
      expect(executeSpy.mock.calls.length).toBeLessThan(8);
    } finally {
      executeSpy.mockRestore();
    }
  });
});
