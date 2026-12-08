/**
 * The HTTP transport: `node:http`, a route table, and JSON in and out.
 *
 * There is no framework here on purpose (the phase plan's constraint). What a
 * framework would give us is what this file already is — six routes, one auth
 * check, one body reader and one error mapper — and what it would cost is a
 * dependency between an unattended agent and a database handle.
 *
 * The division of labour with `service.ts` is strict: **this file does routing,
 * authentication and serialisation, and nothing else.** It holds no SQL, makes
 * no policy decision, and does not know what a lease is. Every refusal it
 * writes is either its own (401, 405, 413, malformed JSON) or a `ServiceError`
 * whose code it maps to a status. When Task 4 mounts MCP over the same service,
 * nothing in this file is reused and nothing in it needs to be.
 *
 * ## The routes
 *
 *   POST /crawls                       accept a crawl (allowlist + URL policy) -> 202
 *   POST /schedules                    schedule a crawl (28c): `{crawl, cron, timezone,
 *                                      enabled?, render?}`, `crawl` a `POST /crawls` body -> 201
 *   GET  /schedules                    the tenant's schedules, newest first, paginated
 *   GET/PATCH/DELETE /schedules/:id    one schedule; PATCH takes the create keys, all optional
 *   GET  /schedules/:id/history        its fire and skip events, oldest first
 *   GET  /crawls                       list crawls, newest first, paginated.
 *                                      `?siteUrl=` narrows it to one site — the
 *                                      apex/www family, any scheme, any port
 *                                      (`listCrawls`) — which is the project
 *                                      history a date picker is built on
 *   GET  /crawls/:id                   one crawl: status, counts, frontier, timings,
 *                                      and `job` — the work item behind the
 *                                      status (`{kind, status, claimedBy?}`, 28b)
 *   GET  /crawls/:id/history           its lifecycle events, oldest first, paginated (28c)
 *   POST /crawls/:id/fail              close a crawl nobody is working
 *   POST /crawls/:id/resume            continue a crawl that stopped with work
 *                                      still owed — the same crawl, the same id,
 *                                      queued again. Answers `crawl_start`'s
 *                                      `{crawlId, status, queuePosition}` -> 202.
 *                                      A paused crawl resumes; a cancelled one
 *                                      is final and 409s. Optional body: the
 *                                      crawl's `requestHeaders` / `httpAuth` /
 *                                      `cookies`, which replace the stored
 *                                      copy; one that cannot be read is 409
 *                                      `CREDENTIALS_REQUIRED` until they are
 *   POST /crawls/:id/pause             pause a crawl. Queued: paused now -> 200.
 *                                      Running: requested of its loop -> 202.
 *                                      `{crawlId, status, controlRequested,
 *                                      immediate}`
 *   POST /crawls/:id/cancel            cancel a crawl, for good. Queued or
 *                                      paused: cancelled now -> 200. Running:
 *                                      requested -> 202. Same answer shape
 *   DELETE /crawls/:id?confirm=<id>    delete a crawl for good: every row and its
 *                                      files. `confirm` must repeat the id.
 *                                      `{crawlId, rows, files}` -> 200; 409
 *                                      while queued, running or busy
 *   POST /crawls/:id/render            run the render pass. No body: the engine
 *                                      selects. `{"urls": [...]}`: those pages
 *                                      instead, replacing the automatic
 *                                      selection for that pass. The crawl's
 *                                      credentials ride the same body, as on
 *                                      resume
 *   POST /crawls/:id/rules             run the rules
 *   GET  /crawls/:id/config            `{crawl, mutability, judgement, ...}`:
 *                                      the crawl's stored settings with each
 *                                      key's mutability, its judgement block,
 *                                      every overridable threshold, the last
 *                                      run's stamp and `judgementStale`
 *   PATCH /crawls/:id/config           `{crawl?: {...}, judgement?: {...}}`:
 *                                      `crawl` is new values for whenPaused
 *                                      settings (queued or paused crawls only;
 *                                      409 for a changed never field),
 *                                      `judgement` an RFC 7396 merge-patch of
 *                                      the block (null removes a key, except
 *                                      `findingCap`, where null is uncapped).
 *                                      One transaction; 409 while the rules
 *                                      (or, for `crawl`, a render pass) run
 *   GET  /crawls/:id/issues            findings grouped by rule (the triage view).
 *                                      A group's `count` is the rows the rule
 *                                      wrote; `truncated` + `total`|`atLeast`
 *                                      appear when the rule capped its listing,
 *                                      and their absence means the count is the
 *                                      whole number (see `listIssues`). The
 *                                      crawl's judgement is applied: each group
 *                                      carries `type` / `priority` after its
 *                                      overrides, a disabled rule's group is
 *                                      left out and named in `disabledRules`,
 *                                      and `judgementStale` says whether the
 *                                      judgement moved since the last rules run
 *   GET  /crawls/:id/issues/:rule/urls one rule's findings as a table:
 *                                      `{columns, items, nextCursor}`, each row
 *                                      the four standard columns plus the rule's
 *                                      own evidence. 409 for a rule the crawl's
 *                                      judgement disables (so is /inlinks)
 *   GET  /crawls/:id/issues/:rule/inlinks the links that point at what the three
 *                                      target rules found (links.broken-internal,
 *                                      links.to-server-error,
 *                                      robots.blocks-internal-urls) — Source,
 *                                      Destination, Anchor, Status Code. 404 for
 *                                      any other rule: it has no inlinks report
 *   GET  /crawls/:id/overview/issues   the Issues Overview: one row per rule with
 *                                      the crawl's judgement applied, `?includeZero=true`
 *                                      adds the rules that found nothing. 409 on a
 *                                      crawl no rules run has judged
 *   GET  /crawls/:id/overview/crawl    the Crawl Overview: sectioned counts that
 *                                      describe the crawl, with what it could not
 *                                      measure named in `notMeasured`; answered on
 *                                      an unjudged crawl too
 *   GET  /crawls/:id/metrics           the measured numbers, with their copy
 *   GET  /crawls/:id/metrics/:metricId one metric as a table: {metricId, title,
 *                                      explanation, howToFix, summary, columns,
 *                                      rows, note?} — the same numbers shaped by
 *                                      the metric's own declaration
 *   GET  /crawls/:id/pages             the crawled pages, slim and filtered
 *   GET  /crawls/:id/structured-data   one row per page with structured data or
 *                                      a parse/microdata error: formats, types,
 *                                      top-level nodes and their properties,
 *                                      warningCount / infoCount.
 *                                      `?pageType=&format=`.
 *                                      409 on a crawl no rules run has judged,
 *                                      or one judged before the validation
 *                                      derivation existed (re-run the rules)
 *   GET  /crawls/:id/anchors-by-target one row per page with internal inlinks:
 *                                      inlinks, distinctAnchors, the top 5
 *                                      normalised anchor texts, emptyAnchors,
 *                                      nonDescriptiveAnchors, genericShare
 *                                      (all counted in distinct source pages).
 *                                      `?pageType=`. 409 on a crawl no rules run
 *                                      has judged, or one judged before link
 *                                      counts existed (re-run the rules)
 *   GET  /crawls/:id/robots            the site's robots.txt as this crawl read it
 *   GET  /config/schema                the crawl-start body as JSON Schema draft
 *                                      2020-12 — each field's description,
 *                                      default and `x-ariadne-mutable`, the
 *                                      overridable thresholds with their bounds
 *                                      — and the `rulesetVersion` it names
 *                                      rules from
 *   POST /config/validate              a dry run of `POST /crawls`: always 200
 *                                      with `{valid, errors: [{path, code,
 *                                      message}], effective}`. The same checks,
 *                                      allowlist and URL policy included, and no
 *                                      DNS lookup; only a non-JSON body is 400
 *   GET  /rules                        the rule catalog: every rule with its
 *                                      client-facing copy. `?crawlId=` joins
 *                                      one crawl's fired state onto it —
 *                                      `{count}` on a judged crawl (0 is a real
 *                                      value) and `null` on one nobody judged.
 *                                      `atLeast: true` beside a count means the
 *                                      rule capped its listing, so the count is
 *                                      a floor and the magnitude is on the
 *                                      issues route. `measuresOnly: true` marks
 *                                      a metric rule, whose 0 is structural —
 *                                      it measures rather than finds and writes
 *                                      no issues at all (see `RuleFired`).
 *                                      Every finding rule carries `type` and
 *                                      `priority`; with `?crawlId=` they are the
 *                                      crawl's, `disabled: true` marks a rule
 *                                      its judgement disables, the copy renders
 *                                      from the thresholds it was judged with,
 *                                      and `thresholds` + `judgementStale` ride
 *                                      the answer (see `RulesCatalog`)
 *   GET  /crawls/:id/export            write a dataset to disk, answer with the
 *                                      path. `?format=csv&view=` STREAMS instead:
 *                                      `text/csv`, chunked, one of six spreadsheet
 *                                      views (issues, issue_urls, internal_urls,
 *                                      links_to_4xx, anchor_texts, redirects),
 *                                      read through a keyset cursor so the
 *                                      35k-row link views cost O(batch) at both
 *                                      ends. This is the download behind a
 *                                      dashboard's bulk-export block: the bytes
 *                                      are the file, nothing is written here,
 *                                      and every refusal happens before the
 *                                      first of them (see `sendCsv`)
 *   GET  /compare                      two crawls of one site, rule by rule:
 *                                      counts on both sides plus new/resolved/
 *                                      persisting. `comparable: false` with
 *                                      `caveats` when the two were judged by
 *                                      different rulesets or under different
 *                                      finding caps — a statement, never a
 *                                      refusal. Refused for two different sites
 *                                      and for a crawl nobody judged
 *   GET  /compare/urls                 the URLs behind one of those three counts,
 *                                      paginated — the counts are on the summary
 *                                      and the URLs are only here (obligation 1)
 *   GET  /diff                         the same pair page by page: per stored field,
 *                                      how many common URLs changed and how many
 *                                      could not be compared (never "unchanged").
 *                                      Integer thresholds are query parameters and
 *                                      echoed. Refused as /compare is
 *   GET  /diff/urls                    the URLs behind one of those counts, paginated,
 *                                      with the value on each side: field (a diff
 *                                      field, added or removed), state (changed |
 *                                      notComparable), the same thresholds
 *
 * ## What a caller can never be told
 *
 * A response body carries facts and copy: crawl ids, statuses, counts, the
 * accepted field names, URL-policy reasons — never a key the caller sent (27d:
 * an unknown one is named by its position). It never carries a stack, a
 * file path, a database URL or an internal hostname (Talos obligation 6). An
 * error this file does not recognise becomes `{error: "internal error",
 * correlationId}` and the detail goes to the server log under that id — so an
 * operator can find it and a tenant cannot read it.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

import type { Db } from "../db/client.js";
import type { ApiServerConfig } from "./config.js";
import { checkBearer } from "./auth.js";
import { DIFF_THRESHOLD_SPECS } from "./crawl-diff.js";
import { serveOps } from "../ops/serve.js";
import { parseTenant, type TenantId } from "../tenant.js";
import { refusalBody, unknownQueryParameterMessage } from "./errors.js";
import { detailOf } from "../errors.js";
import {
  ApiService,
  ServiceError,
  parseRenderCrawlInput,
  parseResumeCrawlInput,
  type CsvStream,
  type ServiceErrorCode,
} from "./service.js";

/**
 * Largest request body this server will read, on every route but two.
 *
 * Every other route's body is a small JSON object, so this is two orders of
 * magnitude of headroom and still a bound. It is enforced while reading and
 * nothing past it is ever held: an authenticated caller must not be able to
 * make the server buffer megabytes (the same discipline as the fetch layer's
 * `MAX_BODY`).
 */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * The cap on `POST /crawls` and `POST /config/validate` (Phase 27c): a list
 * crawl carries up to `LIST_MAX_URLS` (10,000) URLs, which is up to about
 * 1 MiB of JSON. Also on the three routes that re-supply a crawl's
 * credentials — `POST /crawls/:id/resume`, `POST /crawls/:id/render` and
 * `PATCH /crawls/:id/config` (27c T9 fix 1): a maximal set (20 headers and 50
 * cookies of up to 1 KiB each, plus Basic auth) is about 74 KB, past
 * `MAX_BODY_BYTES`, and a crawl started with one must be resumable over HTTP
 * when its stored copy cannot be read. A route opts in with `Route.maxBodyBytes`; every other
 * route keeps `MAX_BODY_BYTES`.
 */
