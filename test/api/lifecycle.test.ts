/**
 * `crawl_pause` and `crawl_cancel` (Phase 27b T4), and resume, render and
 * judge around them.
 *
 * Over the wire: a real HTTP server on an ephemeral port, a real MCP server
 * over a linked in-memory transport, and a real crawl of a slow `node:http`
 * site, so a crawl is still `running` when a test asks it to stop and a second
 * crawl really waits in the queue behind it.
 *
 * THE TWO SEAMS, as in judgement-config.test.ts: `runRules` and
 * `runRenderPass` are the real functions, run unchanged, except that while a
 * test holds a gate they wait on a promise the test controls before they
 * start. That is what lets "refused while the rules / a render pass are
 * running" be asserted without a race.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { crawls, frontier, pages } from "../../src/db/schema.js";
import { closeFetchAgents } from "../../src/crawl/http.js";
import { ClaimLostError, resumeCrawl } from "../../src/crawl/loop.js";
import { createApiServer, type ApiServer } from "../../src/api/http.js";
import { createMcpServer, TOOL_NAMES, type AriadneMcpServer } from "../../src/api/mcp.js";
import { mkDiscovery } from "../rules/mk-discovery.js";
import { mkPage } from "../rules/mk-page.js";
import { LOCAL_TENANT, type TenantId } from "../../src/tenant.js";
import { SUITE_TENANT_API_RUNS, TEST_CREDENTIAL_KEYS } from "../helpers/credential-keys.js";
import { claimNextJob, enqueueJob, type ClaimedJob } from "../../src/worker/jobs.js";
import { hostKeyOf } from "../../src/crawl/host-key.js";

/** Test-controlled holds on a rules run and on a render pass (module header). */
const gates = vi.hoisted(() => ({
  rules: { hold: null as Promise<void> | null, entered: null as (() => void) | null },
  render: { hold: null as Promise<void> | null, entered: null as (() => void) | null },
  /** Holds the rules link at its crawl read — after the claim, before the status read. */
  rulesRead: { hold: null as Promise<void> | null, entered: null as (() => void) | null },
}));

vi.mock("../../src/rules/rules-link.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/rules/rules-link.js")>();
  return {
    ...real,
    runRulesLink: (db: Parameters<typeof real.runRulesLink>[0], tenant: Parameters<typeof real.runRulesLink>[1], crawlId: string, registry: Parameters<typeof real.runRulesLink>[3]) =>
      real.runRulesLink(db, tenant, crawlId, registry, async () => {
        if (gates.rulesRead.hold !== null) {
          gates.rulesRead.entered?.();
          await gates.rulesRead.hold;
        }
      }),
  };
});

vi.mock("../../src/rules/run.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/rules/run.js")>();
  return {
    ...real,
    runRules: async (...args: Parameters<typeof real.runRules>) => {
      if (gates.rules.hold !== null) {
        gates.rules.entered?.();
        await gates.rules.hold;
      }
      return await real.runRules(...args);
    },
  };
});

vi.mock("../../src/crawl/render/run-render.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/crawl/render/run-render.js")>();
  return {
    ...real,
    runRenderPass: async (...args: Parameters<typeof real.runRenderPass>) => {
      if (gates.render.hold !== null) {
        gates.render.entered?.();
        await gates.render.hold;
      }
      return await real.runRenderPass(...args);
    },
  };
});

const TOKEN = "test-token-lifecycle-0123456789abcdef";
/** Every page of the slow site answers after this long. */
const PAGE_DELAY_MS = 100;

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let db: Db;
let exportDir: string;
let renderDir: string;
let siteServer: Server;
let site: string;
let api: ApiServer;
let base: string;
let mcp: AriadneMcpServer;
let client: Client;
const serverLog: string[] = [];
const createdCrawls: string[] = [];

interface Res {
  status: number;
  body: Record<string, unknown>;
}

async function call(method: string, path: string, opts: { body?: unknown; token?: string | null } = {}): Promise<Res> {
  const headers: Record<string, string> = { "x-ariadne-tenant": "local" };
  if (opts.token !== null) headers["authorization"] = `Bearer ${opts.token ?? TOKEN}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

async function tool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: Record<string, unknown> }> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as { type: string; text: string }[];
  const first = content[0];
  if (first === undefined) throw new Error(`${name} answered with no content`);
  return { isError: result.isError === true, body: JSON.parse(first.text) as Record<string, unknown> };
}

const pause = (id: string): Promise<Res> => call("POST", `/crawls/${id}/pause`);
const cancel = (id: string): Promise<Res> => call("POST", `/crawls/${id}/cancel`);
const resume = (id: string): Promise<Res> => call("POST", `/crawls/${id}/resume`);
const detail = async (id: string): Promise<Record<string, unknown>> => {
  const res = await call("GET", `/crawls/${id}`);
  if (res.status !== 200) throw new Error(`GET /crawls/${id}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

interface StoredControl {
  status: string;
  controlRequest: string | null;
  pauseReason: string | null;
  cancelledAt: Date | null;
  failureReason: string | null;
}

async function stored(id: string): Promise<StoredControl> {
  const rows = await db
    .select({
      status: crawls.status,
      controlRequest: crawls.controlRequest,
      pauseReason: crawls.pauseReason,
      cancelledAt: crawls.cancelledAt,
      failureReason: crawls.failureReason,
    })
    .from(crawls)
    .where(eq(crawls.id, id));
  const row = rows[0];
  if (row === undefined) throw new Error(`no crawl row ${id}`);
  return row;
}

async function frontierRows(id: string): Promise<number> {
  const rows = await db.select({ n: sql<number>`count(*)::int` }).from(frontier).where(eq(frontier.crawlId, id));
  return rows[0]?.n ?? 0;
}

/** Poll the crawl through the surface until the predicate holds. */
async function until(
  what: string,
  id: string,
  predicate: (body: Record<string, unknown>) => boolean,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const body = await detail(id);
    if (predicate(body)) return body;
    if (Date.now() > deadline) throw new Error(`never happened: ${what} (last: ${String(body["status"])})`);
    await sleep(20);
  }
}

