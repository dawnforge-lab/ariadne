/**
 * The caps on synchronous judgement and render passes (29f G2): per API
 * process (`maxApiRuns`, 503 `SERVER_BUSY`) and per tenant
 * (`maxApiRunsPerTenant`, 429 `TENANT_BUSY`), both with `Retry-After` over
 * HTTP and `retryAfterSeconds` in the body on both transports.
 *
 * THE SEAM: the service's registry is one query rule, `test.gated`, which
 * waits on a promise the test controls (or throws when told to). So a pass is
 * held in flight for as long as a test needs, without a race and without the
 * real ruleset's cost.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { crawls, instances, jobs } from "../../src/db/schema.js";
import { createApiServer, type ApiServer } from "../../src/api/http.js";
import { createMcpServer } from "../../src/api/mcp.js";
import { EXTRACTION_VERSION } from "../../src/crawl/versions.js";
import { hostKeyOf } from "../../src/crawl/host-key.js";
import { RULESET_VERSION } from "../../src/rules/registry/registry.js";
import type { TenantId } from "../../src/tenant.js";
import { TEST_CREDENTIAL_KEYS } from "../helpers/credential-keys.js";
import { mkDiscovery } from "../rules/mk-discovery.js";

/** The gated rule's controls (module header). */
const gate = vi.hoisted(() => ({
  /** While set, every run of the rule waits on it. */
  hold: null as Promise<void> | null,
  /** While set, every run of the rule throws an Error with this message. */
  throwMessage: null as string | null,
  /** How many runs of the rule have started. */
  entered: 0,
  /** Called each time a run starts. */
  onEnter: null as (() => void) | null,
}));

vi.mock("../../src/rules/index.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/rules/index.js")>();
  const { Registry, RULESET_VERSION: version } = await import("../../src/rules/registry/registry.js");
  return {
    ...real,
    buildRegistry: () => {
      const registry = new Registry((ruleId) =>
        ruleId === "test.gated" ? { type: "warning", priority: "low" } : undefined,
      );
      registry.register({
        kind: "query",
        id: "test.gated",
        checkIds: ["CHECK-01"],
        category: "technical",
        severity: "info",
        title: "A rule the test holds open",
        explanation: "Waits on a promise the test controls, so a pass stays in flight.",
        howToFix: "Nothing: it stands in for a rule that takes a while.",
        rulesetVersion: version,
        columns: [],
        run: async () => {
          gate.entered += 1;
          gate.onEnter?.();
          if (gate.throwMessage !== null) throw new Error(gate.throwMessage);
          if (gate.hold !== null) await gate.hold;
          return [];
        },
      });
      return registry;
    },
  };
});

const TOKEN = "test-token-run-caps-0123456789abcdef";
const RUN = randomUUID().slice(0, 8);

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

let db: Db;
const createdCrawls: string[] = [];
const createdInstances: string[] = [];
const servers: { close: () => Promise<void> }[] = [];

beforeAll(async () => {
  db = createDb(databaseUrl(), { poolMax: 4 });
  await runMigrations(db);
});

afterAll(async () => {
  for (const server of servers) await server.close();
  if (createdCrawls.length > 0) await db.delete(crawls).where(inArray(crawls.id, createdCrawls));
  if (createdInstances.length > 0) await db.delete(instances).where(inArray(instances.id, createdInstances));
  await closeDb(db);
}, 60_000);

/** A tenant of this file's own, so no other suite's passes are counted. */
function tenant(name: string): TenantId {
  return `runcaps-${name}-${RUN}` as TenantId;
}

/** A finished crawl of `owner` with discovery evidence, so the rules may judge it. */
async function finishedCrawl(owner: TenantId): Promise<string> {
  const id = `crawl_runcaps_${randomUUID()}`;
  // A host of its own per crawl: a render's HOST_BUSY must never be the answer here.
  const site = `https://${id.replace(/_/g, "-")}.example/`;
  await db.insert(crawls).values({
    tenantId: owner,
    id,
    siteUrl: site,
    hostKey: hostKeyOf(site),
    config: { siteUrl: site, maxPages: 100 },
    discovery: mkDiscovery(),
    rulesetVersion: RULESET_VERSION,
    status: "finished",
  });
  createdCrawls.push(id);
  return id;
}