export const LARGE_BODY_BYTES = 1024 * 1024;

/**
 * How much of an oversized body is drained — read and thrown away — so the
 * caller can be TOLD it was too large: this many times the route's own cap.
 *
 * Destroying the socket the moment the cap trips is the tempting version and it
 * is wrong: the client is still writing, so it sees a reset instead of the 413
 * and learns nothing about why. Draining a bounded amount buys a real answer at
 * a bounded cost, because the drained bytes are counted and discarded, never
 * buffered. Past this ceiling the caller is not making a mistake, and the
 * socket goes.
 */
const DRAIN_FACTOR = 16;

const STATUS_FOR: Record<ServiceErrorCode, number> = {
  VALIDATION: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  // A conflict with the crawl's state like any other 409; the body's `code`
  // is what tells the two apart (27c Deviation 10).
  CREDENTIALS_REQUIRED: 409,
  // 28b: another crawl or render pass holds the crawl's host — a conflict
  // with the world's state, and `code` says which one.
  HOST_BUSY: 409,
  // 28a: no tenant named, or a tenant that is not a valid key — both 400.
  TENANT_REQUIRED: 400,
  INVALID_TENANT: 400,
  // 29f: this process is at its synchronous-run limit (ARIADNE_API_MAX_RUNS) —
  // the server, not the request, is the reason; `Retry-After` says when.
  SERVER_BUSY: 503,
  // 29f: the calling tenant is at its run limit (ARIADNE_TENANT_MAX_API_RUNS):
  // too many requests of its own; `Retry-After` says when.
  TENANT_BUSY: 429,
};