/** Start a crawl of the slow site over HTTP. */
async function start(maxPages = 400): Promise<{ id: string; queuePosition: number }> {
  const res = await call("POST", "/crawls", {
    body: { siteUrl: `${site}/`, maxPages, maxConcurrency: 1 },
  });
  if (res.status !== 202) throw new Error(`start: ${res.status} ${JSON.stringify(res.body)}`);
  const id = String(res.body["crawlId"]);
  createdCrawls.push(id);
  return { id, queuePosition: Number(res.body["queuePosition"]) };
}

/** A running crawl, and a second one waiting behind it in this server's queue. */
async function runningAndWaiting(): Promise<{ running: string; waiting: string }> {
  const a = await start();
  await until("the first crawl is running", a.id, (b) => b["status"] === "running");
  const b = await start();
  expect(b.queuePosition).toBe(1);
  expect((await stored(b.id)).status).toBe("queued");
  return { running: a.id, waiting: b.id };
}

/** Cancel a running crawl and wait for the loop to close it, so the runner is idle again. */
async function stopRunning(id: string): Promise<void> {
  const res = await cancel(id);
  expect([200, 202]).toContain(res.status);
  await until("the crawl closed", id, (b) => b["status"] !== "running" && b["status"] !== "queued");
}

/** A row nobody in this file's servers holds, in the shape a crawl of the slow site has. */
async function seedRow(
  status: string,
  extra: Partial<typeof crawls.$inferInsert> = {},
): Promise<string> {
  const id = `crawl_lifecycle_${randomUUID()}`;
  await db.insert(crawls).values({
    tenantId: LOCAL_TENANT,
    id,
    siteUrl: `${site}/`, hostKey: hostKeyOf(`${site}/`),
    config: {
      siteUrl: `${site}/`,
      maxPages: 3,
      maxDepth: 3,
      userAgent: "AriadneBot/0.1 (test)",
      perHostDelayMs: 0,
      maxConcurrency: 1,
      probeHosts: false,
    },
    rulesetVersion: "0.0.0-test",
    status,
    ...extra,
  });
  createdCrawls.push(id);
  return id;
}

/** A paused crawl with evidence to judge and render, and one URL still owed. */
async function seedPausedJudgeable(): Promise<string> {
  const id = await seedRow("paused", {
    pauseReason: "request",
    discovery: mkDiscovery(),
    pagesCrawled: 1,
    finishedAt: new Date(),
  });
  const url = `${site}/`;
  await db.insert(pages).values(
    mkPage({ id: `page_${randomUUID()}`, crawlId: id, url, urlNormalised: url, depth: 0, clickDepth: 0, discoveredVia: "seed" }),
  );
  await db.insert(frontier).values({ crawlId: id, url: `${site}/owed`, state: "pending", depth: 1, discoveredVia: "link" });
  return id;
}

beforeAll(async () => {
  db = createDb(databaseUrl());
  await runMigrations(db);
  exportDir = await mkdtemp(join(tmpdir(), "ariadne-lifecycle-export-"));
  renderDir = await mkdtemp(join(tmpdir(), "ariadne-lifecycle-render-"));

  // THE SLOW SITE. An endless tree: every page answers after PAGE_DELAY_MS and
  // links to ten more, so a crawl of it at concurrency 1 is still running
  // whenever a test needs it to be, and stops only when asked or at maxPages.
  siteServer = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (path === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\nAllow: /\n");
      return;
    }
    const m = /^\/p\/(\d+)$/.exec(path);
    if (path !== "/" && m === null) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    const n = m === null ? 0 : Number(m[1]);
    const links = Array.from({ length: 10 }, (_, i) => `<a href="/p/${n * 10 + i + 1}">p${n * 10 + i + 1}</a>`).join("");
    const timer = setTimeout(() => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html lang="en"><head><title>Slow page ${n}</title>` +
          `<meta name="description" content="a slow fixture page"></head>` +
          `<body><h1>Slow page ${n}</h1>${links}</body></html>`,
      );
    }, PAGE_DELAY_MS);
    res.on("close", () => clearTimeout(timer));
  });
  await new Promise<void>((r) => siteServer.listen(0, "127.0.0.1", () => r()));
  const address = siteServer.address();
  if (address === null || typeof address === "string") throw new Error("site server bound oddly");
  site = `http://127.0.0.1:${address.port}`;

  api = await newApi();

  mcp = createMcpServer({ db, config: { credentialKeys: TEST_CREDENTIAL_KEYS, maxApiRunsPerTenant: SUITE_TENANT_API_RUNS, tenant: LOCAL_TENANT, allowedDomains: [], exportDir, renderDir, log: () => {} } });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "ariadne-test-lifecycle", version: "0.0.1" });
  await mcp.connect(serverSide);
  await client.connect(clientSide);
}, 60_000);

async function newApi(): Promise<ApiServer> {
  const server = createApiServer({
    db,
    config: {
      credentialKeys: TEST_CREDENTIAL_KEYS, maxApiRunsPerTenant: SUITE_TENANT_API_RUNS,
      token: TOKEN,
      allowedDomains: ["127.0.0.1"],
      crawlDefaults: { allowPrivate: true, probeHosts: false, perHostDelayMs: 0 },
      exportDir,
      renderDir,
      log: (line) => serverLog.push(line),
    },
  });
  base = `http://127.0.0.1:${(await server.listen(0)).port}`;
  return server;
}

afterAll(async () => {
  await client.close();
  await mcp.close();
  await api.close();
  await closeFetchAgents();
  await new Promise<void>((r) => siteServer.close(() => r()));
  if (createdCrawls.length > 0) await db.delete(crawls).where(inArray(crawls.id, createdCrawls));
  await closeDb(db);
  await rm(exportDir, { recursive: true, force: true });
  await rm(renderDir, { recursive: true, force: true });
}, 60_000);

