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

  async function addPage(url: string, blocks: Record<string, unknown>[]): Promise<void> {
    const id = `page_${randomUUID()}`;
    await db.insert(pages).values(mkPage({ id, crawlId, url, urlNormalised: url, extractionVersion: 4 }));
    await db.insert(structuredData).values(
      blocks.map((raw) => ({ crawlId, pageId: id, schemaType: "ItemList", format: "jsonld" as const, raw })),
    );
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
    await deriveSchemaValidation(db, crawlId);
  }, 120_000);

  afterAll(async () => {
    await db.delete(crawls).where(eq(crawls.id, crawlId));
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
    const total = direct.rows[0]!.n;
    expect(total).toBe(PLAIN_PAGES + 2);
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