async function newApi(caps: { maxApiRuns?: number; maxApiRunsPerTenant?: number }): Promise<string> {
  const api: ApiServer = createApiServer({
    db,
    config: {
      credentialKeys: TEST_CREDENTIAL_KEYS,
      token: TOKEN,
      allowedDomains: [],
      exportDir: "/tmp",
      log: () => {},
      ...caps,
    },
  });
  servers.push(api);
  return `http://127.0.0.1:${(await api.listen(0)).port}`;
}

interface Res {
  status: number;
  retryAfter: string | null;
  body: Record<string, unknown>;
}

async function post(base: string, owner: TenantId, path: string): Promise<Res> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "x-ariadne-tenant": owner },
  });
  const text = await res.text();
  return {
    status: res.status,
    retryAfter: res.headers.get("retry-after"),
    body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
  };
}

/** The open hold's release, so a failed test cannot leave the next one waiting on it. */
let openHold: (() => void) | null = null;

/** Hold every run of the rule until the returned release is called. */
function holdRuns(): () => void {
  let resolveHold!: () => void;
  gate.hold = new Promise<void>((resolve) => {
    resolveHold = resolve;
  });
  const release = (): void => {
    gate.hold = null;
    openHold = null;
    resolveHold();
  };
  openHold = release;
  return release;
}

afterEach(() => {
  openHold?.();
  gate.throwMessage = null;
  gate.onEnter = null;
});

/** Resolves when `n` runs of the rule have started in all. */
function enteredAtLeast(n: number): Promise<void> {
  return new Promise<void>((resolve) => {
    if (gate.entered >= n) {
      resolve();
      return;
    }
    gate.onEnter = () => {
      if (gate.entered >= n) {
        gate.onEnter = null;
        resolve();
      }
    };
  });
}

async function jobRows(crawlId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(jobs)
    .where(eq(jobs.crawlId, crawlId));
  return row?.n ?? 0;
}

const SERVER_BUSY_SENTENCE =
  "this server is already running 1 judgement or render passes, its limit (ARIADNE_API_MAX_RUNS); " +
  "nothing was started — ask again in 30 seconds";