describe("the control table: queued", () => {
  // Review Focus 3.1: a pause takes the crawl out of THIS server's queue in the
  // same step that moves the row, so the runner cannot start it afterwards.
  it("pause on a queued crawl is immediate, takes it out of the queue, and it never starts", async () => {
    const { running, waiting } = await runningAndWaiting();

    const res = await pause(waiting);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ crawlId: waiting, status: "paused", controlRequested: null, immediate: true });
    expect(await stored(waiting)).toMatchObject({
      status: "paused",
      pauseReason: "request",
      controlRequest: null,
      cancelledAt: null,
    });
    expect((await detail(waiting))["queuePosition"]).toBeNull();

    // The crawl ahead of it ends, the runner goes looking for the next one, and
    // there is none.
    await stopRunning(running);
    await sleep(500);
    expect((await stored(waiting)).status).toBe("paused");
    expect(await frontierRows(waiting)).toBe(0);
    expect(serverLog.some((line) => line.includes(`crawl ${waiting} starting`))).toBe(false);
    expect(serverLog.some((line) => line.includes(`crawl ${waiting} resuming`))).toBe(false);
  }, 60_000);

  it("cancel on a queued crawl is immediate, final, and takes it out of the queue", async () => {
    const { running, waiting } = await runningAndWaiting();

    const res = await cancel(waiting);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ crawlId: waiting, status: "cancelled", controlRequested: null, immediate: true });
    const row = await stored(waiting);
    expect(row).toMatchObject({ status: "cancelled", pauseReason: null, controlRequest: null });
    expect(row.cancelledAt).not.toBeNull();
    expect((await detail(waiting))["queuePosition"]).toBeNull();

    await stopRunning(running);
    await sleep(500);
    expect((await stored(waiting)).status).toBe("cancelled");
    expect(await frontierRows(waiting)).toBe(0);
  }, 60_000);

  // Review Focus 3.2: a queued row this server does not hold is decided by the
  // compare-and-swap alone, and a runner that later reaches it skips it.
  it("an orphan queued crawl is paused by the CAS alone, and the queue runner skips it", async () => {
    const id = await seedRow("queued");
    const res = await pause(id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ crawlId: id, status: "paused", controlRequested: null, immediate: true });

    // The runner's own path, as if this server had held the crawl all along:
    // since 28b it runs a claimed crawl job, so the test claims one for the
    // row under a pin of its own (no other runner can take it) and hands it to
    // the service's runner path.
    const pinnedTo = `test-pin-${randomUUID()}`;
    await enqueueJob(db, { tenant: LOCAL_TENANT, crawlId: id, kind: "crawl", pinnedTo });
    const job = await claimNextJob(db, { instanceId: pinnedTo, kinds: ["crawl"], pinnedTo });
    if (job === null) throw new Error("the test's own crawl job was not claimable");
    const runner = api.service as unknown as {
      runQueued(job: ClaimedJob, signal: AbortSignal): Promise<void>;
    };
    await runner.runQueued(job, new AbortController().signal);
    expect(serverLog).toContain(`api: crawl ${id} left the queue state ('paused') before it ran; not started`);
    expect(await stored(id)).toMatchObject({ status: "paused", pauseReason: "request", failureReason: null });
    expect(await frontierRows(id)).toBe(0);

    // And the loop's claim, which is the runner's second line of defence.
    const lost = await resumeCrawl(db, id, { expectStatus: "queued" }).catch((e: unknown) => e);
    expect(lost).toBeInstanceOf(ClaimLostError);
    expect((lost as ClaimLostError).status).toBe("paused");
    expect((await stored(id)).status).toBe("paused");
  });
});

describe("the control table: running", () => {
  it("pause on a running crawl is a request (202); the loop closes it paused; then pause 409s and cancel is immediate", async () => {
    const a = await start();
    await until("running", a.id, (b) => b["status"] === "running");

    const res = await pause(a.id);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ crawlId: a.id, status: "running", controlRequested: "pause", immediate: false });

    await until("paused", a.id, (b) => b["status"] === "paused");
    expect(await stored(a.id)).toMatchObject({ status: "paused", pauseReason: "request", controlRequest: null });

    const again = await pause(a.id);
    expect(again.status).toBe(409);
    expect(String(again.body["error"])).toContain("already paused");

    const cancelled = await cancel(a.id);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toEqual({ crawlId: a.id, status: "cancelled", controlRequested: null, immediate: true });
    const row = await stored(a.id);
    expect(row).toMatchObject({ status: "cancelled", pauseReason: null, controlRequest: null });
    expect(row.cancelledAt).not.toBeNull();
  }, 60_000);

  it("cancel on a running crawl is a request (202); the loop closes it cancelled; then both 409", async () => {
    const a = await start();
    await until("running", a.id, (b) => b["status"] === "running");

    const res = await cancel(a.id);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ crawlId: a.id, status: "running", controlRequested: "cancel", immediate: false });

    await until("cancelled", a.id, (b) => b["status"] === "cancelled");
    for (const refused of [await pause(a.id), await cancel(a.id)]) {
      expect(refused.status).toBe(409);
      expect(String(refused.body["error"])).toContain("'cancelled'");
    }
  }, 60_000);

  // The rows with a request already pending, on a `running` row nobody holds:
  // the commands read and write the column, not this process's memory, so an
  // orphan is the deterministic way to stand in that state.
  it("with a pause pending: pause is 202 unchanged, cancel outranks it (202)", async () => {
    const id = await seedRow("running", { controlRequest: "pause" });
    const same = await pause(id);
    expect(same.status).toBe(202);
    expect(same.body).toEqual({ crawlId: id, status: "running", controlRequested: "pause", immediate: false });
    expect((await stored(id)).controlRequest).toBe("pause");

    const upgraded = await cancel(id);
    expect(upgraded.status).toBe(202);
    expect(upgraded.body).toEqual({ crawlId: id, status: "running", controlRequested: "cancel", immediate: false });
    expect((await stored(id)).controlRequest).toBe("cancel");
  });

  it("with a cancel pending: pause 409s, cancel is 202 unchanged", async () => {
    const id = await seedRow("running", { controlRequest: "cancel" });
    const refused = await pause(id);
    expect(refused.status).toBe(409);
    expect(String(refused.body["error"])).toContain("a cancel is already pending");
    expect((await stored(id)).controlRequest).toBe("cancel");

    const same = await cancel(id);
    expect(same.status).toBe(202);
    expect(same.body).toEqual({ crawlId: id, status: "running", controlRequested: "cancel", immediate: false });
    expect((await stored(id)).controlRequest).toBe("cancel");
  });
});

