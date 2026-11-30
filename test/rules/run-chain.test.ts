/**
 * Phase 29e: the background link chain, against a real database.
 *
 * `deriveClickDepth`, `deriveLinkCounts` and `deriveLinkScore` run alongside the
 * page pass and the independent query rules; the three rules that declare
 * `readsLinkDerivations` and the metric phase run after one wait for them
 * (src/rules/run.ts). These tests drive the chain through the runner's test
 * seams (`RunSeams`): `holdChain` keeps the chain from starting until the test
 * lets it, `atWait` runs when the run reaches the wait point, and `chain`
 * replaces the three derivations.
 *
 * THE FIXTURE IS BUILT SO ALL THREE DEFERRED RULES FIRE, and every test that
 * uses it checks that first (`judgedFixture`). The equivalence test is only as
 * sensitive as that: a deferred rule silent on the fixture would compare equal
 * whatever order it ran in.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { deriveLinkScore } from "../../src/rules/derive/link-score.js";

import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { crawls, links, pages } from "../../src/db/schema.js";
import { buildRegistry } from "../../src/rules/index.js";
import {
  Registry,
  RULESET_VERSION,
  type RuleDefinition,
  type TriageLookup,
} from "../../src/rules/registry/registry.js";
import { triageRow } from "../../src/rules/registry/triage.js";
import type { PageRecord, QueryRule } from "../../src/rules/registry/types.js";
import {
  BACKGROUND_CHAIN,
  LINK_DERIVED_COLUMNS,
  runRules,
  type Derivation,
  type RunSeams,
} from "../../src/rules/run.js";
import { mkDiscovery, mkHostProbe } from "./mk-discovery.js";
import { CLEAN_META, mkPage } from "./mk-page.js";
import { LOCAL_TENANT } from "../../src/tenant.js";
import { hostKeyOf } from "../../src/crawl/host-key.js";

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

const SITE = "https://chain.example";
const DEFERRED = ["structure.deep-page", "links.high-outlinks", "links.anchors-generic-only"];
/** A run over the fixture drives the whole ruleset, sometimes three times. */
const SLOW = { timeout: 240_000 };

/** See run.test.ts: the real triage table, plus a row for the test's own rule. */
const syntheticTriage =
  (id: string): TriageLookup =>
  (ruleId) =>
    ruleId === id ? { type: "warning", priority: "low" } : triageRow(ruleId);