describe("the per-process cap (SERVER_BUSY)", () => {
  it("with the cap at 1, a second crawl_rules gets 503 SERVER_BUSY with Retry-After", async () => {
    const base = await newApi({ maxApiRuns: 1, maxApiRunsPerTenant: 3 });
    const a = tenant("srv-a");
    const b = tenant("srv-b");
    const first = await finishedCrawl(a);
    const second = await finishedCrawl(b);

    const release = holdRuns();
    const started = enteredAtLeast(gate.entered + 1);
    const inFlight = post(base, a, `/crawls/${first}/rules`);
    await started;

    const refused = await post(base, b, `/crawls/${second}/rules`);
    expect(refused.status, JSON.stringify(refused.body)).toBe(503);
    expect(refused.retryAfter).toBe("30");
    expect(refused.body).toEqual({ error: SERVER_BUSY_SENTENCE, code: "SERVER_BUSY", retryAfterSeconds: 30 });
    expect(await jobRows(second)).toBe(0);

    release();
    const done = await inFlight;
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.retryAfter).toBeNull();
  });

  it("a run that throws releases its slot", async () => {
    const base = await newApi({ maxApiRuns: 1, maxApiRunsPerTenant: 3 });
    const owner = tenant("throws");
    const crawlId = await finishedCrawl(owner);

    gate.throwMessage = "the gated rule failed on purpose";
    let failed: Res;
    try {
      failed = await post(base, owner, `/crawls/${crawlId}/rules`);
    } finally {
      gate.throwMessage = null;
    }
    expect(failed.status, JSON.stringify(failed.body)).toBe(500);
    // The job was settled, not left holding the crawl.
    const [job] = await db.select({ status: jobs.status }).from(jobs).where(eq(jobs.crawlId, crawlId));
    expect(job?.status).toBe("failed");

    // With the slot leaked, this would be 503 SERVER_BUSY forever.
    const next = await post(base, owner, `/crawls/${crawlId}/rules`);
    expect(next.status, JSON.stringify(next.body)).toBe(200);
  });

  it("a run refused with a ServiceError releases its slot too", async () => {
    // A CONFLICT (the crawl is still running) is thrown after the slot is
    // taken: the next call must still find the slot free.
    const base = await newApi({ maxApiRuns: 1, maxApiRunsPerTenant: 3 });
    const owner = tenant("refused");
    const running = await finishedCrawl(owner);
    await db.update(crawls).set({ status: "running" }).where(eq(crawls.id, running));
    const refused = await post(base, owner, `/crawls/${running}/rules`);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    const free = await finishedCrawl(owner);
    const next = await post(base, owner, `/crawls/${free}/rules`);
    expect(next.status, JSON.stringify(next.body)).toBe(200);
  });

  it("crawl_render is capped the same way", async () => {
    const base = await newApi({ maxApiRuns: 1, maxApiRunsPerTenant: 3 });
    const a = tenant("render-a");
    const b = tenant("render-b");
    const judged = await finishedCrawl(a);
    const toRender = await finishedCrawl(b);

    const release = holdRuns();
    const started = enteredAtLeast(gate.entered + 1);
    const inFlight = post(base, a, `/crawls/${judged}/rules`);
    await started;

    const refused = await post(base, b, `/crawls/${toRender}/render`);
    expect(refused.status, JSON.stringify(refused.body)).toBe(503);
    expect(refused.retryAfter).toBe("30");
    expect(refused.body).toEqual({ error: SERVER_BUSY_SENTENCE, code: "SERVER_BUSY", retryAfterSeconds: 30 });
    expect(await jobRows(toRender)).toBe(0);

    release();
    expect((await inFlight).status).toBe(200);
  });

  it("MCP: the same SERVER_BUSY refusal through crawl_rules, with retryAfterSeconds", async () => {
    const owner = tenant("mcp");
    const mcp = createMcpServer({
      db,
      config: {
        credentialKeys: TEST_CREDENTIAL_KEYS,
        tenant: owner,
        allowedDomains: [],
        exportDir: "/tmp",
        log: () => {},
        maxApiRuns: 1,
        maxApiRunsPerTenant: 3,
      },
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "ariadne-test-run-caps", version: "0.0.1" });
    await mcp.connect(serverSide);
    await client.connect(clientSide);
    servers.push({ close: async () => { await client.close(); await mcp.close(); } });

    const first = await finishedCrawl(owner);
    const second = await finishedCrawl(owner);
    const release = holdRuns();
    const started = enteredAtLeast(gate.entered + 1);
    const inFlight = client.callTool({ name: "crawl_rules", arguments: { crawlId: first } });
    await started;

    const refused = await client.callTool({ name: "crawl_rules", arguments: { crawlId: second } });
    expect(refused.isError).toBe(true);
    const content = refused.content as { type: string; text: string }[];
    expect(JSON.parse(content[0]?.text ?? "null")).toEqual({
      error: SERVER_BUSY_SENTENCE,
      code: "SERVER_BUSY",
      retryAfterSeconds: 30,
    });
    expect(await jobRows(second)).toBe(0);

    release();
    expect((await inFlight).isError).not.toBe(true);
  });
});