describe("the control table: settled", () => {
  it("finished, failed and cancelled crawls refuse both, naming the status", async () => {
    for (const status of ["finished", "failed", "cancelled"]) {
      const id = await seedRow(status, status === "cancelled" ? { cancelledAt: new Date() } : {});
      for (const res of [await pause(id), await cancel(id)]) {
        expect(res.status, `${status}`).toBe(409);
        expect(String(res.body["error"])).toContain(`'${status}'`);
      }
      expect((await stored(id)).status).toBe(status);
    }
  });

  it("404s a crawl nobody has, refuses a body, and checks the token", async () => {
    for (const verb of ["pause", "cancel"]) {
      expect((await call("POST", `/crawls/crawl_missing/${verb}`)).status).toBe(404);
      const id = await seedRow("queued");
      expect((await call("POST", `/crawls/${id}/${verb}`, { body: { now: true } })).status).toBe(400);
      expect((await call("POST", `/crawls/${id}/${verb}`, { token: null })).status).toBe(401);
      expect((await stored(id)).status).toBe("queued");
    }
  });
});

describe("crawl_resume around pause and cancel", () => {
  it("refuses a cancelled crawl: a cancel is final", async () => {
    const id = await seedRow("cancelled", { cancelledAt: new Date(), discovery: mkDiscovery() });
    await db.insert(frontier).values({ crawlId: id, url: `${site}/owed`, state: "pending", depth: 1, discoveredVia: "link" });
    const res = await resume(id);
    expect(res.status).toBe(409);
    expect(String(res.body["error"])).toContain("cancelled");
    expect(String(res.body["error"])).toContain("final");
    expect((await stored(id)).status).toBe("cancelled");
  });

  // A pause that landed while the crawl was still queued: it never ran, so it
  // owes the whole crawl, and resuming it must not be "nothing to resume".
  it("resumes a paused crawl: 202, queued, pause_reason cleared", async () => {
    const { running, waiting } = await runningAndWaiting();
    expect((await pause(waiting)).status).toBe(200);
    await stopRunning(running);

    const res = await resume(waiting);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ crawlId: waiting, status: "queued" });
    const row = await stored(waiting);
    expect(row.pauseReason).toBeNull();
    expect(["queued", "running"]).toContain(row.status);

    await until("it runs", waiting, (b) => b["status"] === "running");
    await stopRunning(waiting);
  }, 60_000);

  it("refuses resume and cancel while a rules run holds the crawl", async () => {
    const id = await seedPausedJudgeable();
    let release!: () => void;
    let entered!: () => void;
    const inFlight = new Promise<void>((r) => {
      entered = r;
    });
    gates.rules.hold = new Promise<void>((r) => {
      release = r;
    });
    gates.rules.entered = entered;
    const run = call("POST", `/crawls/${id}/rules`);
    try {
      await inFlight;
      const resumed = await resume(id);
      expect(resumed.status).toBe(409);
      expect(String(resumed.body["error"])).toContain("crawl_resume");
      expect(String(resumed.body["error"])).toContain("rules are running");
      const cancelled = await cancel(id);
      expect(cancelled.status).toBe(409);
      expect(String(cancelled.body["error"])).toContain("crawl_cancel");
      expect(String(cancelled.body["error"])).toContain("rules are running");
      expect((await stored(id)).status).toBe("paused");
    } finally {
      gates.rules.hold = null;
      gates.rules.entered = null;
      release();
    }
    expect((await run).status).toBe(200);
  }, 60_000);
});

describe("the render guard", () => {
  it("a second render, a cancel and a resume are refused while a render pass runs on a paused crawl", async () => {
    const id = await seedPausedJudgeable();
    let release!: () => void;
    let entered!: () => void;
    const inFlight = new Promise<void>((r) => {
      entered = r;
    });
    gates.render.hold = new Promise<void>((r) => {
      release = r;
    });
    gates.render.entered = entered;
    const first = call("POST", `/crawls/${id}/render`);
    try {
      await inFlight;
      const second = await call("POST", `/crawls/${id}/render`);
      expect(second.status).toBe(409);
      expect(String(second.body["error"])).toContain("a render pass is running");

      const cancelled = await cancel(id);
      expect(cancelled.status).toBe(409);
      expect(String(cancelled.body["error"])).toContain("crawl_cancel");
      expect(String(cancelled.body["error"])).toContain("a render pass is running");

      const resumed = await resume(id);
      expect(resumed.status).toBe(409);
      expect(String(resumed.body["error"])).toContain("a render pass is running");
      expect((await stored(id)).status).toBe("paused");
    } finally {
      gates.render.hold = null;
      gates.render.entered = null;
      release();
    }
    expect((await first).status).toBe(200);
    // Released: the next pass is not refused by a hold nobody has.
    const after = await cancel(id);
    expect(after.status).toBe(200);
  }, 120_000);
});

describe("a restart (gate clause 4)", () => {
  it("a paused crawl stays paused across a restart, nothing starts it, and crawl_resume finishes it", async () => {
    const a = await start(40);
    // `pagesCrawled` is written when a run closes; the frontier counts live.
    await until(
      "running with pages",
      a.id,
      (b) => b["status"] === "running" && (b["frontier"] as { done: number }).done >= 1,
    );
    expect((await pause(a.id)).status).toBe(202);
    await until("paused", a.id, (b) => b["status"] === "paused");
    const owed = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(frontier)
      .where(and(eq(frontier.crawlId, a.id), eq(frontier.state, "pending")));
    expect(owed[0]?.n ?? 0).toBeGreaterThan(0);

    await api.close();
    const restartedAt = serverLog.length;
    api = await newApi();

    await sleep(500);
    expect(serverLog.slice(restartedAt).filter((line) => line.includes(a.id))).toEqual([]);
    const after = await detail(a.id);
    expect(after["status"]).toBe("paused");
    expect(after["pauseReason"]).toBe("request");
    expect(after["queuePosition"]).toBeNull();

    const res = await resume(a.id);
    expect(res.status).toBe(202);
    const final = await until("finished", a.id, (b) => b["status"] === "finished", 60_000);
    expect(final["pauseReason"]).toBeNull();
    expect(final["pagesCrawled"]).toBe(40);
  }, 120_000);
});

describe("crawl_mark_failed", () => {
  it("clears a pending cancel on the running orphan it retires", async () => {
    const id = await seedRow("running", { controlRequest: "cancel" });
    const res = await call("POST", `/crawls/${id}/fail`);
    expect(res.status).toBe(200);
    expect(await stored(id)).toMatchObject({ status: "failed", controlRequest: null });
  });
});