/** A promise and the function that resolves it. */
function held(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** The chain is held until the run reaches the wait point, and released there. */
function releasedAtWait(): RunSeams {
  const gate = held();
  return { holdChain: gate.promise, atWait: async () => gate.release() };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("runRules with the link chain in the background", () => {
  let db: Db;
  const createdCrawls: string[] = [];

  async function newCrawl(config: Record<string, unknown> = {}): Promise<string> {
    const id = `crawl_${randomUUID()}`;
    await db.insert(crawls).values({
      tenantId: LOCAL_TENANT,
      id,
      siteUrl: SITE,
      hostKey: hostKeyOf(SITE),
      config: { maxPages: 10_000, userAgent: "AriadneBot-test", ...config },
      discovery: { ...mkDiscovery(), ...(config.mode === "list" ? { sitemapsRead: false } : {}) },
      hostProbe: mkHostProbe(SITE),
      rulesetVersion: "test",
    });
    createdCrawls.push(id);
    return id;
  }

  /** run.test.ts's `mkRow`: a clean page whose fingerprints and head fields are its own. */
  function mkRow(crawlId: string, path: string, overrides: Partial<PageRecord> = {}): PageRecord {
    const url = `${SITE}${path}`;
    const digest = createHash("sha256").update(url).digest("hex");
    const tag = digest.slice(0, 8);
    return mkPage({
      id: `page_${randomUUID()}`,
      crawlId,
      url,
      urlNormalised: url,
      canonicalHtml: url,
      contentHash: digest,
      simhash: BigInt.asIntN(64, BigInt(`0x${digest.slice(0, 16)}`)),
      mainSimhash: BigInt.asIntN(64, BigInt(`0x${digest.slice(16, 32)}`)),
      title: `A page about ${tag} and its own clean heading`,
      metaDescription: `${CLEAN_META} About ${tag}.`,
      h1Text: `A heading about ${tag}`,
      h2Text: `A section about ${tag}`,
      ...overrides,
    });
  }

  /**
   * One spider crawl on which every deferred rule fires:
   *
   *   /  ──▶ /d1 ──▶ /d2 ──▶ … ──▶ /d7     click depth 7 > DEEP_DEPTH 5: deep-page on /d6, /d7
   *   /  ──▶ /hub ──▶ 11 external hosts     > HIGH_EXTERNAL_OUTLINKS 10: high-outlinks on /hub
   *   /d1, /d2, /hub ──▶ /target "click here"   3 generic inlinks: anchors-generic-only on /target
   *   /lonely                                no inlink: links.orphan, an independent rule
   */
  async function fixtureCrawl(): Promise<string> {
    const crawlId = await newCrawl();
    const paths = ["/", "/d1", "/d2", "/d3", "/d4", "/d5", "/d6", "/d7", "/hub", "/target", "/lonely"];
    const rows = paths.map((p) =>
      mkRow(crawlId, p, p === "/" ? { depth: 0, discoveredVia: "seed" } : {}),
    );
    await db.insert(pages).values(rows);
    const id = new Map(rows.map((r, i) => [paths[i]!, r.id]));
    const edges: Array<{ from: string; to: string; anchor: string }> = [
      { from: "/", to: "/d1", anchor: "The first chapter" },
      ...[1, 2, 3, 4, 5, 6].map((n) => ({ from: `/d${n}`, to: `/d${n + 1}`, anchor: `Chapter ${n + 1}` })),
      { from: "/", to: "/hub", anchor: "Our partner hub" },
      ...Array.from({ length: 11 }, (_, n) => ({
        from: "/hub",
        to: `https://partner-${n}.example/`,
        anchor: `Partner number ${n}`,
      })),
      { from: "/d1", to: "/target", anchor: "click here" },
      { from: "/d2", to: "/target", anchor: "click here" },
      { from: "/hub", to: "/target", anchor: "click here" },
    ];
    await db.insert(links).values(
      edges.map((e, position) => {
        const external = e.to.startsWith("http");
        return {
          crawlId,
          sourcePageId: id.get(e.from)!,
          targetUrl: external ? e.to : `${SITE}${e.to}`,
          targetPageId: external ? null : id.get(e.to)!,
          anchor: e.anchor,
          rel: null,
          isInternal: !external,
          isNofollow: false,
          position,
        };
      }),
    );
    return crawlId;
  }

  /**
   * What a run left behind, in a form two runs can be compared by: findings,
   * metric rows and the six derived columns, each sorted on stable keys and
   * free of ids that differ between crawls.
   */
  async function snapshot(crawlId: string) {
    const findings = (
      await db.execute(sql`
        select rule_id, details_jsonb ->> 'pageUrl' as page_url, severity, dedupe_key,
               details_jsonb::text as details
        from issues where crawl_id = ${crawlId}
        order by rule_id, dedupe_key, details_jsonb::text`)
    ).rows;
    const metricRows = (
      await db.execute(sql`
        select metric_id, scope, scope_value, value_jsonb::text as value
        from metrics where crawl_id = ${crawlId}
        order by metric_id, scope, scope_value`)
    ).rows;
    const derived = (
      await db.execute(sql`
        select url, ${sql.raw(LINK_DERIVED_COLUMNS.join(", "))}
        from pages where crawl_id = ${crawlId}
        order by url`)
    ).rows;
    return { findings, metrics: metricRows, derived };
  }

  /** The guard that keeps the comparisons sensitive: every deferred rule fired. */
  async function expectDeferredFired(crawlId: string): Promise<void> {
    const byRule = (
      await db.execute<{ rule_id: string; n: number }>(sql`
        select rule_id, count(*)::int as n from issues where crawl_id = ${crawlId} group by rule_id`)
    ).rows;
    const fired = new Map(byRule.map((r) => [r.rule_id, r.n]));
    for (const id of DEFERRED) expect(fired.get(id) ?? 0, `${id} fired on the fixture`).toBeGreaterThan(0);
    const metricIds = (
      await db.execute<{ metric_id: string }>(sql`
        select distinct metric_id from metrics where crawl_id = ${crawlId}`)
    ).rows.map((r) => r.metric_id);
    expect(metricIds).toContain("structure.click-depth-distribution");
    expect(metricIds).toContain("links.score-distribution");
  }

  /** A fixture crawl judged once the ordinary way, guarded, and its snapshot. */
  async function judgedFixture() {
    const crawlId = await fixtureCrawl();
    const summary = await runRules(db, crawlId, buildRegistry());
    await expectDeferredFired(crawlId);
    return { crawlId, summary, first: await snapshot(crawlId) };
  }

  async function rulesRunAt(crawlId: string): Promise<Date | null> {
    const [row] = await db
      .select({ at: crawls.rulesRunAt })
      .from(crawls)
      .where(eq(crawls.id, crawlId));
    return row!.at;
  }

  /** The fixture's registry plus one query rule that throws, signalling first. */
  function registryWithThrowingRule(thrown: () => void): { registry: Registry; id: string } {
    const id = "test.fg-boom";
    const boom: RuleDefinition<QueryRule> = {
      kind: "query",
      id,
      checkIds: ["CHECK-01"],
      category: "technical",
      severity: "info",
      title: "Throwing test rule",
      explanation: "A query rule that throws, so a foreground failure can meet the chain.",
      howToFix: "Do not ship it.",
      rulesetVersion: RULESET_VERSION,
      columns: [],
      run: async () => {
        thrown();
        throw new Error("fg boom");
      },
    };
    const registry = new Registry(syntheticTriage(id));
    for (const rule of buildRegistry().all()) registry.register(rule);
    registry.register(boom);
    return { registry, id };
  }

  beforeAll(async () => {
    db = createDb(databaseUrl());
    await runMigrations(db);
  });

  afterAll(async () => {
    for (const id of createdCrawls) await db.delete(crawls).where(eq(crawls.id, id));
    await closeDb(db);
  });

  it("the judgement with the chain held until the wait equals the judgement on current derived values", SLOW, async () => {
    const { crawlId, first } = await judgedFixture();

    // A: the columns are current from the first run; the chain rewrites them
    // only after the independent rules have all run.
    await runRules(db, crawlId, buildRegistry(), {}, releasedAtWait());
    const a = await snapshot(crawlId);

    // B: the columns are null while every independent rule runs. A rule that
    // reads one without declaring it would see null here and change its
    // findings, or throw "has not run".
    await db.execute(sql`
      update pages set ${sql.raw(LINK_DERIVED_COLUMNS.map((c) => `${c} = null`).join(", "))}
      where crawl_id = ${crawlId}`);
    const summaryB = await runRules(db, crawlId, buildRegistry(), {}, releasedAtWait());
    const b = await snapshot(crawlId);

    expect(a).toEqual(b);
    expect(a).toEqual(first);
    expect(summaryB.derivedWaitMs).toBeGreaterThan(0);
  });

  it("derivedWaitMs is 0 when the chain finished before the wait", SLOW, async () => {
    const { crawlId } = await judgedFixture();
    const done = held();
    const marker: Derivation = async () => {
      done.release();
      return {};
    };
    const summary = await runRules(db, crawlId, buildRegistry(), {}, {
      chain: [...BACKGROUND_CHAIN, marker],
      // The marker resolves `done` a few microtasks before the chain's own
      // promise settles; one macrotask turn lets those run, so the run reaches
      // the wait with the chain settled rather than racing it.
      atWait: async () => {
        await done.promise;
        await new Promise((resolve) => setImmediate(resolve));
      },
    });
    expect(summary.derivedWaitMs).toBe(0);
  });

  it("derivedMs names all six derivations and the chain's vacuum", SLOW, async () => {
    const { summary } = await judgedFixture();
    expect(new Set(Object.keys(summary.derivedMs))).toEqual(
      new Set([
        "deriveUrlParams",
        "deriveSchemaValidation",
        "deriveClickDepth",
        "deriveLinkCounts",
        "deriveLinkScore",
        "deriveSitemapHreflang",
        "vacuumPages",
      ]),
    );
  });

  it("the chain ends with VACUUM (ANALYZE, PARALLEL 0) pages, after the last derivation", SLOW, async () => {
    const crawlId = await fixtureCrawl();
    // Everything the run does through `execute` that matters here, in order:
    // the vacuum statement as the recording Db sees it, and a marker the test
    // drops after the last derivation has finished.
    const events: string[] = [];
    const dialect = new PgDialect();
    const recording = new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        if (prop === "execute") {
          return (query: SQL) => {
            const text = dialect.sqlToQuery(query).sql;
            if (/^\s*vacuum\b/i.test(text)) events.push(text.replace(/\s+/g, " ").trim());
            return value.call(target, query);
          };
        }
        return value.bind(target);
      },
    }) as Db;
    const chain = BACKGROUND_CHAIN.map((fn): Derivation => {
      if (fn !== deriveLinkScore) return fn;
      // The last derivation, wrapped so the event log can say when it was done.
      const scored: Derivation = async (d, id) => {
        const counts = await fn(d, id);
        events.push("deriveLinkScore done");
        return counts;
      };
      return scored;
    });
    await runRules(recording, crawlId, buildRegistry(), {}, { chain });
    expect(events).toEqual(["deriveLinkScore done", "VACUUM (ANALYZE, PARALLEL 0) pages"]);
  });

  it("a chain derivation that throws aborts the run, naming it", SLOW, async () => {
    const { crawlId } = await judgedFixture();
    const deriveBoom: Derivation = async () => {
      throw new Error("kaput");
    };
    const error = await runRules(db, crawlId, buildRegistry(), {}, { chain: [deriveBoom] }).then(
      () => {
        throw new Error("the run resolved");
      },
      (e: unknown) => e as Error,
    );
    expect(error.message).toBe("derivation 'deriveBoom' threw");
    expect((error.cause as Error).message).toBe("kaput");
    expect(await rulesRunAt(crawlId)).toBeNull();
  });

  it("a chain failure surfaces at the wait, after the independent rules' findings are flushed", SLOW, async () => {
    const { crawlId } = await judgedFixture();
    const deriveBoom: Derivation = async () => {
      throw new Error("kaput");
    };
    await expect(
      runRules(db, crawlId, buildRegistry(), {}, { chain: [deriveBoom] }),
    ).rejects.toThrow("derivation 'deriveBoom' threw");

    const ruleIds = (
      await db.execute<{ rule_id: string }>(sql`
        select distinct rule_id from issues where crawl_id = ${crawlId}`)
    ).rows.map((r) => r.rule_id);
    // An independent query rule's findings are on disk.
    expect(ruleIds).toContain("links.orphan");
    // The deferred rules never ran: the run threw at the wait, before them.
    for (const id of DEFERRED) expect(ruleIds, id).not.toContain(id);
    expect(await rulesRunAt(crawlId)).toBeNull();
  });

  it("a foreground rule that throws while the chain runs does not settle until the chain does", SLOW, async () => {
    const { crawlId } = await judgedFixture();
    const thrown = held();
    const chainGate = held();
    const { registry, id } = registryWithThrowingRule(thrown.release);
    const deriveHeld: Derivation = async () => {
      await chainGate.promise;
      return {};
    };

    let settled = false;
    const run = runRules(db, crawlId, registry, {}, { chain: [deriveHeld] });
    const outcome = run.then(
      () => {
        settled = true;
        return null;
      },
      (e: unknown) => {
        settled = true;
        return e as Error;
      },
    );

    await thrown.promise;
    await sleep(200);
    expect(settled).toBe(false);

    chainGate.release();
    const error = await outcome;
    expect(error).not.toBeNull();
    expect(error!.message).toBe(`rule '${id}' threw`);
    expect((error!.cause as Error).message).toBe("fg boom");
  });

  it("a foreground throw and a chain throw are both named in the first message line", SLOW, async () => {
    const { crawlId } = await judgedFixture();
    const thrown = held();
    const chainGate = held();
    const { registry, id } = registryWithThrowingRule(thrown.release);
    const deriveBoom: Derivation = async () => {
      await chainGate.promise;
      throw new Error("kaput");
    };

    let settled = false;
    const outcome = runRules(db, crawlId, registry, {}, { chain: [deriveBoom] }).then(
      () => {
        settled = true;
        return null;
      },
      (e: unknown) => {
        settled = true;
        return e as Error;
      },
    );

    await thrown.promise;
    await sleep(200);
    expect(settled).toBe(false);

    chainGate.release();
    const error = await outcome;
    expect(error).not.toBeNull();
    expect(error!.message.split("\n")[0]).toBe(
      `rule '${id}' threw: fg boom — and derivation 'deriveBoom' threw: kaput`,
    );
    expect(error!.cause).toBeInstanceOf(AggregateError);
    const both = (error!.cause as AggregateError).errors as Error[];
    expect(both.map((e) => e.message)).toEqual([`rule '${id}' threw`, "derivation 'deriveBoom' threw"]);
    expect(both.map((e) => (e.cause as Error).message)).toEqual(["fg boom", "kaput"]);
    expect(await rulesRunAt(crawlId)).toBeNull();
  });

  it("waits for the chain on a list crawl where no deferred rule runs", SLOW, async () => {
    const crawlId = await newCrawl({ mode: "list" });
    await db.insert(pages).values([
      mkRow(crawlId, "/", { depth: 0, discoveredVia: "list" }),
      mkRow(crawlId, "/a", { depth: 0, discoveredVia: "list" }),
    ]);
    // `structure.deep-page` and `links.anchors-generic-only` need the spider and
    // are skipped on a list crawl. `links.high-outlinks` does not, so it would
    // still run here; it is left out of this registry so that NO deferred rule
    // runs, and the wait is reached only because the metric phase needs it.
    const registry = new Registry();
    for (const rule of buildRegistry().all()) if (rule.id !== "links.high-outlinks") registry.register(rule);
    expect(
      registry.byKind("query").filter((r) => r.readsLinkDerivations === true && r.needsSpider !== true),
    ).toEqual([]);

    const gate = held();
    let releasedAt = Number.POSITIVE_INFINITY;
    const summary = await runRules(db, crawlId, registry, {}, {
      holdChain: gate.promise,
      atWait: async () => {
        // Released in a finally, so nothing added here can leave the chain held
        // and the test hanging until its timeout.
        try {
          await sleep(100);
        } finally {
          releasedAt = performance.now();
          gate.release();
        }
      },
    });
    const resolvedAt = performance.now();

    expect(resolvedAt).toBeGreaterThan(releasedAt);
    expect(summary.derivedWaitMs).toBeGreaterThan(0);
    for (const id of DEFERRED) expect(summary.byRule[id], id).toBeUndefined();
    const [seed] = await db
      .select({ clickDepth: pages.clickDepth })
      .from(pages)
      .where(and(eq(pages.crawlId, crawlId), eq(pages.url, `${SITE}/`)));
    expect(seed!.clickDepth).toBe(0);
  });

  it("two concurrent runs over two crawls each equal their solo judgement", SLOW, async () => {
    const a = await judgedFixture();
    const b = await judgedFixture();
    await Promise.all([
      runRules(db, a.crawlId, buildRegistry()),
      runRules(db, b.crawlId, buildRegistry()),
    ]);
    expect(await snapshot(a.crawlId)).toEqual(a.first);
    expect(await snapshot(b.crawlId)).toEqual(b.first);
  });

  it("a crawl with no links judges the same with the chain in the background", SLOW, async () => {
    const crawlId = await newCrawl();
    await db.insert(pages).values([mkRow(crawlId, "/", { depth: 0, discoveredVia: "seed" })]);
    const plain = await runRules(db, crawlId, buildRegistry());
    const before = await snapshot(crawlId);
    const background = await runRules(db, crawlId, buildRegistry(), {}, releasedAtWait());
    expect(await snapshot(crawlId)).toEqual(before);
    expect(background.derived).toEqual(plain.derived);
    expect(background.findings).toBe(plain.findings);
  });
});