export interface CreateApiServerOpts {
  db: Db;
  config: ApiServerConfig;
}

export interface ApiServer {
  /** The shared query/command layer. The MCP transport will mount the same one. */
  service: ApiService;
  server: Server;
  /** Resolves with the address actually bound — port 0 gives an ephemeral one. */
  listen(port?: number, host?: string): Promise<{ port: number; host: string }>;
  /** Stop listening, then stop the crawl queue. Safe to call twice. */
  close(): Promise<void>;
}

type Segment = string | { param: string };

interface RequestCtx {
  /**
   * The caller's tenant, from `X-Ariadne-Tenant`, parsed before routing. Every
   * crawl-facing service call is made with it; nothing here defaults it.
   */
  tenant: TenantId;
  params: Record<string, string>;
  query: URLSearchParams;
  /** The parsed JSON body, or `undefined` when the request carried none. */
  body: unknown;
}

/**
 * What a handler answers with: a JSON value, or a CSV stream.
 *
 * The second exists because one route on this surface does not fit "serialise a
 * value and send it". A bulk export is a download — Talos proxies these bytes
 * to a browser — and the whole point of the view is that the file is never in
 * memory at either end (hard rule 3). A `csv` reply hands this file a validated,
 * unread stream; `sendCsv` writes it record by record with backpressure.
 *
 * The csv arm carries NO status, and the absence is the point: a stream that
 * reached this file has already been validated, so its status is 200 and there
 * is no second value for a handler to pass and this file to ignore. Everything
 * that could have been another status was refused before the stream existed.
 */
type Reply = { status: number; body: unknown } | { csv: CsvStream };

interface Route {
  method: string;
  pattern: Segment[];
  /**
   * Every query parameter this route accepts — a CLOSED list, checked before
   * the handler runs.
   *
   * The crawl-start schema's discipline, applied to the other half of the
   * request. A filter the server does not know is not a harmless extra: a
   * caller who writes `?serverity=critical` gets an unfiltered listing and
   * reads it as "these are the critical findings", which is a wrong answer
   * delivered as a 200. The unknown name is refused instead, and the refusal
   * names the accepted set so the typo is one round trip from fixed.
   */
  query: readonly string[];
  /** This route's body cap, when it is not `MAX_BODY_BYTES` (`LARGE_BODY_BYTES`, 27c). */
  maxBodyBytes?: number;
  handler: (service: ApiService, ctx: RequestCtx) => Promise<Reply>;
}

/** Every listing takes these; each route names its own filters alongside. */
const PAGINATION_PARAMS = ["limit", "cursor"] as const;

/**
 * The routes served BEFORE the bearer and tenant checks (28b T6): an
 * orchestrator's probe and a metrics scraper hold neither the API token nor a
 * tenant. This list is the sentinel's global set for them
 * (test/api/tenant-isolation.test.ts `GLOBAL_ROUTES`), not an ad-hoc bypass;
 * `routeSignatures()` includes them. `/metrics` has its own bearer
 * (`ARIADNE_METRICS_TOKEN`), checked in src/ops/serve.ts.
 */
export const PRE_AUTH_ROUTES: ReadonlyArray<{ method: "GET"; path: "/healthz" | "/readyz" | "/metrics" }> = [
  { method: "GET", path: "/healthz" },
  { method: "GET", path: "/readyz" },
  { method: "GET", path: "/metrics" },
];