describe("MCP: crawl_pause and crawl_cancel", () => {
  it("are on the tool list", () => {
    expect(TOOL_NAMES).toContain("crawl_pause");
    expect(TOOL_NAMES).toContain("crawl_cancel");
  });

  it("answer the bodies HTTP answers, for a queued crawl", async () => {
    const overMcp = await seedRow("queued");
    const overHttp = await seedRow("queued");
    const strip = (body: Record<string, unknown>): Record<string, unknown> => ({ ...body, crawlId: "<id>" });

    const mcpPause = await tool("crawl_pause", { crawlId: overMcp });
    const httpPause = await pause(overHttp);
    expect(mcpPause.isError).toBe(false);
    expect(mcpPause.body).toEqual({ crawlId: overMcp, status: "paused", controlRequested: null, immediate: true });
    expect(strip(mcpPause.body)).toEqual(strip(httpPause.body));

    const mcpAgain = await tool("crawl_pause", { crawlId: overMcp });
    const httpAgain = await pause(overHttp);
    expect(mcpAgain.isError).toBe(true);
    expect(httpAgain.status).toBe(409);
    expect(String(mcpAgain.body["error"]).replaceAll(overMcp, "<id>")).toBe(
      String(httpAgain.body["error"]).replaceAll(overHttp, "<id>"),
    );

    const mcpCancel = await tool("crawl_cancel", { crawlId: overMcp });
    const httpCancel = await cancel(overHttp);
    expect(mcpCancel.isError).toBe(false);
    expect(mcpCancel.body).toEqual({ crawlId: overMcp, status: "cancelled", controlRequested: null, immediate: true });
    expect(strip(mcpCancel.body)).toEqual(strip(httpCancel.body));
  });

  it("describe a request, not an outcome, and crawl_status / crawl_resume name paused and the cancel rule", async () => {
    const listed = await client.listTools();
    const text = (name: string): string => listed.tools.find((t) => t.name === name)?.description ?? "";
    for (const name of ["crawl_pause", "crawl_cancel"]) {
      expect(text(name), name).toContain("poll crawl_status");
    }
    expect(text("crawl_status")).toContain("paused");
    expect(text("crawl_resume")).toContain("paused");
    expect(text("crawl_resume")).toContain("final");
  });
});

/**
 * Controller Rulings 5 and 6 (pre-review): a resume never carries a pending
 * request into a queued row, and a paused crawl is always resumable.
 */
describe("crawl_resume: pending requests and paused epilogues (Rulings 5, 6)", () => {
  it("refuses a running orphan with a pending request, naming it, until crawl_mark_failed clears it", async () => {
    const id = await seedRow("running", { controlRequest: "cancel" });
    await db.insert(frontier).values({ crawlId: id, url: `${site}/`, state: "pending", depth: 0, discoveredVia: "seed" });

    const refused = await resume(id);
    expect(refused.status).toBe(409);
    expect(String(refused.body["error"])).toContain("'cancel'");
    expect(String(refused.body["error"])).toContain("crawl_mark_failed");
    expect(await stored(id)).toMatchObject({ status: "running", controlRequest: "cancel" });

    expect((await call("POST", `/crawls/${id}/fail`)).status).toBe(200);
    expect(await stored(id)).toMatchObject({ status: "failed", controlRequest: null });

    const res = await resume(id);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ crawlId: id, status: "queued" });
    await until("the resumed run closes", id, (b) => b["status"] !== "queued" && b["status"] !== "running");
  }, 60_000);

  // A pause in the epilogue: every page fetched, no resource row owed — and
  // still the known-404 probe was skipped. That is owed work no row counts.
  it("resumes a crawl paused in its epilogue with nothing pending, and the run takes the 404 probe", async () => {
    const id = await seedRow("paused", {
      pauseReason: "request",
      discovery: mkDiscovery(),
      pagesCrawled: 1,
      finishedAt: new Date(),
      notfoundProbe: { skipped: "crawl stopped (paused or cancelled) before the known-404 probe" },
    });
    const url = `${site}/`;
    await db.insert(frontier).values({ crawlId: id, url, state: "done", depth: 0, discoveredVia: "seed" });
    await db.insert(pages).values(
      mkPage({ id: `page_${randomUUID()}`, crawlId: id, url, urlNormalised: url, depth: 0, clickDepth: 0, discoveredVia: "seed" }),
    );

    const res = await resume(id);
    expect(res.status).toBe(202);
    const final = await until("finished", id, (b) => b["status"] === "finished");
    expect(final["pauseReason"]).toBeNull();

    const [row] = await db.select({ probe: crawls.notfoundProbe }).from(crawls).where(eq(crawls.id, id));
    const probe = row?.probe as Record<string, unknown> | null | undefined;
    expect(probe).toBeTruthy();
    expect(probe).not.toHaveProperty("skipped");
    expect(probe?.["statusCode"]).toBe(404);
  }, 60_000);
});

