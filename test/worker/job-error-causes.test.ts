/**
 * Phase 29f G4: a failed job's `error` keeps the whole cause chain, and the
 * runner's failure line prints the cause and aggregate members with stacks.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";

import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { crawls, jobs } from "../../src/db/schema.js";
import { hostKeyOf } from "../../src/crawl/host-key.js";
import { RULESET_VERSION } from "../../src/rules/registry/registry.js";
import { LOCAL_TENANT } from "../../src/tenant.js";
import { enqueueJob, withPinnedJob } from "../../src/worker/jobs.js";
import { JobRunner } from "../../src/worker/runner.js";

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

let db: Db;
const createdCrawls: string[] = [];

beforeAll(async () => {
  db = createDb(databaseUrl());
  await runMigrations(db);
});

afterAll(async () => {
  if (createdCrawls.length > 0) await db.delete(crawls).where(inArray(crawls.id, createdCrawls));
  await closeDb(db);
});

async function seedCrawl(): Promise<string> {
  const id = `crawl_causes_${randomUUID()}`;
  const siteUrl = `https://causes-${randomUUID()}.example/`;
  await db.insert(crawls).values({
    tenantId: LOCAL_TENANT,
    id,
    siteUrl,
    hostKey: hostKeyOf(siteUrl),
    config: { siteUrl },
    rulesetVersion: RULESET_VERSION,
    status: "finished",
  });
  createdCrawls.push(id);
  return id;
}

async function onlyJobOf(crawlId: string): Promise<typeof jobs.$inferSelect> {
  const rows = await db.select().from(jobs).where(eq(jobs.crawlId, crawlId));
  if (rows.length !== 1) throw new Error(`expected one job for ${crawlId}, found ${rows.length}`);
  return rows[0]!;
}

describe("job rows keep causes", () => {
  it("a pinned job that fails with a three-deep cause chain stores the whole chain", async () => {
    const crawlId = await seedCrawl();
    await expect(
      withPinnedJob(db, { tenant: LOCAL_TENANT, crawlId, kind: "rules", instanceId: `test-pin-${randomUUID()}` }, () => {
        throw new Error("outer", { cause: new Error("middle", { cause: new Error("root") }) });
      }),
    ).rejects.toThrow("outer");
    expect((await onlyJobOf(crawlId)).error).toBe("outer ← middle ← root");
  });

  it("a runner job that fails with an AggregateError stores its members", async () => {
    const crawlId = await seedCrawl();
    const pinnedTo = `test-pin-${randomUUID()}`;
    await db.transaction((tx) => enqueueJob(tx, { tenant: LOCAL_TENANT, crawlId, kind: "rules", pinnedTo }));
    const log: string[] = [];
    const runner = new JobRunner(db, {
      instanceId: pinnedTo,
      kinds: ["rules"],
      pinnedTo,
      concurrency: 1,
      log: (line) => log.push(line),
      execute: () => {
        throw new AggregateError([new Error("a"), new Error("b")], "both");
      },
      timing: { claimPoll: 20 },
    });
    runner.start();
    try {
      const deadline = Date.now() + 30_000;
      let row = await onlyJobOf(crawlId);
      while (row.status !== "failed") {
        if (Date.now() > deadline) throw new Error(`the job never failed (status ${row.status})`);
        await new Promise((r) => setTimeout(r, 25));
        row = await onlyJobOf(crawlId);
      }
      expect(row.error).toBe("both [a; b]");
    } finally {
      await runner.stop();
    }
    const failure = log.find((line) => line.includes("failed"));
    expect(failure, "the runner logged no failure line").toBeDefined();
    expect(failure).toContain("[errors]");
    expect(failure).toContain("Error: a");
  });
});