export function createApiServer({ db, config }: CreateApiServerOpts): ApiServer {
  const service = new ApiService(db, config);
  const log = config.log ?? ((line: string) => console.error(line));
  const routes = buildRoutes();

  const server = createServer((req, res) => {
    handle(req, res, service, config, routes, log, db).catch((error: unknown) => {
      // The handler's own catch covers everything a request can do; reaching
      // here means the response machinery itself failed. Say so loudly rather
      // than leaving the socket open.
      log(`api: handler rejected outside the request scope — ${detailOf(error)}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
      else res.destroy();
    });
  });

  return {
    service,
    server,
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          const address = server.address();
          if (address === null || typeof address === "string") {
            reject(new Error("api: server bound to a non-TCP address"));
            return;
          }
          resolve({ port: address.port, host: address.address });
        });
      });
    },
    async close() {
      // The listener first, so nothing new is accepted, then the queue — whose
      // close aborts the crawl in flight and waits for it to record itself.
      await new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
      server.closeAllConnections();
      await service.close();
    },
  };
}

/**
 * Every route as `{method, path}` with params rendered `:name` — the sentinel's
 * enumeration (test/api/tenant-isolation.test.ts), so a route added to
 * `buildRoutes` without a tenancy case there fails CI.
 */
export function routeSignatures(): ReadonlyArray<{ method: string; path: string }> {
  return [
    ...PRE_AUTH_ROUTES.map((route) => ({ method: route.method as string, path: route.path as string })),
    ...buildRoutes().map((route) => ({
      method: route.method,
      path: `/${route.pattern.map((seg) => (typeof seg === "string" ? seg : `:${seg.param}`)).join("/")}`,
    })),
  ];
}

function buildRoutes(): Route[] {
  const id: Segment = { param: "id" };
  return [
    {
      method: "POST",
      pattern: ["crawls"],
      query: [],
      // A list crawl's URLs (27c).
      maxBodyBytes: LARGE_BODY_BYTES,
      // The body as it arrived: `startCrawl` parses it with the one schema
      // both transports share (src/api/config-schema.ts).
      handler: async (service, ctx) => ({
        status: 202,
        body: await service.startCrawl(ctx.tenant, ctx.body),
      }),
    },
    {
      method: "GET",
      pattern: ["config", "schema"],
      query: [],
      handler: async (service, ctx) => {
        noBody(ctx);
        return { status: 200, body: service.configSchema() };
      },
    },
    {
      method: "POST",
      pattern: ["config", "validate"],
      query: [],
      // The dry run of `POST /crawls` takes the same bodies.
      maxBodyBytes: LARGE_BODY_BYTES,
      // ALWAYS 200: an invalid body is the answer this route exists to give,
      // `{valid: false, errors}`, not a refusal of the request. Only a body
      // that is not JSON at all is a 400, and that is `handle`'s, before here.
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.validateConfig(ctx.body),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls"],
      query: ["siteUrl", ...PAGINATION_PARAMS],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.listCrawls(ctx.tenant, {
          ...optionalString(ctx.query, "siteUrl"),
          ...optionalNumber(ctx.query, "limit"),
          ...optionalString(ctx.query, "cursor"),
        }),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls", id],
      query: [],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.getCrawl(ctx.tenant, param(ctx, "id")),
      }),
    },
    {
      method: "POST",
      pattern: ["crawls", id, "fail"],
      query: [],
      handler: async (service, ctx) => {
        noBody(ctx);
        return { status: 200, body: await service.markCrawlFailed(ctx.tenant, param(ctx, "id")) };
      },
    },
    {
      method: "POST",
      pattern: ["crawls", id, "resume"],
      query: [],
      // The crawl's credentials ride this body (see `LARGE_BODY_BYTES`).
      maxBodyBytes: LARGE_BODY_BYTES,
      // 202, not 200, and for `POST /crawls`'s reason: the crawl is ACCEPTED
      // here and runs later. A 200 would say the work is done. The body is
      // optional: the crawl's credentials, re-supplied when its stored copy cannot be read (27c, 28b);
      // `parseResumeCrawlInput` refuses any other field rather than ignoring it.
      handler: async (service, ctx) => ({
        status: 202,
        body: await service.resumeCrawl(ctx.tenant, param(ctx, "id"), parseResumeCrawlInput(ctx.body)),
      }),
    },
    {
      method: "POST",
      pattern: ["crawls", id, "pause"],
      query: [],
      // 200 when the row has already moved (`immediate`), 202 when the request
      // is recorded for a running crawl's loop to act on: the same line
      // between "done" and "accepted" the routes above draw.
      handler: async (service, ctx) => {
        noBody(ctx);
        const out = await service.pauseCrawl(ctx.tenant, param(ctx, "id"));
        return { status: out.immediate ? 200 : 202, body: out };
      },
    },
    {
      method: "POST",
      pattern: ["crawls", id, "cancel"],
      query: [],
      handler: async (service, ctx) => {
        noBody(ctx);
        const out = await service.cancelCrawl(ctx.tenant, param(ctx, "id"));
        return { status: out.immediate ? 200 : 202, body: out };
      },
    },
    {
      method: "DELETE",
      pattern: ["crawls", id],
      query: ["confirm"],
      handler: async (service, ctx) => {
        noBody(ctx);
        return {
          status: 200,
          body: await service.deleteCrawl(ctx.tenant, param(ctx, "id"), ctx.query.get("confirm") ?? undefined),
        };
      },
    },
    {
      method: "POST",
      pattern: ["crawls", id, "render"],
      query: [],
      // The crawl's credentials ride this body (see `LARGE_BODY_BYTES`).
      maxBodyBytes: LARGE_BODY_BYTES,
      // The one POST here that takes an OPTIONAL body: no body is the automatic
      // pass this route has always run, `{"urls": [...]}` names the pages
      // instead. `parseRenderCrawlInput` refuses an unknown field rather than
      // ignoring it, for `noBody`'s reason — a caller who mistyped the field
      // would otherwise get a 200 describing a selection they did not ask for.
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.renderCrawl(ctx.tenant, param(ctx, "id"), parseRenderCrawlInput(ctx.body)),
      }),
    },
    {
      method: "POST",
      pattern: ["crawls", id, "rules"],
      query: [],
      handler: async (service, ctx) => {
        noBody(ctx);
        return { status: 200, body: await service.runRulesForCrawl(ctx.tenant, param(ctx, "id")) };
      },
    },
    {
      // A crawl's lifecycle events, oldest first (28c): `{items, nextCursor}`.
      method: "GET",
      pattern: ["crawls", id, "history"],
      query: PAGINATION_PARAMS,
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.crawlHistory(ctx.tenant, param(ctx, "id"), {
          ...optionalNumber(ctx.query, "limit"),
          ...optionalString(ctx.query, "cursor"),
        }),
      }),
    },
    {
      // A schedule (28c): `crawl` is a `crawl_start` body, so the list a list
      // crawl names and its credentials ride this body (see `LARGE_BODY_BYTES`).
      method: "POST",
      pattern: ["schedules"],
      query: [],
      maxBodyBytes: LARGE_BODY_BYTES,
      handler: async (service, ctx) => ({
        status: 201,
        body: await service.createSchedule(ctx.tenant, ctx.body),
      }),
    },
    {
      method: "GET",
      pattern: ["schedules"],
      query: PAGINATION_PARAMS,
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.listSchedules(ctx.tenant, {
          ...optionalNumber(ctx.query, "limit"),
          ...optionalString(ctx.query, "cursor"),
        }),
      }),
    },
    {
      method: "GET",
      pattern: ["schedules", id],
      query: [],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.getSchedule(ctx.tenant, param(ctx, "id")),
      }),
    },
    {
      method: "PATCH",
      pattern: ["schedules", id],
      query: [],
      maxBodyBytes: LARGE_BODY_BYTES,
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.updateSchedule(ctx.tenant, param(ctx, "id"), ctx.body),
      }),
    },
    {
      method: "DELETE",
      pattern: ["schedules", id],
      query: [],
      handler: async (service, ctx) => {
        noBody(ctx);
        return { status: 200, body: await service.deleteSchedule(ctx.tenant, param(ctx, "id")) };
      },
    },
    {
      method: "GET",
      pattern: ["schedules", id, "history"],
      query: PAGINATION_PARAMS,
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.scheduleHistory(ctx.tenant, param(ctx, "id"), {
          ...optionalNumber(ctx.query, "limit"),
          ...optionalString(ctx.query, "cursor"),
        }),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls", id, "config"],
      query: [],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.getCrawlConfig(ctx.tenant, param(ctx, "id")),
      }),
    },
    {
      method: "PATCH",
      pattern: ["crawls", id, "config"],
      query: [],
      // The crawl's credentials ride this body (see `LARGE_BODY_BYTES`).
      maxBodyBytes: LARGE_BODY_BYTES,
      // The body is the patch, validated whole by the service: a missing body,
      // a key other than `crawl` and `judgement`, or a block the ruleset cannot apply is a
      // 400 naming what was wrong, and nothing is written.
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.setCrawlConfig(ctx.tenant, param(ctx, "id"), ctx.body),
      }),
    },
    // THE QUERY SURFACE. Every one of these is a GET whose whole body is
    // `{items, nextCursor}` — one pagination shape, so an agent that learns to
    // follow a cursor once can follow every listing here. The filters are read
    // off the query string and handed to the service AS STRINGS: this file does
    // not know what a severity is, and validation belongs where the answer does
    // (an unknown value is a 400 naming the field, never an empty page).
    {
      method: "GET",
      pattern: ["crawls", id, "issues"],
      query: ["severity", "checkId", "ruleId", "category", "pageType", ...PAGINATION_PARAMS],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.listIssues(ctx.tenant, param(ctx, "id"), {
          ...optionalString(ctx.query, "severity"),
          ...optionalString(ctx.query, "checkId"),
          ...optionalString(ctx.query, "ruleId"),
          ...optionalString(ctx.query, "category"),
          ...optionalString(ctx.query, "pageType"),
          ...optionalNumber(ctx.query, "limit"),
          ...optionalString(ctx.query, "cursor"),
        }),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls", id, "issues", { param: "ruleId" }, "urls"],
      query: PAGINATION_PARAMS,
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.listIssueUrls(ctx.tenant, param(ctx, "id"), param(ctx, "ruleId"), {
          ...optionalNumber(ctx.query, "limit"),
          ...optionalString(ctx.query, "cursor"),
        }),
      }),
    },
    // THE COMPANION INLINKS REPORT, for the three rules that report a TARGET
    // the site links to. Every other rule reports the page itself and is
    // refused here with a 404 naming the three that are not — never an empty page, which
    // would read as "nothing links to it" (see `listIssueInlinks`).
    {
      method: "GET",
      pattern: ["crawls", id, "issues", { param: "ruleId" }, "inlinks"],
      query: PAGINATION_PARAMS,
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.listIssueInlinks(ctx.tenant, param(ctx, "id"), param(ctx, "ruleId"), {
          ...optionalNumber(ctx.query, "limit"),
          ...optionalString(ctx.query, "cursor"),
        }),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls", id, "metrics"],
      query: ["metricId", "scope", "scopeValue", ...PAGINATION_PARAMS],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.listMetrics(ctx.tenant, param(ctx, "id"), {
          ...optionalString(ctx.query, "metricId"),
          ...optionalString(ctx.query, "scope"),
          ...optionalString(ctx.query, "scopeValue"),
          ...optionalNumber(ctx.query, "limit"),
          ...optionalString(ctx.query, "cursor"),
        }),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls", id, "overview", "issues"],
      query: ["includeZero"],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.issuesOverview(ctx.tenant, param(ctx, "id"), {
          ...optionalBoolean(ctx.query, "includeZero"),
        }),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls", id, "overview", "crawl"],
      query: [],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.crawlOverview(ctx.tenant, param(ctx, "id")),
      }),
    },
    // ONE METRIC AS A TABLE. `/metrics` is the raw rows an agent quotes;
    // this is the same numbers shaped into the header and rows a client DRAWS,
    // by the metric's own declaration rather than by the client's guess at its
    // shape. The metric is a path segment and not a filter because it is the
    // resource: there is no table of all the metrics at once, and an unknown id
    // here is a 404 rather than the 400 the `/metrics?metricId=` filter gives.
    {
      method: "GET",
      pattern: ["crawls", id, "metrics", { param: "metricId" }],
      query: [],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.metricTable(ctx.tenant, param(ctx, "id"), param(ctx, "metricId")),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls", id, "pages"],
      query: [
        "pageType",
        "statusCode",
        "indexable",
        "rendered",
        "fetchClass",
        "discoveredVia",
        ...PAGINATION_PARAMS,
      ],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.listPages(ctx.tenant, param(ctx, "id"), {
          ...optionalString(ctx.query, "pageType"),
          ...optionalNumber(ctx.query, "statusCode"),
          ...optionalBoolean(ctx.query, "indexable"),
          ...optionalBoolean(ctx.query, "rendered"),
          ...optionalString(ctx.query, "fetchClass"),
          ...optionalString(ctx.query, "discoveredVia"),
          ...optionalNumber(ctx.query, "limit"),
          ...optionalString(ctx.query, "cursor"),
        }),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls", id, "structured-data"],
      query: ["pageType", "format", ...PAGINATION_PARAMS],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.listStructuredData(ctx.tenant, param(ctx, "id"), {
          ...optionalString(ctx.query, "pageType"),
          ...optionalString(ctx.query, "format"),
          ...optionalNumber(ctx.query, "limit"),
          ...optionalString(ctx.query, "cursor"),
        }),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls", id, "anchors-by-target"],
      query: ["pageType", ...PAGINATION_PARAMS],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.listAnchorsByTarget(ctx.tenant, param(ctx, "id"), {
          ...optionalString(ctx.query, "pageType"),
          ...optionalNumber(ctx.query, "limit"),
          ...optionalString(ctx.query, "cursor"),
        }),
      }),
    },
    // THE ONE ROUTE THAT IS NOT UNDER A CRAWL. The catalog is a property of the
    // ruleset, and a crawl is an optional projection onto it — which is why
    // `crawlId` is a query parameter here rather than a path segment: without
    // one there is a complete, useful answer (the checklist skeleton), and a
    // path that required an id would have no way to ask for it.
    {
      method: "GET",
      pattern: ["rules"],
      query: ["crawlId"],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.rulesCatalog(ctx.tenant, { ...optionalString(ctx.query, "crawlId") }),
      }),
    },
    // THE OTHER TWO ROUTES THAT ARE NOT UNDER A CRAWL, and for a stronger
    // reason than the catalog's: a comparison belongs to TWO crawls and neither
    // owns it. `/crawls/:base/compare/:head` would make one of them the subject
    // and hide the other in a trailing segment; both ids are query parameters
    // here because both are equal halves of the question. They are REQUIRED —
    // `requiredString` refuses a missing one by name, rather than letting
    // `assertCrawl` answer "no such crawl ''", which names the wrong problem.
    {
      method: "GET",
      pattern: ["compare"],
      query: ["baseCrawlId", "headCrawlId"],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.compareCrawls(
          ctx.tenant,
          requiredString(ctx.query, "baseCrawlId"),
          requiredString(ctx.query, "headCrawlId"),
        ),
      }),
    },
    {
      method: "GET",
      pattern: ["diff"],
      query: ["baseCrawlId", "headCrawlId", ...Object.keys(DIFF_THRESHOLD_SPECS)],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.crawlDiff(
          ctx.tenant,
          requiredString(ctx.query, "baseCrawlId"),
          requiredString(ctx.query, "headCrawlId"),
          {
            ...optionalNumber(ctx.query, "wordCountChangePct"),
            ...optionalNumber(ctx.query, "inlinksChangePct"),
            ...optionalNumber(ctx.query, "inlinksChangeMin"),
            ...optionalNumber(ctx.query, "linkScoreChangePoints"),
          },
        ),
      }),
    },
    {
      method: "GET",
      pattern: ["diff", "urls"],
      query: [
        "baseCrawlId", "headCrawlId", "field", "state",
        ...Object.keys(DIFF_THRESHOLD_SPECS), ...PAGINATION_PARAMS,
      ],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.listDiffUrls(
          ctx.tenant,
          requiredString(ctx.query, "baseCrawlId"),
          requiredString(ctx.query, "headCrawlId"),
          requiredString(ctx.query, "field"),
          {
            ...optionalString(ctx.query, "state"),
            ...optionalNumber(ctx.query, "wordCountChangePct"),
            ...optionalNumber(ctx.query, "inlinksChangePct"),
            ...optionalNumber(ctx.query, "inlinksChangeMin"),
            ...optionalNumber(ctx.query, "linkScoreChangePoints"),
            ...optionalNumber(ctx.query, "limit"),
            ...optionalString(ctx.query, "cursor"),
          },
        ),
      }),
    },
    {
      method: "GET",
      pattern: ["compare", "urls"],
      query: ["baseCrawlId", "headCrawlId", "ruleId", "set", ...PAGINATION_PARAMS],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.listCompareUrls(
          ctx.tenant,
          requiredString(ctx.query, "baseCrawlId"),
          requiredString(ctx.query, "headCrawlId"),
          requiredString(ctx.query, "ruleId"),
          requiredString(ctx.query, "set"),
          {
            ...optionalNumber(ctx.query, "limit"),
            ...optionalString(ctx.query, "cursor"),
          },
        ),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls", id, "robots"],
      query: [],
      handler: async (service, ctx) => ({
        status: 200,
        body: await service.getRobots(ctx.tenant, param(ctx, "id")),
      }),
    },
    {
      method: "GET",
      pattern: ["crawls", id, "export"],
      query: ["dataset", "format", "view", "ruleId", "metricId"],
      handler: async (service, ctx) => {
        const opts = {
          ...optionalString(ctx.query, "dataset"),
          ...optionalString(ctx.query, "format"),
          ...optionalString(ctx.query, "view"),
          ...optionalString(ctx.query, "ruleId"),
          ...optionalString(ctx.query, "metricId"),
        };
        // `format=csv` STREAMS; every other format writes a file and answers
        // with its path. The branch is on the caller's word rather than on a
        // service verdict because the two answers have different response
        // shapes — and a format this server does not know still reaches the
        // service, which is what refuses it by name.
        if (ctx.query.get("format") === "csv") {
          return { csv: await service.prepareCsvExport(ctx.tenant, param(ctx, "id"), opts) };
        }
        return { status: 200, body: await service.exportCrawl(ctx.tenant, param(ctx, "id"), opts) };
      },
    },
  ];
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  service: ApiService,
  config: ApiServerConfig,
  routes: Route[],
  log: (line: string) => void,
  db: Db,
): Promise<void> {
  // THE PRE-AUTH ROUTES FIRST (`PRE_AUTH_ROUTES`): health and metrics answer
  // with no API token and no tenant. Only an exact GET of one of the three;
  // everything else, a POST to /healthz included, takes the checks below.
  if (await serveOps(req, res, { db, metricsToken: config.metricsToken, log })) return;

  // AUTH SECOND, before routing and before the body is read. An unauthenticated
  // caller must not be able to learn which routes exist (a 404 would say so),
  // nor to make the server read 64KB off the wire.
  const auth = checkBearer(req.headers.authorization, config.token);
  if (!auth.ok) {
    res.setHeader("www-authenticate", 'Bearer realm="ariadne"');
    sendJson(res, 401, { error: auth.error });
    // Discard whatever body came with it. `resume()` reads and drops — it never
    // buffers — so a refused request costs no memory, and the connection stays
    // usable rather than being reset under a client that is still writing.
    // This is the same reasoning as the 413 drain; see `DRAIN_FACTOR`.
    req.resume();
    return;
  }

  // THE TENANT SECOND: after the token (an unauthenticated caller learns
  // nothing, this included) and before routing, so every route — an unknown
  // one too — is refused the same way without one. No default: a request that
  // names no tenant owns no crawl. Refused like the 401, body drained unread.
  let tenant: TenantId;
  try {
    tenant = tenantOf(req.headers["x-ariadne-tenant"]);
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    sendRefusal(res, error);
    req.resume();
    return;
  }

  const method = (req.method ?? "GET").toUpperCase();
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://ariadne.invalid");
  } catch {
    sendJson(res, 400, { error: "request target is not a URL" });
    req.resume();
    return;
  }

  let segments: string[];
  try {
    segments = url.pathname
      .split("/")
      .filter((s) => s !== "")
      .map((s) => decodeURIComponent(s));
  } catch {
    sendJson(res, 400, { error: "request path is not valid percent-encoding" });
    req.resume();
    return;
  }

  const matches = routes
    .map((route) => ({ route, params: matchPattern(route.pattern, segments) }))
    .filter((m): m is { route: Route; params: Record<string, string> } => m.params !== null);

  if (matches.length === 0) {
    sendJson(res, 404, { error: `no route for ${method} /${segments.map(clip).join("/")}` });
    req.resume();
    return;
  }
  const chosen = matches.find((m) => m.route.method === method);
  if (chosen === undefined) {
    const allowed = [...new Set(matches.map((m) => m.route.method))].sort();
    res.setHeader("allow", allowed.join(", "));
    sendJson(res, 405, {
      error: `${method} is not allowed here (allowed: ${allowed.join(", ")})`,
    });
    req.resume();
    return;
  }

  let body: unknown;
  const maxBodyBytes = chosen.route.maxBodyBytes ?? MAX_BODY_BYTES;
  try {
    body = await readJsonBody(req, maxBodyBytes);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      // The socket is gone only in the abusive case (past the drain ceiling);
      // there is nobody left to tell, and saying so into a dead socket would
      // be an unhandled write error rather than a message.
      if (!res.destroyed) {
        sendJson(res, 413, { error: `request body exceeds ${maxBodyBytes} bytes` });
      }
      return;
    }
    if (error instanceof BadJson) {
      sendJson(res, 400, { error: "request body is not valid JSON" });
      return;
    }
    throw error;
  }

  try {
    checkQuery(url.searchParams, chosen.route.query);
    const reply = await chosen.route.handler(service, {
      tenant,
      params: chosen.params,
      query: url.searchParams,
      body,
    });
    if ("csv" in reply) await sendCsv(res, reply.csv, log);
    else sendJson(res, reply.status, reply.body);
  } catch (error) {
    if (error instanceof ServiceError) {
      sendRefusal(res, error);
      return;
    }
    // Everything else is a defect of ours. The caller gets an id; the log gets
    // the stack. Nothing about the inside of this process crosses the wire.
    const correlationId = randomUUID();
    log(
      `api: 500 ${correlationId} ${method} ${url.pathname} — ${detailOf(error)}`,
    );
    sendJson(res, 500, { error: "internal error", correlationId });
  }
}

/**
 * The `X-Ariadne-Tenant` header as a tenant. Node folds a header sent twice
 * into one comma-joined value, which the pattern refuses (`INVALID_TENANT`): two
 * tenants is not one of them. An array never arrives for this header, and is
 * refused the same way rather than picked from.
 */
function tenantOf(header: string | string[] | undefined): TenantId {
  if (Array.isArray(header)) {
    throw new ServiceError("INVALID_TENANT", "exactly one X-Ariadne-Tenant header is allowed");
  }
  return parseTenant(header);
}

function matchPattern(pattern: Segment[], segments: string[]): Record<string, string> | null {
  if (pattern.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i += 1) {
    const expected = pattern[i];
    const actual = segments[i];
    if (expected === undefined || actual === undefined) return null;
    if (typeof expected === "string") {
      if (expected !== actual) return null;
      continue;
    }
    if (actual === "") return null;
    params[expected.param] = actual;
  }
  return params;
}

function param(ctx: RequestCtx, name: string): string {
  const value = ctx.params[name];
  if (value === undefined) {
    // A route matched with a parameter this handler asks for: the table and the
    // handler have diverged, which is a defect, not a request problem.
    throw new Error(`api: route parameter '${name}' is missing from a matched route`);
  }
  return value;
}

/**
 * A query string this route understands, or a 400 naming the first unknown
 * parameter's position (and counting the rest).
 *
 * The same argument as `noBody` and as the crawl-start schema's unknown-field
 * refusal, made about the third place a request can carry an instruction. An
 * ignored `?serverity=critical` is worse than an ignored body: the caller gets
 * a 200 full of rows and believes they are the critical ones.
 *
 * Named by its POSITION among the parameters as sent (a repeated name counts
 * each time), never quoted (27d spec §4): a query string is where an API key
 * pasted as `?sk_live_…` lands.
 */
function checkQuery(query: URLSearchParams, allowed: readonly string[]): void {
  const names = [...query.keys()];
  const first = names.findIndex((name) => !allowed.includes(name));
  if (first === -1) return;
  const others = names.slice(first + 1).filter((name) => !allowed.includes(name)).length;
  throw new ServiceError(
    "VALIDATION",
    unknownQueryParameterMessage(first + 1, names[first] as string, allowed, others),
  );
}

/**
 * Routes that take no body refuse one rather than ignoring it. A caller who
 * sent `{"force": true}` to `/fail` believes something happened; silence would
 * let them keep believing it.
 */
function noBody(ctx: RequestCtx): void {
  if (ctx.body !== undefined) {
    throw new ServiceError("VALIDATION", "this route takes no request body");
  }
}

function optionalNumber(query: URLSearchParams, name: string): Record<string, number> {
  const raw = query.get(name);
  if (raw === null) return {};
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new ServiceError("VALIDATION", `query parameter '${name}' is not a number`);
  }
  return { [name]: value };
}

function optionalString(query: URLSearchParams, name: string): Record<string, string> {
  const raw = query.get(name);
  return raw === null ? {} : { [name]: raw };
}

/**
 * A query parameter the route cannot answer without — absent OR empty is a 400
 * naming it.
 *
 * Empty counts as absent on purpose. `?baseCrawlId=` is a caller who built the
 * URL from a variable that was not set, and passing `""` down would produce a
 * 404 about a crawl called nothing — a refusal that names the wrong problem and
 * sends them looking for a missing crawl instead of a missing value.
 */
function requiredString(query: URLSearchParams, name: string): string {
  const raw = query.get(name);
  if (raw === null || raw === "") {
    throw new ServiceError("VALIDATION", `this route requires a non-empty '${name}' parameter`);
  }
  return raw;
}

/**
 * A boolean query parameter, spelled `true` or `false` and nothing else.
 *
 * NOT truthiness. `indexable=1`, `indexable=yes` and `indexable=no` would all
 * be *something* under a permissive reading, and the third would silently mean
 * `true` — a filter that returns the opposite of what was asked for. Two
 * spellings, and everything else is a 400 naming the parameter.
 */
function optionalBoolean(query: URLSearchParams, name: string): Record<string, boolean> {
  const raw = query.get(name);
  if (raw === null) return {};
  if (raw !== "true" && raw !== "false") {
    throw new ServiceError(
      "VALIDATION",
      `query parameter '${name}' must be 'true' or 'false', got '${clip(raw)}'`,
    );
  }
  return { [name]: raw === "true" };
}

class BodyTooLarge extends Error {}
class BadJson extends Error {}

/**
 * Read the request body, bounded, and parse it as JSON.
 *
 * `undefined` for an empty body, which the routes distinguish from `null` (a
 * caller who literally sent `null` gets "must be a JSON object", not silence).
 * The cap is enforced as bytes arrive: past it the buffer is released and the
 * rest is drained rather than held, so the refusal costs a count and not the
 * memory it refuses. See `DRAIN_FACTOR` for where even that stops.
 */
async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  let chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) {
      if (!tooLarge) {
        tooLarge = true;
        chunks = []; // release what was buffered before the cap tripped
      }
      if (size > DRAIN_FACTOR * maxBytes) {
        req.destroy();
        throw new BodyTooLarge();
      }
      continue;
    }
    chunks.push(buf);
  }
  if (tooLarge) throw new BodyTooLarge();
  if (size === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new BadJson();
  }
}

/**
 * Stream a CSV export: `text/csv`, record by record, no Content-Length.
 *
 * NO CONTENT-LENGTH, and that absence is the contract rather than an omission.
 * A length is a number the server can only know by having produced the whole
 * file first, which for a 35,145-row anchor view is precisely the buffer hard
 * rule 3 forbids. Chunked transfer lets the first records reach the client
 * while the database is still being read, which is what makes the memory cost
 * O(batch) end to end rather than only inside this process.
 *
 * ## When it fails mid-file
 *
 * The status line is long gone by then, so there is no 500 left to send. The
 * connection is DESTROYED instead: a client sees a truncated chunked response —
 * an error to every HTTP client there is — rather than a file that ends early
 * and looks complete. A short CSV read as the whole export is exactly the
 * silent failure hard rule 7 exists to prevent, and it would be a client
 * concluding their site has fewer broken links than it does. The detail goes to
 * the log, as a 500's would (Talos obligation 6).
 *
 * ## When the CLIENT fails mid-file
 *
 * The other half of the same minute, and the one that used to be fatal. A tab
 * closed, a `curl | head`, a proxy that stopped reading: the response's socket
 * goes away and emits `close` — never `drain`, and never `error`. A bare
 * `once(res, "drain")` therefore waited on a promise nothing could settle, and
 * the `for await` over `csv.records()` stayed suspended for the life of the
 * process, holding the reader and the batch it had in hand. `drainOrGone` waits
 * on all three events instead and says which arrived; a client that is gone ends
 * the loop, which is what finalises the generator and releases the read.
 */
async function sendCsv(res: ServerResponse, csv: CsvStream, log: (line: string) => void): Promise<void> {
  res.writeHead(200, {
    "content-type": "text/csv; charset=utf-8",
    // The filename is built from the crawl id and the view — the caller's own
    // words — and carries no path: an export is saved as what it is.
    "content-disposition": `attachment; filename="${csv.filename}"`,
    "cache-control": "no-store",
  });
  // Records handed to the socket, header included — what the log reports, and
  // the only measure of how far an abandoned export got.
  let written = 0;
  // How many of those records the socket refused to take at once, so this loop
  // waited on `drainOrGone`. Reported beside the record count because it is the
  // difference between the two ways an export ends early: a zero says the
  // client left between records, and any other number says the wedge's own
  // branch — the one that used to hang for ever — is where it ended. A test
  // cannot see that from the record count alone.
  let waits = 0;
  try {
    for await (const record of csv.records()) {
      // Backpressure: a slow client slows the database reader instead of
      // filling this process with pending writes. A client that has LEFT stops
      // it altogether — checked between records for the export that fits in the
      // socket buffers, and inside the wait for the one that does not.
      let stillThere: boolean;
      if (res.destroyed) {
        stillThere = false;
      } else if (res.write(record)) {
        stillThere = true;
      } else {
        waits += 1;
        stillThere = await drainOrGone(res);
      }
      if (!stillThere) {
        // Rule 7, on the quiet side of it: an export that ended early is an
        // outcome, and an outcome the operator cannot see is a silent one. The
        // same shape as the failure line below, because it answers the same
        // question — which export, and how far did it get.
        const correlationId = randomUUID();
        log(
          `api: csv export abandoned by the client ${correlationId} ${csv.view} ` +
            `after ${written} records, ${waits} backpressure waits`,
        );
        res.destroy();
        return;
      }
      written += 1;
    }
    res.end();
  } catch (error) {
    const correlationId = randomUUID();
    log(`api: csv export failed mid-stream ${correlationId} ${csv.view} — ${detailOf(error)}`);
    res.destroy();
  }
}

/**
 * Wait out one backpressure pause: `true` if the client drained, `false` if it
 * is gone.
 *
 * THE LISTENERS ARE REMOVED ON EVERY OUTCOME, and that is not tidiness. This is
 * called once per stalled record on a stream that can run to 35,145 rows, so a
 * handler left attached per call is an O(records) structure on a response —
 * hard rule 6 in miniature, and `MaxListenersExceededWarning` long before it
 * mattered.
 *
 * `error` counts as gone rather than being thrown on: the caller's answer to
 * both is the same (stop reading, destroy, say so), and a rejection here would
 * be reported as the export having failed when the client is simply not there.
 */
function drainOrGone(res: ServerResponse): Promise<boolean> {
  // Already over — `close` fired before this was called, so no event is coming.
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const settle = (stillThere: boolean): void => {
      res.removeListener("drain", onDrain);
      res.removeListener("close", onGone);
      res.removeListener("error", onGone);
      resolve(stillThere);
    };
    const onDrain = (): void => settle(true);
    const onGone = (): void => settle(false);
    res.on("drain", onDrain);
    res.on("close", onGone);
    res.on("error", onGone);
  });
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = Buffer.from(`${JSON.stringify(body)}\n`, "utf8");
  res.writeHead(status, {
    ...extraHeaders,
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.length),
    // Crawl status changes under the reader; nothing here is cacheable.
    "cache-control": "no-store",
  });
  res.end(payload);
}

/**
 * A `ServiceError` as the caller reads it: its status, `{error, code}` and —
 * when the error says when to ask again (`SERVER_BUSY`, `TENANT_BUSY`) —
 * `retryAfterSeconds` in the body and the same number as `Retry-After`.
 */
function sendRefusal(res: ServerResponse, error: ServiceError): void {
  sendJson(
    res,
    STATUS_FOR[error.code],
    refusalBody(error),
    error.retryAfterSeconds === undefined ? {} : { "retry-after": String(error.retryAfterSeconds) },
  );
}

/** Bound a caller's own path segment before it is echoed in a 404. */
function clip(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "");
  return cleaned.length > 60 ? `${cleaned.slice(0, 57)}...` : cleaned;
}