/** 27b T7: `crawl_config_set` around the queue, a pass in flight, and earned spacing. */
describe("crawl_config_set: the crawl part against a live server (27b T7)", () => {
  const setConfig = (id: string, body: unknown): Promise<Res> =>
    call("PATCH", `/crawls/${id}/config`, { body });

  it("409s on a running crawl, naming the status and whenPaused", async () => {
    const a = await start();
    await until("running", a.id, (b) => b["status"] === "running");
    const res = await setConfig(a.id, { crawl: { maxPages: 900 } });
    expect(res.status).toBe(409);
    expect(String(res.body["error"])).toContain("running");
    expect(String(res.body["error"])).toContain("whenPaused");
    await stopRunning(a.id);
  }, 60_000);

  it("a change made to a queued crawl applies when it starts", async () => {
    const { running, waiting } = await runningAndWaiting();
    const res = await setConfig(waiting, { crawl: { maxPages: 3 } });
    expect(res.status).toBe(200);
    expect((res.body["crawl"] as Record<string, unknown>)["maxPages"]).toBe(3);

    await stopRunning(running);
    const final = await until("the waiting crawl closed", waiting, (b) => b["status"] === "finished", 60_000);
    expect(Number(final["pagesCrawled"])).toBeLessThanOrEqual(3);
    expect(Number(final["pagesCrawled"])).toBeGreaterThan(0);
  }, 90_000);

  it("is refused while a render pass runs on the crawl, and writes nothing", async () => {
    const id = await seedPausedJudgeable();
    let release!: () => void;
    let entered!: () => void;
    const inFlight = new Promise<void>((r) => {
      entered = r;
    });
    gates.render.hold = new Promise<void>((r) => {
      release = r;
    });
    gates.render.entered = entered;
    const first = call("POST", `/crawls/${id}/render`);
    try {
      await inFlight;
      const res = await setConfig(id, { crawl: { maxPages: 900 } });
      expect(res.status).toBe(409);
      expect(String(res.body["error"])).toContain("crawl_config_set");
      expect(String(res.body["error"])).toContain("a render pass is running");
      const [row] = await db.select({ config: crawls.config }).from(crawls).where(eq(crawls.id, id));
      expect((row?.config as Record<string, unknown>)["maxPages"]).toBe(3);
      // A judgement-only patch is not a render pass's business.
      const judged = await setConfig(id, { judgement: { thresholds: { SLOW_MS: 900 } } });
      expect(judged.status).toBe(200);
    } finally {
      gates.render.hold = null;
      gates.render.entered = null;
      release();
    }
    expect((await first).status).toBe(200);
  }, 60_000);

  // REVIEW FOCUS 2 (rule 9). A pause and a config change never make the resumed
  // crawl faster than the spacing it earned: a site that answers 429 twice
  // earns 2000ms from a 500ms base, and lowering perHostDelayMs to the 250ms
  // floor afterwards must not undo it. The base is 500, not 0, because a base
  // below the floor cannot come over the wire (see the task report on
  // HostGate.restore and a zero base).
  describe("a resumed crawl keeps the spacing it earned", () => {
    let throttled: Server;
    let throttledSite: string;
    let hits429 = 0;
    const pageHits: number[] = [];

    beforeAll(async () => {
      throttled = createServer((req, res) => {
        const path = (req.url ?? "/").split("?")[0] ?? "/";
        if (path === "/robots.txt") {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("User-agent: *\nAllow: /\n");
          return;
        }
        if (hits429 < 2) {
          hits429 += 1;
          res.writeHead(429, { "content-type": "text/html", "retry-after": "0" });
          res.end("slow down");
          return;
        }
        pageHits.push(Date.now());
        const n = Number(/^\/p\/(\d+)$/.exec(path)?.[1] ?? 0);
        const links = Array.from({ length: 10 }, (_, i) => `<a href="/p/${n * 10 + i + 1}">x</a>`).join("");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html lang="en"><head><title>Throttled ${n}</title></head>` +
            `<body><h1>Throttled ${n}</h1>${links}</body></html>`,
        );
      });
      await new Promise<void>((r) => throttled.listen(0, "127.0.0.1", () => r()));
      const address = throttled.address();
      if (address === null || typeof address === "string") throw new Error("throttled site bound oddly");
      throttledSite = `http://127.0.0.1:${address.port}`;
    });

    afterAll(async () => {
      await new Promise<void>((r) => throttled.close(() => r()));
    });

    it("the first request gap after a resume is the earned spacing, not the new perHostDelayMs", async () => {
      const started = await call("POST", "/crawls", {
        body: { siteUrl: `${throttledSite}/`, maxPages: 400, maxConcurrency: 1, perHostDelayMs: 500 },
      });
      expect(started.status).toBe(202);
      const id = String(started.body["crawlId"]);
      createdCrawls.push(id);

      await until("two pages served", id, () => pageHits.length >= 2, 60_000);
      const paused = await pause(id);
      expect([200, 202]).toContain(paused.status);
      await until("paused", id, (b) => b["status"] === "paused", 60_000);

      const rows = await db
        .select({ spacing: crawls.hostSpacingMs, perHost: crawls.hostSpacingJsonb })
        .from(crawls)
        .where(eq(crawls.id, id));
      const earned = rows[0]?.spacing ?? 0;
      expect(earned).toBeGreaterThanOrEqual(1000);
      expect(rows[0]?.perHost).not.toBeNull();

      const set = await call("PATCH", `/crawls/${id}/config`, {
        body: { crawl: { perHostDelayMs: 250, maxConcurrency: 8 } },
      });
      expect(set.status).toBe(200);
      const [row] = await db.select({ config: crawls.config }).from(crawls).where(eq(crawls.id, id));
      expect(row?.config).toMatchObject({ perHostDelayMs: 250, maxConcurrency: 8 });

      const mark = pageHits.length;
      const resumed = await resume(id);
      expect(resumed.status).toBe(202);
      await until("three more pages served", id, () => pageHits.length >= mark + 3, 90_000);
      await stopRunning(id);

      const after = pageHits.slice(mark);
      expect(after.length).toBeGreaterThanOrEqual(2);
      const first = after[0] as number;
      const second = after[1] as number;
      // Timers wake a hair early; 50ms of slack, against a 250ms alternative.
      expect(second - first).toBeGreaterThanOrEqual(earned - 50);
    }, 120_000);
  });
});

describe("crawl_rules on a crawl that never ran (Ruling 11)", () => {
  it("refuses a crawl paused while queued and one cancelled while queued (409, never ran); neverFetched is null, not 0", async () => {
    const { running, waiting } = await runningAndWaiting();
    const other = await start();
    expect((await pause(waiting)).status).toBe(200);
    expect((await cancel(other.id)).status).toBe(200);
    await stopRunning(running);

    for (const id of [waiting, other.id]) {
      const status = id === waiting ? "paused" : "cancelled";
      const res = await call("POST", `/crawls/${id}/rules`);
      expect(res.status, status).toBe(409);
      expect(String(res.body["error"])).toContain(id);
      expect(String(res.body["error"])).toContain("never ran");
      expect(String(res.body["error"])).toContain(status);
      const mcpRes = await tool("crawl_rules", { crawlId: id });
      expect(mcpRes.isError).toBe(true);
      expect(String(mcpRes.body["error"])).toContain("never ran");
    }

    const neverRan = await detail(other.id);
    expect(neverRan["status"]).toBe("cancelled");
    expect(neverRan["neverFetched"]).toBeNull();

    // A crawl cancelled AFTER it ran keeps a count: it saw URLs it never fetched.
    const ran = await detail(running);
    expect(ran["status"]).toBe("cancelled");
    expect(typeof ran["neverFetched"]).toBe("number");
  }, 90_000);
});

describe("the rules guard claims before it reads (in-process TOCTOU)", () => {
  it("a crawl_resume issued while crawl_rules is between its read and its run is refused 409", async () => {
    const id = await seedPausedJudgeable();
    // The hold sits at the rules link's crawl read (its `beforeRead` seam): the
    // job is claimed, the status read still ahead — so a resume refused here
    // proves the claim comes first. Since 28c the read lives in the link, no
    // longer in a service method a test could spy on.
    let releaseRead!: () => void;
    gates.rulesRead.hold = new Promise<void>((r) => {
      releaseRead = r;
    });
    let enteredRead!: () => void;
    const reading = new Promise<void>((r) => {
      enteredRead = r;
    });
    gates.rulesRead.entered = enteredRead;
    const run = call("POST", `/crawls/${id}/rules`);
    try {
      await reading;
      const resumed = await resume(id);
      expect(resumed.status).toBe(409);
      expect(String(resumed.body["error"])).toContain("rules are running");
      expect((await stored(id)).status).toBe("paused");
    } finally {
      releaseRead();
      gates.rulesRead.hold = null;
      gates.rulesRead.entered = null;
    }
    expect((await run).status).toBe(200);
  }, 60_000);
});

describe("control refusals: wording and the column contract (27b final M1, M2)", () => {
  it("a settled crawl's refusal lists the statuses each command accepts", async () => {
    const id = await seedRow("finished");
    const paused = await pause(id);
    expect(paused.status).toBe(409);
    expect(String(paused.body["error"])).toContain("only a queued or running crawl can be paused");
    const cancelled = await cancel(id);
    expect(cancelled.status).toBe(409);
    expect(String(cancelled.body["error"])).toContain("only a queued, running or paused crawl can be cancelled");
  });

  it("pause on a paused row with no pause_reason is a contract violation (500 naming the crawl), not 'reason: null'", async () => {
    const id = await seedRow("paused", { pauseReason: null });
    const res = await pause(id);
    expect(res.status).toBe(500);
    expect(serverLog.some((line) => line.includes(id) && line.includes("pause_reason"))).toBe(true);
    expect((await stored(id)).status).toBe("paused");
  });

  it("GET /crawls/:id on a paused crawl reports pauseReason 'request' (ledger T1)", async () => {
    const id = await seedPausedJudgeable();
    const body = await detail(id);
    expect(body["status"]).toBe("paused");
    expect(body["pauseReason"]).toBe("request");
    expect(body["controlRequested"]).toBeNull();
    expect(body["cancelledAt"]).toBeNull();
  });
});

describe("crawl_config_set: an unchanged never key is no change (Ruling 12, 27b final M4)", () => {
  const setConfig = (id: string, body: unknown): Promise<Res> =>
    call("PATCH", `/crawls/${id}/config`, { body });
  /** A stored config every wire field of which passes its own schema, plus an operator-only key. */
  const storedConfig = (): Record<string, unknown> => ({
    siteUrl: `${site}/`,
    maxPages: 3,
    maxDepth: 3,
    userAgent: "AriadneBot/0.1 (test)",
    perHostDelayMs: 500,
    maxConcurrency: 1,
    probeHosts: false,
    maxResources: 1000,
  });

  it("accepts the whole crawl object from crawl_config_get with only maxPages changed, on a paused crawl", async () => {
    const id = await seedRow("paused", { pauseReason: "request", config: storedConfig() });
    const got = await call("GET", `/crawls/${id}/config`);
    expect(got.status).toBe(200);
    const crawl = { ...(got.body["crawl"] as Record<string, unknown>), maxPages: 9 };
    expect(crawl).toHaveProperty("siteUrl");
    expect(crawl).toHaveProperty("maxResources");

    const res = await setConfig(id, { crawl });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [row] = await db.select({ config: crawls.config }).from(crawls).where(eq(crawls.id, id));
    expect(row?.config).toMatchObject({ maxPages: 9, siteUrl: `${site}/`, maxResources: 1000 });
  });

  it("refuses a changed never key with the same 409 whatever the key order, on a running and a paused crawl", async () => {
    for (const status of ["running", "paused"]) {
      const id = await seedRow(status, {
        config: storedConfig(),
        ...(status === "paused" ? { pauseReason: "request" } : {}),
      });
      const other = `${site}/elsewhere`;
      const first = await setConfig(id, { crawl: { siteUrl: other, maxPages: 9 } });
      const last = await setConfig(id, { crawl: { maxPages: 9, siteUrl: other } });
      expect(first.status, status).toBe(409);
      expect(last.status, status).toBe(409);
      expect(String(first.body["error"])).toContain("never");
      expect(last.body).toEqual(first.body);
      const [row] = await db.select({ config: crawls.config }).from(crawls).where(eq(crawls.id, id));
      expect(row?.config).toMatchObject({ maxPages: 3, siteUrl: `${site}/` });
    }
  });

  it("still refuses a changed operator-only key", async () => {
    const id = await seedRow("paused", { pauseReason: "request", config: storedConfig() });
    const res = await setConfig(id, { crawl: { maxResources: 5, maxPages: 9 } });
    expect(res.status).toBe(400);
    expect(String(res.body["error"])).toContain("maxResources");
    const [row] = await db.select({ config: crawls.config }).from(crawls).where(eq(crawls.id, id));
    expect(row?.config).toMatchObject({ maxPages: 3, maxResources: 1000 });
  });
});

describe("crawl_config_set on a queued crawl the runner has already dequeued (27b final M8)", () => {
  it("is refused (409): it is starting now, and the change would not apply", async () => {
    const svc = api.service as unknown as { runQueued: (...args: unknown[]) => Promise<void> };
    const realRunQueued = svc.runQueued.bind(svc);
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let entered!: () => void;
    const dequeued = new Promise<void>((r) => {
      entered = r;
    });
    const spy = vi.spyOn(svc, "runQueued").mockImplementationOnce(async (...args: unknown[]) => {
      entered();
      await held;
      return await realRunQueued(...args);
    });
    let id: string | null = null;
    try {
      ({ id } = await start());
      await dequeued;
      expect((await stored(id)).status).toBe("queued");
      const res = await call("PATCH", `/crawls/${id}/config`, { body: { crawl: { maxPages: 3 } } });
      expect(res.status).toBe(409);
      expect(String(res.body["error"])).toContain(id);
      expect(String(res.body["error"])).toContain("starting");
      const [row] = await db.select({ config: crawls.config }).from(crawls).where(eq(crawls.id, id));
      expect((row?.config as Record<string, unknown>)["maxPages"]).toBe(400);
    } finally {
      release();
      spy.mockRestore();
    }
    await until("it runs", id, (b) => b["status"] === "running");
    await stopRunning(id);
  }, 60_000);
});

describe("crawl_config_set: the scope lists while paused (27c T9)", () => {
  const setConfig = (id: string, body: unknown): Promise<Res> =>
    call("PATCH", `/crawls/${id}/config`, { body });

  it("an exclude set on a paused crawl stamps scopeChangedAt, and the resumed run re-files what it now refuses", async () => {
    const { id } = await start(60);
    await until(
      "running with pages",
      id,
      (b) => b["status"] === "running" && (b["frontier"] as { done: number }).done >= 2,
    );
    expect((await pause(id)).status).toBe(202);
    await until("paused", id, (b) => b["status"] === "paused");
    // A URL the pause left pending, the last the loop would have reached.
    const [last] = await db
      .select({ url: frontier.url })
      .from(frontier)
      .where(and(eq(frontier.crawlId, id), eq(frontier.state, "pending")))
      .orderBy(desc(frontier.depth), desc(frontier.discoveredAt))
      .limit(1);
    if (last === undefined) throw new Error("the pause left nothing pending");
    const target = last.url;

    const got = await call("GET", `/crawls/${id}/config`);
    expect((got.body["crawl"] as Record<string, unknown>)["scopeChangedAt"]).toBeNull();
    expect((got.body["mutability"] as Record<string, unknown>)["scopeChangedAt"]).toBe("never");

    const before = Date.now();
    const set = await setConfig(id, { crawl: { exclude: [`${target}*`] } });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const stamped = (set.body["crawl"] as Record<string, unknown>)["scopeChangedAt"];
    expect(typeof stamped).toBe("string");
    expect(Date.parse(String(stamped))).toBeGreaterThanOrEqual(before - 1000);
    const [row] = await db.select({ at: crawls.scopeChangedAt }).from(crawls).where(eq(crawls.id, id));
    expect(row?.at?.toISOString()).toBe(stamped);
    // The same list again is no change, and the stamp stays.
    const again = await setConfig(id, { crawl: { exclude: [`${target}*`] } });
    expect((again.body["crawl"] as Record<string, unknown>)["scopeChangedAt"]).toBe(stamped);

    expect((await resume(id)).status).toBe(202);
    expect((await until("finished", id, (b) => b["status"] === "finished", 60_000))["status"]).toBe("finished");
    const [refiled] = await db
      .select({ fetchClass: pages.fetchClass, statusCode: pages.statusCode })
      .from(pages)
      .where(and(eq(pages.crawlId, id), eq(pages.url, target)));
    expect(refiled?.fetchClass).toBe("excluded");
    expect(refiled?.statusCode).toBeNull();
    const fetchedUnder = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(pages)
      .where(and(eq(pages.crawlId, id), sql`${pages.url} like ${`${target}%`}`, sql`${pages.fetchClass} <> 'excluded'`));
    expect(fetchedUnder[0]?.n).toBe(0);
  }, 120_000);

  it("an exclude on a running crawl is 409, and mode and urls are never", async () => {
    const { id } = await start();
    await until("running", id, (b) => b["status"] === "running");
    const running = await setConfig(id, { crawl: { exclude: [`${site}/p/9*`] } });
    expect(running.status).toBe(409);
    expect(String(running.body["error"])).toContain("whenPaused");
    await stopRunning(id);

    const paused = await seedRow("paused", { pauseReason: "request" });
    const mode = await setConfig(paused, { crawl: { mode: "list" } });
    expect(mode.status).toBe(409);
    expect(String(mode.body["error"])).toContain("(mutability: never)");
    const urls = await setConfig(paused, { crawl: { urls: [`${site}/p/1`] } });
    expect(urls.status).toBe(409);
    expect(String(urls.body["error"])).toContain("(mutability: never)");
    const [row] = await db.select({ config: crawls.config }).from(crawls).where(eq(crawls.id, paused));
    expect(row?.config).not.toHaveProperty("mode");
  }, 60_000);
});

describe("crawl_rules on a legacy crawl with pages and no discovery (27c T11)", () => {
  it("is 409 without claiming the crawl never ran, while a crawl with no pages keeps the never-ran sentence", async () => {
    const legacy = await seedRow("finished");
    const url = `${site}/`;
    await db.insert(pages).values(
      mkPage({ id: `page_${randomUUID()}`, crawlId: legacy, url, urlNormalised: url, depth: 0, clickDepth: 0, discoveredVia: "seed" }),
    );
    const res = await call("POST", `/crawls/${legacy}/rules`);
    expect(res.status).toBe(409);
    expect(String(res.body["error"])).toContain(legacy);
    expect(String(res.body["error"])).toContain("no discovery evidence");
    expect(String(res.body["error"])).not.toContain("never ran");

    const empty = await seedRow("cancelled");
    const refused = await call("POST", `/crawls/${empty}/rules`);
    expect(refused.status).toBe(409);
    expect(String(refused.body["error"])).toContain("it never ran");
  });
});

describe("crawl_config_set on a paused list crawl (27c final wave M14)", () => {
  it("refuses maxPages below the distinct list, as a start does, and takes one at or above it", async () => {
    const id = await seedRow("paused", {
      pauseReason: "request",
      config: {
        siteUrl: `${site}/`,
        maxPages: 10,
        maxDepth: 3,
        userAgent: "AriadneBot/0.1 (test)",
        perHostDelayMs: 0,
        maxConcurrency: 1,
        probeHosts: false,
        mode: "list",
        listUrlCount: 5,
      },
    });
    const low = await call("PATCH", `/crawls/${id}/config`, { body: { crawl: { maxPages: 4 } } });
    expect(low.status, JSON.stringify(low.body)).toBe(400);
    expect(low.body["code"]).toBe("VALIDATION");
    const error = String(low.body["error"]);
    expect(error).toContain("maxPages 4 is below the 5 distinct URLs this list crawl names");
    expect(error).toContain("every listed URL must end in a classified row");
    const [row] = await db.select({ config: crawls.config }).from(crawls).where(eq(crawls.id, id));
    expect(row?.config).toMatchObject({ maxPages: 10 });

    const ok = await call("PATCH", `/crawls/${id}/config`, { body: { crawl: { maxPages: 5 } } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });
});