describe("the per-tenant cap (TENANT_BUSY)", () => {
  it("two runs from one tenant on two crawls give 429 TENANT_BUSY", async () => {
    const base = await newApi({ maxApiRuns: 3, maxApiRunsPerTenant: 1 });
    const owner = tenant("busy");
    const other = tenant("other");
    const first = await finishedCrawl(owner);
    const second = await finishedCrawl(owner);
    const elsewhere = await finishedCrawl(other);

    const release = holdRuns();
    const startedFirst = enteredAtLeast(gate.entered + 1);
    const inFlight = post(base, owner, `/crawls/${first}/rules`);
    await startedFirst;

    const refused = await post(base, owner, `/crawls/${second}/rules`);
    expect(refused.status, JSON.stringify(refused.body)).toBe(429);
    expect(refused.retryAfter).toBe("30");
    expect(refused.body).toEqual({
      error:
        `this tenant already has 1 judgement or render pass(es) running (crawl ${first}: rules), ` +
        "its limit (ARIADNE_TENANT_MAX_API_RUNS); nothing was started — ask again when it ends",
      code: "TENANT_BUSY",
      retryAfterSeconds: 30,
    });
    // Nothing was written: the transaction that counted rolled back.
    expect(await jobRows(second)).toBe(0);

    // A render from the same tenant meets the same cap.
    const render = await post(base, owner, `/crawls/${second}/render`);
    expect(render.status, JSON.stringify(render.body)).toBe(429);
    expect(render.body["code"]).toBe("TENANT_BUSY");
    expect(await jobRows(second)).toBe(0);

    // Another tenant is not held by this one's cap.
    const startedThird = enteredAtLeast(gate.entered + 1);
    const third = post(base, other, `/crawls/${elsewhere}/rules`);
    await startedThird;

    release();
    expect((await inFlight).status).toBe(200);
    expect((await third).status).toBe(200);
  });

  it("a dead holder does not count toward the tenant cap", async () => {
    const base = await newApi({ maxApiRuns: 3, maxApiRunsPerTenant: 1 });
    const owner = tenant("dead");
    const held = await finishedCrawl(owner);
    const free = await finishedCrawl(owner);

    // A pinned rules job of this tenant, held by an instance of our own.
    const instanceId = `test-runcaps-${randomUUID()}`;
    await db.insert(instances).values({
      id: instanceId,
      role: "api",
      hostname: "test",
      pid: 1,
      version: "test",
    });
    createdInstances.push(instanceId);
    await db.insert(jobs).values({
      id: `job_${randomUUID()}`,
      tenantId: owner,
      crawlId: held,
      kind: "rules",
      status: "running",
      pinnedTo: instanceId,
      claimedBy: instanceId,
      claimedAt: new Date(),
      heartbeatAt: new Date(),
      rulesetVersion: RULESET_VERSION,
      extractionVersion: EXTRACTION_VERSION,
    });

    // Live, it counts: the cap is real for this row.
    const live = await post(base, owner, `/crawls/${free}/rules`);
    expect(live.status, JSON.stringify(live.body)).toBe(429);
    expect(String(live.body["error"])).toContain(`(crawl ${held}: rules)`);

    // Its process silent past deadAfter (60 s by default): it no longer does.
    await db
      .update(instances)
      .set({ heartbeatAt: sql`now() - interval '10 minutes'` })
      .where(eq(instances.id, instanceId));
    const next = await post(base, owner, `/crawls/${free}/rules`);
    expect(next.status, JSON.stringify(next.body)).toBe(200);
  });
});

describe("ServiceConfig validates the caps at construction", () => {
  it.each([
    [{ maxApiRuns: 0 }, /ServiceConfig\.maxApiRuns must be a positive whole number/],
    [{ maxApiRuns: 1.5 }, /ServiceConfig\.maxApiRuns must be a positive whole number/],
    [{ maxApiRunsPerTenant: 0 }, /ServiceConfig\.maxApiRunsPerTenant must be a positive whole number/],
    [{ maxApiRunsPerTenant: -2 }, /ServiceConfig\.maxApiRunsPerTenant must be a positive whole number/],
  ])("refuses %j", (caps, message) => {
    expect(() =>
      createApiServer({
        db,
        config: { credentialKeys: TEST_CREDENTIAL_KEYS, token: TOKEN, allowedDomains: [], log: () => {}, ...caps },
      }),
    ).toThrow(message);
  });
});
