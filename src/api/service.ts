/**
 * The service layer: every question the agent surface can ask, answered once.
 *
 * This module is transport-neutral by construction — plain arguments in, plain
 * data out, typed errors — because it has two callers. `src/api/http.ts` is
 * routing and serialisation over it; `src/api/mcp.ts` is a second transport
 * over the SAME functions, not over the HTTP routes. Nothing here
 * knows about status codes, headers, JSON text or MCP tool shapes: it raises
 * `ServiceError` with a code, and each transport maps that code to whatever its
 * protocol calls a refusal.
 *
 * It is also the only place in the API layer where SQL lives (the plan's rule).
 * A route that needs a number asks a method here; it does not reach for a table.
 *
 * ## The crawl queue, and what a restart means (Phase 28b)
 *
 * A crawl is started by `POST /crawls`, which must answer immediately with an
 * id — so the `crawls` row is created **when the crawl is accepted**, in status
 * `queued`, and the run happens later. The run is a `crawl` job in the `jobs`
 * table (src/worker/jobs.ts), written in the transaction that writes the row,
 * so the work is as durable as the crawl: a job, its crawl, its config and its
 * ruleset stamp, all in the database.
 *
 * WHO RUNS IT is `ServiceConfig.crawlRunner`:
 *
 *  - `"in-process"` (the default; the local MCP server and every test): this
 *    service owns a `JobRunner`, one crawl at a time, and pins the crawl jobs
 *    it accepts to its own instance. It runs only those — exactly the pre-28b
 *    contract "only crawls enqueued by this process are run by it" — so two
 *    services over one database never run each other's crawls.
 *  - `"workers"` (the API server, Task 5): jobs are unpinned and the service
 *    runs none; any worker claims them (`FOR UPDATE SKIP LOCKED`).
 *
 * `queuePosition` is read from the jobs, not from memory: 0 while the crawl's
 * job is running, `1 + n` while it waits behind `n` crawl jobs of its runner's
 * pool, null when no crawl job held by a LIVE process exists — a `queued` row
 * from before 28b, one whose job was abandoned, or one whose job belongs to a
 * process that stopped or died, which nobody will run: `crawl_resume`
 * continues it, `crawl_mark_failed` retires it.
 *
 * **Liveness decides "held" (Ruling R10).** Every process heartbeats its
 * `instances` row; `close()` marks it stopped. A job counts as somebody's work
 * only while that instance is live (not stopped, a heartbeat within
 * `timing.deadAfter`) — an unpinned queued job belongs to the worker pool and
 * always counts.
 *
 * **Restart.** A queued crawl's job outlives the process that accepted it. An
 * unpinned job is claimed by whichever worker is up next. A crawl job pinned
 * to an in-process service that stopped stays queued and pinned (the
 * `close()` log line names it), held by nobody: `crawl_resume` from any server
 * adopts it (abandons the orphan job and queues a fresh one, stamped with its
 * own code's versions, for itself). Before 28b it was stranded.
 *
 * A crawl left `running` by a killed process is the other half of the same
 * story: `markCrawlFailed`, whose lease test is the one the render driver uses
 * to tell a live crawl from a dead one, and from Task 4 the reaper.
 *
 * **A paused crawl is not queued work (27b).** `crawl_pause` on a queued crawl
 * moves the row to `paused` and abandons its queued job in one transaction; on
 * a running crawl it asks the loop, through `crawls.control_request`, to stop.
 * A graceful shutdown (`close()`) is a pause too: the crawl in flight closes
 * `paused` with reason `shutdown`, its frontier intact, and its job abandoned.
 * A runner that claimed a crawl at the instant it was paused finds the row no
 * longer `queued` (`ClaimLostError`) and writes nothing. `crawl_resume`
 * continues a paused crawl, and only that. `crawl_cancel` ends a crawl for
 * good: `cancelled` is final, and resume refuses it.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { join as joinPath, resolve as resolvePath, sep as pathSep } from "node:path";
import { PassThrough, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { createGzip } from "node:zlib";
import { and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { crawls, frontier, issues, jobs, pages, schedules } from "../db/schema.js";
import { deleteCrawlFiles, deleteCrawlRows } from "./crawl-delete.js";
import {
  CRAWL_DEFAULTS,
  parseStoredConfig,
  storableConfig,
  storedCredentialShape,
  validateCrawlConfig,
  type CrawlConfig,
  type CrawlMode,
} from "../crawl/loop.js";
import {
  CrawlIdentityError,
  resolveCrawlIdentity,
  type CrawlIdentity,
} from "../crawl/user-agents.js";
import {
  credentialFieldError,
  describeShape,
  redactedCredentials,
  redactionMarkerError,
  shapeOf,
  type CrawlCredentials,
  type CredentialShape,
} from "../crawl/credentials.js";
import {
  assertRetentionDays,
  CredentialVault,
  DEFAULT_CREDENTIAL_RETENTION_DAYS,
} from "../crawl/credential-vault.js";
import {
  matchesPattern,
  patternFamilyError,
  scopeVerdict,
  type CrawlScope,
} from "../crawl/url-scope.js";
import { DISCOVERED_VIA, frontierCounts, type FrontierCounts } from "../crawl/frontier.js";
import { FETCH_CLASSES, type FetchClass } from "../crawl/fetch-page.js";
import {
  readControlRequest,
  readPauseReason,
  setControlRequest,
  type ControlRequest,
  type PauseReason,
} from "../crawl/control.js";
// The resource vocabulary this surface reads, imported rather than spelled out:
// the one `fetch_reason` literal a surface may read (a constant this repository
// defines, never a sentence somebody could reword) and the two `fetch_class`
// members the coverage aggregate names. See `resourceCoverage`.
import {
  RESOURCE_CAP_REASON,
  RESOURCE_OK_CLASS,
  RESOURCE_ROBOTS_DENIED_CLASS,
  RESOURCE_ROBOTS_UNREACHABLE_CLASS,
} from "../crawl/resources/fetch-resources.js";
// The recheck vocabulary, imported from the two modules that WRITE it rather
// than spelled out here: the cap reason the pass stamps on a row it never got
// to (`RESOURCE_CAP_REASON`'s twin), and the set of second-observation classes
// the rule pair calls "the site answered, and not with a 5xx". See
// `recheckCoverage`.
import { RECHECK_CAP_REASON, RECHECK_CLASSES } from "../crawl/recheck/recheck-server-errors.js";
import { throttleRecordOf, type HostThrottle } from "../crawl/politeness.js";
import {
  readStoredPlatform,
  type Platform,
  type StoredPlatformProfile,
} from "../crawl/platform.js";
import { NO_RESPONSE, NO_RESPONSE_ANSWERED, RECHECK_CLEARED } from "../rules/page/status.js";
import {
  refuseLiveCrawl,
  RENDER_HTML_DIR,
  type RenderPassSummary,
} from "../crawl/render/run-render.js";
import { insertCrawl, type ChainRender, type StoredConfig } from "../crawl/insert-crawl.js";
import {
  busySentences,
  enqueueJob,
  abandonOrphanJob,
  JobBusyError,
  latestJobOf,
  liveJobOf,
  queuePositionOf,
  settleCrawlJob,
  withPinnedJob,
  type ClaimedJob,
  type JobKind,
  type JobStatus,
  type Writer,
} from "../worker/jobs.js";
import { heartbeat, registerInstance, stopInstance } from "../worker/instance.js";
import { DEFAULT_API_MAX_RUNS, DEFAULT_TENANT_MAX_API_RUNS } from "../db/pool-budget.js";
import { BUSY_RETRY_AFTER_SECONDS, RunSlots } from "./run-slots.js";
import { timingWith, type Timing } from "../worker/timing.js";
import { JobRunner } from "../worker/runner.js";
import { crawlJobExecutor, storedCredentialsOf } from "../worker/crawl-job.js";
import { chainJobExecutor } from "../worker/chain-job.js";
import {
  checkRenderUrlList,
  credentialsFor,
  mapRenderPassError,
  parseRobots,
  runRenderLink,
} from "../crawl/render/render-link.js";
import { rulesWhileLive, runRulesLink } from "../rules/rules-link.js";
import {
  hostProbeStarts,
  hostnameSpellings,
  isSameOrigin,
  normalizeUrl,
} from "../crawl/parse/url-utils.js";
import { isUrlAllowed } from "../crawl/url-policy.js";
import { buildRegistry } from "../rules/index.js";
import { RULESET_VERSION, type Registry } from "../rules/registry/registry.js";
import {
  metricTableColumns,
  metricTableOrder,
  metricTableSummary,
  shapeMetricTable,
  type MetricCell,
  type MetricColumn,
  type MetricSummaryValue,
  type StoredMetricRow,
} from "../rules/registry/metric-table.js";
import {
  METRIC_SCOPES,
  type AnyRule,
  type IssueType,
  type Priority,
  type RuleCategory,
  type RuleColumn,
  type Severity,
} from "../rules/registry/types.js";
import {
  JudgementError,
  OVERRIDABLE_THRESHOLDS,
  effectiveThresholds,
  parseJudgement,
  readStoredJudgement,
  type JudgedWith,
  type JudgementBlock,
  type ThresholdName,
} from "../rules/judgement.js";
import {
  indexabilityOf,
  ROBOTS_BLOCKED,
  type Indexability,
  type IndexabilityStatus,
} from "../rules/helpers.js";
import { UNTYPED } from "../rules/metric/cohort.js";
import { resolveRuleCaps, storedFindingCap } from "../rules/query/crawl-evidence.js";
import type { RunSummary } from "../rules/run.js";
import { isHostAllowed, type ServiceConfig } from "./config.js";
import {
  API_CRAWL_DEFAULTS,
  CRAWL_FIELDS,
  CRAWL_PATCH_FIELDS,
  MAX_SUPPLIED_SITEMAPS,
  OPERATOR_ONLY_FIELDS,
  parseStartBody,
  publishedSchema,
  serviceCodeOf,
  startBodySchema,
  tooManySitemaps,
  unknownField,
  type ConfigError,
  type CrawlField,
  type Mutability,
} from "./config-schema.js";
import {
  CSV_VIEWS,
  CSV_VIEW_DEFS,
  CRAWL_OVERVIEW_HEADER,
  ISSUES_OVERVIEW_HEADER,
  crawlOverviewRecords,
  issuesOverviewCells,
  metricTableCells,
  metricTableHeader,
  EXPORT_FORMATS,
  csvFilename,
  csvRecord,
  type CsvViewContext,
  type CsvViewName,
  type ExportFormat,
} from "./csv.js";
import { ServiceError, clip, unknownKeysMessage } from "./errors.js";
import { detailOf } from "../errors.js";
import {
  diffFieldsOf,
  diffRebaseCollisionSql,
  diffRebaseOf,
  diffSummarySql,
  landingSql,
  diffUrlsSql,
  rebasedUrlSql,
  parseDiffThresholds,
  parseDiffUrlsRequest,
  type CrawlDiffField,
  type DiffRebase,
  type DiffState,
  type DiffSummaryRow,
  type DiffThresholds,
  type DiffUrl,
} from "./crawl-diff.js";
import {
  blockInfos,
  blockProblemsCapped,
  blockIdsTruncated,
  blockUnresolved,
  UNRESOLVED_CAPPED_AT,
  blockWarnings,
  parseStructuredDataFormat,
  referencesMeasured,
  UNRESOLVED_NOT_MEASURED,
  projectNodes,
  projectSkipFacts,
  type ProjectedSkips,
  storedFormat,
  validationReadable,
  type StructuredDataNode,
} from "./structured-data.js";
import { MAX_STRUCTURED_DATA_BLOCKS } from "../crawl/parse/page-analyzer.js";
import type { StructuredDataFormat } from "../crawl/parse/page-analyzer.js";
import { decodeCursor, encodeCursor, parseLimit } from "./paging.js";
import { staleBlob } from "../rules/schema-org/blob-sql.js";
import { listEvents, type CrawlEvent } from "../events/events.js";
import { parseScheduleBody } from "../schedule/body.js";
import { NoCronSlotError, nextSlot, parseCron } from "../schedule/cron.js";
import { Scheduler, connectionStringOf } from "../schedule/scheduler.js";
import {
  deleteSchedule,
  getSchedule,
  insertSchedule,
  listSchedules,
  newScheduleId,
  scheduleViewColumns,
  updateSchedule,
  type ScheduleCrawl,
  type ScheduleView,
} from "../schedule/store.js";
import { tenantExportDir, type TenantId } from "../tenant.js";
import {
  anchorsByTargetRow,
  anchorsByTargetSql,
  type AnchorsByTargetRaw,
  type AnchorsByTargetRow,
} from "./anchors.js";
import {
  buildCrawlOverview,
  buildIssuesOverview,
  type CrawlOverview,
  type CrawlOverviewDetail,
  type IssuesOverview,
  type NotMeasured,
  type SnapshotReader,
} from "./overview.js";
import {
  copyRenderer,
  isPlainObject,
  judgementViewOf,
  loadJudgementView,
  mergePatch,
  notDisabled,
  refuseIfDisabled,
  refuseIfNotMeasured,
  storableBlock,
  triageFields,
  type JudgementStale,
  type JudgementView,
} from "./judgement-view.js";

export { ServiceError, type ServiceErrorCode } from "./errors.js";
// The pagination helpers live in ./paging.js (shared with the crawl events); the page sizes are
// re-exported here, where every transport and test has always imported them from.
export { PAGE_SIZE_DEFAULT, PAGE_SIZE_MAX } from "./paging.js";

// The request's defaults and bounds live with the schema that enforces them;
// re-exported because the transports, the demo and the suite read them here.
export { API_CRAWL_DEFAULTS, MAX_SUPPLIED_SITEMAPS, MIN_PER_HOST_DELAY_MS } from "./config-schema.js";

/** `CrawlDetail.platform` and `.platformProfile`, off the two crawls columns. */
function platformFields(
  platformColumn: string | null,
  profileColumn: unknown,
  crawlId: string,
): { platform: Platform | null; platformProfile: StoredPlatformProfile | null } {
  const { platform, profile } = readStoredPlatform(platformColumn, profileColumn, crawlId);
  return { platform, platformProfile: profile };
}

/**
 * The crawl-start body, after validation (`parseStartBody`,
 * src/api/config-schema.ts). Every field except `siteUrl` is an override of a
 * default; the set is closed.
 */
export interface StartCrawlInput {
  siteUrl: string;
  maxPages?: number;
  maxDepth?: number;
  userAgent?: string;
  /** Phase 29d: a named crawler identity; sets both the header and the robots token. */
  userAgentPreset?: string;
  /** Phase 29d: the one robots.txt product token; derived from `userAgent` when absent. */
  robotsUserAgent?: string;
  perHostDelayMs?: number;
  maxConcurrency?: number;
  probeHosts?: boolean;
  legacyHosts?: string[];
  sitemapUrls?: string[];
  renderBudgetPct?: number;
  renderMaxPages?: number;
  renderSamplePerType?: number;
  /** Phase 29b: the render pass's accessibility run; absent means on. */
  renderAccessibility?: boolean;
  findingCap?: number | null;
  fetchResources?: boolean;
  /** Phase 27c: list mode. `urls` is stored in `list_urls`, never in `config_jsonb`. */
  mode?: CrawlMode;
  urls?: string[];
  /** Phase 27c: the crawl's scope patterns. */
  exclude?: string[];
  include?: string[];
  /**
   * Phase 27c: the three credential fields (`x-ariadne-secret`). Their values
   * go to `ApiService.credentials` and nowhere else; the row keeps the shape.
   */
  requestHeaders?: Record<string, string>;
  httpAuth?: { username: string; password: string };
  cookies?: Array<{ name: string; value: string }>;
  /** Phase 27c: the two limits. */
  maxRedirectHops?: number;
  maxUrlLength?: number;
  /**
   * The crawl's judgement block (Phase 27a), parsed against the ruleset by the
   * schema (`parseJudgement` is its semantic check). Its `findingCap` is stored
   * in `config_jsonb.findingCap`; the rest in `judgement_jsonb`.
   */
  judgement?: JudgementBlock;
}

/** `config_validate`'s answer, and what `startCrawl` acts on. */
export interface StartBodyCheck {
  valid: boolean;
  errors: ConfigError[];
  /**
   * The config the crawl would be stored with, and its judgement; null when
   * invalid. Never the listed URLs (`listUrlCount` and `listDuplicates` stand
   * for them) and never a credential value (`credentialShape` stands for them).
   */
  effective: (StoredConfig & { judgement: JudgementBlock | null }) | null;
}

/**
 * `checkStartBody`'s answer plus what `startCrawl` needs and no answer may
 * carry: the distinct listed URLs in list order (null on a spider crawl), and
 * the credential values (undefined when none were supplied).
 */
interface StartPlan {
  check: StartBodyCheck;
  listed: { urls: string[]; duplicates: number } | null;
  credentials: CrawlCredentials | undefined;
}

/** `CrawlConfig` keys only a crawl's request sets; refused in `crawlDefaults`. */
const REQUEST_ONLY_CRAWL_KEYS = ["mode", "listUrlCount", "credentials", "credentialShape"] as const;

/** The request's crawl fields that become `CrawlConfig` keys as they are. */
type CrawlRequestFields = Omit<
  StartCrawlInput,
  "judgement" | "urls" | "requestHeaders" | "httpAuth" | "cookies"
>;

/**
 * Which scope list refused `url`: `exclude` when one of its patterns matches
 * (exclude wins, as in `scopeVerdict`), else `include`. Asked of the patterns,
 * never read off the verdict's sentence.
 */
function scopePathOf(url: string, scope: CrawlScope): "exclude" | "include" {
  return scope.exclude.some((pattern) => matchesPattern(pattern, url)) ? "exclude" : "include";
}

type FieldKind = "string[]" | "credential";

/**
 * The fields `POST /crawls/:id/render` accepts, closed on the same terms as the
 * crawl-start schema (src/api/config-schema.ts): the MCP tool advertises a schema, the
 * HTTP route parses a body, and a test asserts the two sets are the same one.
 */
export const RENDER_CRAWL_FIELDS: Record<keyof RenderCrawlInput, FieldKind> = {
  urls: "string[]",
  // The crawl's credentials, re-supplied when the stored copy cannot be read
  // (27c, 28b). Secret: stored only encrypted, never logged or answered.
  requestHeaders: "credential",
  httpAuth: "credential",
  cookies: "credential",
};

/** The keys a `crawl_config_set` body (`PATCH /crawls/:id/config`) may carry. */
const CONFIG_SET_FIELDS: readonly string[] = ["crawl", "judgement"];

/**
 * Validate a `POST /crawls/:id/resume` body (27c): absent is a resume with
 * nothing sent; otherwise only the three credential fields, each checked as
 * `crawl_start` checks it (`credentialFieldError`) and refusing the
 * `[redacted]` marker as a value. An unknown field is refused, never ignored —
 * a caller who sent `{"reclaimLeases": true}` must not read a 202 as having
 * asked for it.
 */
export function parseResumeCrawlInput(raw: unknown): CrawlCredentials {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new ServiceError("VALIDATION", "request body must be a JSON object");
  }
  // The first unknown key by position, the rest counted, never quoted (27d
  // spec §4) — one refusal however many there are.
  const unknown = Object.keys(raw).filter((key) => !(CREDENTIAL_FIELDS as readonly string[]).includes(key));
  if (unknown.length > 0) {
    throw new ServiceError("VALIDATION", unknownKeysMessage("body", raw, unknown, CREDENTIAL_FIELDS));
  }
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const why = credentialInputError(key as CredentialField, value);
    if (why !== null) throw new ServiceError("VALIDATION", why);
    input[key] = value;
  }
  return input as CrawlCredentials;
}

/**
 * Validate a render body. Same discipline as `parseStartBody`: an unknown
 * field is a refusal naming it, never an ignored instruction. A caller who sent
 * `{"pages": [...]}` and got a 200 would believe the engine rendered what they
 * named, and it would have rendered its own automatic selection instead.
 *
 * An ABSENT body is the automatic pass, which is why this accepts `undefined`
 * where the crawl-start parser demands an object: the route existed for two
 * phases without one and every caller of it sends nothing.
 */
export function parseRenderCrawlInput(raw: unknown): RenderCrawlInput {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ServiceError("VALIDATION", "request body must be a JSON object");
  }
  const body = raw as Record<string, unknown>;

  // The first unknown key by position, the rest counted, never quoted (27d
  // spec §4) — one refusal however many there are.
  const unknown = Object.keys(body).filter((key) => !Object.hasOwn(RENDER_CRAWL_FIELDS, key));
  if (unknown.length > 0) {
    throw new ServiceError(
      "VALIDATION",
      unknownKeysMessage("body", body, unknown, Object.keys(RENDER_CRAWL_FIELDS)),
    );
  }
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    const kind = RENDER_CRAWL_FIELDS[key as keyof RenderCrawlInput];
    if (value === undefined) continue;
    assertKind(key, value, kind);
    input[key] = value;
  }
  return input as RenderCrawlInput;
}

function assertKind(key: string, value: unknown, kind: FieldKind): void {
  switch (kind) {
    case "string[]":
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
        throw new ServiceError("VALIDATION", `field '${key}' must be an array of strings`);
      }
      return;
    case "credential": {
      const why = credentialInputError(key as CredentialField, value);
      if (why !== null) throw new ServiceError("VALIDATION", why);
      return;
    }
  }
}

/** What `POST /crawls` (and `crawl_start`) answers with. */
export interface CrawlAccepted {
  crawlId: string;
  /** The row's status at acceptance. Always `queued`; poll for the live one. */
  status: string;
  /**
   * Crawl jobs ahead of this one in its runner's queue, plus one; 0 = it is
   * starting now (`queuePositionOf`, src/worker/jobs.ts).
   */
  queuePosition: number;
  /** A list crawl's distinct listed URLs (27c). Absent on a spider crawl. */
  listUrlCount?: number;
  /** How many listed URLs were collapsed as another's duplicate (27c Deviation 3). */
  listDuplicates?: number;
}

/**
 * What `crawl_pause` / `crawl_cancel` (`POST /crawls/:id/pause|cancel`) answer.
 *
 * `immediate` says which of two things happened. True: the row has already
 * moved (a queued or paused crawl), and `status` is where it now stands. False:
 * the crawl is `running`, the request is recorded in `crawls.control_request`
 * (`controlRequested`), and the loop acts on it at its next poll — a REQUEST,
 * which a clean finish that lands first can overtake. `crawl_status` says what
 * actually happened.
 */
export interface CrawlControlOut {
  crawlId: string;
  status: string;
  controlRequested: ControlRequest | null;
  immediate: boolean;
}

/**
 * What `crawl_delete` removed: rows per table (`crawls: 1` included) and the
 * regular files taken off disk.
 */
export interface CrawlDeleted {
  crawlId: string;
  rows: Record<string, number>;
  files: { renders: number; exports: number };
}

/** One crawl, as a listing row. */
export interface CrawlListItem {
  crawlId: string;
  siteUrl: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  pagesCrawled: number;
  renderPassCount: number;
}

/** One crawl, in full. */
export interface CrawlDetail extends CrawlListItem {
  /**
   * Whether the crawl's rendered documents are on disk: "kept" when any page has
   * one, "not kept" otherwise — a crawl never rendered, or rendered by a worker's
   * chain, which writes none (28c). Derived from `pages.rendered_html_path`.
   */
  renderDocuments: "kept" | "not kept";
  rulesetVersion: string;
  /** A pause or cancel asked of this running crawl that its loop has not yet acted on; else null. */
  controlRequested: ControlRequest | null;
  /** Why the crawl is `paused` (`request` or `shutdown`); null in every other status. */
  pauseReason: PauseReason | null;
  /** When the crawl was cancelled (ISO); null unless `status` is `cancelled`. */
  cancelledAt: string | null;
  /**
   * The frontier URLs a cancelled crawl never fetched (`frontier.pending`).
   * Null unless `status` is `cancelled` — and null on a cancelled crawl that
   * never ran (no discovery evidence: it was cancelled while queued). Nothing
   * was seen, so the count is unknown, not zero (Ruling 11).
   */
  neverFetched: number | null;
  pagesTotal: number | null;
  /**
   * WHY THIS CRAWL IS `failed` — one sentence, or null.
   *
   * **Null unless `status` is `failed`.** The column's contract is an
   * implication (`crawls.failure_reason`, migration 0017): a reason implies a
   * failure, and a failure does NOT imply a reason. A `failed` crawl with null
   * here is a row closed before 0017 existed — "the engine recorded no reason",
   * which is a different sentence from "it failed for no reason" and must be
   * rendered as such. Every crawl closed since carries one.
   *
   * WHY IT IS ON THE WIRE. Without it a `failed` status is a dead end: the
   * Phase 17 gate pointed a crawl at a host whose robots.txt answered 502, and
   * fourteen seconds later the surface said `failed` and nothing else — the
   * sentence explaining it existed only in the engine's process log, which is
   * exactly the place a caller driving this engine over a network cannot read
   * (docs/gates/phase-17.md §5, clause 5).
   *
   * THREE WRITERS, three shapes of sentence, and a reader can tell them apart:
   * the crawl loop's own classified sentence when the crawl was REFUSED before
   * it began (`robots.txt unreachable after 3 attempts (HTTP 502): complete
   * disallow`); the first line of whatever threw inside the run; and the fixed
   * `marked failed by an operator: no worker held it` when a caller retired an
   * orphan with `crawl_mark_failed` (`MARKED_FAILED_REASON`).
   *
   * **It is a DIAGNOSTIC STRING, not client copy** — `pages_query`'s
   * `renderError` precedent, and the same caveat: first line only, never a
   * stack, but engine-originated text rather than a sentence written for a
   * tenant to read (docs/talos-surface.md §9).
   *
   * NOT ON `CrawlListItem`: a listing row says a crawl failed, and the crawl is
   * where the reason lives.
   */
  failureReason: string | null;
  frontier: FrontierCounts;
  /**
   * Where the crawl stands in its runner's queue, read from its crawl job: 0
   * while the job is running (the crawl is starting), `1 + n` while it waits
   * behind `n` others. Null for every crawl that is not `queued` — and,
   * importantly, null for a `queued` row with no live crawl job: work nobody
   * will run (a row older than 28b, or one whose job was abandoned). See the
   * module header.
   */
  queuePosition: number | null;
  /**
   * The engine's bookkeeping behind `status` (Phase 28b): the crawl's latest
   * job — a `crawl` run, a `render` pass or a `rules` run — its status
   * (`queued | running | done | failed | abandoned`), and the instance that
   * claimed it once one has. Null for a crawl no job ever ran. `status` stays
   * the crawl's truth; this says who is (or was last) working on it.
   */
  job: { kind: JobKind; status: JobStatus; claimedBy?: string } | null;
  /**
   * Unexpired leases the crawl holds right now — crawl leases and render leases
   * alike. Non-zero means somebody is working it; zero on a `running` row means
   * the worker is gone (the condition `markCrawlFailed` requires).
   */
  liveLeases: number;
  /**
   * Pages that ended as `fetch_class = 'blocked'`: a WAF or a rate limiter
   * answered instead of the site (401/403/429, a `cf-mitigated` header, or a
   * challenge page behind a 503).
   *
   * It is on the polling shape rather than left to a `pages` query because it
   * is the number an operator has to WATCH RISE, not discover afterwards. The
   * engine protects itself when it climbs — the host's spacing doubles per
   * block and each blocked URL is retried up to three times under the widened
   * spacing — but a count that keeps climbing anyway means the site does not
   * want to be crawled at this pace, or at all, and the answer is a slower
   * re-crawl or a conversation with its owner. Never a harder push (rule 9).
   *
   * Counted live off the `pages` rows, so it is meaningful mid-crawl.
   */
  blockedPages: number;
  /**
   * The internal URLs robots.txt kept this crawl out of (Phase 23 T3, study
   * D1) — NOT `blockedPages`, which is a site refusing requests we made; these
   * are requests we never made.
   *
   * `recorded` is the `disallowed` page rows carrying the robots reason, counted
   * live off `pages` (`ROBOTS_BLOCKED`): never requested, each reported with its
   * inlinks by `robots.blocks-internal-urls`. Rows a url-policy refusal wrote
   * are not among them. Zero is a measurement.
   *
   * `dropped` is `crawls.robots_blocked_dropped`: discoveries of blocked URLs
   * turned away because the blocked-row budget (`maxBlockedUrls`, default
   * `maxPages`) was full. A count of DISCOVERIES, not distinct URLs — one URL
   * linked from three pages after the budget filled counts three. NON-ZERO
   * MEANS THE RULE'S LIST IS INCOMPLETE, and the finding carries a truncation
   * note saying so. NULL IS NOT ZERO: it is a crawl written before migration
   * 0020 (or a resume of one), where nobody counted.
   */
  robotsBlocked: {
    /** Robots-blocked page rows on record, never requested. Zero is a measurement. */
    recorded: number;
    /** `crawls.robots_blocked_dropped`: discoveries turned away; null = not counted. */
    dropped: number | null;
  };
  /**
   * `crawls.excluded_dropped` (migration 0036): discoveries the crawl's scope
   * patterns turned away past the excluded-row budget. Null = nobody counted
   * (a crawl written before 0036); zero is a measurement.
   */
  excludedDropped: number | null;
  /**
   * The widest per-host spacing the crawl's politeness gate has escalated to,
   * in milliseconds, or null when no crawl loop ever reported one (a row that
   * predates the field, or a crawl that failed before it started fetching).
   *
   * It is the other half of `blockedPages`, and the pair is what makes "this
   * crawl is slow" readable instead of alarming. Spacing well above the
   * configured `perHostDelayMs` with `blockedPages` no longer rising is the
   * engine having found the site's rate and settled there — the correct outcome,
   * and the one a caller must not "fix" by restarting. Spacing pinned at the
   * 30s cap is the engine out of room to back off further, which is where an
   * operator has to decide rather than wait.
   */
  hostSpacingMs: number | null;
  /**
   * How hard each host pushed back, per host, as the crawl loop persisted it
   * (`crawls.host_spacing_jsonb`, Phase 24a): `responses429`, `retryAfterSeen`,
   * `escalations` (cumulative; the level in force is `escalations - recoveries`),
   * `recoveries`, `recoveryLocked`, `peakSpacingMs`, `finalSpacingMs`. Every host
   * the crawl touched is in it, including ones that never pushed back (all
   * counters zero).
   *
   * CRAWL EVIDENCE, NOT A FINDING (the Phase 16 ruling: how a site received the
   * crawl is not a site issue). Null only when no record was ever stored: the
   * column is null (a pre-24a crawl, or one that failed before its first write)
   * or holds a pre-24a `{host: ms}` map. `{}` is a 24a crawl that touched no
   * host. Null is never a record of zeros.
   */
  throttle: Record<string, HostThrottle> | null;
  /**
   * The platform the site's own response headers named (`crawls.platform`,
   * migration 0024): `"shopify"` today, read off the first `ok` HTML response
   * from the crawl's origin. Null means no platform was named — the headers
   * named none (a Shopify store whose CDN strips its headers included), no
   * page answered `ok`, or the crawl predates 0024 — and the crawl ran at its
   * configured settings.
   */
  platform: Platform | null;
  /**
   * What the platform profile did to this crawl (`crawls.platform_profile_jsonb`),
   * null exactly when `platform` is. `applied` holds the values in force after
   * the clamp — `maxConcurrency`, `perHostDelayMs`, `renderConcurrency`,
   * `navigationTimeoutMs`; a caller's own setting stands wherever it was already
   * slower — and `appliedAt` when it took effect (mid-crawl when no host probe
   * ran). `optedOut: true` with `applied: null` means the operator turned
   * profiles off for this crawl and nothing was clamped.
   */
  platformProfile: StoredPlatformProfile | null;
  /**
   * The extra hosts this crawl was told the site used to live on, echoed from
   * its stored config. Empty when none were named.
   *
   * It is on the detail because it is the only place the host rules' evidence
   * can be checked against what was asked for. `host.legacy-redirect`
   * (CHECK-15) reports what the probe found; without this a reader cannot tell
   * "the legacy domain does not redirect" from "no legacy domain was ever
   * given to the crawl", and the second is a crawl-configuration mistake
   * dressed up as a site defect.
   *
   * Empty is a real answer, not a fallback: `legacyHosts` is optional, so an
   * absent key means nobody named one. A stored value of the wrong SHAPE is a
   * refusal instead (see `configStringList`).
   */
  legacyHosts: string[];
  /**
   * The sitemap documents this crawl was handed at start, echoed from its
   * stored config. Empty when none were supplied.
   *
   * Beside `legacyHosts` for the same reason: it is a denominator. This engine
   * never probes for an undeclared sitemap, so `sitemap.missing` (CHECK-06)
   * reporting an undeclared sitemap next to an empty list here means nobody has
   * yet handed the crawl the document — a crawl to re-run with it, not a report
   * to write. Next to a non-empty list it means the supplied document WAS
   * walked and robots.txt still does not declare it, which is the site's own
   * finding.
   */
  sitemapUrls: string[];
  /**
   * How many findings each listing rule may report when this crawl is judged:
   * a positive integer, or `null` for uncapped.
   *
   * RESOLVED, NOT RAW. The three cases the stored config can be in map onto the
   * two values a reader gets:
   *  - the key is ABSENT — nobody chose, so the crawl will be judged under the
   *    engine's default and that default is what is reported: 200.
   *  - the key is `null` — uncapped, reported as `null`.
   *  - the key is a number — that number.
   *
   * So this answers "what will this crawl's listings be cut at", which is the
   * question an agent that just set `findingCap` has. It is on the detail beside
   * `legacyHosts` and `sitemapUrls` for the same reason those are: the audit and
   * crawl skills now tell an agent to set `findingCap: null` for client work, and
   * a setting nothing can confirm is a setting nobody can trust took effect.
   *
   * The one thing it cannot distinguish is an explicit `200` from an absent key,
   * and since Phase 19 §11 there is nothing left to distinguish: the
   * near-duplicate rule's separate PAIR budget (200 against a default 500) went
   * with the pair shape, so one budget now cuts every listing and the stated
   * default judges exactly as the absent one does. The crawl skill says the
   * same from the other side.
   */
  findingCap: number | null;
  /**
   * When the rules last COMPLETED a pass over this crawl, or null.
   *
   * The judged-state marker (`crawls.rules_run_at`), and the field to check
   * before reading anything into an empty findings list. Null means no
   * complete pass is on record — never judged, being judged right now, or
   * judged by a run that died part-way — so `findingsCount: 0` beside a null
   * here is "nobody has looked", and beside a timestamp it is "looked, found
   * nothing". Those are different reports.
   */
  rulesRunAt: string | null;
  /**
   * Whether the crawl's judgement block has moved since the rules run that
   * `rulesRunAt` records, and why (`overrides` | `thresholds` | `findingCap`).
   * `{stale: false, reasons: []}` on a crawl nobody has judged — there is no
   * judgement to be stale. Read off the same row as `rulesRunAt`, so the two
   * describe one instant. Re-running the rules clears it.
   */
  judgementStale: JudgementStale;
  /**
   * Rows in the `issues` table for this crawl, counted live.
   *
   * The same number the issues listing's groups sum to when the crawl's
   * judgement disables no rule (a disabled rule's stored rows are counted
   * here and filtered out of the listing), so a reader can tell at a glance
   * whether the judgement produced anything at all without paging a listing.
   * Read with `rulesRunAt`, never alone.
   */
  findingsCount: number;
  /**
   * How many pages a rules run over this crawl scans: the `pages` rows it
   * holds, counted live.
   *
   * IT DESCRIBES THE CRAWL, NOT A RUN. A crawl nobody has judged reports its
   * page count like any other — the field says how many pages a judgement
   * *would* scan, and `rulesRunAt` remains the only thing that says whether one
   * happened. That is what makes it usable: the audit skill fills
   * `crawl.rulesRun.pagesScanned` from here for a crawl somebody else judged,
   * instead of re-running the rules over shared state to learn a number the
   * database already holds.
   *
   * DERIVED, NOT STORED, and the derivation is an equality rather than an
   * approximation. `runRules` counts one `pagesScanned` per iteration of its
   * page cursor, and that cursor selects from `pages` on `crawl_id` alone —
   * no status filter, no type filter, no cap (src/rules/run.ts, the
   * `PAGE_BATCH` keyset loop). The `pages` row SET is fixed once the crawl
   * has stopped — later passes UPDATE rows in place (the renderer,
   * `deriveClickDepth`, the template retype) but none inserts or deletes
   * one, and a count sees only the set. So `count(*) where crawl_id = …` IS the
   * number that run reported, not an estimate of it, and the config doctrine
   * applies: do not store what the tables already say.
   *
   * **THE EQUALITY IS THE GROUND, AND IT IS BREAKABLE.** Should the page cursor
   * ever gain a filter — judge only the indexable pages, skip the redirects —
   * this count and the run's would part company, and every report that quotes
   * one as the other would be wrong without anything failing. The change that
   * adds such a filter owes this field either a matching predicate or a rename.
   *
   * Not `pagesCrawled`, which sits beside it: that is the crawl loop's own
   * counter, closed out from the frontier's `done + renderPending` rows. It
   * answers "what did the crawl fetch"; this answers "what will the rules
   * read". They agree on every crawl in the dev database, and they are still
   * different facts read off different tables.
   */
  pagesScanned: number;
  /**
   * Whether this crawl asked the site about the files its pages point at —
   * the resource fetch pass, echoed from the stored config and RESOLVED the way
   * `findingCap` is: an absent key reports the engine's default, which is
   * `true`.
   *
   * It is the denominator for everything in `resources` below, and it is on the
   * detail for `legacyHosts`' reason: a setting nothing can confirm is a setting
   * nobody can trust took effect. `false` beside `resources.fetched: 0` is an
   * operator's decision; `true` beside the same zero is a pass that has not run
   * or could not finish, and those are different reports.
   *
   * A stored value that is not a boolean is a REFUSAL rather than a guess (see
   * `configFetchResources`): `"false"` is truthy and would read as "we asked",
   * about a crawl that did not.
   */
  fetchResources: boolean;
  /**
   * How many of this crawl's PAGES carried more resource REFERENCES than the
   * analyzer's cap keeps (2,000 per page) — references turned away, counted
   * instead of silent (migration 0014, P12-T1).
   *
   * REFERENCES, NOT FILES, and the distinction is not pedantry. Past the cap the
   * analyzer stops resolving, so it cannot know whether a turned-away reference
   * was a new URL or a repeat of one it already holds. A page whose 2,001st
   * reference duplicates its first is counted here and lost no file at all. The
   * field claims what the analyzer can see — a reference dropped unexamined —
   * and nothing stronger.
   *
   * NULL IS NOT ZERO, and the difference is the whole reason the field exists.
   * Null means nobody counted, which happens three ways: a crawl written before
   * migration 0014; a crawl still running; and a crawl whose process died before
   * its first close and was later resumed — the first run's pages went
   * uncounted with the process that read them, so the null is PERMANENT on that
   * crawl rather than something the resume repairs (see `closeCrawl`). Zero
   * means the analyzer read every page of this crawl and none of them lost a
   * reference — a measurement. A dashboard that renders the two the same way is
   * telling an operator we checked when we did not (hard rule 7).
   *
   * IT IS NOT IN `resources` BELOW, deliberately, and the placement is the
   * honest one on two counts. It counts PAGES and every number in that block
   * counts FILES; and it is a value the crawl STAMPED at close, while that
   * block is read live off the `resources` table in one statement. Filed among
   * them it would make the block's own contract false.
   *
   * IT IS ALSO NOT A DENOMINATOR-SHARING PARTNER OF `pagesCrawled`. This counts
   * the analyses the page writer was HANDED; `pagesCrawled` is the crawl loop's
   * own count, closed out from the frontier's settled rows. On a crawl that
   * analysed the same URL twice — a redirect target reached under its own row,
   * whose second `pages` insert the `(crawl_id, url)` unique index drops — this
   * number can legitimately exceed `pagesCrawled`. **Do not render
   * `resourceRefsCappedPages / pagesCrawled` as a percentage**: the two are read
   * off different sources and a ratio above 1 is not a bug in either.
   *
   * WHAT A NON-ZERO NUMBER MEANS FOR THE NUMBERS BESIDE IT: on those pages
   * `resources.seen` MAY BE a floor. Some of the turned-away references would
   * have been files this crawl never recorded, so counts derived from the census
   * — broken files, uncached files, page weight — may be counts over a sample of
   * that page's references rather than over all of them. Which it is, on which
   * page, is not knowable from here: that is the price of taking the signal
   * where the cap is enforced rather than resolving past it. It is a cap, not a
   * fault: `imagesTotal` and its siblings stay exact and uncapped, and no
   * page-level count moved.
   *
   * The count is carried rather than derived because Phase 11 measured the
   * derivation: scanning `page_resources` for it costs 73 ms on a 500,000-edge
   * crawl, against an endpoint whose other reads are ≤ 3 ms (phase-11.md
   * §10.1). The analyzer flags the page, `PageWriter` counts the flagged pages
   * and `closeCrawl` stamps the total.
   */
  resourceRefsCappedPages: number | null;
  /**
   * What this crawl knows about the images, stylesheets and scripts its pages
   * reference — **read live off the `resources` table, never off a pass's
   * summary**.
   *
   * THE DISTINCTION IS LOAD-BEARING. A resumed crawl's pass asks only the rows
   * still unfetched, so its summary honestly reports `fetched: 0` on a crawl
   * whose every file was fetched by the first attempt. The database is the only
   * thing that can answer "what does this crawl know", which is the question a
   * poller and an auditor are both asking, so these numbers are counted here
   * exactly as `findingsCount` and `blockedPages` are.
   *
   * THREE counts PARTITION the rows — `fetched + failed + skipped == seen` —
   * and they are read in ONE statement so that stays true of a crawl whose pass
   * is running while somebody polls it. `robotsDenied` and `robotsUnreachable`
   * are SUBSETS of `failed` and are not part of that arithmetic; the P12-T1
   * split added a second subset and moved nothing, which is exactly why it
   * could be additive.
   *
   * On a crawl written before migration 0013 every number here is 0, which is
   * not "this site references no files": that case is what the
   * `resources.not-recorded` finding exists to say, and `rulesRunAt` is what
   * says whether it could have been written. A crawl that recorded its files and
   * asked about none of them — `seen` above zero with `skipped` equal to it —
   * has the sibling marker `resources.not-fetched` instead (P12-T2), so a reader
   * of the findings alone is not left to infer either case from a silence.
   */
  resources: {
    /**
     * Distinct files this crawl's pages reference, fetched or not — the
     * analyzer's census. Recorded even when `fetchResources` is false, because
     * reading markup costs nobody a request.
     */
    seen: number;
    /** Rows the pass classified `ok`: a server answered about the file. */
    fetched: number;
    /**
     * Rows the pass classified anything else — a 4xx or 5xx, a request that
     * failed, a URL our own policy refused, a file robots.txt put out of reach.
     * A count of files this crawl could NOT weigh, not a count of broken files:
     * which is which is `fetch_class` per row, and `resources.broken` is the
     * rule that judges it.
     */
    failed: number;
    /**
     * Rows with a null `fetch_class`: SEEN, NOT ASKED. The null-vs-zero
     * doctrine's newest citizen, and four different sentences live under it —
     * the pass has not run yet, it was interrupted, a cap stopped short of the
     * row, or the operator turned it off. Every one of the last three writes
     * its reason onto the row, and the resources CSV view is where a reader
     * sees them.
     */
    skipped: number;
    /**
     * Files a host's robots.txt FORBADE — it was read, and it said no. A subset
     * of `failed`.
     *
     * ON ITS OWN because it is the number most likely to be misread, and until
     * P12-T1 it carried a second meaning it could not signal. An unreachable
     * robots.txt is a COMPLETE DISALLOW (RFC 9309 §2.3.1.4), so a CDN that was
     * down while the pass ran behaved exactly like a CDN that forbids us and
     * landed in the same count — a wall of `robots_denied` where half of it
     * meant "we could not ask". That half is now `robotsUnreachable` beside
     * this, split on `RobotsInfo.outcome` (a closed vocabulary the fetch pass
     * holds at the deny site) and never on the reason sentence: a count built by
     * matching prose goes quietly wrong the day somebody rewords an error
     * message (docs/gates/phase-11.md §10.2).
     *
     * **A crawl that ran before P12-T1 has every robots refusal in this number**
     * — the split is written going forward, and nothing rewrote history.
     */
    robotsDenied: number;
    /**
     * Files whose host could not tell us its rules: robots.txt answered 5xx,
     * timed out, failed at the network, or lived at a URL our own policy
     * refused. Also a subset of `failed`, and also a complete disallow — we made
     * no request for any of these — but a different fact from the count above.
     *
     * READ IT AS A FACT ABOUT OUR EVIDENCE, NOT AS THE SITE'S FAULT. A number
     * here says a host was unreachable during the window this pass ran — often
     * a third party's CDN and not the client's server at all, and often
     * transient. It is the honest reason a file the site depends on carries no
     * measurement.
     *
     * A LATER PASS DOES NOT RETRY THEM. The pass's work list is the null
     * `fetch_class` column, and these rows have a class, so they are settled as
     * far as it is concerned. A fresh crawl is what re-asks; that is the same
     * treatment every other decided class gets, and the alternative — a class
     * that means "decided" on Monday and "ask again" on Tuesday — is a row
     * nobody can read.
     */
    robotsUnreachable: number;
    /**
     * True when a resource cap stopped the pass short of at least one row
     * (`maxResources` or `maxResourceHosts`).
     *
     * THE CAPS ARE BUDGETS PER RUN, not per crawl: `resumeCrawl` grants the
     * whole budget again, so a crawl's lifetime total can exceed
     * `maxResources` and this flag goes back to false once a later run weighs
     * the rows the earlier one left capped.
     *
     * ONE FLAG FOR BOTH CAPS, deliberately: the row records a single reason
     * (`resource-cap`) whichever cap stopped it, so a surface reading the
     * database cannot honestly claim to know which — and inventing two flags out
     * of one fact is how a dashboard reports a host cap that never fired. The
     * in-run distinction exists on `CrawlSummary.resources`
     * (`cappedByResources` / `cappedByHosts`) and belongs to the process that
     * ran the pass.
     */
    capped: boolean;
  };
  /**
   * What the 5xx RE-VERIFICATION pass knows about this crawl — the second look
   * every `server_error` page gets at crawl end (migration 0016, Phase 17).
   *
   * WHY IT IS ON THE WIRE AT ALL. It is the only mechanism on this surface that
   * turns a `critical` into a `warning`: a 5xx whose second observation got a
   * non-5xx answer from the site fires `http.server-error-transient` instead of
   * `http.server-error`. A consumer that cannot see the arithmetic cannot check
   * the engine's verdict before quoting it to a client.
   *
   * COUNTED LIVE OFF `pages`, IN ONE STATEMENT, exactly as `resources` above is
   * and for the same reason: the pass writes rows while a poller reads them, and
   * five counts on five pool connections are five snapshots — a `serverErrors`
   * from before a row settled beside a `pending` from after it composes an
   * arithmetic nobody's database ever held. The demo page polls this block every
   * two seconds to watch `pending` fall.
   *
   * `confirmed + cleared + inconclusive + pending == serverErrors`, always. The
   * four are a partition of the crawl's 5xx rows by their `recheck_fetch_class`;
   * `capped` is a flag over the same rows and is not a term in that sum.
   *
   * NOT ON `CrawlListItem`. A listing row is not a coverage report.
   */
  recheck: {
    /**
     * Pages whose FIRST fetch ended `server_error` — the denominator, and the
     * only number here that is about the crawl rather than about the pass. Zero
     * is a measurement: this crawl saw no server errors.
     */
    serverErrors: number;
    /** Re-asked, and the site answered 5xx again: still broken. */
    confirmed: number;
    /**
     * Re-asked, and the site answered something that is not a 5xx — the
     * transient blip. `RECHECK_CLEARED` is the set, and it is IMPORTED from the
     * rule that judges it rather than restated (see `recheckCoverage`).
     */
    cleared: number;
    /**
     * Re-asked, and no answer ABOUT THE PAGE came back: a timeout, a network
     * error, a block (which is an answer about our crawler), or a URL our own
     * policy or the site's robots.txt refused on the second look. A decided
     * outcome, never an absence — and the finding stays `critical`.
     */
    inconclusive: number;
    /**
     * NOT RE-ASKED AT ALL: nobody looked. A crawl written before migration
     * 0016, a crawl that failed or was cancelled before the pass reached the
     * row, a pass still running, or a row the cap stopped short of (which is
     * also counted in `capped`). Read it with `passAt`: `pending` equal to
     * `serverErrors` beside a null `passAt` is "no pass is on record", and
     * beside a timestamp it is a pass that ran and reached none of them.
     */
    pending: number;
    /**
     * THE SAME PASS OVER THE PAGES THAT GAVE NO RESPONSE AT ALL (Phase 23,
     * ruleset 0.18.0): first fetch `timeout` or `network_error`. A separate
     * block rather than more rows in the five numbers above, because the
     * partition is different — for these rows a 5xx or a block on the second
     * look is an ANSWER (`http.no-response-transient`), where for a 5xx row it
     * is "confirmed" or "inconclusive" — and folding them in would change what
     * every existing number above means to every consumer already reading it.
     *
     * `confirmed + answered + inconclusive + pending == pages`, always.
     */
    noResponse: {
      /** Pages whose FIRST fetch gave no HTTP response. The denominator. */
      pages: number;
      /** Re-asked, and still no response (timeout or network error). */
      confirmed: number;
      /**
       * Re-asked, and the site gave an HTTP answer — any answer, a 5xx or a
       * block included (`NO_RESPONSE_ANSWERED`, imported from the rule). The
       * rows `http.no-response-transient` claims.
       */
      answered: number;
      /** Re-asked with no request made: our policy or robots.txt refused it. */
      inconclusive: number;
      /** Not re-asked at all, the cap's rows included. */
      pending: number;
    };
    /**
     * True when one of the pass's two budgets (`MAX_RECHECKS` for the 5xx,
     * `NO_RESPONSE_RECHECK_CAP` for the no-response rows) stopped it short of at
     * least one row — those rows carry `recheck_reason` with a null class and are
     * counted in the `pending` of their block. The no-response breaker's
     * `host-unresponsive` rows are pending too, but do not set this flag: it
     * matches the cap's literal only.
     *
     * ONE LITERAL, READ AS A CONSTANT (`RECHECK_CAP_REASON`), on
     * `resources.capped`'s model: the reasons on this column are the fetch
     * layer's own sentences everywhere else, and a count built by matching prose
     * goes quietly to zero the day somebody rewords one.
     */
    capped: boolean;
    /**
     * When a recheck pass COMPLETED over this crawl (`crawls.recheck_pass_at`),
     * or null when no complete pass is on record — the `rulesRunAt` precedent,
     * and the field that tells "no server errors" apart from "nobody looked".
     * An ABORTED pass leaves it null and still settles the rows it reached.
     */
    passAt: string | null;
  };
}

/**
 * The site's own robots.txt as this crawl read it — `GET /crawls/:id/robots`.
 *
 * EVERY FIELD IS STORED EVIDENCE, none of it re-fetched: the crawl wrote the
 * text and the outcome into `crawls.discovery_jsonb` before it seeded the
 * frontier (hard rule 3 — the surface reads the database), so this is what the
 * crawl actually obeyed rather than what the file says today. A file that has
 * changed since is a fact about the site, and reading the live one here would
 * hide it.
 *
 * The body itself is the site's own public document, so there is nothing
 * tenant-private in it — and the WRAPPER is still a closed shape, because the
 * blob it is read out of is `jsonb` and everything else in that blob (the
 * sitemap walk's failures, its counters) belongs to other endpoints.
 */
/** One overridable threshold as `crawl_config_get` reports it. */
export interface ThresholdSetting {
  /** The value the crawl's NEXT rules run will use: the override, else the default. */
  value: number;
  default: number;
  /** The inclusive bounds an override must sit within. */
  min: number;
  max: number;
  /** True when the crawl's block sets this threshold, whatever the value. */
  overridden: boolean;
}

/**
 * A schedule as `schedule_get` and the other schedule tools answer it (28c).
 * `credentials` is the crawl's credential shape as `crawl_config_get` shows
 * it: the names and kinds, every value `[redacted]`.
 */
export interface ScheduleOut {
  scheduleId: string;
  siteUrl: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  /** The next slot (ISO 8601); null while the schedule is disabled. */
  nextRunAt: string | null;
  lastCrawlId: string | null;
  render: ChainRender | null;
  credentials: ReturnType<typeof redactedCredentials>;
  createdAt: string;
  updatedAt: string;
}

/**
 * A crawl's judgement as `crawl_config_get` (`GET /crawls/:id/config`) and
 * `crawl_config_set` answer it.
 */
export interface CrawlConfigOut {
  crawlId: string;
  /**
   * The crawl's stored settings, less `findingCap` (which is the judgement's and
   * appears there): every key of `config_jsonb` at its effective value, the
   * operator-only ones included. At start it equals what `config_validate`
   * answers as `effective` for the body that started the crawl, minus
   * `findingCap` and `judgement`; it diverges after a `crawl_config_set`.
   *
   * Two departures from the stored row (27c T9), both for the reader:
   * `credentialShape` is shown as the three credential fields with every
   * value `[redacted]` (`redactedCredentials` — the names, never a value),
   * and `scopeChangedAt` (the `scope_changed_at` column, ISO or null) is
   * added. `crawlViewOf` builds it, and `crawl_config_set` compares what it
   * is sent against exactly this view (Ruling 12, extended).
   */
  crawl: Record<string, unknown>;
  /**
   * Whether each `crawl` key can change after the crawl starts, and
   * `judgement: "always"`. A key the wire does not know (the operator-only
   * `maxResources`, `maxResourceHosts`, `maxBlockedUrls`, `platformProfiles`) is
   * `never`.
   */
  mutability: Record<string, Mutability>;
  /**
   * The crawl's current block, `{}` when nothing is set. `findingCap` appears
   * when the crawl's config carries one — null is uncapped — and is absent when
   * the engine default (200) applies by omission.
   */
  judgement: JudgementBlock;
  /** Every overridable threshold, as the block leaves it. */
  thresholds: Record<ThresholdName, ThresholdSetting>;
  /**
   * What the last rules run was judged with, or null on a crawl nobody judged:
   * its disabled set, all 20 overridable thresholds at the EFFECTIVE values it
   * used (not only its overrides), and the cap it took as input.
   */
  judgedWith: JudgedWith | null;
  judgementStale: JudgementStale;
}

export interface RobotsEvidence {
  crawlId: string;
  /**
   * The URL the crawl asked for: `/robots.txt` on the seed's origin. NOT
   * necessarily where the answer came from — a redirect to another host is
   * followed and its rules are the ones that applied — which the crawl does
   * not record separately; `note` says when something like that happened.
   */
  robotsUrl: string;
  /**
   * `read` — 2xx and parsed, the site's rules applied.
   * `absent` — 4xx, the site says there are no rules: crawled allow-all.
   * `unreachable` — 5xx, timeout, network error or a refused URL. The site
   * could not tell us its rules, which RFC 9309 §2.3.1.4 does NOT treat as
   * "there are none".
   */
  outcome: string;
  /** The text as served, or null when nothing was read (`absent`/`unreachable`). */
  raw: string | null;
  /**
   * True when `raw` is a 500KB PREFIX rather than the whole file. Anything
   * concluded from the stored text about a rule past that point is unsound —
   * a missing `Disallow` may simply be past the cap.
   */
  truncated: boolean;
  /** The `Crawl-delay` the crawl honoured, in seconds, or null if none. */
  crawlDelaySec: number | null;
  /** Why the rules are what they are, when that needed saying. Null when read. */
  note: string | null;
  /** The `Sitemap:` lines THIS FILE carried, in the order declared. */
  sitemapSources: string[];
  /**
   * The sitemap documents the crawl was handed at start (`sitemapUrls`), which
   * the walk read alongside the declared ones. Empty when none were supplied.
   *
   * It is here rather than only on the crawl detail because this is the endpoint
   * that answers "which sitemaps did this crawl read": the two lists together
   * are that answer, and either one alone is a different, smaller claim. A
   * document in BOTH was declared and re-supplied — the walk fetched it once.
   */
  suppliedSitemaps: string[];
  /**
   * The user agent the crawl identified as — the groups in this file that
   * governed it. Null when the stored config does not carry one, which is a
   * row no crawl loop wrote: the matching is then unreproducible rather than
   * assumed to be `*`.
   */
  userAgent: string | null;
  /**
   * The product token the groups were matched against (Phase 29d). Null on a
   * crawl stored before 29d, which matched its full `userAgent`.
   */
  robotsUserAgent: string | null;
}

/** A page of results, in the surface's one pagination shape. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** `runRenderPass`'s summary, minus the selection's URL list. */
export interface RenderSummaryOut {
  crawlId: string;
  rendered: number;
  failures: number;
  unrendered: number;
  elapsedMs: number;
  /**
   * The pass's same-origin requests (Phase 24a): `paced` waited for the host
   * gate's slot, `fromCache` were answered by the shared HTTP cache without
   * reaching the site, `unpacedNetwork` reached the site without a slot (a
   * cache hit predicted and missed, or a speculation-rules prefetch). See
   * `RenderPassSummary.requests`.
   */
  requests: {
    paced: number;
    fromCache: number;
    unpacedNetwork: number;
  };
  /**
   * Spellings of the crawl's origin (`www.` / apex) the render browser could
   * not reach, because their address was not approved at launch — each with
   * its reason. A page on one is a `policy refusal` render error. What the
   * reason may say is bounded where it is written (`resolveApprovedAddress`):
   * a refused answer keeps its address, a resolver failure is the bare
   * sentence and its detail is in the log (see `mapRenderPassError`).
   */
  unpinnedHosts: Array<{
    host: string;
    reason: string;
  }>;
  selection: {
    /**
     * Which decision chose the pages: `auto` (the engine's suspicion-plus-sample
     * selection) or `explicit` (the caller named them). The four fields after it
     * describe the automatic decision and are **null** when it did not run —
     * never zero, which would read as an automatic selection that found nothing.
     */
    mode: "auto" | "explicit";
    selected: number;
    budget: number | null;
    suspects: number | null;
    sampled: number | null;
    truncated: boolean | null;
  };
}

/** What `POST /crawls/:id/render` (and `crawl_render`) accepts as a body. */
export interface RenderCrawlInput extends CrawlCredentials {
  /**
   * The pages to render, in place of the automatic selection. Absent is the
   * default and leaves the pass exactly as it was.
   */
  urls?: string[];
}

/**
 * What a group says when the rule that produced it CAPPED its listing.
 *
 * Absent — the empty case — means `count` is the whole truth: the rule listed
 * every case it found. Present, `count` is only how many rows the rule wrote,
 * and the magnitude of the problem is the other field: `total` where the rule
 * counted every case exactly (a `count(*) over ()` beside a capped listing),
 * `atLeast` where counting the rest would have cost precisely what the cap
 * exists to save, so the number says how many were SEEN and nothing about how
 * many exist. The two shapes are the rules' own `TruncationNote` contract
 * (`src/rules/query/crawl-evidence.ts`), carried to the wire unweakened: a
 * reader may render "and N more" from `total` and only "and at least N more"
 * from `atLeast`.
 *
 * The distinction is not pedantry. `links.orphan` reports 200 on a site with
 * 222 orphans, and `hreflang.alternates-not-crawled` — the one rule that stops
 * LOOKING rather than stops listing, so its number is a floor and the real one
 * is unknown at the cap's price — reports what it saw; without this field both
 * read as exact, and an audit quotes a floor as a fact (the Phase 6 gate's D-1
 * — an auditor did exactly that, and had to reconstruct the real magnitude from
 * a metric). `content.near-duplicate` was the second `atLeast` rule until Phase
 * 19 §11 made it count in SQL; it writes an exact `total` now.
 */
export type IssueTruncation =
  | { truncated: true; total: number; atLeast?: never }
  | { truncated: true; atLeast: number; total?: never }
  /** No note: nothing was capped, and no field is added to the group. */
  | { truncated?: never; total?: never; atLeast?: never };

/**
 * One rule's findings on one crawl, as the agent's triage view.
 *
 * The count and the severity are FACTS from the `issues` rows; the checkIds,
 * category and title are COPY, joined from the registry at read time. Neither
 * half is stored twice: the API layer holds no rule copy of its own, so a rule
 * whose title changes changes here with it and nowhere else.
 */
export type IssueGroup = {
  ruleId: string;
  checkIds: string[];
  severity: string;
  /**
   * The reader's axes (Phase 27a): the rule's type and priority after the
   * crawl's overrides, joined at read time like the copy (`triage.ts` plus
   * `crawls.judgement_jsonb`). Each `…Overridden` flag is present, and `true`,
   * only when the crawl's judgement block sets that value; absent otherwise.
   */
  type: IssueType;
  priority: Priority;
  typeOverridden?: true;
  priorityOverridden?: true;
  category: string;
  title: string;
  /**
   * How many rows this group holds — which is the number of cases found only
   * when no `truncated` field sits beside it.
   */
  count: number;
  /** At most `ISSUE_SAMPLE_URLS`, ascending — a sample, never the slice. */
  sampleUrls: string[];
} & IssueTruncation;

/**
 * Read a rule's truncation note off the `truncated` key of whichever of its
 * findings carries one (the last, by `noteOnLast`).
 *
 * VALIDATED, never cast: the note crosses from a rule's evidence blob — a
 * `jsonb` column, so anything at all by the time it is read back — into a
 * number a client will quote to a site owner. The `crawl-evidence` parsers set
 * the precedent and the reason is the same: a shape that does not match is a
 * defect to surface, not a value to coerce. Malformed is therefore LOUD (hard
 * rule 7): the alternative is dropping the note, and a dropped note reads as
 * "count is the total", which is the exact untruth this field exists to stop.
 *
 * The note's own `reported` is deliberately ignored. `count` is measured from
 * the rows this query actually grouped, and under a `pageType` filter the two
 * legitimately differ — see `listIssues` for what the pair means then.
 */
function truncationOf(raw: unknown, ruleId: string): IssueTruncation {
  if (raw === null || raw === undefined) return {};
  const bad = (why: string): never => {
    throw new Error(
      `rule '${ruleId}' wrote a truncation note that ${why}: ` +
        `${JSON.stringify(raw)} matches neither shape of TruncationNote`,
    );
  };
  if (typeof raw !== "object" || Array.isArray(raw)) return bad("is not an object");
  const note = raw as Record<string, unknown>;
  const magnitude = (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= 0;
  const total = note["total"];
  const atLeast = note["atLeast"];
  if (magnitude(total) && atLeast === undefined) return { truncated: true, total };
  if (magnitude(atLeast) && total === undefined) return { truncated: true, atLeast };
  return bad("names neither a whole-number 'total' nor a whole-number 'atLeast'");
}

/**
 * One rule's fired state on ONE crawl — the field that makes the catalog a
 * report rather than a list.
 *
 * `count` is the rows the rule wrote for that crawl, and **zero is a real
 * value**: on a judged crawl it says the rule ran over this site and found
 * nothing. The state that is NOT a count is `null` on the rule's `fired` field,
 * which says no rules pass has completed — see `CatalogRule.fired`.
 *
 * `atLeast` is present, and always `true`, when the rule CAPPED its listing:
 * `count` is then a floor rather than the number of cases, so a UI must render
 * it as "3 or more" and never as "3". It is read off the same truncation note
 * `listIssues` reads (`truncationNote` / `truncationOf`) rather than derived a
 * second time — one note, two surfaces, no chance of them disagreeing about
 * whether a number is exact.
 *
 * WHAT IT DELIBERATELY DOES NOT CARRY is the magnitude itself. `issues_list`
 * owns that, because there it is one row of a triage view a reader is already
 * looking at; here it would be a second, subtly different number on every row
 * of a checklist. The flag says "this count is not the whole story"; the tool that
 * tells the rest of the story is named in the description.
 *
 * ## `measuresOnly`, and the claim it stops the catalog making
 *
 * Present, and always `true`, on a rule whose `kind` is `metric`. A metric rule
 * **measures rather than finds: it writes no issues** — the same sentence
 * `findingRule` refuses `issues_list` and `issue_urls` with when a caller names
 * one — so its `count` is 0 on every judged crawl, structurally, whatever the
 * site is like.
 *
 * Without the flag the catalog would state in a payload exactly what that route
 * refuses to state at all: `{count: 0}`, in the identical shape a genuine clean
 * check uses. A dashboard would render "passed" against a rule that never had a
 * verdict to give. Saying so only in the MCP tool description is not enough —
 * that is the one transport a UI author does not read — so the discriminator is
 * on the payload, where every consumer sees it. The numbers such a rule DID
 * produce are in the metrics listing.
 */
export interface RuleFired {
  count: number;
  atLeast?: true;
  measuresOnly?: true;
}

/**
 * One rule as the catalog renders it: its identity, its copy, and — when a
 * crawl was named — what it found there.
 *
 * The copy is the CURRENT ruleset's, joined live from the registry exactly as
 * `IssueGroup`'s is. Nothing here is stored, so a rule whose explanation is
 * rewritten is rewritten on every surface at once.
 */
export interface CatalogRule {
  id: string;
  kind: AnyRule["kind"];
  severity: Severity;
  /**
   * The rule's type and priority (Phase 27a) — ABSENT on a metric rule, which
   * produces no findings to triage. With a crawl named they are that crawl's,
   * after its overrides, and each `…Overridden` flag is present (`true`) only
   * when the crawl's judgement block sets the value.
   */
  type?: IssueType;
  priority?: Priority;
  typeOverridden?: true;
  priorityOverridden?: true;
  /**
   * Present, and `true`, only with a crawl named and only on a rule that crawl's
   * judgement disables. A disabled rule still RUNS and its findings are still
   * stored, so `fired.count` beside it counts them — they are left out of
   * `issues_list`, the CSV views and the export, and re-enabling the rule
   * brings them back without a re-run.
   */
  disabled?: true;
  category: RuleCategory;
  checkIds: string[];
  title: string;
  explanation: string;
  howToFix: string;
  /**
   * THE RULE'S REPORT, column by column — the four standard columns every
   * finding row carries, then what this rule declares (`columnsFor`).
   *
   * ABSENT on a metric rule, which writes a table of its own shape into
   * `metrics` rather than finding rows into `issues`: there is no finding row
   * for a column to be a column of, and `measuresOnly` on `fired` is the flag
   * that says so. Present on every rule that finds, and never empty — the four
   * standard columns are in it even for a rule whose own report is only the
   * address.
   *
   * It is here so a client can lay out a rule's table BEFORE it asks for the
   * rows: the same list `issue_urls` serves with its rows, from the same
   * function, so a header drawn from the catalog and one drawn from the listing
   * cannot disagree.
   */
  columns?: RuleColumn[];
  /**
   * THE METRIC'S TABLE, header first — `columns`' mirror, and present on
   * exactly the rules `columns` is absent from.
   *
   * `columns` is the header of the metric table (`metric_table`), in order, with
   * the row's scope leading it; `summary` is the labels of the site-level
   * scalars printed above the table. Both come from the rule's own declaration
   * through the same function the shaped table uses, so a header drawn from the
   * catalog and one drawn from the rows cannot disagree.
   *
   * ABSENT on every rule that finds, which has `columns` instead. The two fields
   * are never both present and never both absent.
   */
  table?: { columns: MetricColumn[]; summary: MetricColumn[]; order?: number };
  /**
   * Present ONLY on a NOT MEASURED marker, and then the registry's own reason
   * string — the crawl condition whose silence the marker explains. Absent on
   * every ordinary rule: never `null`, never `""`, so `"marker" in rule` and a
   * truthiness test agree (`RuleMeta.marker`, which the flag is copied from).
   *
   * IT IS NOT A SEVERITY AND NOT A COUNT. A marker's findings say that a check
   * COULD NOT BE ANSWERED on this crawl — `links.orphan-skipped`,
   * `resources.not-fetched`, `crawl.blocked` and their siblings — so they are
   * facts about the crawl, not about the site. Every one of them is `info`, and
   * a consumer that bands by severity alone therefore files them beside real
   * notices, where a reader counts them as things to fix. The registry knows
   * which rules those are; without this field the wire does not, and no
   * consumer can tell them apart without hard-coding a list that goes stale the
   * next time a marker is added. The demo page routes on exactly this flag
   * (`src/demo/index.html`, `#band-not-checked`).
   */
  marker?: string;
  /**
   * THREE STATES, AND THEY ARE THREE DIFFERENT SENTENCES.
   *
   *  - **absent** — no crawl was named. This is the checklist skeleton: what
   *    the engine CAN look for, before anybody has looked.
   *  - **null** — a crawl was named and it has never been judged
   *    (`crawls.rules_run_at` is null). Nothing is known about this rule on
   *    this site.
   *  - **`{count}`** — a crawl was named and a rules pass completed over it.
   *    `count: 0` is then a measurement: this rule looked and found nothing.
   *
   * Collapsing the last two — answering 0 for a crawl nobody judged — would
   * paint a clean dashboard for a site nobody has examined, which is hard rule
   * 7's failure in its UI-facing form.
   */
  fired?: RuleFired | null;
}

/** The whole ruleset, as `GET /rules` and `rules_catalog` answer it. */
export interface RulesCatalog {
  /**
   * The ruleset the COPY in this answer comes from — always the engine's
   * current one, including when a crawl is named. A crawl judged under an older
   * ruleset is described by today's rules; where it holds rows for a rule that
   * no longer exists, the catalog refuses rather than dropping the count (see
   * `firedByRule`).
   */
  rulesetVersion: string;
  rules: CatalogRule[];
  /**
   * Present only with a crawl named: whether that crawl's stored judgement is
   * stale against its current block (`JudgementStale`), and the thresholds the
   * copy in this answer was rendered with — the ones the crawl's last rules run
   * used, or, on a crawl never judged, its current block's.
   */
  judgementStale?: JudgementStale;
  thresholds?: Record<ThresholdName, number>;
}

/**
 * One finding, at URL level: the sf-action-plan tab feed.
 *
 * `evidence` is the stored `details_jsonb` verbatim — what the rule wrote,
 * including its own `pageUrl` — because an evidence blob is the rule's
 * testimony and the API is not entitled to edit it. It is tenant-safe by the
 * registry's discipline (a rule builds evidence from crawled rows, never from a
 * stack or a path), and the WRAPPER is a closed shape all the same.
 */
export interface IssueUrl {
  /**
   * The finding's URL, as `address` under the name this surface has always used.
   *
   * KEPT AS AN ALIAS, not as a second fact: it is the same string `address`
   * carries, byte for byte. Phase 20 renamed the column to `address` because
   * that is what a report reader calls it (Screaming Frog's per-issue exports
   * head their first column `Address`, and this row is now a report row rather
   * than a JSON pair) — and a rename that dropped `url` would break every
   * client reading this listing today for no gain. It stays for one release;
   * `docs/talos-surface.md` §4.4 says when it goes.
   */
  url: string | null;
  /** Null for a site-wide finding: a fact about the crawl, not about a page. */
  address: string | null;
  /**
   * THE THREE STANDARD COLUMNS after the address, derived from the `pages` row
   * this finding names (`issues.page_id` -> `pages`), never from the evidence.
   *
   * **All three are null when there is no page row to derive them from**, and
   * that is two different situations rather than one:
   *
   *  - a SITE-SCOPED finding (`sitemap.missing`, `robots.check-skipped`, every
   *    marker) names no URL at all, so `address` is null beside them;
   *  - a finding that names a URL the crawl never made a `pages` row for —
   *    `host.http-serves-200` on a probed host variant, `sitemap.uncrawled` on
   *    a URL the frontier never reached, `robots.blocks-sitemap-urls` on one
   *    robots.txt kept out — has an `address` and nulls here. Null is "nobody
   *    fetched this URL", never "it was fine".
   */
  statusCode: number | null;
  indexability: Indexability | null;
  indexabilityStatus: IndexabilityStatus | null;
  /**
   * The rule's own testimony, verbatim, INCLUDING its `pageUrl` key — unchanged
   * by Phase 20 and deliberately not flattened into the row.
   *
   * The response's `columns` is what tells a client which of these keys to
   * print and under what heading: the four standard columns above are read off
   * the ITEM, and every other column's `key` is read off `evidence`. Flattening
   * the blob into the row would have made those two lookups one — and would
   * have let a rule that recorded a field called `statusCode` (nine of them do,
   * and it is the same number as the standard column by construction) silently
   * replace a column derived from the page row. The blob stays a blob.
   */
  evidence: Record<string, unknown>;
}

/**
 * THE FOUR COLUMNS EVERY FINDING ROW BEGINS WITH, in order, with the headings a
 * client prints.
 *
 * They are the surface's, not any rule's: `address` is the finding's own URL and
 * the other three are `indexabilityOf` over the `pages` row it names. Every
 * rule's declared columns follow them (`columnsFor`), and `defineRule` refuses a
 * rule that declares one of these keys itself — one heading, one source.
 *
 * The labels are Screaming Frog's, exactly, because these four head every
 * per-issue export it writes and the people reading these reports read those
 * every week.
 */
export const STANDARD_ISSUE_COLUMNS: ReadonlyArray<RuleColumn> = [
  { key: "address", label: "Address" },
  { key: "statusCode", label: "Status Code" },
  { key: "indexability", label: "Indexability" },
  { key: "indexabilityStatus", label: "Indexability Status" },
];

/**
 * One rule's report, column by column: the standard four, then what the rule
 * itself declares.
 *
 * ONE FUNCTION, read by the JSON listing, the CSV writer, the rules catalog and
 * the demo — so a client that renders the table from `columns` and a spreadsheet
 * that opens the export see the same headings in the same order.
 */
export function columnsFor(rule: AnyRule): RuleColumn[] {
  return [...STANDARD_ISSUE_COLUMNS, ...(rule.columns ?? [])];
}

/**
 * One rule's findings as a table: the columns to print, then the rows.
 *
 * `columns` is on the RESPONSE rather than on every row, because it is the same
 * list for every row of one rule's listing and a client renders a header once.
 * It is served with the first page and with every page after it — a caller that
 * follows a cursor gets the header again rather than having to keep it, which
 * costs a few hundred bytes and removes the state.
 */
export interface IssueUrlPage extends Page<IssueUrl> {
  columns: RuleColumn[];
}

/**
 * One row of the companion inlinks report: an internal link that points at
 * something one of the three target rules found (`INLINK_REPORT_TARGETS`).
 *
 * `statusCode` is the TARGET's, read off its own crawled `pages` row — the same
 * number the finding carries — because the question the row answers is "which
 * page links to this broken URL, and how broken is it". On a
 * `robots.blocks-internal-urls` row it is always null: the target was never
 * requested, so it has no status, and none is invented.
 */
export interface IssueInlink {
  source: string;
  destination: string;
  /** Null is a link with no anchor text at all — an image link, a bare `<a>`. */
  anchor: string | null;
  statusCode: number | null;
}

/**
 * The inlinks report's columns. Fixed rather than declared per rule, because
 * the report is one shape: it is a view of the `links` table, not of a rule's
 * evidence, and every rule that has one has the same one. Screaming Frog's
 * headings, for `STANDARD_ISSUE_COLUMNS`' reason.
 */
export const INLINK_COLUMNS: ReadonlyArray<RuleColumn> = [
  { key: "source", label: "Source" },
  { key: "destination", label: "Destination" },
  { key: "anchor", label: "Anchor" },
  { key: "statusCode", label: "Status Code" },
];

/**
 * WHICH RULES HAVE AN INLINKS REPORT, and the predicate on the TARGET row each
 * one's links point at (aliased `tgt`).
 *
 * A map rather than a flag on the rule, and deliberately short: an inlinks
 * report is only meaningful for a rule that reports a TARGET the site links to.
 * Every other rule reports the page itself, where "which pages link here" is a
 * different question from the finding and `/urls` is the whole answer. Each
 * entry is the rule's OWN predicate, so the report cannot list links to pages
 * the rule did not fire on:
 *
 *  - the two rules `linkTargetClassFindings` defines, by the class it passes;
 *  - `robots.blocks-internal-urls` (Phase 23 T3) by `ROBOTS_BLOCKED` — the
 *    `disallowed` class AND the robots reason, never the class alone, which
 *    would list links to URLs our own url-policy refused as robots blocks.
 *    Its `statusCode` cell is always null: the target was never requested.
 */
const CLIENT_ERROR: FetchClass = "client_error";
const SERVER_ERROR: FetchClass = "server_error";
export const INLINK_REPORT_TARGETS: Readonly<Record<string, SQL>> = {
  "links.broken-internal": sql`tgt.fetch_class = ${CLIENT_ERROR}`,
  "links.to-server-error": sql`tgt.fetch_class = ${SERVER_ERROR}`,
  "robots.blocks-internal-urls": ROBOTS_BLOCKED("tgt"),
};

/** The inlinks report as a page: its columns, then its rows. */
export interface IssueInlinkPage extends Page<IssueInlink> {
  columns: ReadonlyArray<RuleColumn>;
}

/**
 * The three sets a cross-crawl diff partitions a rule's URLs into.
 *
 * Exported because it is the `set` argument's vocabulary on both transports and
 * the refusal that names the accepted values reads it, so there is one list.
 */
export const COMPARE_SETS = ["new", "resolved", "persisting"] as const;
export type CompareSet = (typeof COMPARE_SETS)[number];

/** One side of a comparison: which crawl, judged when, under what. */
export interface CompareSide {
  crawlId: string;
  siteUrl: string;
  /**
   * The origin this crawl's start url's redirect chain ended on (`landingOf`),
   * null for a list crawl, which has no start page. Findings are paired on
   * their page url read in the head's landing origin (`matchedBy`).
   */
  landedOn: string | null;
  /** Never null on a side that got this far — an unjudged crawl is refused. */
  rulesRunAt: string;
  /**
   * The ruleset versions STAMPED ON THIS CRAWL'S FINDINGS, sorted — not the
   * `crawls.ruleset_version` column.
   *
   * The two genuinely disagree in the reference data: `crawl_02ff6f7a`'s crawl
   * row says `0.6.0` (the ruleset at CRAWL time) while every one of its 17,659
   * findings says `0.7.0` (the ruleset that JUDGED it, months later). A
   * comparison is about the findings, so the findings' own stamp is the honest
   * source and the crawl row's is not read here at all.
   *
   * Empty when the crawl wrote no findings: there is then no record of which
   * ruleset judged it, which is a fact about the evidence rather than a version
   * to compare — see the `ruleset-unrecorded` caveat.
   *
   * `[""]` is the OTHER shape of the same absence: `issues.ruleset_version`
   * defaults to the empty string for rows written before the stamp existed, and
   * that is not a version either. `rulesetCaveat` treats both as unrecorded, so
   * two unstamped crawls can never come back `comparable: true` on the strength
   * of `"" === ""`.
   */
  rulesetVersions: string[];
  /**
   * The listing cap this crawl's rules ran under — 200 when nobody chose, null
   * for an uncapped (billed) run. Two crawls with different caps produce
   * different counts on the SAME site under the SAME ruleset, so it is on the
   * side rather than left to be inferred from a count that moved.
   */
  findingCap: number | null;
  /** `issues` rows in this crawl — the number the per-rule counts sum to. */
  findingsCount: number;
}

/**
 * One thing the engine knows about this comparison that the numbers do not say.
 *
 * A code and a sentence, not a sentence alone: a dashboard greys a column on the
 * code and an agent quotes the message, and neither should have to parse the
 * other's half.
 */
export interface CompareCaveat {
  code:
    | "ruleset-mismatch"
    | "ruleset-unrecorded"
    | "ruleset-mixed"
    | "finding-cap-differs"
    | "severity-changed"
    | "judgement-overrides";
  message: string;
}

/** One rule's change between two crawls of one site. */
export interface CompareRule {
  ruleId: string;
  /**
   * The severity the HEAD crawl's rows carry — the current reading — falling
   * back to the base's for a rule that fired only in the base. A severity that
   * MOVED between the two is reported here at its head value and named in a
   * `severity-changed` caveat; it is never averaged or silently preferred.
   */
  severity: string;
  category: string;
  checkIds: string[];
  title: string;
  /** `issues` ROWS, the number `issues_list` reports for this rule. */
  baseCount: number;
  headCount: number;
  /**
   * DISTINCT URLS, which is what the diff is over. `baseCount` and `baseUrls`
   * differ for every rule that can fire more than once on a page —
   * `images.oversized` files one finding per IMAGE and wrote 833 rows across 157
   * URLs on the reference crawl — and the two invariants a consumer may rely on
   * are stated in terms of the URL counts: `headUrls == new + persisting` and
   * `baseUrls == resolved + persisting`.
   */
  baseUrls: number;
  headUrls: number;
  /** URLs the head has and the base did not. */
  new: number;
  /** URLs the base had and the head does not. */
  resolved: number;
  /** URLs both crawls carry for this rule. */
  persisting: number;
  /**
   * Whether that side's rule CAPPED its listing (the `truncated` note
   * `issues_list` reports). A capped side's absent URLs are absent because the
   * rule stopped writing, not because the site was fixed, so a `new`/`resolved`
   * count beside a true here is not a change in the site.
   */
  baseTruncated: boolean;
  headTruncated: boolean;
}

/** Two crawls of one site, rule by rule. */
export interface CrawlComparison {
  base: CompareSide;
  head: CompareSide;
  /**
   * `url` when the two crawls landed on one origin, or either is a list crawl
   * (findings paired on their exact page url); `path` when they landed on two
   * (the base's page urls on its landing origin read in the head's first, so a
   * site that moved from http to https is not every finding resolved and new).
   */
  matchedBy: "url" | "path";
  /**
   * Whether anything the engine can check says the two sides' counts were
   * produced under different conditions. False when the ruleset versions differ
   * (or cannot be read) or the finding caps differ; every reason is in
   * `caveats`. It is NOT a refusal — the counts are returned either way.
   *
   * True is the weaker claim it sounds: it says the two stamps agree, not that
   * the numbers mean the same thing. Engine behaviour has changed under one
   * version before — see the NOT ROW-COMPARABLE box in docs/gates/phase-8.md
   * §7.2, where commit `9fdaafa` changed what a `page_type` value means with
   * `RULESET_VERSION` held at 0.6.0.
   */
  comparable: boolean;
  caveats: CompareCaveat[];
  /**
   * Every rule with findings in either crawl, ordered by severity then rule id
   * — `issues_list`'s order, so a UI puts the same rule in the same place twice.
   *
   * NOT PAGINATED, for `rulesCatalog`'s reason: the list is bounded by the
   * ruleset (86 rules), not by the crawl, and it carries no copy blob — a
   * comparison of the reference crawls is 22 rows.
   */
  rules: CompareRule[];
}

/** One URL in one of a comparison's three sets. */
export interface CompareUrl {
  /**
   * The page url the sets are keyed on: as the head stored it, or, for a base
   * finding under path matching, the base's url read in the head's landing
   * origin. Null for a site-wide finding, which compares by rule presence alone.
   */
  url: string | null;
  /**
   * The base's own stored page url for this finding (`resolved` and
   * `persisting`), null for `new` and for a site-wide finding. Equal to `url`
   * unless the two crawls landed on different origins.
   */
  baseUrl: string | null;
}

/**
 * ONE METRIC AS A TABLE — the metric side of `issue_urls`, and the shape every
 * surface that PRINTS a metric reads.
 *
 * `metrics_get` serves a metric's stored `value` verbatim, which is right for an
 * agent and unusable for a table: the object's shape belongs to the metric, and
 * five different shapes meant every consumer hand-writing five renderers. This
 * is the same numbers, shaped ONCE (`shapeMetricTable`, from the rule's own
 * `table` declaration) into the header and rows a client draws. The demo, the
 * `metric_table` CSV and the `metric_table` tool all read this one function, so
 * a number's heading is the same string wherever it is printed.
 *
 * `summary` is the site-level scalars that sit ABOVE the table rather than in
 * it — `url.param-volumes`' four counts of the site's parameters, which would
 * otherwise be repeated on every parameter row. Empty on the twelve metrics that
 * have none.
 *
 * `note` IS PRESENT EXACTLY WHEN `rows` IS EMPTY, and it says which kind of
 * empty this is: a judged crawl whose metric wrote nothing, or a metric that
 * wrote its rows and whose list inside them is empty. An empty table with no
 * word about why is the silence hard rule 7 forbids — and the case that is NOT
 * in this shape at all is a crawl nobody judged, which is a refusal (see
 * `metricTable`).
 */
export interface MetricTableOut {
  metricId: string;
  title: string;
  explanation: string;
  howToFix: string;
  summary: MetricSummaryValue[];
  columns: MetricColumn[];
  rows: Record<string, MetricCell>[];
  note?: string;
  /**
   * Whether the crawl's judgement block has moved since the rules run that
   * wrote these rows (`CrawlDetail.judgementStale`). The rows are that run's,
   * served as written.
   */
  judgementStale: JudgementStale;
}

/** One metric row, with the registry's copy joined — the quotable table. */
export interface MetricRow {
  metricId: string;
  scope: string;
  scopeValue: string;
  value: unknown;
  title: string;
  explanation: string;
  checkIds: string[];
  category: string;
}

/**
 * One page, slim: what a triage question asks of a page and no more.
 *
 * Deliberately NOT the row. `pages` has sixty columns — content hashes,
 * simhashes, heading vectors, raw canonical strings — and an endpoint that
 * returned them would be an export in listing clothes (obligation 1) as well as
 * a serialisation surface nobody audited. The fields here are the ones a filter
 * or a follow-up question needs; the whole row is what the export is for.
 */
export interface PageRow {
  url: string;
  statusCode: number | null;
  fetchClass: string;
  pageType: string | null;
  /** `is_indexable`; null when the crawl never got a verdict for this URL. */
  indexable: boolean | null;
  depth: number;
  /**
   * Clicks from the home page: the shortest chain of internal links that
   * reaches this URL. NULL means no chain does — the page is unreachable, which
   * is a finding and never a zero (see `pages.click_depth`). Null on every row
   * of a crawl the rules have not been run over since Phase 7, because the
   * derivation that computes it runs there.
   */
  clickDepth: number | null;
  /**
   * Distinct internal pages that link to this URL (nofollow included, self-links
   * excluded). Set on every row by a rules run, a 0 included; null only on a
   * crawl judged before 29c, which means not measured and never zero.
   */
  inlinksInternal: number | null;
  /**
   * Distinct internal / external link targets on this page (self-links and
   * nofollow included). Set on fetched-OK pages by a rules run; null on every
   * other row and on a crawl judged before 29c.
   */
  outlinksInternal: number | null;
  outlinksExternal: number | null;
  /**
   * The share of internal link weight the page holds (random-surfer model,
   * damping 0.85), scaled 0-100 on a log scale so 100 is the crawl's top page.
   * Null for a page outside the link graph (not fetched-OK) and on a crawl
   * judged before 29c.
   */
  linkScore: number | null;
  /** How the crawler found this URL: seed, link, sitemap or redirect. */
  discoveredVia: string;
  wordCount: number | null;
  /**
   * The same count minus the words the page's own markup says are not
   * displayed. Null on a page no Phase-7-or-later analyzer ran on.
   */
  renderableWordCount: number | null;
  rendered: boolean;
  /** The browser's `innerText` count — what a reader sees. Read by no rule. */
  renderedWordCount: number | null;
  /**
   * The analyzer's renderable count over the post-JavaScript DOM: the rendered
   * side of `content.csr-dependent`, comparable with `renderableWordCount`
   * because one function produced both. Null on an unrendered page and on every
   * page of a pre-Phase-8 crawl.
   */
  renderedRenderableWordCount: number | null;
  /** Why an ATTEMPTED render produced nothing. Null is not "it worked". */
  renderError: string | null;
  /**
   * When the crawl fetched this page (migration 0016), or null on a row written
   * before the column existed. Serialised as an ISO timestamp by both
   * transports, like every other instant this surface publishes.
   */
  fetchedAt: Date | null;
  /**
   * The 5xx RE-VERIFICATION pass's second observation, in the `fetchClass`
   * vocabulary. NULL MEANS NOBODY ASKED — the pass only ever asks about a page
   * whose first fetch was `server_error`, so null is what a healthy page carries.
   * `server_error` again is a confirmed outage; anything the site answered that
   * is not a 5xx is the transient case `http.server-error-transient` reports;
   * `timeout`, `network_error`, `blocked` and `disallowed` are the second look
   * learning nothing, and the finding stays `critical`.
   */
  recheckFetchClass: string | null;
  /** The status the second look got. Null when there was no response at all. */
  recheckStatusCode: number | null;
  /**
   * Why the second look ended as it did, or why it was never made: the fetch
   * layer's own sentence, and `recheck-cap` on a row the pass's budget stopped
   * short of. Null with a null class means nobody asked at all.
   */
  recheckReason: string | null;
  /** When the pass settled this row. Null exactly when `recheckFetchClass` is. */
  recheckAt: Date | null;
}

/** The datasets `GET /crawls/:id/export` can write. */
export type ExportDataset = "issues" | "pages" | "metrics";
export const EXPORT_DATASETS: readonly ExportDataset[] = ["issues", "pages", "metrics"];

/** What an export answers with: where the file is, not what is in it. */
export interface ExportResult {
  dataset: ExportDataset;
  /**
   * Absolute path, under the server's export directory. One file per (crawl,
   * dataset): a re-export replaces it rather than adding a second copy.
   */
  path: string;
  rows: number;
  /** Size of the gzipped file on disk. */
  bytes: number;
  /**
   * Present only on the `issues` dataset: the rules the crawl's judgement
   * disables, whose stored findings the file leaves out (sorted; `[]` when
   * none). Without it a reader could not tell "filtered out" from "did not
   * fire".
   */
  disabledRules?: string[];
  /**
   * Beside `disabledRules`, always together: the rules the stored rules run
   * left out because this is a list crawl (`JudgementView.notMeasured`), whose
   * absence from the file is "not measured", never "clean"; `[]` on a spider
   * crawl (27c final wave M16).
   */
  notMeasured?: NotMeasured;
}

/**
 * What a CSV export answers with. A DIFFERENT SHAPE from `ExportResult`, and
 * deliberately: the JSONL answer is a contract callers already parse, and
 * growing a `format` key onto it would change a response nobody asked to
 * change. The two are told apart by their own keys — `dataset` on one, `format`
 * and `view` on the other.
 */
export interface CsvExportResult {
  format: "csv";
  view: CsvViewName;
  /** Present only on `issue_urls`, which is a view of ONE rule. */
  ruleId?: string;
  /** Present only on `metric_table`, which is a view of ONE metric. */
  metricId?: string;
  path: string;
  /** DATA rows. The header is always written and is never counted here. */
  rows: number;
  bytes: number;
  /**
   * The rules the crawl's judgement disables, whose findings the file leaves
   * out — present on the four views that read findings (`issues`,
   * `issue_urls`, `issues_overview`, `crawl_overview`), as on the `issues`
   * JSONL dataset's answer, so a reader can tell "filtered out" from "did not
   * fire". Absent on the views that read no findings.
   */
  disabledRules?: string[];
  /**
   * What the file does not count. Beside `disabledRules` on the four findings
   * views (`ExportResult.notMeasured`), and ALONE on `structured_data_nodes`,
   * which reads no findings and names the unresolved references it does not
   * count on a crawl not wholly at extraction 4 (`[]` otherwise). Absent on the
   * other views.
   */
  notMeasured?: NotMeasured;
}

/** A prepared CSV stream: validated, not yet read. */
export interface CsvStream {
  view: CsvViewName;
  ruleId: string | null;
  /** The metric `metric_table` was asked for; null on every other view. */
  metricId: string | null;
  /** Deterministic per (crawl, view, rule) — what a browser saves it as. */
  filename: string;
  /**
   * The disabled rules the file leaves out, read with the rows' judgement;
   * null on a view that reads no findings (`CsvExportResult.disabledRules`).
   */
  disabledRules: string[] | null;
  /**
   * Beside `disabledRules`, null with it (`ExportResult.notMeasured`) — except
   * on `structured_data_nodes`, which reads no findings and still names what it
   * does not count (unresolved references below extraction 4).
   */
  notMeasured: NotMeasured | null;
  /**
   * The file, record by record, header first.
   *
   * ONE YIELD IS ONE RECORD, never one line: a cell holding a newline is quoted
   * and spans two lines while remaining one row. That is why the row count is
   * yields minus the header and not a line count.
   */
  records(): AsyncGenerator<string>;
}

/** What the two halves of `export_crawl` were asked for, after validation. */
type ExportRequest =
  | { format: "jsonl.gz"; dataset: ExportDataset }
  | { format: "csv"; view: CsvViewName; ruleId: string | null; metricId: string | null };

/** Sample URLs carried on an issue group. Five is a sample; more is a slice. */
export const ISSUE_SAMPLE_URLS = 5;

/**
 * Rows read per round trip while exporting.
 *
 * The memory contract (hard rule 6) applies to a 50k-page crawl's export
 * exactly as it applies to the crawl: RAM is O(batch), never O(rows). The
 * export reads a keyset page, writes it into the gzip stream, and lets it go —
 * there is no array of findings anywhere in this file.
 */
export const EXPORT_BATCH = 500;

/**
 * Severity as a sort key, in SQL.
 *
 * Ordering happens in the database, not in JavaScript: a keyset cursor compares
 * against the same expression the ORDER BY uses, so the two must be one
 * expression rather than two implementations that agree today. `else 3` is
 * unreachable — every severity is written from a rule's own identity, which
 * `defineRule` constrains to the three — and it is there so that a row with a
 * severity the ruleset cannot produce sorts last and stays VISIBLE, rather than
 * getting a null rank that a keyset comparison would silently skip.
 */
const SEVERITY_RANK = sql`case i.severity when 'critical' then 0 when 'warning' then 1 when 'info' then 2 else 3 end`;

/**
 * The same order as `SEVERITY_RANK`, in JavaScript — for the one listing that
 * is sorted in memory because its rows are the registry rather than a table
 * (`rulesCatalog`).
 *
 * A `Record<Severity, number>` and not a lookup with a default: `Severity` is
 * closed, so a fourth severity would fail to compile here instead of silently
 * sorting somewhere. That is the property `SEVERITY_RANK`'s `else 3` buys in
 * SQL, where the value arrives from a row this process did not write.
 */
const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

/**
 * THE CATALOG'S ORDER: severity then id for the rules that FIND, and the
 * declared display order then id for the rules that MEASURE.
 *
 * The rules that find are unchanged and stay in `listIssues`' own order, so a UI
 * rendering both puts the same rule in the same place twice — that property was
 * the whole reason for the severity sort and nothing here touches it.
 *
 * The metrics sort among THEMSELVES, and the reason they can is that they are
 * all `info` and none of them ever appears in `listIssues`: a metric writes no
 * finding row, so no other listing has an opinion about where it goes. Ordering
 * them by id put `site.health` — the census every other metric table is a part
 * of — tenth of fourteen, which is an accident of the alphabet rather than a
 * decision. So the decision is declared, on the table itself
 * (`MetricTableCommon`), and read here.
 *
 * They form ONE BLOCK at the end of the `info` band rather than interleaving
 * with the info findings by id, because a client reading the catalog top to
 * bottom draws the metric section from a contiguous run — the demo does exactly
 * that (src/demo/index.html), and it invents no order of its own.
 */
function catalogOrder(a: AnyRule, b: AnyRule): number {
  const bySeverity = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
  if (bySeverity !== 0) return bySeverity;
  // Findings before metrics inside a band. Both are the same kind or this is
  // the answer; only then is either sub-order asked for.
  const kindRank = (rule: AnyRule): number => (rule.kind === "metric" ? 1 : 0);
  const byKind = kindRank(a) - kindRank(b);
  if (byKind !== 0) return byKind;
  if (a.kind === "metric" && b.kind === "metric") {
    const byOrder = metricTableOrder(a.table) - metricTableOrder(b.table);
    if (byOrder !== 0) return byOrder;
  }
  return a.id.localeCompare(b.id);
}

/**
 * `SEVERITY_ORDER` for a severity that came off a ROW rather than out of the
 * registry — the same `else 3` `SEVERITY_RANK` uses, and for the same reason: a
 * value this ruleset cannot produce sorts last and stays visible rather than
 * being dropped or crashing the sort.
 */
function severityRank(severity: string): number {
  return severity in SEVERITY_ORDER ? SEVERITY_ORDER[severity as Severity] : 3;
}

/**
 * `crawls.site_url`'s hostname, in SQL.
 *
 * Every row this engine writes went through `normalizeUrl`, so `site_url` is
 * `scheme://host[:port]/path` with the host already lowercased — but the pattern
 * is written to survive a row we did not write: it accepts (and discards) a
 * userinfo section and it keeps an IPv6 literal's brackets, which is the
 * spelling `URL.hostname` and therefore `hostnameSpellings` both use. A
 * `site_url` the pattern cannot read yields null, which matches no family and so
 * hides the row from a site filter rather than offering it to the wrong site.
 */
/**
 * The one fetch class the recheck block is about, TYPED so a rename in
 * `src/crawl/fetch-page.ts` stops compiling here rather than turning
 * `recheckCoverage`'s counts silently to zero. The class names beside it are
 * imported sets (`RECHECK_CLEARED`) for the same reason.
 */
const SERVER_ERROR_CLASS: FetchClass = "server_error";

/**
 * The first-observation classes `crawl_status.recheck.noResponse` counts:
 * the rule's own `NO_RESPONSE` set, so `noResponse.pages` is by construction the
 * rows the `http.no-response` pair judges. EXPORTED for the cross-module test
 * (test/rules/status.test.ts) that pins it, the pass's no-response walk and the
 * rule to one set.
 */
export const NO_RESPONSE_CLASSES: readonly string[] = [...NO_RESPONSE];

/**
 * What `markCrawlFailed` writes into `crawls.failure_reason` (migration 0017).
 *
 * A CONSTANT, and exported, because it is the one failure sentence on this
 * surface that nothing threw: an operator retired a row whose worker was gone,
 * and the sentence has to say that rather than imply a crawl that broke. A test
 * asserting it by re-typing the prose would go quietly green the day somebody
 * reworded it (the `RESOURCE_CAP_REASON` discipline, one column along).
 */
export const MARKED_FAILED_REASON =
  "marked failed by an operator: no worker held it";

const CRAWL_HOSTNAME = sql`substring(lower(${crawls.siteUrl}) from '^[a-z][a-z0-9+.-]*://(?:[^@/]*@)?(\\[[^\\]]*\\]|[^:/?#]*)')`;

/**
 * The hostnames that ARE this site, for a caller-supplied URL — the crawler's
 * own list, never a second definition of it.
 *
 * Refuses anything that is not an http(s) URL by name. `normalizeUrl` is the
 * parse and the scheme check in one (it returns null for both), which is the
 * same step `startCrawl` takes on a seed.
 */
function siteFamily(siteUrl: string): string[] {
  const normalised = normalizeUrl(siteUrl.trim());
  if (normalised === null) {
    throw new ServiceError("VALIDATION", `siteUrl is not an http(s) URL: ${clip(siteUrl)}`);
  }
  return hostnameSpellings(new URL(normalised).hostname);
}

/**
 * Whether two site URLs name the same site, by the engine's one definition of
 * "the same site": the apex and its `www` twin, any scheme, any port.
 *
 * The comparison is `spellings(a) ∋ host(b)` rather than an equality of apexes,
 * so it keeps answering correctly if `hostnameSpellings` ever learns a third
 * spelling.
 */
function sameHostFamily(a: string, b: string): boolean {
  return hostnameSpellings(new URL(a).hostname).includes(new URL(b).hostname);
}

/**
 * A rule's truncation note for one crawl, as a scalar subquery — read
 * RULE-WIDE, correlated against whatever the enclosing query calls `i`.
 *
 * ONE EXPRESSION, TWO READERS. `listIssues` lifts the note onto a group and
 * `rulesCatalog` reduces it to "this count is a floor"; both must agree about
 * WHICH note belongs to a rule, or the triage view and the checklist would
 * disagree about whether the same number is exact. The rule-wide scoping (no
 * severity or page-type predicate) is deliberate and is argued in `listIssues`:
 * no filter may be able to hide a truncation.
 */
function truncationNote(crawlId: string): SQL {
  return sql`(select i2.details_jsonb->'truncated'
                from issues i2
               where i2.crawl_id = ${crawlId}
                 and i2.rule_id = i.rule_id
                 and i2.details_jsonb->'truncated' is not null
               limit 1)`;
}

/** The filters `GET /crawls/:id/issues` accepts. Every one is validated. */
export interface IssueQuery {
  severity?: string;
  checkId?: string;
  ruleId?: string;
  category?: string;
  pageType?: string;
  limit?: number;
  cursor?: string;
}

export interface MetricQuery {
  metricId?: string;
  scope?: string;
  scopeValue?: string;
  limit?: number;
  cursor?: string;
}

export interface PageQuery {
  pageType?: string;
  statusCode?: number;
  indexable?: boolean;
  rendered?: boolean;
  fetchClass?: string;
  discoveredVia?: string;
  limit?: number;
  cursor?: string;
}

/** The filters `GET /crawls/:id/structured-data` accepts. Every one is validated. */
export interface StructuredDataQuery {
  pageType?: string;
  /** One of `STRUCTURED_DATA_FORMATS`: pages holding at least one block of it. */
  format?: string;
  limit?: number;
  cursor?: string;
}

/** The filters `GET /crawls/:id/anchors-by-target` accepts. Every one is validated. */
export interface AnchorsByTargetQuery {
  pageType?: string;
  limit?: number;
  cursor?: string;
}

/**
 * One page of the `structured_data` listing (Phase 29a): what the page's blocks
 * are, each top-level node with its properties (29a rework), and how many
 * problems they carry.
 *
 * The counts are ruling R0.8's, named after the registry's two non-critical
 * severities (`src/api/structured-data.ts` lists what each sums).
 * `microdataErrors` and `skips` are null on a page extracted below version 4,
 * which never looked for microdata: not measured, never zero. `warningCount`
 * then includes no microdata errors, because none were counted.
 */
export interface StructuredDataPageRow {
  url: string;
  pageType: string | null;
  indexable: boolean | null;
  formats: StructuredDataFormat[];
  types: string[];
  /**
   * Each block's top-level node, in block order:
   * `{format, path, type, types, typesCapped, properties, propertiesCapped}` —
   * `type` the primary type, `types` every type the node states (a microdata
   * or RDFa node states one at extraction 4, and from extraction 5 every
   * itemtype / typeof token), both lists capped per node.
   */
  nodes: StructuredDataNode[];
  warningCount: number;
  infoCount: number;
  /**
   * `infoCount` is a lower bound ("at least"): a block of the page left ids out
   * of its verdict (`idsTruncated`: an id over the length limit, or the block's
   * id budget), so unresolved references may be missing from it. False on a
   * crawl that does not measure references.
   */
  infoCountAtLeast: boolean;
  jsonLdParseErrors: number;
  microdataErrors: number | null;
  skips: ProjectedSkips | null;
  /**
   * The page's stored blocks reached the analyzer's cap
   * (`MAX_STRUCTURED_DATA_BLOCKS`): blocks past it were not stored, so an id a
   * reference names may be defined there (review I3). From extraction 5 it is
   * `blocksDropped > 0`; below it, the stored block count reaching the cap.
   */
  blocksAtCap: boolean;
  /** Blocks past the per-page cap that were not stored. Null below extraction 5: not counted. */
  blocksDropped: number | null;
  /** Nodes past the per-block cap that were not stored. Null below extraction 5: not counted. */
  nodesDropped: number | null;
  /**
   * A block on the page cut one of the lists the counts read at
   * `MAX_PROBLEMS_PER_LIST`: `warningCount` / `infoCount` may be short (final
   * review I1). The unresolved count is exact (`infoCountAtLeast` says when it
   * is a lower bound); it is capped (true) here when the page has more than 50.
   */
  problemsCapped: boolean;
}

/**
 * A crawl this process means to run. It carries no config: the runner reads
 * the row's stored config when it dequeues the crawl (`runQueued`), so a
 * change made while the crawl waited is the one it runs with.
 */
/** The `crawl` half of a config patch, parsed (`ApiService.parseCrawlPatch`). */
interface CrawlPatch {
  /** Each wire field's value as its own schema parsed it. */
  values: Record<string, unknown>;
  /** The same fields as sent, for the Ruling 12 "unchanged" comparison. */
  sent: Record<string, unknown>;
  /** Operator-only keys as sent: no change if equal to the stored value, else refused. */
  operatorOnly: Record<string, unknown>;
  /**
   * The keys `crawl_config_get` reports and nothing sets (`REPORTED_CRAWL_KEYS`),
   * as sent: no change if equal to the reported value, else refused as `never`.
   */
  reported: Record<string, unknown>;
  /**
   * The credential fields (27c), RAW: not schema-parsed here, because a field
   * sent back exactly as `crawl_config_get` showed it (`[redacted]`) is "no
   * change", which only the row can say. Validated in the transaction.
   */
  secrets: Partial<Record<CredentialField, unknown>>;
}

/** The three credential fields, as a request body names them. */
type CredentialField = keyof CrawlCredentials;
const CREDENTIAL_FIELDS: readonly CredentialField[] = ["requestHeaders", "httpAuth", "cookies"];

/**
 * Why a list crawl's `maxPages` below its distinct list is refused (Deviation
 * 4) — one wording for `crawl_start` and `crawl_config_set` (27c final wave
 * M14). The caller appends what else it can offer.
 */
function listBudgetShortfall(maxPages: number, listCount: number): string {
  return (
    `maxPages ${maxPages} is below the ${listCount} distinct URLs this list crawl ` +
    "names, so some would never be fetched, and every listed URL must end in a " +
    `classified row. Raise maxPages to at least ${listCount}`
  );
}

/**
 * Keys of `crawl_config_get`'s `crawl` that report a fact about the crawl
 * rather than a setting (27c T9): the list's size and duplicates, and when the
 * scope lists last changed. Their mutability is `never`; the whole `crawl`
 * object sent back carries them unchanged, and that is no change.
 */
export const REPORTED_CRAWL_KEYS: readonly string[] = ["listUrlCount", "listDuplicates", "scopeChangedAt"];

/**
 * Why a credential field's value, as a request carries it, is refused — the
 * redaction marker where a value belongs, or `credentialFieldError`'s reason —
 * or null. Every message names the field and the header or cookie NAME only.
 */
function credentialInputError(field: CredentialField, value: unknown): string | null {
  return redactionMarkerError(field, value) ?? credentialFieldError(field, value);
}

/**
 * The credentials a `crawl_resume` / `crawl_render` request carries, validated,
 * or `undefined` when it carries none. An invalid field is a VALIDATION naming
 * it (and a header or cookie NAME, never a value). Empty lists are dropped, so
 * what is returned has exactly the shape `shapeOf` reads.
 */
function credentialsInputOf(input: CrawlCredentials): CrawlCredentials | undefined {
  let given = false;
  const out: { -readonly [K in CredentialField]?: CrawlCredentials[K] } = {};
  for (const field of CREDENTIAL_FIELDS) {
    const value: unknown = input[field];
    if (value === undefined) continue;
    given = true;
    const why = credentialInputError(field, value);
    if (why !== null) throw new ServiceError("VALIDATION", why);
    if (field === "requestHeaders") {
      if (Object.keys(value as object).length > 0) out.requestHeaders = value as Record<string, string>;
    } else if (field === "cookies") {
      if ((value as unknown[]).length > 0) out.cookies = value as Array<{ name: string; value: string }>;
    } else {
      out.httpAuth = value as { username: string; password: string };
    }
  }
  return given ? out : undefined;
}

/**
 * `crawl_config_get`'s `crawl`: the stored config less `findingCap` (the
 * judgement's) and less `credentialShape`, which is shown as the three
 * credential fields with every value `[redacted]` (`redactedCredentials`),
 * plus `scopeChangedAt` from its column. A stored shape this cannot read is a
 * 409 naming the crawl, as every other unreadable stored config is.
 */
function crawlViewOf(
  crawlId: string,
  config: Record<string, unknown>,
  scopeChangedAt: Date | null,
): Record<string, unknown> {
  const { findingCap: _findingCap, credentialShape: _shape, ...crawl } = config;
  // A value under one of the three keys would be a secret in the row, which
  // this engine never writes: refused loudly, and never shown.
  const stray = CREDENTIAL_FIELDS.filter((field) => Object.hasOwn(config, field));
  if (stray.length > 0) {
    throw new Error(
      `crawl ${crawlId}: stored config holds ${stray.join(", ")}, a credential this engine never ` +
        "stores; it is not shown",
    );
  }
  let shape: CredentialShape | null;
  try {
    shape = storedCredentialShape(config, crawlId);
  } catch (error) {
    throw new ServiceError("CONFLICT", messageOf(error));
  }
  return {
    ...crawl,
    ...redactedCredentials(shape),
    scopeChangedAt: scopeChangedAt === null ? null : scopeChangedAt.toISOString(),
  };
}

/**
 * What a resume of one crawl would have to do — see `owedWork`, which is the
 * only place these numbers are produced and the docblock that argues them.
 */
interface OwedWork {
  /** Frontier rows never leased. */
  pending: number;
  /** Frontier rows a worker leased and did not come back for. */
  expired: number;
  /** `resources` rows with a null `fetch_class`, or 0 when the pass is off. */
  resources: number;
  /** Whether this crawl was configured with `fetchResources: false`. */
  resourcesOff: boolean;
  /** Crawled pages awaiting the render pass. NOT part of `total`. */
  renderPending: number;
  /** `pending + expired + resources`: what a continuation would consume. */
  total: number;
}

export class ApiService {
  private readonly registry: Registry;
  private readonly log: (line: string) => void;
  /**
   * The registry, indexed for read-time copy joins — built ONCE per server.
   *
   * `buildRegistry()` runs `defineRule` over every rule in the ruleset. It is
   * cheap but it is not free, and a per-request rebuild would put it on the hot
   * path of every issues and metrics page an agent asks for. The rules are
   * immutable for the life of the process, so the index is too.
   */
  private readonly rules: Map<string, AnyRule>;
  /** Finding-rule ids by the check they claim, and by category. */
  private readonly findingRulesByCheck: Map<string, string[]>;
  private readonly findingRulesByCategory: Map<string, string[]>;
  /** Every claimed check / category, finding rules and metric rules alike. */
  private readonly allChecks: Set<string>;
  private readonly allCategories: Set<string>;
  private readonly exportDir: string;
  /**
   * Where this server's render passes keep their serialised documents — the
   * ROOT, under which the pass makes one directory per crawl.
   *
   * Resolved once, here, exactly as `exportDir` is and for the same reason: the
   * value is stored in `pages.rendered_html_path` and read back by a person who
   * will not be standing in this process's working directory. Unset means
   * `renders/` under it, which is what `RENDER_HTML_DIR` names.
   */
  private readonly renderDir: string;

  /**
   * The crawls' credential VALUES, encrypted in `crawl_credentials` (Phase 28b
   * item 10; it replaced the in-memory store of 27c/27d). The row of a crawl
   * keeps `credentialShape` (names only); the values are written through the
   * vault in the same transaction as the crawl change that carries them, and
   * read back where a run needs them. Never logged, never answered.
   *
   * A crawl's row stays until it is cancelled or deleted, or the retention
   * sweep removes it once the crawl has been settled `credentialRetentionDays`
   * (Deviation 9: a render pass on a finished crawl needs them). A restart
   * keeps them; a row this process cannot decrypt is `CREDENTIALS_REQUIRED` on
   * a resume or a render, and pauses a queued crawl `credentials_unreadable`.
   */
  private readonly vault: CredentialVault;
  /**
   * `ServiceConfig.credentialRetentionDays`, validated at construction; read by
   * whatever runs the retention sweep (`CredentialVault.sweepExpired`).
   */
  readonly credentialRetentionDays: number;

  /**
   * Who runs the crawls this service accepts (`ServiceConfig.crawlRunner`):
   * its own `JobRunner` (`in-process`, the default) or the workers.
   */
  private readonly crawlRunner: "in-process" | "workers";
  /**
   * This process's `instances` row, registered on first need (a constructor
   * cannot wait for a database): the pin of its in-process crawl jobs and of
   * the render and rules jobs it runs, and their `claimed_by`.
   */
  private instance: Promise<string> | null = null;
  /** The instance's heartbeat (Ruling R10: only a live instance's jobs are held). */
  private beat: NodeJS.Timeout | null = null;
  /**
   * The render and rules jobs this process is running now (`withPinnedJob`'s
   * `held`), so the heartbeat stamps their rows too (28b T4b).
   */
  private readonly pinnedJobs = new Set<string>();
  /** `ServiceConfig.timing` over the defaults: heartbeat period, liveness window. */
  private readonly timing: Timing;
  /**
   * This process's synchronous-run slots (`ServiceConfig.maxApiRuns`, 29f G2):
   * `crawl_rules` and `crawl_render` take one before they claim, and a call
   * that finds none is refused `SERVER_BUSY`.
   */
  private readonly runSlots: RunSlots;
  /** `ServiceConfig.maxApiRunsPerTenant`, validated: `withPinnedJob`'s `maxPerTenant`. */
  private readonly maxApiRunsPerTenant: number;
  /** The in-process runner, built with the instance on first need. */
  private runner: Promise<JobRunner> | null = null;
  /** The in-process credential retention sweep's timer (R15); null in `workers` mode. */
  private sweepTimer: NodeJS.Timeout | null = null;
  /** The sweep in flight, if any: sweeps never overlap, and `close()` waits for one. */
  private sweeping: Promise<void> | null = null;
  /**
   * This process's scheduler candidate (`ServiceConfig.scheduler`), built when
   * the instance registers; null when the config leaves it off.
   */
  private scheduler: Scheduler | null = null;
  /** The database URL the scheduler's own session connects with; null when it is off. */
  private readonly schedulerUrl: string | null = null;
  /** Set by `stopScheduler()`: a registration that completes later starts no scheduler. */
  private schedulerHalted = false;
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly config: ServiceConfig,
  ) {
    // Built once, here: `buildRegistry` runs `defineRule` over every rule, so a
    // rule missing its client-facing copy throws at server construction rather
    // than at the first `POST /crawls/:id/rules`.
    this.registry = buildRegistry();
    this.rules = new Map(this.registry.all().map((rule) => [rule.id, rule]));
    this.findingRulesByCheck = new Map();
    this.findingRulesByCategory = new Map();
    this.allChecks = new Set();
    this.allCategories = new Set();
    for (const rule of this.registry.all()) {
      for (const check of rule.checkIds) this.allChecks.add(check);
      this.allCategories.add(rule.category);
      // Metric rules are indexed for the "claimed, but not by a finding rule"
      // refusal below and NOT as issue filters: no finding ever carries a
      // metric id, so a metric-only filter on `issues` is a question whose
      // answer is structurally empty, and an empty page would read as "this
      // site is clean".
      if (rule.kind === "metric") continue;
      for (const check of rule.checkIds) push(this.findingRulesByCheck, check, rule.id);
      push(this.findingRulesByCategory, rule.category, rule.id);
    }
    // The keys a crawl's REQUEST decides (27c): what is listed, and which
    // credentials it carries. An operator default for any of them would be
    // overwritten by every start, or worse, carried into a crawl that never
    // asked for it — refused at construction, where the operator reads it.
    for (const key of REQUEST_ONLY_CRAWL_KEYS) {
      if (config.crawlDefaults !== undefined && Object.hasOwn(config.crawlDefaults, key)) {
        throw new Error(
          `ServiceConfig.crawlDefaults.${key} is not an operator default: a crawl's ` +
            `request decides it (Phase 27c)`,
        );
      }
    }
    this.log = config.log ?? ((line) => console.error(line));
    // The operator's identity defaults are validated here, once, naming the
    // setting: a bad default must not surface as a 400 on every start that
    // names no identity field (Phase 29d).
    try {
      this.identityOf({} as CrawlRequestFields);
    } catch (error) {
      if (error instanceof CrawlIdentityError) {
        throw new Error(`ServiceConfig.crawlDefaults: ${error.field}: ${error.message}`);
      }
      throw error;
    }
    // The keys are checked by the vault's constructor, the retention here:
    // both are refused at construction, naming the field, never a value.
    this.vault = new CredentialVault(db, config.credentialKeys);
    this.credentialRetentionDays = config.credentialRetentionDays ?? DEFAULT_CREDENTIAL_RETENTION_DAYS;
    assertRetentionDays(this.credentialRetentionDays, "ServiceConfig.credentialRetentionDays");
    this.exportDir = resolvePath(config.exportDir ?? joinPath(process.cwd(), "exports"));
    this.renderDir = resolvePath(config.renderDir ?? joinPath(process.cwd(), RENDER_HTML_DIR));
    this.timing = timingWith(config.timing);
    // The two run caps (29f G2), refused here naming the field, never read as
    // a default: absent is the default, anything present must be one.
    const maxApiRuns = config.maxApiRuns ?? DEFAULT_API_MAX_RUNS;
    assertPositiveWhole(maxApiRuns, "ServiceConfig.maxApiRuns");
    this.runSlots = new RunSlots(maxApiRuns);
    this.maxApiRunsPerTenant = config.maxApiRunsPerTenant ?? DEFAULT_TENANT_MAX_API_RUNS;
    assertPositiveWhole(this.maxApiRunsPerTenant, "ServiceConfig.maxApiRunsPerTenant");
    this.crawlRunner = config.crawlRunner ?? "in-process";
    if (this.crawlRunner !== "in-process" && this.crawlRunner !== "workers") {
      throw new Error(
        `ServiceConfig.crawlRunner must be "in-process" or "workers", got ${JSON.stringify(this.crawlRunner)}`,
      );
    }
    const scheduler = config.scheduler;
    if (scheduler !== undefined && typeof scheduler !== "boolean" && (typeof scheduler !== "object" || scheduler === null)) {
      throw new Error("ServiceConfig.scheduler must be a boolean or a SchedulerTestSeam object");
    }
    // Everything the scheduler is built from, checked here, where the
    // operator reads a refusal — not inside the registration it starts with.
    if (scheduler !== undefined && scheduler !== false) {
      this.schedulerUrl = connectionStringOf(db);
      const key = scheduler === true ? undefined : scheduler.lockKey;
      if (key !== undefined && !Number.isSafeInteger(key)) {
        throw new Error(`ServiceConfig.scheduler.lockKey must be a whole number, got ${String(key)}`);
      }
    }
    if (this.crawlRunner === "in-process") this.startCredentialSweep();
    if (scheduler !== undefined && scheduler !== false) {
      // The scheduler starts with the instance (`startScheduler`). An entry
      // point awaits `instanceId()` at boot, so a failed registration is its
      // boot error; this start is for a library caller who sets the flag and
      // asks nothing else, and a failure here is said, and tried again by the
      // next `instanceId()`.
      this.instanceId().catch((error: unknown) => {
        this.log(
          `api: the scheduler is not running: registering this instance failed — ${detailOf(error)}; ` +
            "it starts when a later call registers it",
        );
      });
    }
  }

  /**
   * The credential retention sweep of an in-process service (R15): every
   * `timing.reapEvery`, `vault.sweepExpired` deletes the stored credentials of
   * crawls settled more than `credentialRetentionDays` ago. It is NEVER a
   * reaper — no abandon, no pause, no requeue — because an in-process service
   * runs none (R10); in `workers` mode the reaper of a worker or of
   * `api:serve` sweeps. A failed sweep is logged loudly and tried again at the
   * next tick; the first is one period after construction, never at it.
   */
  private startCredentialSweep(): void {
    this.sweepTimer = setInterval(() => {
      if (this.closed || this.sweeping !== null) return;
      this.sweeping = this.vault
        .sweepExpired(new Date(), this.credentialRetentionDays)
        .then((swept) => {
          if (swept > 0) this.log(`api: credential retention sweep removed ${swept} expired row(s)`);
        })
        .catch((error: unknown) => {
          this.log(`api: the credential retention sweep failed — ${detailOf(error)}; retrying at the next tick`);
        })
        .finally(() => {
          this.sweeping = null;
        });
    }, this.timing.reapEvery);
    this.sweepTimer.unref();
  }

  /**
   * This process's instance id (`instances`), registering it on first call:
   * role `all` when it runs its own crawls, `api` when the workers do. A failed
   * registration is not kept: the next call tries again, and this one's caller
   * sees the error.
   */
  instanceId(): Promise<string> {
    if (this.instance === null) {
      const registering = registerInstance(this.db, this.crawlRunner === "in-process" ? "all" : "api").then(
        (id) => {
          this.startHeartbeat(id);
          this.startScheduler(id);
          return id;
        },
      );
      this.instance = registering;
      registering.catch(() => {
        if (this.instance === registering) this.instance = null;
      });
    }
    return this.instance;
  }

  /**
   * Beat this process's instance every `timing.heartbeat`, with the ids of the
   * crawl jobs its runner is running and of the render and rules jobs it is
   * running itself (`pinnedJobs`). The instance holds all of them, so it is
   * beaten here, once, in either mode (the runner is built with `heartbeat:
   * false`) — through the runner when there is one, which stops any crawl job
   * the beat answers as no longer this instance's (28b T4b). A render or rules
   * pass is not stopped that way: neither can be interrupted, and a dead
   * process's pass is what liveness reads, not a live one's. A beat that fails
   * is logged, never thrown into the void.
   */
  private startHeartbeat(instanceId: string): void {
    if (this.beat !== null || this.closed) return;
    this.beat = setInterval(() => {
      void (async () => {
        const runner = this.runner === null ? null : await this.runner.catch(() => null);
        const pinned = [...this.pinnedJobs];
        if (runner === null) {
          await heartbeat(this.db, instanceId, pinned, {
            warnAfterMs: this.timing.deadAfter / 2,
            log: this.log,
          });
        }
        else await runner.beatOnce(pinned);
      })().catch((error: unknown) => {
        this.log(`api: instance ${instanceId} heartbeat failed — ${detailOf(error)}`);
      });
    }, this.timing.heartbeat);
    this.beat.unref();
  }

  /**
   * Start this process's scheduler candidate (`ServiceConfig.scheduler`), once,
   * when the instance registers — never after `close()` has begun. It fires
   * with this service's crawl pin (C4) and allowlist gate. In-process, the
   * runner is started with it: a fired crawl is pinned to this instance, and
   * nothing else would start the runner that claims it.
   */
  private startScheduler(instanceId: string): void {
    const seam = this.config.scheduler;
    if (seam === undefined || seam === false || this.schedulerUrl === null) return;
    if (this.closed || this.schedulerHalted || this.scheduler !== null) return;
    const scheduler = new Scheduler(this.schedulerUrl, this.db, {
      vault: this.vault,
      hostAllowed: (host) => this.crawlHostAllowed(host),
      pin: this.crawlRunner === "in-process" ? instanceId : null,
      log: this.log,
      instanceId,
      timing: this.timing,
      ...(seam === true ? {} : seam),
    });
    scheduler.start();
    this.scheduler = scheduler;
    this.crawlJobRunner()?.catch((error: unknown) => {
      this.log(
        `api: the in-process runner did not start beside the scheduler — ${detailOf(error)}; crawls the ` +
          "scheduler fires stay queued for this instance until a later start or resume builds it",
      );
    });
  }

  /**
   * Stop this process's scheduler, if it runs one, and never start one after:
   * the first step of a shutdown (`api:serve` calls it before its reaper and
   * `close()`; `close()` calls it first too). Rejects when the scheduler's
   * release of its lock failed; its session is ended either way.
   */
  async stopScheduler(): Promise<void> {
    this.schedulerHalted = true;
    if (this.scheduler !== null) await this.scheduler.stop();
  }

  /**
   * The in-process runner — one crawl at a time, over the crawl jobs pinned to
   * this instance — started on first need. Null in `workers` mode, and null
   * once `close()` has begun: a start or resume that passed its closed check
   * before the close reaches here later, and its job stays queued, pinned to
   * an instance that is stopped — nobody's, and `crawl_resume` adopts it.
   */
  private crawlJobRunner(): Promise<JobRunner> | null {
    if (this.crawlRunner !== "in-process") return null;
    if (this.closed) {
      this.log("api: a crawl job was enqueued as this server closed; no runner is started for it");
      return null;
    }
    if (this.runner === null) {
      const building = this.instanceId().then((instanceId) => {
        const runner = new JobRunner(this.db, {
          instanceId,
          // Its crawls, and the chain links of the crawls it fired (28c): every
          // one pinned to this instance (C4).
          kinds: ["crawl", "render", "rules"],
          pinnedTo: instanceId,
          concurrency: 1,
          execute: (job, signal) =>
            job.kind === "crawl" ? this.runQueued(job, signal) : this.runChainLink(job, signal),
          log: this.log,
          timing: this.timing,
          // This service beats the instance itself (`startHeartbeat`).
          heartbeat: false,
        });
        runner.start();
        return runner;
      });
      this.runner = building;
      building.catch(() => {
        if (this.runner === building) this.runner = null;
      });
    }
    return this.runner;
  }

  /**
   * After a crawl job of this service was enqueued: in-process, wake the runner
   * and wait for its claim, so an idle server answers `queuePosition: 0` for a
   * crawl it has just started (before 28b the queue started it synchronously).
   */
  private async afterEnqueue(): Promise<void> {
    const runner = this.crawlJobRunner();
    if (runner !== null) await (await runner).wake();
  }

  /** The pin of a crawl job this service enqueues: itself in-process, nobody for the workers. */
  private async crawlJobPin(): Promise<string | undefined> {
    return this.crawlRunner === "in-process" ? await this.instanceId() : undefined;
  }

  /**
   * Check a crawl-start body without starting anything: `config_validate`, and
   * the check `startCrawl` acts on. One function, so the dry run and the real
   * thing cannot disagree about a refusal (gate 27b, contract clause 2).
   *
   * `parseStartBody` first: the shape, the bounds, the judgement block. Then,
   * on a body that parses, what only this server can answer, in the order of
   * its authority:
   *
   *  1. the seed must be an http(s) URL (`invalid`). Nothing below can be asked
   *     of one that is not, so a bad one ends the check here;
   *  2. the allowlist on its host (`not_allowed`). It is the operator's policy
   *     and comes first, so a host nobody permitted is refused before a
   *     URL-policy verdict is spent on it;
   *  3. `isUrlAllowed` on the seed (`url_policy`), the engine's own perimeter
   *     (hard rule 5). Applied here even though the crawl loop re-applies it at
   *     enqueue and `fetchPage` at connect: a caller who names a blocked host
   *     deserves a 403 now, not a crawl row that fails later for a reason they
   *     must go and read;
   *  4. THE SEED IS NOT THE ONLY HOST A CRAWL FETCHES. `legacyHosts` adds hosts
   *     the host probe visits before any robots.txt has been read, and
   *     `sitemapUrls` adds documents the discovery walk fetches that no
   *     robots.txt pointed at, so both go through the same two checks
   *     (`checkLegacyHosts`, `checkSitemapUrls`) — which is where the allowlist
   *     would otherwise have had a hole big enough to drive a crawler through;
   *  5. Phase 27c, list mode: `mode: "list"` and `urls` come together or not
   *     at all, and an empty `sitemapUrls` on a list crawl is refused as
   *     ambiguous (see there). Each listed URL is normalised, passes the URL
   *     policy at the crawl's own `maxUrlLength` (`url_policy`, hard rule 5),
   *     is on the seed's site (`isSameOrigin`, the boundary a spider crawl has;
   *     a list spanning sites is refused, not split) and is admitted by the
   *     scope (Deviation 5). Two spellings of one URL are collapsed and counted
   *     (Deviation 3) — `checkListUrls`;
   *  6. Phase 27c, scope: a pattern that can never match (no leading `*` and no
   *     scheme, or an origin admission never admits) is refused
   *     (`patternFamilyError`); a spider crawl's seed the
   *     scope refuses is refused (an empty crawl is not an answer);
   *  7. the judgement's `findingCap` against the top-level one, then the crawl
   *     loop's own ranges over the EFFECTIVE config — the engine's defaults,
   *     the API's maxPages (a list crawl's is twice its distinct URLs,
   *     Deviation 4), the operator's `crawlDefaults`, the request — which is
   *     where the render budgets are checked (`invalid`). A list crawl's
   *     `maxPages` below its distinct URLs is refused (`out_of_range`).
   *
   * The credential fields were checked by the schema (`credentialFieldError`,
   * whose messages never carry a value); here they are split off the request
   * into `StartPlan.credentials`, and only their shape reaches the config.
   *
   * Every refusal found is returned, and `startCrawl` answers with the first.
   * There is no DNS lookup: `isUrlAllowed` checks the URL as written, and the
   * seed's resolution happens when the crawl runs, as it always has.
   *
   * `effective` is the config the crawl would be stored with
   * (`storableConfig`, so the two test-only fields and the credential values
   * are never in it, and never the listed URLs) and the parsed judgement
   * block, or null when anything was refused.
   */
  async checkStartBody(raw: unknown): Promise<StartBodyCheck> {
    return (await this.planStart(raw)).check;
  }

  /** `checkStartBody`, plus the listed URLs and the credential values `startCrawl` acts on. */
  private async planStart(raw: unknown): Promise<StartPlan> {
    const refused = (errors: ConfigError[]): StartPlan => ({
      check: { valid: false, errors, effective: null },
      listed: null,
      credentials: undefined,
    });
    const parsed = parseStartBody(raw, this.registry);
    if (!parsed.ok) return refused(parsed.errors);
    const input = parsed.value;

    const siteUrl = normalizeUrl(input.siteUrl.trim());
    if (siteUrl === null) {
      const message = `siteUrl is not an http(s) URL: ${clip(input.siteUrl)}`;
      return refused([{ path: "siteUrl", code: "invalid", message }]);
    }
    const host = new URL(siteUrl).hostname;
    const allowPrivate = this.config.crawlDefaults?.allowPrivate === true;
    const errors: ConfigError[] = [];

    if (!this.crawlHostAllowed(host)) {
      // The rejected host is named; the allowlist itself is NOT listed back.
      // On a multi-tenant deployment its contents are other tenants' domains
      // (obligation 6), and the caller does not need them to fix their request.
      errors.push({
        path: "siteUrl",
        code: "not_allowed",
        message:
          this.config.allowedDomains.length === 0
            ? `host '${host}' is not permitted: this server's crawl allowlist is empty, ` +
              `so no crawl target is accepted (queries are unaffected)`
            : `host '${host}' is not in this server's crawl allowlist`,
      });
    } else {
      const verdict = await isUrlAllowed(siteUrl, { allowPrivate });
      if (!verdict.allowed) {
        errors.push({
          path: "siteUrl",
          code: "url_policy",
          message: `siteUrl refused by the URL policy: ${verdict.reason ?? "no reason given"}`,
        });
      }
    }

    const legacy = await this.checkLegacyHosts(siteUrl, input.legacyHosts, allowPrivate);
    if (legacy !== null) errors.push(legacy);
    // The other list of URLs a request adds to the crawl: documents the walk
    // will fetch that no robots.txt pointed at (hard rule 5 — the policy runs
    // on every URL a client supplies, not only on the seed).
    const sitemaps = await this.checkSitemapUrls(siteUrl, input.sitemapUrls, allowPrivate);
    if (sitemaps !== null) errors.push(sitemaps);

    // The judgement block is not crawl config: it is split off here, and its
    // `findingCap` — the one key whose bytes live in `config_jsonb` (plan
    // Deviation 1) — joins the crawl config. The listed URLs and the three
    // credential fields never reach `config_jsonb` either (27c): the list goes
    // to `list_urls`, the values to `ApiService.credentials`.
    const { judgement, urls, requestHeaders, httpAuth, cookies, ...crawlInput } = input;
    const block = judgement ?? null;
    if (block?.findingCap !== undefined) {
      if (crawlInput.findingCap !== undefined && crawlInput.findingCap !== block.findingCap) {
        errors.push({
          path: "judgement.findingCap",
          code: "invalid",
          message:
            `findingCap (${String(crawlInput.findingCap)}) and judgement.findingCap ` +
            `(${String(block.findingCap)}) disagree: they are one setting, so send it once, ` +
            "or send the same value in both places",
        });
      } else {
        crawlInput.findingCap = block.findingCap;
      }
    }

    const listMode = crawlInput.mode === "list";
    if (listMode && urls === undefined) {
      errors.push({
        path: "urls",
        code: "invalid",
        message:
          'mode "list" needs urls: a list crawl fetches exactly the URLs it is given, ' +
          "and this body gives none",
      });
    }
    if (!listMode && urls !== undefined) {
      errors.push({
        path: "urls",
        code: "invalid",
        message:
          `urls is a list crawl's: send mode "list" with it, or omit urls for a crawl ` +
          "that follows links from siteUrl",
      });
    }
    // A list crawl reads no sitemap unless `sitemapUrls` is given, and with it
    // walks the site's declared sitemaps as well as the named ones. `[]` says
    // both "given" and "nothing to walk": refused rather than read either way.
    if (listMode && input.sitemapUrls !== undefined && input.sitemapUrls.length === 0) {
      errors.push({
        path: "sitemapUrls",
        code: "invalid",
        message:
          "sitemapUrls is an empty list on a list crawl, which says two things: a list " +
          "crawl reads no sitemap unless sitemapUrls is given, and given, it walks the " +
          "sitemaps robots.txt declares as well as the ones named. Omit sitemapUrls to " +
          "read none, or name at least one document",
      });
    }

    // The scope and the URL limit as the crawl will run with them — the
    // request over the operator's defaults over the engine's.
    // The identity, resolved once: the request's own fields, else the
    // operator's defaults', else the branded default (Phase 29d, R2).
    let identity: CrawlIdentity;
    try {
      identity = this.identityOf(crawlInput);
    } catch (error) {
      if (error instanceof CrawlIdentityError) {
        errors.push({ path: error.field, code: "invalid", message: error.message });
        return refused(errors);
      }
      throw error;
    }
    const preliminary = this.effectiveConfig(siteUrl, crawlInput, null, undefined, identity);
    const scope: CrawlScope = {
      exclude: preliminary.exclude ?? [],
      include: preliminary.include ?? [],
    };
    for (const key of ["exclude", "include"] as const) {
      for (const pattern of scope[key]) {
        const why = patternFamilyError(pattern, siteUrl);
        if (why !== null) {
          errors.push({ path: key, code: "invalid", message: `${key} ${why}` });
          break;
        }
      }
    }
    if (!listMode) {
      // A list crawl does not fetch its seed, so only a spider crawl's is asked.
      const seed = scopeVerdict(siteUrl, scope);
      if (!seed.admitted) {
        errors.push({
          path: scopePathOf(siteUrl, scope),
          code: "invalid",
          message:
            `the seed ${siteUrl} is refused by this crawl's own scope (${seed.reason}): ` +
            "a crawl that may not fetch its seed is an empty crawl. Change the pattern, " +
            "or start from a URL the scope admits",
        });
      }
    }

    let listed: { urls: string[]; duplicates: number } | null = null;
    if (listMode && urls !== undefined) {
      const list = await this.checkListUrls(
        siteUrl,
        urls,
        scope,
        preliminary.maxUrlLength,
        allowPrivate,
      );
      if ("code" in list) errors.push(list);
      else listed = list;
    }
    // A list crawl whose list was refused has no count to size anything by;
    // the refusals above are the answer.
    if (listMode && listed === null) return refused(errors);

    const supplied: CrawlCredentials = {
      ...(requestHeaders === undefined ? {} : { requestHeaders }),
      ...(httpAuth === undefined ? {} : { httpAuth }),
      ...(cookies === undefined ? {} : { cookies }),
    };
    // Nothing supplied (or only empty lists) is no credentials at all: a shape
    // naming nothing would demand credentials it cannot describe.
    const credentials = shapeOf(supplied) === null ? undefined : supplied;

    const listCount = listed === null ? null : listed.urls.length;
    const crawlConfig = this.effectiveConfig(siteUrl, crawlInput, listCount, credentials, identity);
    if (listCount !== null && crawlConfig.maxPages < listCount) {
      errors.push({
        path: "maxPages",
        code: "out_of_range",
        message:
          `${listBudgetShortfall(crawlConfig.maxPages, listCount)}, or omit it: ` +
          "a list crawl's default is twice its distinct URLs",
      });
    }
    try {
      validateCrawlConfig(crawlConfig);
    } catch (error) {
      // The loop's own range checks, surfaced where the caller can fix them.
      // Its messages name the field and the value and nothing else — and for
      // the credentials, the field and the header or cookie NAME only.
      const message = messageOf(error);
      errors.push({ path: loopCheckPath(message), code: "invalid", message });
    }

    if (errors.length > 0) return refused(errors);
    // The same strip `runCrawl` applies, by the same function: `allowPrivate`
    // never reaches a row, so a resume of this crawl months from now cannot
    // inherit it (build-plan §7 item 3), and a credential value never does.
    const stored: StoredConfig = {
      ...storableConfig(crawlConfig),
      ...(listed === null ? {} : { listDuplicates: listed.duplicates }),
    };
    return {
      check: { valid: true, errors: [], effective: { ...stored, judgement: block } },
      listed,
      credentials,
    };
  }

  /**
   * A list crawl's URLs, checked in list order, or the first refusal (27c).
   *
   * Each entry is normalised (`normalizeUrl`, the frontier's key), then: the
   * URL policy at the crawl's own `maxUrlLength` (`url_policy`, hard rule 5);
   * the seed's site (`isSameOrigin` — the boundary the crawl loop admits by,
   * so a URL outside it would otherwise be dropped with no row); the scope
   * (Deviation 5: listing a URL and fencing it off is a contradiction to fix).
   * A URL whose normalised spelling was already listed is collapsed and
   * counted (Deviation 3). The first refusal is answered, naming the entry's
   * index and the URL — never a ten-thousand-line answer.
   */
  private async checkListUrls(
    siteUrl: string,
    urls: readonly string[],
    scope: CrawlScope,
    maxUrlLength: number | undefined,
    allowPrivate: boolean,
  ): Promise<{ urls: string[]; duplicates: number } | ConfigError> {
    const distinct: string[] = [];
    // Bounded by LIST_MAX_URLS, which the schema enforced.
    const seen = new Set<string>();
    for (const [index, entry] of urls.entries()) {
      const url = normalizeUrl(entry);
      if (url === null) {
        return {
          path: "urls",
          code: "invalid",
          message: `urls[${index}] '${clip(entry)}' is not an absolute http(s) URL`,
        };
      }
      if (seen.has(url)) continue;
      seen.add(url);
      const verdict = await isUrlAllowed(url, {
        allowPrivate,
        ...(maxUrlLength === undefined ? {} : { maxUrlLength }),
      });
      if (!verdict.allowed) {
        return {
          path: "urls",
          code: "url_policy",
          message:
            `urls[${index}] '${clip(url)}' refused by the URL policy: ` +
            `${verdict.reason ?? "no reason given"}`,
        };
      }
      if (!isSameOrigin(url, siteUrl)) {
        return {
          path: "urls",
          code: "invalid",
          message:
            `urls[${index}] '${clip(url)}' is not on this crawl's site (${siteUrl}: its ` +
            "host or the www/apex twin, the same scheme or the http→https upgrade). Lists " +
            "that span sites are refused, not split: start one list crawl per site",
        };
      }
      const inScope = scopeVerdict(url, scope);
      if (!inScope.admitted) {
        return {
          path: "urls",
          code: "invalid",
          message:
            `urls[${index}] '${clip(url)}' is refused by this crawl's own scope ` +
            `(${inScope.reason}): listing a URL and fencing it off is a contradiction to ` +
            "fix. Drop it from the list or change the pattern",
        };
      }
      distinct.push(url);
    }
    return { urls: distinct, duplicates: urls.length - distinct.length };
  }

  /**
   * Accept a crawl: check the body (`checkStartBody`), create its row — and a
   * list crawl's `list_urls` rows and its `crawl` job, in the same transaction
   * — and wake this process's runner when it has one. Takes the body as it arrived — both transports hand
   * it over unparsed, so both are refused by the one parser.
   *
   * Credential values go to the vault, encrypted, in the transaction that
   * creates the row; the row carries their shape (27c, 28b).
   */
  async startCrawl(tenant: TenantId, raw: unknown): Promise<CrawlAccepted> {
    if (this.closed) {
      throw new ServiceError("CONFLICT", "the server is shutting down and is not accepting crawls");
    }

    const { check, listed, credentials } = await this.planStart(raw);
    const refusal = check.errors[0];
    if (refusal !== undefined) throw new ServiceError(serviceCodeOf(refusal.code), refusal.message);
    if (check.effective === null) {
      throw new Error("checkStartBody answered valid with no effective config");
    }
    const { judgement, ...config } = check.effective;

    const crawlId = `crawl_${randomUUID()}`;
    const pinnedTo = await this.crawlJobPin();
    // The row, its credentials, its listed URLs and its crawl job, in one
    // transaction — the insert a schedule's fire shares (src/crawl/insert-crawl.ts).
    await this.db.transaction(async (tx) => {
      await insertCrawl(tx, this.vault, {
        tenant,
        crawlId,
        config,
        judgement: judgement === null ? null : storableBlock(judgement),
        ...(credentials === undefined ? {} : { credentials }),
        listed: listed === null ? null : listed.urls,
        ...(pinnedTo === undefined ? {} : { pinnedTo }),
      });
    });

    await this.afterEnqueue();
    return {
      crawlId,
      status: "queued",
      // `?? 0`: a job already settled by the time this reads it (a crawl
      // paused for its credentials at once) started — it is not queued.
      queuePosition: (await this.queuePosition(crawlId)) ?? 0,
      ...(listed === null
        ? {}
        : { listUrlCount: listed.urls.length, listDuplicates: listed.duplicates }),
    };
  }

  /**
   * `config_schema` (`GET /config/schema`): the crawl-start body as JSON Schema
   * draft 2020-12 — each field's description, default and mutability, the
   * overridable thresholds with their bounds — and the ruleset version whose
   * rule ids it lists.
   */
  configSchema(): { schema: object; rulesetVersion: string } {
    return publishedSchema(this.registry);
  }

  /** The crawl-start body schema over this server's ruleset — what MCP `crawl_start` registers. */
  startBodySchema(): ReturnType<typeof startBodySchema> {
    return startBodySchema(this.registry);
  }

  /**
   * `config_validate` (`POST /config/validate`): a dry run of `crawl_start`.
   * Every body is answered — `valid: false` with its refusals is an answer,
   * not an error — and nothing is written.
   */
  async validateConfig(raw: unknown): Promise<StartBodyCheck> {
    return await this.checkStartBody(raw);
  }

  /**
   * The crawl-trigger allowlist gate, in one place for its four callers
   * (start, resume, legacyHosts/sitemapUrls, render urls) so the demo posture
   * cannot drift per-site. `allowAnyPublicHost` short-circuits the ALLOWLIST
   * only; every caller runs the URL policy regardless.
   */
  private crawlHostAllowed(host: string): boolean {
    if (this.config.allowAnyPublicHost === true) return true;
    return isHostAllowed(host, this.config.allowedDomains);
  }

  /**
   * Newest first, `(started_at, id)` descending — a total order, so a cursor is
   * exact.
   *
   * ## The `siteUrl` filter, and why it matches a FAMILY
   *
   * This is the project history a dashboard's date picker is built on: "every
   * crawl of this site, newest first". A caller holding `https://example.com/`
   * must find the crawl that was seeded as `http://www.example.com/`, because
   * the engine considers those one site everywhere else — `hostProbeStarts`
   * probes all four spellings as one crawl, and `checkAddedHosts` refuses to
   * treat any of them as an added host. A filter that matched the stored string
   * would answer "no crawls" for a site crawled last week, which is the silent
   * wrong answer hard rule 7 exists to stop.
   *
   * So the match is on the HOSTNAME, through `hostnameSpellings` — the crawler's
   * own definition of a site's spellings, imported rather than restated — and it
   * ignores the scheme and the port for the same reason `checkAddedHosts` does:
   * its verdict is about the host, not the URL. The hostname is extracted from
   * `crawls.site_url` in SQL rather than in JavaScript, because the alternative
   * is reading the whole table to filter it (rule 3's posture, applied to a
   * table that is small today and is one row per crawl per tenant tomorrow).
   *
   * A `siteUrl` that is not an http(s) URL is refused by name. It is not read as
   * "no filter": an unfiltered listing returned to a caller who mistyped their
   * host is another tenant's crawl list arriving as an answer.
   */
  async listCrawls(
    tenant: TenantId,
    opts: { siteUrl?: string; limit?: number; cursor?: string } = {},
  ): Promise<Page<CrawlListItem>> {
    const limit = parseLimit(opts.limit);
    const cursor = opts.cursor === undefined ? null : decodeCrawlCursor(opts.cursor);
    // The caller's own crawls and nobody else's: the first predicate, always.
    const where: SQL[] = [eq(crawls.tenantId, tenant)];
    if (opts.siteUrl !== undefined) {
      where.push(sql`${CRAWL_HOSTNAME} = any(${sql.param(siteFamily(opts.siteUrl))}::text[])`);
    }
    if (cursor !== null) {
      where.push(
        sql`(${crawls.startedAt}, ${crawls.id}) < (${cursor.startedAt}::timestamptz, ${cursor.id}::text)`,
      );
    }

    const rows = await this.db
      .select({
        id: crawls.id,
        siteUrl: crawls.siteUrl,
        status: crawls.status,
        startedAt: crawls.startedAt,
        // THE CURSOR'S HALF OF THE SORT KEY, AND IT IS NOT `startedAt`.
        // `timestamptz` has microsecond precision and node-postgres parses it
        // into a JS `Date`, which has milliseconds — so a cursor built from the
        // Date would compare `12:00:00.123000` against a row stored at
        // `12:00:00.123111` and SKIP it. Two crawls accepted in the same
        // millisecond is not a hypothetical: a client submitting a batch does
        // it, and the skipped row would simply never be listed. This column is
        // the stored value at full precision, and it is what the cursor carries.
        startedAtExact: sql<string>`to_char(${crawls.startedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        finishedAt: crawls.finishedAt,
        pagesCrawled: crawls.pagesCrawled,
        renderPassCount: crawls.renderPassCount,
      })
      .from(crawls)
      .where(sql.join(where, sql` and `))
      .orderBy(sql`${crawls.startedAt} desc nulls last`, sql`${crawls.id} desc nulls last`)
      .limit(limit + 1);

    // One row past the page is what says whether there IS a next page. It is
    // dropped, never returned, so `items.length <= limit` always holds.
    const items = rows.slice(0, limit).map((row) => ({
      crawlId: row.id,
      siteUrl: row.siteUrl,
      status: row.status,
      startedAt: row.startedAt.toISOString(),
      finishedAt: row.finishedAt === null ? null : row.finishedAt.toISOString(),
      pagesCrawled: row.pagesCrawled,
      renderPassCount: row.renderPassCount,
    }));
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      items,
      nextCursor: last === undefined ? null : encodeCursor(last.startedAtExact, last.id),
    };
  }

  /**
   * One crawl, in full.
   *
   * `rulesRunAt`, `findingsCount` AND `pagesScanned` COME OUT OF ONE STATEMENT,
   * and that is a correctness requirement rather than a saved round trip. The
   * three describe each other: the marker says whether a judgement is on
   * record, the findings count says what it produced, the page count says over
   * how much, and the tool descriptions tell an agent to read
   * `findingsCount: 0` beside a timestamp as "looked, found nothing" — over
   * `pagesScanned` pages.
   *
   * Read on two pool connections they would be two SNAPSHOTS, and `runRules`'
   * opening transaction clears the marker and deletes the crawl's issues
   * together (src/rules/run.ts). A crawl-row read landing just BEFORE that
   * commit and a `count(*)` landing just after would compose
   * `{rulesRunAt: <the previous run's stamp>, findingsCount: 0}` — a sentence
   * neither of the two states ever said, and precisely the one an agent is
   * told means the site is clean. The counts are therefore scalar subqueries on
   * the crawl-row select: one statement, one snapshot, no pair that never
   * existed.
   *
   * `pagesScanned` JOINS THAT STATEMENT rather than becoming a second read, for
   * the same reason and not for the round trip. It is the denominator every
   * report writes the findings count against ("1,326 findings over 551 pages"),
   * and a resumed crawl adds `pages` rows — so a page count read on its own
   * connection could be paired with a marker from before the resume, and the
   * two numbers would then describe different crawls of the same site.
   *
   * The genuinely mid-run shape — `{rulesRunAt: null, findingsCount: <partial>}`
   * — is left exactly as it is. It is honest and documented: no complete pass
   * is on record, and what is in the table belongs to the run in flight.
   *
   * The other three counts stay parallel and independent on purpose: the
   * frontier counts, the lease count and the blocked-page count are each read
   * as one number, and none of them is interpreted through another.
   */
  async getCrawl(tenant: TenantId, crawlId: string): Promise<CrawlDetail> {
    await this.assertCrawl(tenant, crawlId);
    return await this.crawlDetailOn(this.db, crawlId);
  }

  /**
   * `getCrawl` over a given reader: the pool, or a transaction whose snapshot
   * the caller needs the detail to share. The Crawl Overview reads its `urls`
   * section through here INSIDE its snapshot, so those entries are
   * `crawl_status`'s own fields and describe the same moment as every other
   * section.
   *
   * On the pool the six reads below run in parallel, each on a connection of
   * its own, as they always have. A transaction holds ONE client, and pg does
   * not run two statements on one client at once: it queues them, warns that
   * the queueing is deprecated, and pg 9 removes it. So on a transaction the
   * reads are awaited one after another; the snapshot makes the order
   * irrelevant to what they see.
   */
  private async crawlDetailOn(db: SnapshotReader, crawlId: string): Promise<CrawlDetail> {
    const { row, findingsCount, pagesScanned } = await this.crawlRowWithCounts(crawlId, db);
    const reads = [
      () => frontierCounts(db, crawlId),
      () => this.liveLeaseCount(crawlId, db),
      () => this.blockedPageCount(crawlId, db),
      () => this.robotsBlockedCount(crawlId, db),
      () => this.resourceCoverage(crawlId, db),
      // The crawl row's own stamp rides in rather than being read again: it
      // came out of the statement above, so the block's `passAt` and its
      // counts cannot describe two different runs of the pass.
      () => this.recheckCoverage(crawlId, row.recheckPassAt, db),
      // The job behind the status and the queue position, from the jobs table
      // (28b) — read beside the rest, so on a snapshot they describe its moment.
      () => latestJobOf(db, crawlId),
      () => (row.status === "queued" ? queuePositionOf(db, crawlId, this.timing.deadAfter) : Promise.resolve(null)),
      () => this.renderDocumentsState(crawlId, db),
    ] as const;
    const [
      counts,
      liveLeases,
      blockedPages,
      robotsBlockedRows,
      resourceCounts,
      recheckCounts,
      job,
      queuePosition,
      renderDocuments,
    ] =
      db === this.db
        ? await Promise.all([
            reads[0](), reads[1](), reads[2](), reads[3](), reads[4](), reads[5](), reads[6](), reads[7](), reads[8](),
          ])
        : ([
            await reads[0](),
            await reads[1](),
            await reads[2](),
            await reads[3](),
            await reads[4](),
            await reads[5](),
            await reads[6](),
            await reads[7](),
            await reads[8](),
          ] as const);
    return {
      crawlId: row.id,
      siteUrl: row.siteUrl,
      status: row.status,
      startedAt: row.startedAt.toISOString(),
      finishedAt: row.finishedAt === null ? null : row.finishedAt.toISOString(),
      pagesCrawled: row.pagesCrawled,
      pagesTotal: row.pagesTotal,
      renderPassCount: row.renderPassCount,
      renderDocuments,
      rulesetVersion: row.rulesetVersion,
      // Validated: a value this engine never writes is a defect of ours — a 500
      // naming the crawl, not a null.
      controlRequested: readControlRequest(row.controlRequest, crawlId),
      pauseReason: readPauseReason(row.pauseReason, crawlId),
      cancelledAt: row.cancelledAt === null ? null : row.cancelledAt.toISOString(),
      // Unknown, not 0, on a crawl cancelled before it ran (Ruling 11).
      neverFetched: row.status === "cancelled" && row.discovery !== null ? counts.pending : null,
      // Straight off the column, null included. The null is not defaulted to a
      // sentence here on either side of the contract: on a `finished` crawl it
      // is the correct answer, and on a `failed` one it means the row predates
      // migration 0017 — which is a fact about our own history and is said in
      // those words by the surfaces that render it, never invented here.
      failureReason: row.failureReason,
      frontier: counts,
      queuePosition,
      job,
      liveLeases,
      blockedPages,
      // The overflow is STAMPED on the crawl row (null kept: nobody counted),
      // the recorded rows are counted live, like `blockedPages` beside them.
      robotsBlocked: { recorded: robotsBlockedRows, dropped: row.robotsBlockedDropped },
      excludedDropped: row.excludedDropped,
      hostSpacingMs: row.hostSpacingMs,
      throttle: throttleRecordOf(row.hostSpacingJsonb),
      // Validated, as the loop validates them before resuming: columns we
      // cannot read are a defect of ours, and that is a 500, not a null.
      ...platformFields(row.platform, row.platformProfile, crawlId),
      legacyHosts: configStringList(row.config, "legacyHosts", crawlId),
      sitemapUrls: configStringList(row.config, "sitemapUrls", crawlId),
      findingCap: configFindingCap(row.config, crawlId),
      rulesRunAt: row.rulesRunAt === null ? null : row.rulesRunAt.toISOString(),
      // Off the SAME row as `rulesRunAt`, so the flag and the marker cannot
      // describe two different runs.
      judgementStale: judgementViewOf(row, crawlId, this.registry).judgementStale,
      findingsCount,
      pagesScanned,
      fetchResources: configFetchResources(row.config, crawlId),
      // Straight off the column, null included: this one is STAMPED evidence,
      // not a count taken here, and the null is the honest answer for every
      // crawl no 0014-aware loop ever closed.
      resourceRefsCappedPages: row.resourceRefsCappedPages,
      resources: resourceCounts,
      recheck: recheckCounts,
    };
  }

  /**
   * The crawl's resource census, counted live off the `resources` table —
   * `CrawlDetail.resources`.
   *
   * EVERY `resources` ROW IS COUNTED, share images included (Phase 26c). The
   * resource pass fetches an `og:image` / `twitter:image` file like any page
   * file, so it is seen and fetched or failed here; `resources.share_image`
   * (the CSV `shareImage` column) is how a reader tells those rows apart.
   *
   * ONE STATEMENT, and that is the whole reason this is not four counts in a
   * `Promise.all`. The four numbers are a PARTITION of the rows
   * (`fetched + failed + skipped == seen`), the pass writes those rows while a
   * caller may be polling, and four reads on four pool connections are four
   * snapshots: a `seen` from before a batch landed beside a `fetched` from after
   * it composes an arithmetic nobody's database ever held. The same argument
   * `crawlRowWithCounts` makes about the judged marker, one table along.
   *
   * `capped` is a boolean rather than a count because that is what the rows can
   * honestly support: `RESOURCE_CAP_REASON` is one literal for both caps (see
   * the field's docblock), and the number of rows carrying it is "how many rows
   * the pass had not reached when it stopped", which is `skipped` under another
   * name on a crawl that was not also interrupted. One flag, one meaning.
   *
   * IT IS NOT FILTERED BY `fetch_reason` ANYWHERE ELSE. The reasons are
   * sentences — a URL policy's refusal, a robots note, the fetch layer's own
   * description of a timeout — and a count built by matching them would be a
   * count that changes when somebody rewords an error message. The one reason
   * this reads is a constant this repository defines.
   *
   * The class names are the same discipline, and for the same reason: they are
   * `RESOURCE_OK_CLASS`, `RESOURCE_ROBOTS_DENIED_CLASS` and
   * `RESOURCE_ROBOTS_UNREACHABLE_CLASS`, imported and INTERPOLATED rather than
   * typed out as `'ok'`, `'robots_denied'` and `'robots_unreachable'`. A bare
   * literal here would typecheck for ever against a renamed vocabulary while
   * the count it feeds quietly reported 0.
   *
   * THE PARTITION DID NOT MOVE when P12-T1 split the robots classes, and the
   * shape of this statement is why: `failed` is every non-null class that is not
   * `ok`, so a NEW class joins it without being named, and the two robots counts
   * are `filter`s over the same rows rather than terms in the sum. A partition
   * written as an explicit list of classes would have needed editing — and would
   * have quietly dropped the new one until somebody did.
   */
  private async resourceCoverage(
    crawlId: string,
    db: SnapshotReader = this.db,
  ): Promise<CrawlDetail["resources"]> {
    const rows = await db.execute<{
      seen: number;
      fetched: number;
      failed: number;
      skipped: number;
      robots_denied: number;
      robots_unreachable: number;
      capped: boolean;
    }>(sql`
      select count(*)::int as seen,
             count(*) filter (where r.fetch_class = ${RESOURCE_OK_CLASS})::int as fetched,
             count(*) filter (
               where r.fetch_class is not null and r.fetch_class <> ${RESOURCE_OK_CLASS}
             )::int as failed,
             count(*) filter (where r.fetch_class is null)::int as skipped,
             count(*) filter (
               where r.fetch_class = ${RESOURCE_ROBOTS_DENIED_CLASS}
             )::int as robots_denied,
             count(*) filter (
               where r.fetch_class = ${RESOURCE_ROBOTS_UNREACHABLE_CLASS}
             )::int as robots_unreachable,
             count(*) filter (
               where r.fetch_class is null and r.fetch_reason = ${RESOURCE_CAP_REASON}
             ) > 0 as capped
      from resources r
      where r.crawl_id = ${crawlId}`);
    const row = rows.rows[0];
    if (row === undefined) {
      // A bare aggregate over an empty table still answers one row. No row at
      // all means the statement did not run the way this code believes it did,
      // which is a defect of ours and not a crawl with no resources.
      throw new Error(`resourceCoverage: the aggregate over crawl ${crawlId} answered no row`);
    }
    return {
      seen: row.seen,
      fetched: row.fetched,
      failed: row.failed,
      skipped: row.skipped,
      robotsDenied: row.robots_denied,
      robotsUnreachable: row.robots_unreachable,
      capped: row.capped,
    };
  }

  /**
   * The crawl's 5xx re-verification coverage, counted live off `pages` —
   * `CrawlDetail.recheck`.
   *
   * ONE STATEMENT, on `resourceCoverage`'s argument one table along: the four
   * outcome counts are a PARTITION of this crawl's `server_error` rows
   * (`confirmed + cleared + inconclusive + pending == serverErrors`), the pass
   * settles those rows while a poller may be watching `pending` fall, and four
   * reads on four pool connections are four snapshots — a denominator from
   * before a row settled beside a `pending` from after it is an arithmetic
   * nobody's database ever held.
   *
   * THE VOCABULARY IS IMPORTED, NEVER TYPED OUT, for the reason the resource
   * block states: a bare `'ok'` here would typecheck for ever against a renamed
   * class while the count it feeds quietly reported 0. `RECHECK_CLEARED` is the
   * SAME set `http.server-error-transient` fires on (`src/rules/page/status.ts`),
   * so `cleared` is by construction the number of pages that rule claims —
   * a copy of the six class names would answer a different question the day a
   * seventh joined. `SERVER_ERROR_CLASS` is a typed `FetchClass`, so a rename
   * stops compiling here.
   *
   * `inconclusive` IS THE REMAINDER, written as "decided, and neither of the
   * other two", never as a list of `timeout | network_error | blocked |
   * disallowed`. A new fetch class joins it without being named — and a
   * hand-listed alternative would have dropped it silently into nothing, which
   * is exactly how a partition stops adding up.
   *
   * `capped` matches ONE literal this repository defines (`RECHECK_CAP_REASON`)
   * rather than "any reason at all": the field is named for the budget, and the
   * day the pass gains a second reason to decline a row, this flag must not
   * start calling it a cap. Those rows are counted in `pending` either way,
   * because nothing about them was decided.
   *
   * `noResponse` (Phase 23) is the same pass's partition of the `timeout` /
   * `network_error` rows, counted in the SAME statement for the same snapshot
   * reason, and against `NO_RESPONSE_ANSWERED` — the set
   * `http.no-response-transient` fires on — so `answered` is by construction
   * the number of pages that rule claims. The statement scans `RECHECK_CLASSES`
   * (the pass's own work list), so `capped` covers the one shared budget.
   *
   * `passAt` is NOT counted here — it is `crawls.recheck_pass_at`, handed in
   * from the crawl-row read so the stamp and the counts come off one crawl-row
   * snapshot rather than two.
   */
  private async recheckCoverage(
    crawlId: string,
    passAt: Date | null,
    db: SnapshotReader = this.db,
  ): Promise<CrawlDetail["recheck"]> {
    // The set as a list, so the template renders it as an IN tuple of bound
    // parameters — never as text spliced into the statement.
    const cleared = [...RECHECK_CLEARED];
    const answered = [...NO_RESPONSE_ANSWERED];
    const noResponse = [...NO_RESPONSE_CLASSES];
    // The whole work list the pass walks, so the shared cap is read over it.
    const rechecked = [...RECHECK_CLASSES];
    const rows = await db.execute<{
      server_errors: number;
      confirmed: number;
      cleared: number;
      inconclusive: number;
      pending: number;
      nr_pages: number;
      nr_confirmed: number;
      nr_answered: number;
      nr_inconclusive: number;
      nr_pending: number;
      capped: boolean;
    }>(sql`
      select count(*) filter (where p.fetch_class = ${SERVER_ERROR_CLASS})::int as server_errors,
             count(*) filter (
               where p.fetch_class = ${SERVER_ERROR_CLASS}
                 and p.recheck_fetch_class = ${SERVER_ERROR_CLASS}
             )::int as confirmed,
             count(*) filter (
               where p.fetch_class = ${SERVER_ERROR_CLASS}
                 and p.recheck_fetch_class in ${cleared}
             )::int as cleared,
             count(*) filter (
               where p.fetch_class = ${SERVER_ERROR_CLASS}
                 and p.recheck_fetch_class is not null
                 and p.recheck_fetch_class <> ${SERVER_ERROR_CLASS}
                 and not (p.recheck_fetch_class in ${cleared})
             )::int as inconclusive,
             count(*) filter (
               where p.fetch_class = ${SERVER_ERROR_CLASS} and p.recheck_fetch_class is null
             )::int as pending,
             count(*) filter (where p.fetch_class in ${noResponse})::int as nr_pages,
             count(*) filter (
               where p.fetch_class in ${noResponse}
                 and p.recheck_fetch_class in ${noResponse}
             )::int as nr_confirmed,
             count(*) filter (
               where p.fetch_class in ${noResponse}
                 and p.recheck_fetch_class in ${answered}
             )::int as nr_answered,
             count(*) filter (
               where p.fetch_class in ${noResponse}
                 and p.recheck_fetch_class is not null
                 and not (p.recheck_fetch_class in ${noResponse})
                 and not (p.recheck_fetch_class in ${answered})
             )::int as nr_inconclusive,
             count(*) filter (
               where p.fetch_class in ${noResponse} and p.recheck_fetch_class is null
             )::int as nr_pending,
             count(*) filter (
               where p.recheck_fetch_class is null and p.recheck_reason = ${RECHECK_CAP_REASON}
             ) > 0 as capped
      from pages p
      where p.crawl_id = ${crawlId} and p.fetch_class in ${rechecked}`);
    const row = rows.rows[0];
    if (row === undefined) {
      // A bare aggregate over no rows still answers one row. No row at all
      // means the statement did not run the way this code believes it did,
      // which is our defect and not a crawl with no server errors.
      throw new Error(`recheckCoverage: the aggregate over crawl ${crawlId} answered no row`);
    }
    return {
      serverErrors: row.server_errors,
      confirmed: row.confirmed,
      cleared: row.cleared,
      inconclusive: row.inconclusive,
      pending: row.pending,
      noResponse: {
        pages: row.nr_pages,
        confirmed: row.nr_confirmed,
        answered: row.nr_answered,
        inconclusive: row.nr_inconclusive,
        pending: row.nr_pending,
      },
      capped: row.capped,
      passAt: passAt === null ? null : passAt.toISOString(),
    };
  }

  /**
   * The site's robots.txt as this crawl read it, out of the stored discovery
   * evidence — `GET /crawls/:id/robots` and `robots_get`.
   *
   * A READ OF EVIDENCE, never a fetch (hard rule 2 and 3): this is the file the
   * crawl obeyed. It is also the only way to see it — nothing else on the
   * surface carries the text, so a robots.txt question was previously
   * answerable only by asking the site again, which answers a different
   * question (what it says now) and costs the site a request.
   *
   * A crawl with no discovery blob is a 409 rather than an empty answer, by the
   * same argument the render path makes: `discovery_jsonb` is written before
   * the frontier is seeded, so its absence means the crawl never got that far —
   * and "we have no record" must not be served as "the site has no robots.txt",
   * which is a fact with the opposite meaning.
   */
  async getRobots(tenant: TenantId, crawlId: string): Promise<RobotsEvidence> {
    const row = await this.crawlRow(tenant, crawlId);
    const robots = parseRobots(row.discovery, crawlId);

    let robotsUrl: string;
    try {
      robotsUrl = new URL("/robots.txt", row.siteUrl).href;
    } catch {
      // `site_url` is `normalizeUrl` output on every row this engine writes, so
      // this is a row we did not write. Loud rather than an omitted field.
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} has a site URL that is not a URL, so the robots.txt it ` +
          `would have asked for cannot be named`,
      );
    }

    const config = row.config;
    const userAgent =
      isRecord(config) && typeof config["userAgent"] === "string" ? config["userAgent"] : null;
    // Null on a crawl stored before 29d (absent): it matched its full user
    // agent. A token that is present and not a non-empty string is a row no
    // crawl of ours wrote; read as null it would pass for a pre-29d crawl, so
    // it is refused as `robotsUserAgentOf` refuses it.
    const token = isRecord(config) ? config["robotsUserAgent"] : undefined;
    if (token !== undefined && (typeof token !== "string" || token.trim() === "")) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} stores a robotsUserAgent that is not a non-empty string, so the robots ` +
          "group it matched cannot be named",
      );
    }
    const robotsUserAgent = token === undefined ? null : token;

    return {
      crawlId,
      robotsUrl,
      outcome: robots.outcome,
      raw: robots.raw,
      truncated: robots.truncated,
      crawlDelaySec: robots.crawlDelaySec,
      note: robots.note,
      sitemapSources: robots.sitemapSources,
      suppliedSitemaps: robots.suppliedSitemaps,
      userAgent,
      robotsUserAgent,
    };
  }

  /**
   * Close a crawl nobody is working: `running` or `queued` → `failed`.
   *
   * Three conditions, each refused with a 409 that says which one failed,
   * because this endpoint's whole risk is being used on a crawl that is merely
   * slow.
   *
   *  1. **The row says `running` or `queued`.** Anything else is already
   *     closed, and a terminal crawl is not a crash to clean up after.
   *  2. **No job is holding it.** A crawl with a `queued` or `running` job —
   *     waiting for a runner, being run, rendered or judged — is live work
   *     whatever its leases say, and a live crawl between batches momentarily
   *     holds no lease at all, which is exactly the window an impatient caller
   *     would look in. Since 28b this is a database fact (`jobs`), so it holds
   *     for work any process is doing, not only this one — any LIVE process
   *     (Ruling R10): the job of a process that stopped or died holds nothing,
   *     and it is settled `abandoned` with this close.
   *  3. **It holds no unexpired lease.** A live worker holds leases; a dead
   *     one's expire (see `leaseSecondsFor` in the crawl loop). This is the
   *     same live/dead distinction `runRenderPass`'s guard makes, and it counts
   *     render leases too — a `render_pending` row with a live deadline belongs
   *     to a working render pass and is invisible to the frontier's `leased`
   *     count (see `heldRenderLeases`).
   *
   * WHY `queued` IS HERE. Before 28b a dead process's accepted work was left as
   * `queued` rows that no process held: visible in `GET /crawls`,
   * `queuePosition: null`, and — until this widening — un-actionable, because
   * the endpoint asked for `running`. Such rows still exist (every one older
   * than 28b, and any whose job was abandoned), and this closes them. The test
   * in (2) is what makes it safe: a crawl with a live job is refused — and the
   * row it closes is the one whose status it read, the update conditioned on
   * that status still being there.
   */
  async markCrawlFailed(tenant: TenantId, crawlId: string): Promise<CrawlDetail> {
    const row = await this.crawlRow(tenant, crawlId);
    if (row.status !== "running" && row.status !== "queued") {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} is '${row.status}', not 'running' or 'queued': only a crawl ` +
          `whose worker is gone can be marked failed`,
      );
    }
    // Held: a job is somebody's work — a crawl job queued for a runner or
    // running on one, or a render or rules job (28b; it was this process's
    // queue before) — while the process it belongs to is LIVE (Ruling R10).
    // A job whose process stopped or died is a row, not work: it does not
    // hold the crawl, and it is settled with the close below.
    const holder = await liveJobOf(this.db, crawlId, this.timing.deadAfter);
    if (holder?.live === true) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} is held by this server (${row.status}): cancel the server or ` +
          `wait for it, do not mark live work failed`,
      );
    }
    const live = await this.liveLeaseCount(crawlId);
    if (live > 0) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} holds ${live} unexpired lease(s): a worker is still on it. ` +
          `A dead worker's leases expire on their own — try again after they do`,
      );
    }

    if (holder !== null) await this.config.beforeOrphanSettle?.("crawl_mark_failed", crawlId);
    await this.db.transaction(async (tx) => {
      const moved = await tx
        .update(crawls)
        // THE REASON IS A FIXED SENTENCE, because this close has no error to
        // quote: nothing threw, and the three guards above have just established
        // the only fact there is — the row is `queued` or `running`, no live
        // process holds it, and no unexpired lease is on it. That is what the
        // sentence says, and it is what distinguishes this row on the wire from
        // one the crawl loop closed with a cause of its own (migration 0017).
        .set({
          status: "failed",
          finishedAt: new Date(),
          failureReason: MARKED_FAILED_REASON,
          // A request pending on a `running` orphan dies with it: the column is
          // non-null only while the row says `running` (27b column contract),
          // and nobody is left to answer it.
          controlRequest: null,
        })
        // Conditioned on the status this call READ, so a crawl that started (or
        // was closed by its own worker) between the guard and here is left alone
        // rather than overwritten. `getCrawl` below reports what actually stands.
        .where(and(eq(crawls.id, crawlId), eq(crawls.status, row.status)));
      // The dead process's crawl job goes with the close (`abandoned`): left
      // live, it would hold the index and refuse the resume a failed crawl is
      // entitled to. Only the job read above, and only AS READ (28b T4a fix
      // round 1): a live runner may have claimed it since — an old-version
      // runner on a rolling deploy claims the unpinned job this code reads as
      // nobody's — and that is a refusal, rolling the close back, never an
      // abandon of work that is now running.
      if (holder !== null && moved.rowCount !== 0) {
        if (!(await abandonOrphanJob(tx, holder))) {
          throw new ServiceError("CONFLICT", busySentences.orphanClaimed(crawlId, "crawl_mark_failed"));
        }
      }
    });
    return this.getCrawl(tenant, crawlId);
  }

  /**
   * Pause a crawl — `crawl_pause` and `POST /crawls/:id/pause` (27b).
   *
   * The control table, applied with a compare-and-swap on the status this call
   * read (and, on a running crawl, on the request it read):
   *
   *  - **queued** → `paused` (reason `request`) now, `immediate: true`, and its
   *    queued job abandoned in the same transaction (28b), so no runner claims
   *    it afterwards. A runner that claimed it an instant before finds the row
   *    `paused` at the loop's own claim (`ClaimLostError`) and writes nothing.
   *  - **running**, nothing pending → `control_request = 'pause'`,
   *    `immediate: false`: the loop stops at its next poll. With a pause
   *    already pending, the same answer and no write. With a cancel pending,
   *    409: a cancel outranks a pause, and a pause would not undo it.
   *  - **paused** → 409, already paused.
   *  - **finished / failed / cancelled** → 409 naming the status.
   *
   * It never meets a render pass or a rules run: both refuse `queued` and
   * `running` crawls, and those are the only ones a pause moves.
   *
   * A REQUEST IS NOT AN OUTCOME. A 202 says the request is on the row; a run
   * that drains its frontier before its next poll closes `finished` and clears
   * it. `crawl_status` is where the outcome is read.
   */
  async pauseCrawl(tenant: TenantId, crawlId: string): Promise<CrawlControlOut> {
    const row = await this.crawlRow(tenant, crawlId);
    const pending = readControlRequest(row.controlRequest, crawlId);
    switch (row.status) {
      case "queued": {
        // The status and the queued job in one transaction (Review Focus 3): a
        // runner either claimed the job before this — and its loop's claim then
        // finds the row `paused` (`ClaimLostError`) and writes nothing — or
        // finds no queued job to claim. Never both paused and running.
        await this.db.transaction(async (tx) => {
          const moved = await tx
            .update(crawls)
            .set({
              status: "paused",
              pauseReason: "request",
              // As the loop's own stopped close writes it: when the crawl stopped.
              finishedAt: new Date(),
              controlRequest: null,
            })
            .where(and(eq(crawls.id, crawlId), eq(crawls.status, "queued")));
          requireMoved(moved, crawlId, row.status, "pause");
          await settleCrawlJob(tx, crawlId, "abandoned", ["queued"]);
        });
        return { crawlId, status: "paused", controlRequested: null, immediate: true };
      }
      case "running": {
        if (pending === "cancel") {
          throw new ServiceError(
            "CONFLICT",
            `crawl ${crawlId} is 'running' and a cancel is already pending: a cancel ` +
              `outranks a pause, and the crawl will close 'cancelled'`,
          );
        }
        if (pending === null) {
          const set = await this.db
            .update(crawls)
            .set({ controlRequest: "pause" })
            .where(
              and(
                eq(crawls.id, crawlId),
                eq(crawls.status, "running"),
                isNull(crawls.controlRequest),
              ),
            );
          requireMoved(set, crawlId, row.status, "pause");
        }
        return { crawlId, status: "running", controlRequested: "pause", immediate: false };
      }
      case "paused": {
        const reason = readPauseReason(row.pauseReason, crawlId);
        // The column contract: pause_reason is non-null exactly when the status
        // is `paused`. A paused row without one is a defect of ours — a 500
        // naming the crawl (rule 7), not a refusal quoting "reason: null".
        if (reason === null) {
          throw new Error(
            `crawl ${crawlId} is 'paused' with a null pause_reason, which this engine ` +
              `never writes: a paused row always records why it stopped`,
          );
        }
        throw new ServiceError(
          "CONFLICT",
          `crawl ${crawlId} is already paused (reason: ${reason}): crawl_resume continues it`,
        );
      }
      default:
        throw settledRefusal(crawlId, row.status, "paused");
    }
  }

  /**
   * Cancel a crawl — `crawl_cancel` and `POST /crawls/:id/cancel` (27b). A
   * cancel is FINAL: `crawl_resume` refuses a cancelled crawl, and what it
   * crawled stays judgeable.
   *
   * The control table, with `pauseCrawl`'s compare-and-swap:
   *
   *  - **queued** → `cancelled` now (`cancelled_at`), its queued job abandoned
   *    in the same transaction (28b).
   *  - **running** → `control_request = 'cancel'`, `immediate: false`, whether
   *    nothing or a pause was pending (a cancel outranks a pause). With a cancel
   *    already pending, the same answer and no write.
   *  - **paused** → `cancelled` now, `cancelled_at` set, `pause_reason` null.
   *  - **finished / failed / cancelled** → 409 naming the status.
   *
   * Refused (409) while a render pass or a rules run holds the crawl
   * (`refuseWhileBusy`, a running `render` or `rules` job): neither can be
   * interrupted, and a cancel would change the crawl under a pass that has
   * already read it.
   */
  async cancelCrawl(tenant: TenantId, crawlId: string): Promise<CrawlControlOut> {
    const row = await this.crawlRow(tenant, crawlId);
    const pending = readControlRequest(row.controlRequest, crawlId);
    if (row.status !== "queued" && row.status !== "running" && row.status !== "paused") {
      throw settledRefusal(crawlId, row.status, "cancelled");
    }
    await this.refuseWhileBusy(this.db, crawlId, "crawl_cancel");
    switch (row.status) {
      case "queued":
      case "paused": {
        const now = new Date();
        await this.db.transaction(async (tx) => {
          // Again, under the row lock (FOR UPDATE): a render pass or a rules
          // run that took the crawl since the check above is seen here, and one
          // that comes after waits for this transaction (its job's key-share
          // lock on the row conflicts with FOR UPDATE only).
          await lockCrawlRow(tx, crawlId);
          await this.refuseWhileBusy(tx, crawlId, "crawl_cancel");
          const moved = await tx
            .update(crawls)
            .set({
              status: "cancelled",
              cancelledAt: now,
              pauseReason: null,
              controlRequest: null,
              // A queued crawl stops now; a paused one already has the time its
              // run stopped, and that stays.
              ...(row.status === "queued" ? { finishedAt: now } : {}),
            })
            .where(and(eq(crawls.id, crawlId), eq(crawls.status, row.status)));
          requireMoved(moved, crawlId, row.status, "cancel");
          // A cancelled crawl never runs again: its credentials go with the
          // status, in one transaction (Deviation 9, 28b) — and so does a
          // queued crawl's job (Review Focus 3, as `pauseCrawl`).
          await this.vault.remove(tx, crawlId);
          await settleCrawlJob(tx, crawlId, "abandoned", ["queued"]);
        });
        return { crawlId, status: "cancelled", controlRequested: null, immediate: true };
      }
      case "running": {
        if (pending !== "cancel" && !(await setControlRequest(this.db, crawlId, "cancel"))) {
          throw changedState(crawlId, row.status, "cancel");
        }
        return { crawlId, status: "running", controlRequested: "cancel", immediate: false };
      }
      default:
        throw settledRefusal(crawlId, row.status, "cancelled");
    }
  }

  /**
   * Delete a crawl for good — `crawl_delete` and `DELETE /crawls/:id?confirm=`
   * (27b). Every row the crawl owns goes in one transaction, then its files
   * (render artifacts, exports); `crawl_compare` and every other reader answer
   * 404 for it afterwards. There is no soft delete.
   *
   * `confirm` must repeat the crawl id: the call is irreversible, and an id
   * picked from the wrong row of a list is the mistake it guards against.
   *
   * Refusals, in order: confirm (400), no such crawl (404), `queued` or
   * `running` (409), a pending control request (409), a render pass or rules
   * run holding it (409, a running `render` or `rules` job), live leases
   * (409). The transaction locks the crawl row and checks the status, the
   * request and the jobs again, so a crawl that was resumed, rendered or
   * judged between the check and the delete is refused, not deleted. Its
   * settled jobs are among its rows (`jobs`, 28b).
   *
   * The files go after the commit; a file that cannot be removed throws with
   * every path left on disk (`deleteCrawlFiles`), the rows already being gone.
   */
  async deleteCrawl(
    tenant: TenantId,
    crawlId: string,
    confirm: string | undefined,
  ): Promise<CrawlDeleted> {
    if (confirm !== crawlId) {
      throw new ServiceError("VALIDATION", "confirm must repeat the crawl id");
    }
    const row = await this.crawlRow(tenant, crawlId);
    refuseDeleteWhile(crawlId, row.status, readControlRequest(row.controlRequest, crawlId));
    await this.refuseWhileBusy(this.db, crawlId, "crawl_delete");
    const live = await this.liveLeaseCount(crawlId);
    if (live > 0) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} holds ${live} unexpired lease(s): a worker is still on it. ` +
          `A dead worker's leases expire on their own — try again after they do`,
      );
    }

    const rows = await this.db.transaction(async (tx) => {
      const locked = await tx
        .select({ status: crawls.status, controlRequest: crawls.controlRequest })
        .from(crawls)
        .where(and(eq(crawls.id, crawlId), eq(crawls.tenantId, tenant)))
        .limit(1)
        .for("update");
      const current = locked[0];
      if (current === undefined) {
        throw new ServiceError("NOT_FOUND", `no such crawl '${clip(crawlId)}'`);
      }
      refuseDeleteWhile(crawlId, current.status, readControlRequest(current.controlRequest, crawlId));
      // And the passes, again under the row lock: a render or rules job that
      // started since the check above is seen here, and one that comes after
      // waits on this lock and then finds no crawl (28b).
      await this.refuseWhileBusy(tx, crawlId, "crawl_delete");
      // `crawl_credentials` is one of the crawl's child tables, so the stored
      // credentials go in this transaction with every other row (Deviation 9).
      return await deleteCrawlRows(tx, crawlId);
    });

    const files = await deleteCrawlFiles(crawlId, slug(crawlId), this.renderDir, this.exportDir, tenant);
    return { crawlId, rows, files };
  }

  /**
   * Continue a crawl that stopped with work still owed —
   * `POST /crawls/:id/resume` and `crawl_resume`.
   *
   * WHY THIS EXISTS. The engine has always been able to do it: the frontier IS
   * the resume state, `resumeCrawl` in the crawl loop has continued crawls since
   * Phase 1, and the API's own queue runner already calls it for every crawl it
   * starts. What was missing was reachability. When the Phase 11 gate crawl's
   * harness stopped the server 40 minutes into the resource pass, the row closed
   * `cancelled` (what a shutdown wrote before 27b; it writes `paused` now) with
   * 786 resource rows still unasked, and finishing them took a
   * script with a database handle — for an operator driving this engine over the
   * network there was no move at all (docs/gates/phase-11.md §5). This is that
   * move.
   *
   * IT IS THE SAME CRAWL CONTINUING, and everything about the answer says so.
   * The row is not replaced, the id does not change, the frontier is not
   * re-seeded, and pages already on record are never re-fetched (the loop's own
   * guarantee: a `done` row is a promise that the page is in the database). So
   * the answer is `crawl_start`'s — `{crawlId, status: "queued", queuePosition}`
   * — because a resume is accepted exactly the way a start is: put in this
   * process's queue, run when the runner reaches it, polled through
   * `crawl_status`. The row is moved to `queued` here for the same reason: a
   * crawl this server is holding must be visible as held, and a `finished_at`
   * left on a row that is queued again would be a contradiction, so it is
   * cleared with it — and so is `rules_run_at`, for the sharper reason argued at
   * the write itself: a judged-then-resumed crawl would otherwise carry a
   * timestamp over a crawl that has since grown pages.
   *
   * WHAT THE CALLER MUST NOT READ THE ANSWER AS. Nothing here reports what the
   * resumed run will find. `crawl_status` remains the truth about the crawl, and
   * the reason is the one P11-T4 argued and the gate crawl then demonstrated:
   * the resumed pass's own summary describes THE PROCESS ("784 resources
   * fetched"), while the database describes THE CRAWL ("1,995 fetched across 11
   * hosts"). Both are true, and a surface that rendered the summary would have
   * told an auditor that 1,213 files were never asked about.
   *
   * ## The trust posture is `crawl_start`'s, re-applied to the STORED site
   *
   * A crawl accepted last month is not permission to fetch today. The allowlist
   * and the URL policy are re-checked against `crawls.site_url` — the site as it
   * was stored, never a site the caller names, because the caller names nothing
   * but an id — and so are the two lists that add hosts to a run: `legacyHosts`
   * (whose hosts the probe fetches before it has read anybody's robots.txt) and
   * `sitemapUrls` (documents the walk fetches that no robots.txt pointed at).
   * A resume re-runs discovery and the host probe, so those really are fetched
   * again, and hard rule 5 is not satisfied by the check the first run passed.
   * A site that has since left this server's allowlist does not resume, and the
   * refusal names the host.
   *
   * The pacing is the crawl's own stored config, not this server's current
   * defaults: continuing somebody's 2000ms crawl at a newer default's 250ms
   * would be a politeness change nobody asked for (rule 9). `allowPrivate` is
   * the one field re-asserted from this process, because it is deliberately
   * never persisted (see `storableConfig`) — the same process-trust seam every
   * other path uses.
   *
   * ## The refusals, and what each one is protecting
   *
   *  1. **No such crawl** — 404. There is nothing to continue.
   *  2. **A crawl job holds it** — 409. A `queued` or `running` crawl job of a
   *     LIVE process (28b, Ruling R10): the crawl is running or waiting to, and
   *     a second resume of it is refused too. A crawl job whose process stopped
   *     or died holds nothing: the resume adopts it (abandons it and queues a
   *     fresh job, with this code's versions, for this server).
   *  3. **A live worker holds leases** — 409, naming the count. An unexpired
   *     `leased_until` is the frontier's own live-worker detector, and it is the
   *     test `markCrawlFailed` and the render driver already make.
   *  4. **Nothing left to resume** — 409 on a `finished` or `failed` crawl
   *     with no owed work (never on a `paused` one: see below), naming every
   *     place that was looked: pending frontier rows, rows whose
   *     lease has expired, and resource rows with a null `fetch_class`. A
   *     "resume" that quietly ran discovery, found nothing to do and closed the
   *     row again would cost the site a robots.txt, a sitemap walk and up to
   *     four host-probe chains to change nothing (rule 7).
   *  5. **The allowlist / the URL policy** — 403, naming the host.
   *  6. **The row moved under the call** — 409. The claiming update is
   *     conditioned on the status this method read, and its row count is READ:
   *     zero means something else took the crawl between the guards and the
   *     write, and nothing is queued.
   *
   *  7. **The crawl is `cancelled`** — 409, first of all the checks after the
   *     read. A cancel is final (27b): it is what an agent asks for when it
   *     wants the crawl to stop for good, and a resume would undo it.
   *  8. **A render pass or a rules run holds it** — 409 naming which (a
   *     running `render` or `rules` job): a resume would change the crawl under
   *     a pass that has already read it.
   *  9. **A pause or cancel is pending on it** — 409 naming the request. A
   *     request lives only on a `running` row, and one this server does not
   *     hold is an orphan whose worker died before answering it. Queueing it
   *     would carry the request into a `queued` row (the column contract says
   *     it may not be there) and have the next run obey a question nobody is
   *     asking any more. `crawl_mark_failed` retires the orphan and clears the
   *     request; a failed crawl is resumable. The claim is also conditioned on
   *     `control_request is null`, so a request set after the read is not
   *     carried in either.
   * 10. **Credentials the row needs, neither sent nor stored readably** — 409
   *     `CREDENTIALS_REQUIRED` naming the fields and names (27c,
   *     `credentialsFor`); sent with another shape, 400. A restart keeps the
   *     stored copy (28b); one this server cannot decrypt, or one the
   *     retention sweep removed, is refused here, before the claim, rather
   *     than accepted and then paused by the runner. Credentials sent with
   *     the resume replace the stored copy in the claim's transaction.
   *
   * A PAUSED CRAWL IS RESUMABLE, and that is the whole point of a pause (27b).
   * `paused` means the loop stopped on purpose — an agent's `crawl_pause`
   * (`pauseReason: "request"`) or this server shutting down (`"shutdown"`) —
   * and its stop path decides nothing on the way out: the URLs it never leased
   * stay pending, the resource rows it never reached stay null with no reason,
   * and the epilogue work it had not started is skipped rather than recorded as
   * having found nothing. So the rows a pause leaves are precisely the
   * questions nobody has answered yet, and resuming asks only those — at the
   * spacing the crawl earned, which the frontier and the throttle record keep.
   * A PAUSED CRAWL IS NEVER "NOTHING TO RESUME". A stop skips whatever epilogue
   * work had not started (the order is probe → recheck → resources): the
   * known-404 probe if the stop came during the page crawl; otherwise the rest
   * of the 5xx recheck and the resource pass — work `owedWork` does not count,
   * because it is not a row. A crawl paused while still queued never ran at all and owes the whole
   * crawl. So refusal 4 applies only to `finished` and `failed` rows, and a
   * paused crawl is always accepted. `failed` is resumable on the same terms — a
   * crash decided nothing either — and a caller who wants the crawl dead rather
   * than continued has `crawl_cancel` (or `crawl_mark_failed` for an orphan).
   * `cancelled` is NOT: see refusal 7.
   *
   * ## The honest race, stated rather than papered over
   *
   * Checks (2) and (3) are a SNAPSHOT. A lease can expire between the count and
   * the enqueue, and a worker this server cannot see can take a fresh one just
   * after it — no lock spans the two, and adding one would only move the window.
   * Refusal (6) is what narrows it as far as it goes without a lock: the claim
   * is a compare-and-swap on the status this method read, so of two callers who
   * both passed the guards only the one whose UPDATE lands first is accepted,
   * and the database refuses the other on the row itself. It cannot close the
   * window against a process that never touches the status at all.
   *
   * What makes the remainder survivable is that the guard is not the safety
   * mechanism:
   * `leaseBatch` is. Two workers leasing at the same instant get DISJOINT
   * batches (`for update skip locked` over a materialized CTE, see
   * src/crawl/frontier.ts), and a page row lands in the same transaction that
   * moves its frontier row to `done`. So the worst case a lost race produces is
   * two workers dividing one crawl's remaining frontier between them — slower
   * per worker, twice the politeness pressure on the host, and every page still
   * written exactly once. That is why this path does NOT reclaim leases: the
   * loop's `reclaimLeases` hands every live lease in the crawl back to pending,
   * which is right after a crash and wrong while somebody is working, and this
   * server cannot tell the two apart from outside. Expired leases come back on
   * their own through `leaseBatch`; live ones stay with whoever holds them.
   */
  async resumeCrawl(
    tenant: TenantId,
    crawlId: string,
    input: CrawlCredentials = {},
  ): Promise<CrawlAccepted> {
    if (this.closed) {
      throw new ServiceError(
        "CONFLICT",
        "the server is shutting down and is not accepting crawls",
      );
    }
    // A malformed request is refused as one, before any fact about the crawl.
    const sent = credentialsInputOf(input);

    const row = await this.crawlRow(tenant, crawlId);

    // Before the policy checks: a cancelled crawl is refused whatever its host,
    // and the answer should say the true reason.
    if (row.status === "cancelled") {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} is 'cancelled', and a cancel is final: it cannot be resumed. ` +
          `What it crawled stays judgeable; start a new crawl to continue the site`,
      );
    }
    // Refusals 8 and 2, from one read of the crawl's live job (28b): a render
    // pass or a rules run holding it, then a crawl job queued or running for
    // it. FIRST, BECAUSE IT IS CHEAP AND BECAUSE THE NEXT CHECKS ARE NOT:
    // `isUrlAllowed` below resolves the host, which is a DNS round trip spent
    // on a request this server was always going to refuse. The three policy
    // checks keep their own order relative to each other (allowlist before URL
    // policy, per `startCrawl`) — this is inserted ahead of them.
    const holder = await liveJobOf(this.db, crawlId, this.timing.deadAfter);
    if (holder !== null && holder.kind !== "crawl" && holder.live) {
      throw new ServiceError("CONFLICT", busySentences.busy(crawlId, "crawl_resume", holder.kind));
    }
    // Held only while the process its job belongs to is live (Ruling R10; a
    // render or rules job too since 28b T4b). A job whose process stopped or
    // died is nobody's work, and this resume ADOPTS the crawl (below, in the
    // claim's transaction): queued or running, the job is abandoned and a
    // fresh crawl job enqueued for this server. Before 28b such a crawl was
    // stranded.
    if (holder?.live === true) {
      throw new ServiceError("CONFLICT", busySentences.held(crawlId, row.status));
    }
    const orphanJob = holder;

    // Refusal 9: a request pending on a crawl nobody here holds. Read through
    // the validator, so a value this engine never writes is a 500, not a pass.
    const pendingRequest = readControlRequest(row.controlRequest, crawlId);
    if (pendingRequest !== null) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} ('${row.status}') has a '${pendingRequest}' request pending, and ` +
          `the worker that should act on it is gone: a resume would carry the request into ` +
          `the next run instead of answering it. Retire the crawl with crawl_mark_failed ` +
          `(which clears the request; a failed crawl is resumable), then resume it`,
      );
    }

    // The site as the row stores it, re-vetted from scratch. `normalizeUrl`
    // answers null only for a row this engine did not write (every writer
    // normalises on the way in), and that is a 409 rather than a guess: a crawl
    // whose target cannot be parsed is a crawl nobody can say is allowed.
    const siteUrl = normalizeUrl(row.siteUrl);
    if (siteUrl === null) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} has a site URL that is not an http(s) URL, so this server ` +
          `cannot check whether it may still be crawled`,
      );
    }
    const host = new URL(siteUrl).hostname;
    if (!this.crawlHostAllowed(host)) {
      // The same sentence `startCrawl` refuses with, and the same silence about
      // what the allowlist contains (obligation 6).
      throw new ServiceError(
        "FORBIDDEN",
        this.config.allowedDomains.length === 0
          ? `host '${host}' is not permitted: this server's crawl allowlist is empty, ` +
            `so no crawl target is accepted (queries are unaffected). Crawl ` +
            `${crawlId} cannot be resumed`
          : `host '${host}' is not in this server's crawl allowlist, so crawl ${crawlId} ` +
            `cannot be resumed: a crawl accepted earlier is not standing permission`,
      );
    }

    const allowPrivate = this.config.crawlDefaults?.allowPrivate === true;
    const verdict = await isUrlAllowed(siteUrl, { allowPrivate });
    if (!verdict.allowed) {
      throw new ServiceError(
        "FORBIDDEN",
        `crawl ${crawlId}'s siteUrl is refused by the URL policy: ` +
          `${verdict.reason ?? "no reason given"}`,
      );
    }

    // The crawl's own settings, validated rather than trusted — the same read
    // the render endpoint makes, and it refuses on the same terms.
    let stored: CrawlConfig;
    try {
      stored = parseStoredConfig(row.config, crawlId);
    } catch (error) {
      throw new ServiceError("CONFLICT", messageOf(error));
    }
    const config: CrawlConfig = { ...stored, allowPrivate };
    try {
      validateCrawlConfig(config);
    } catch (error) {
      throw new ServiceError("CONFLICT", messageOf(error));
    }
    // Refusal 10: credentials the row says it needs, neither sent nor stored
    // readably — a crawl that needed them never continues without them (27c,
    // hard rule 7). Decided here rather than left to the runner, which would
    // pause the row after accepting it. What a stored copy decrypts to is not
    // kept: the runner reads it again at dequeue, beside the config it claims.
    await credentialsFor(this.vault, this.log, crawlId, "crawl_resume", stored.credentialShape, sent);

    // Hard rule 5 over the hosts the RESUME will fetch, not the ones the first
    // run did: discovery and the host probe both run again.
    throwIfRefused(await this.checkLegacyHosts(siteUrl, config.legacyHosts, allowPrivate));
    throwIfRefused(await this.checkSitemapUrls(siteUrl, config.sitemapUrls, allowPrivate));

    const live = await this.liveLeaseCount(crawlId);
    if (live > 0) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} holds ${live} unexpired lease(s): a worker is still on it, ` +
          `and resuming would put a second crawler on the same site. A dead worker's ` +
          `leases expire on their own — try again after they do`,
      );
    }

    // Only a SETTLED crawl can be out of work. A `queued` or `running` row that
    // nobody is holding is a crawl a dead process left behind: its frontier may
    // be empty simply because it never got as far as seeding one, and resuming
    // it does what a fresh start does — discover, seed, loop. A `paused` crawl
    // always owes work this count cannot see (the docblock's "a paused crawl is
    // never nothing to resume"), so it is not counted at all.
    if (row.status !== "queued" && row.status !== "running" && row.status !== "paused") {
      const work = await this.owedWork(crawlId, config);
      if (work.total === 0) {
        throw new ServiceError("CONFLICT", nothingToResume(crawlId, row.status, work));
      }
    }

    // The claim and the credentials sent with it are one transaction (28b):
    // a resume that queues the crawl stores the values it was sent, and one
    // that is refused stores nothing. A mistyped password sent with a refused
    // resume never replaces the right one.
    const toStore = sent !== undefined && shapeOf(sent) !== null ? sent : undefined;
    const pinnedTo = await this.crawlJobPin();
    if (orphanJob !== null) await this.config.beforeOrphanSettle?.("crawl_resume", crawlId);
    await this.db.transaction(async (tx) => {
      // The check at the top was several `await`s ago, and a render pass or a
      // rules run may have taken the crawl since: the job enqueued below is
      // refused by the database then (one live job per crawl), with the same
      // sentence, and this transaction — the claim with it — rolls back. Once
      // it commits the row says `queued` with a job, and both refuse it.
      const claimed = await tx
        .update(crawls)
        .set({
          status: "queued",
          // `finished_at` goes with the status: a queued crawl has not finished,
          // and a row saying both would be unreadable. The crawl loop clears it
          // too when it starts, but a row can sit in this queue for a while first.
          finishedAt: null,
          // And the pause's reason goes with the pause: non-null exactly when
          // `status = 'paused'` (27b column contract).
          pauseReason: null,
          // AND SO DOES `rules_run_at`, for a sharper reason than tidiness.
          //
          // It is the surface's single load-bearing sentence (talos-surface.md
          // §5): a timestamp means a complete rules pass is on record, so an empty
          // findings answer means "looked, found nothing", and null means nobody
          // has looked. Judge a paused crawl and then resume it, and the
          // timestamp would survive over a crawl that has since grown pages —
          // `findingsCount` would describe a strictly smaller crawl than
          // `pagesScanned` counts, and every reader is told to trust the pair.
          // `crawl_compare` would inherit the staleness silently, because it
          // compares two crawls it believes were both judged.
          //
          // So the marker is cleared here, by `finishedAt`'s own argument: the row
          // must not say two things that cannot both be true. The findings rows
          // themselves are left alone and are then read exactly as a run that died
          // part-way — a state the surface already documents and handles — until
          // `crawl_rules` re-judges the finished crawl and rewrites them.
          rulesRunAt: null,
          // The stamp of what that judgement used goes with it: non-null exactly when `rules_run_at` is (27a).
          rulesJudgedWith: null,
          // An agent's resume starts the reaper's count of requeues-in-a-row
          // again (28b T4b): the three-times cap is on crawls that kill their
          // worker with nobody asking, not on crawls an agent keeps alive.
          autoResumeCount: 0,
          // AND THE FAILURE SENTENCE, by `finishedAt`'s argument again: the
          // column's contract is `failure_reason IS NOT NULL` ⟹ `status =
          // 'failed'` (migration 0017), so a queued row still carrying why the
          // last run failed breaks it — and serves an accepted crawl with a
          // death notice attached. The loop clears it too when it starts.
          failureReason: null,
        })
        // Conditioned on the status this call READ, for `markCrawlFailed`'s
        // reason: a crawl that started under another process between the guards
        // and here is left exactly as it is. And on no request pending (refusal
        // 9), so one set after the read is not carried into a queued row.
        .where(
          and(
            eq(crawls.id, crawlId),
            eq(crawls.status, row.status),
            isNull(crawls.controlRequest),
          ),
        );

      // AND THE COMPARE-AND-SWAP IS READ, which is the whole point of writing one.
      //
      // Zero rows means the guard above raced: between reading the row and this
      // statement, something else moved the crawl — another process started it,
      // its own worker closed it, `crawl_mark_failed` retired it. Queueing anyway
      // would answer `{status: "queued"}` about a row that says nothing of the
      // kind, and this process would then run a crawl somebody else may be
      // running: a silent no-op dressed as an acceptance, which is exactly what
      // hard rule 7 forbids and exactly the trap `markCrawlFailed`'s conditioned
      // update was written to avoid.
      //
      // It is also the narrowest this server can make the double-accept race
      // without a lock: two callers reading the same status both reach here, and
      // only the one whose UPDATE lands first sees a row. The other is refused,
      // by the database, on the row itself.
      if (claimed.rowCount === null) {
        throw new Error(
          `resumeCrawl: the update of crawl ${crawlId} reported no row count, so whether ` +
            `this server claimed it is unknown`,
        );
      }
      if (claimed.rowCount === 0) {
        throw new ServiceError(
          "CONFLICT",
          `crawl ${crawlId} changed state while this resume was being checked — it was ` +
            `'${row.status}' when the call began and something else has moved it since. ` +
            `Nothing was queued; read crawl_status and try again`,
        );
      }
      // The run itself, in the claim's transaction (28b): a queued crawl
      // always has the job that will run it.
      //
      // AN ORPHAN'S JOB — queued or running, its process stopped or died — is
      // ADOPTED THE ONE WAY FOR BOTH: abandoned, and a fresh job enqueued.
      // A resume is a new acceptance by THIS code, so the job must carry this
      // code's ruleset and extraction versions: the orphan carries those of the
      // process that first accepted the crawl, and after a deploy that bumped
      // either no runner of this code would ever claim it — while, pinned to a
      // live server, it would read as held: a silent stall. Two resumes racing
      // to adopt: the second's abandon finds the job settled and is refused.
      //
      // The abandon is conditioned on the job standing AS READ (28b T4a fix
      // round 1): a live runner may have claimed it since — on a rolling
      // deploy an old-version runner claims exactly the unpinned job this code
      // reads as nobody's. Abandoning it then would leave that runner crawling
      // under an `abandoned` row, invisible to host exclusivity (hard rule 9).
      // A moved job is a refusal, and the crawl update above rolls back with
      // it; the runner's own `queued → running` waits on that row and wins.
      if (orphanJob !== null) {
        if (!(await abandonOrphanJob(tx, orphanJob))) {
          throw new ServiceError("CONFLICT", busySentences.orphanClaimed(crawlId, "crawl_resume"));
        }
        this.log(
          `api: crawl ${crawlId}: adopted — its ${orphanJob.status} ${orphanJob.kind} job of instance ` +
            `${(orphanJob.status === "running" ? orphanJob.claimedBy : orphanJob.pinnedTo) ?? "(none)"}, ` +
            "which is no longer live, is abandoned and a new one queued",
        );
      }
      await enqueueJob(tx, {
        tenant,
        crawlId,
        kind: "crawl",
        ...(pinnedTo === undefined ? {} : { pinnedTo }),
      });
      // Credentials sent with the resume replace the stored copy (Deviation 9),
      // bumping its generation: the runner reads them when it claims the job.
      if (toStore !== undefined) await this.vault.write(tx, tenant, crawlId, toStore);
    });
    await this.afterEnqueue();
    return { crawlId, status: "queued", queuePosition: (await this.queuePosition(crawlId)) ?? 0 };
  }

  /**
   * What a resume of this crawl would actually have to do, counted in one
   * statement so the four numbers describe one instant.
   *
   * The three that COUNT are the three a continuation consumes: frontier rows
   * still `pending`, frontier rows whose lease has expired (`leaseBatch` takes
   * exactly those two states — this is not a second definition of resumable, it
   * is that predicate read as a question), and `resources` rows with a null
   * `fetch_class`, which is precisely the work list the resource pass walks.
   *
   * `renderPending` is counted and deliberately NOT part of the total. Those
   * rows are already-crawled pages the render selection promoted, and the crawl
   * loop never leases them; they are `crawl_render`'s work. Counting them would
   * make a resume "succeed" by running a whole discovery pass to do nothing, and
   * not naming them at all would leave an operator staring at a crawl with
   * visibly unfinished-looking rows and a refusal that did not mention them. So
   * the refusal names them and points at the tool that owns them.
   *
   * THE RESOURCE COUNT IS ZERO WHEN THE PASS IS OFF, and that is the honest
   * reading rather than a special case. `fetchResources: false` means the
   * operator decided about every one of those rows (they carry
   * `resource-fetch-off`), and a resume will not run the pass, so a null
   * `fetch_class` there is a decision on record and not owed work. Counting it
   * would let a resume be accepted for work that provably will not happen.
   */
  private async owedWork(crawlId: string, config: CrawlConfig): Promise<OwedWork> {
    const result = await this.db.execute<{
      pending: number;
      expired: number;
      unfetched_resources: number;
      render_pending: number;
    }>(sql`
      select
        (select count(*)::int from frontier
          where crawl_id = ${crawlId} and state = 'pending') as pending,
        (select count(*)::int from frontier
          where crawl_id = ${crawlId} and state = 'leased'
            and leased_until < now()) as expired,
        (select count(*)::int from resources
          where crawl_id = ${crawlId} and fetch_class is null) as unfetched_resources,
        (select count(*)::int from frontier
          where crawl_id = ${crawlId} and state = 'render_pending') as render_pending`);
    const row = result.rows[0];
    if (row === undefined) {
      // A bare aggregate answers one row over an empty table. No row means the
      // statement did not run the way this code believes it did.
      throw new Error(`owedWork: the count for crawl ${crawlId} answered no row`);
    }
    const resourcesOff = config.fetchResources === false;
    const resources = resourcesOff ? 0 : row.unfetched_resources;
    return {
      pending: row.pending,
      expired: row.expired,
      resources,
      resourcesOff,
      renderPending: row.render_pending,
      total: row.pending + row.expired + resources,
    };
  }

  /**
   * Run the render pass over a finished crawl.
   *
   * The driver's own three-condition guard is the authority on whether a crawl
   * may be rendered, and it is NOT re-implemented here — it is called, and its
   * refusals are mapped. See `mapRenderPassError` for the coupling that costs.
   *
   * What this method does own is the pass's configuration, and it comes from
   * the crawl's own row: the same user agent, the same per-host delay, the same
   * render budget, plus the robots `Crawl-delay` the crawl honoured. A render
   * pass that paced itself differently from the crawl it belongs to would be a
   * politeness regression the site would experience as a second, ruder crawler
   * (rule 9).
   *
   * ## `urls`: the caller names the pages
   *
   * Absent, everything above is what happens and the pass is byte-identical to
   * what it always was. Present, the list REPLACES the automatic selection for
   * this pass — see `selectExplicitRenderSet` — and this method owns every
   * refusal that stands in front of it, because each one is a status code and a
   * sentence rather than a database question: see `checkRenderUrls`.
   *
   * The list is validated BEFORE the driver's own three refusals are reached,
   * but AFTER the claim: the `render` job is taken first (27b I3, claim-first;
   * a job row since 28b), so a crawl already rendering is refused 409 before a
   * malformed `urls` list is refused 400. Past the claim, a malformed request is
   * refused as a malformed request; whether the crawl is live is a fact about
   * the world and is the driver's to state — and when the claim itself meets
   * the crawl's own crawl job, the driver's guard (`refuseLiveCrawl`) states it.
   */
  async renderCrawl(
    tenant: TenantId,
    crawlId: string,
    input: RenderCrawlInput = {},
  ): Promise<RenderSummaryOut> {
    // The credentials sent, validated before anything is claimed: a malformed
    // request is refused as one (names only in the message, never a value).
    const { urls: _urls, ...credentialInput } = input;
    const sent = credentialsInputOf(credentialInput);
    // Ownership BEFORE the busy check below: "a render pass is running for
    // crawl X" is a fact about X, and another tenant's X answers as missing.
    await this.assertCrawl(tenant, crawlId);
    // The ownership read comes first; then the claim, before any other read,
    // as `runRulesForCrawl` claims (see there for the window a claim taken
    // after the reads left open): a `render` job pinned to this process (28b,
    // `withPinnedJob`), whose insert IS the busy check — one live job per
    // crawl. While the call runs, `refuseWhileBusy` refuses the commands that
    // would change the crawl under it (resume, cancel, a crawl config change).
    // The driver's own render-lease check would also refuse a second pass, but
    // only once the first has leased a row; this hold covers the whole call,
    // reads included.
    //
    // Before the claim, one of this process's run slots (29f G2): none free is
    // `SERVER_BUSY` with nothing written. The claim then counts the tenant's
    // running passes (`maxPerTenant`, `TENANT_BUSY`). The slot is given back in
    // `finally`, whatever happened — a pass that threw included.
    const release = this.takeRunSlot();
    let summary: RenderPassSummary;
    try {
      const instanceId = await this.instanceId();
      summary = await withPinnedJob(
        this.db,
        {
          tenant,
          crawlId,
          kind: "render",
          instanceId,
          deadAfterMs: this.timing.deadAfter,
          held: this.pinnedJobs,
          maxPerTenant: this.maxApiRunsPerTenant,
        },
        () =>
          runRenderLink(this.db, this.vault, tenant, crawlId, {
            ...(input.urls === undefined ? {} : { urls: input.urls }),
            ...(sent === undefined ? {} : { sent }),
            // A SERVER property (`ServiceConfig.renderDir`), absolutised at
            // construction; no request may name it.
            renderHtmlDir: this.renderDir,
            allowPrivate: this.config.crawlDefaults?.allowPrivate === true,
            hostAllowed: (host) => this.crawlHostAllowed(host),
            ...(this.config.resolveAddress === undefined
              ? {}
              : { resolveAddress: this.config.resolveAddress }),
            log: this.log,
            where: "crawl_render",
          }),
      );
    } catch (error) {
      // The crawl's own crawl job holds it: it is queued or running, and the
      // pass refuses it in the driver's own words, as it always did.
      if (error instanceof JobBusyError && error.holder.kind === "crawl") {
        try {
          await refuseLiveCrawl(this.db, crawlId);
        } catch (refusal) {
          throw mapRenderPassError(refusal, crawlId, this.log);
        }
      }
      throw error;
    } finally {
      release();
    }

    return {
      crawlId: summary.crawlId,
      rendered: summary.rendered,
      failures: summary.failures,
      unrendered: summary.unrendered,
      elapsedMs: summary.elapsedMs,
      requests: summary.requests,
      // PROJECTED, not passed through: `detail` is the resolver's own message
      // (`UnpinnedHost.detail`) and goes to the log under this crawl's id,
      // the way the launch refusal's does below. The caller gets the host and
      // the sentence url-policy wrote for them.
      unpinnedHosts: summary.unpinnedHosts.map(({ host, reason, detail }) => {
        if (detail !== null) {
          this.log(`api: render launch crawl ${crawlId} did not pin ${host} — ${reason}: ${detail}`);
        }
        return { host, reason };
      }),
      // The selection's URL list is a page list, and a page list is not a
      // response body (obligation 1: never a full export inline). Its size is.
      // `mode` rides beside it because the four numbers under it mean nothing
      // without it: on an explicit pass they are null, and a caller that reads
      // `budget: null` as "no budget was enforced" is reading it correctly.
      selection: {
        mode: summary.selection.mode,
        selected: summary.selection.selected.length,
        budget: summary.selection.budget,
        suspects: summary.selection.suspects,
        sampled: summary.selection.sampled,
        truncated: summary.selection.truncated,
      },
    };
  }

  /**
   * Judge a crawl: run every rule in the registry over it.
   *
   * Refused while the crawl is in flight. `runRules` itself has no such guard —
   * it would happily judge a half-crawled site — and the findings it produced
   * would change under the reader as the crawl went on: an orphan that is only
   * an orphan because the page linking to it has not been fetched yet, a
   * sitemap entry "uncrawled" because its turn has not come. Evidence has to be
   * about a crawl that has stopped moving.
   *
   * ## And refused while ANOTHER RUN IS JUDGING THE SAME CRAWL
   *
   * The status guard above is not enough, because it says nothing about a
   * second *rules run*. Two overlapping runs on one finished crawl used to be
   * merely wasteful; since a run deletes the crawl's `issues` rows at the top
   * and writes its own (see `runRules`), they are destructive. Interleaved,
   * the second run's delete lands in the middle of the first run's inserts, so
   * the table ends up holding a SUFFIX of run A beside all of run B — two
   * judgements in one table with nothing to tell them apart, and a summary
   * from each describing a table neither of them produced. That is the exact
   * silently-mixed state the single delete was designed to make impossible,
   * and the argument for it ("what survives a run is what that run found")
   * holds only for a single writer. The friendlier outcome — both runs abort
   * on `issues_dedupe` — is luck, not a guard.
   *
   * ## The hold is a row, not a lock
   *
   * A `pg_advisory_xact_lock` does not work here: it is released when its
   * transaction ends, and a rules run is not one transaction. `runRules` issues
   * its `ANALYZE`s, its delete, its page-cursor selects and its finding inserts
   * as separate autocommitted statements. A SESSION-level `pg_advisory_lock`
   * spans statements only for the connection that took it, and `Db` is a pool.
   * Until 28b the hold was therefore an in-process set, which serialised runs
   * within one process only.
   *
   * Since 28b it is a `rules` job pinned to this process (`withPinnedJob`): a
   * row inserted `running` before the status read, refused by the database's
   * one-live-job-per-crawl index when anything already holds the crawl — a
   * rules run or a render pass on any process, or the crawl's own crawl job —
   * and settled when the run ends, whichever way. Two servers over one
   * database can no longer interleave two runs over one crawl.
   *
   * The refusal is a 409 rather than a wait, matching the render path: the
   * caller asked for a run that would produce a judgement, and the answer
   * "another run is producing it, ask again" is one an agent can act on, where
   * a silent block is a request that appears to hang.
   */
  async runRulesForCrawl(tenant: TenantId, crawlId: string): Promise<RunSummary> {
    // Ownership BEFORE the claim: "already being judged" is a fact about the
    // crawl, and another tenant's crawl answers as missing. The claim below
    // still precedes the status read, which is the window it closes.
    await this.assertCrawl(tenant, crawlId);
    // The ownership read comes first; then the claim (the job insert, which is
    // the check), and the status read follows the claim. Two
    // callers cannot both see an unheld crawl, and — the reason the claim
    // comes before the status read rather than after it — no command that
    // `refuseWhileBusy` guards (resume, cancel, a crawl config change) can
    // land between the read below and the run: one issued while the read is
    // in flight already meets the hold. A claim taken after the read left that
    // window open, and a resume landing in it moved the crawl to `queued`
    // under a run that had read it `paused`.
    //
    // Before the claim, one of this process's run slots (29f G2), given back in
    // `finally` whatever happened: as `renderCrawl`.
    const release = this.takeRunSlot();
    try {
      const instanceId = await this.instanceId();
      return await withPinnedJob(
        this.db,
        {
          tenant,
          crawlId,
          kind: "rules",
          instanceId,
          deadAfterMs: this.timing.deadAfter,
          held: this.pinnedJobs,
          maxPerTenant: this.maxApiRunsPerTenant,
        },
        () => runRulesLink(this.db, tenant, crawlId, this.registry),
      );
    } catch (error) {
      // The crawl's own crawl job holds it: the crawl is queued or running,
      // and the answer is the status refusal it always was.
      if (error instanceof JobBusyError && error.holder.kind === "crawl") {
        const [now] = await this.db
          .select({ status: crawls.status })
          .from(crawls)
          .where(eq(crawls.id, crawlId));
        if (now !== undefined && (now.status === "queued" || now.status === "running")) {
          throw rulesWhileLive(crawlId, now.status);
        }
      }
      throw error;
    } finally {
      release();
    }
  }

  /**
   * One of this process's synchronous-run slots (29f G2), as the function that
   * gives it back, or `SERVER_BUSY` when every one is taken. Nothing is
   * written either way: the slot is taken before the claim.
   */
  private takeRunSlot(): () => void {
    const release = this.runSlots.tryTake();
    if (release !== null) return release;
    throw new ServiceError(
      "SERVER_BUSY",
      `this server is already running ${this.runSlots.inUse} judgement or render passes, its limit ` +
        `(ARIADNE_API_MAX_RUNS); nothing was started — ask again in ${BUSY_RETRY_AFTER_SECONDS} seconds`,
      { retryAfterSeconds: BUSY_RETRY_AFTER_SECONDS },
    );
  }

  /**
   * A crawl's history (Phase 28c) — `crawl_history` and `GET
   * /crawls/:id/history`: its lifecycle events, oldest first (src/events/
   * events.ts). Another tenant's crawl is a crawl that does not exist (404),
   * as every crawl route answers.
   */
  async crawlHistory(
    tenant: TenantId,
    crawlId: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<Page<CrawlEvent>> {
    await this.assertCrawl(tenant, crawlId);
    return listEvents(this.db, { tenant, crawlId }, opts);
  }

  /**
   * A schedule's crawl, planned by `crawl_start`'s own `planStart` (call C2):
   * the effective config, judgement and listed URLs a fire will insert, and the
   * credential values. A refusal is `crawl_start`'s, code for code, with its
   * path prefixed `crawl.` so the caller can tell which half of the body it is.
   */
  private async planScheduleCrawl(
    raw: unknown,
  ): Promise<{ crawl: ScheduleCrawl; credentials: CrawlCredentials | undefined }> {
    const { check, listed, credentials } = await this.planStart(raw);
    const refusal = check.errors[0];
    if (refusal !== undefined) {
      // A message that already leads with its own path ("judgement.thresholds: ...")
      // is not given the path twice.
      const message =
        refusal.path === ""
          ? `crawl: ${refusal.message}`
          : refusal.message.startsWith(`${refusal.path}:`)
            ? `crawl.${refusal.message}`
            : `crawl.${refusal.path}: ${refusal.message}`;
      throw new ServiceError(serviceCodeOf(refusal.code), message);
    }
    if (check.effective === null) {
      throw new Error("checkStartBody answered valid with no effective config");
    }
    const { judgement, ...config } = check.effective;
    return {
      crawl: {
        config,
        judgement: judgement === null ? null : storableBlock(judgement),
        listed: listed === null ? null : listed.urls,
      },
      credentials,
    };
  }

  /** The next slot after now, or the 400 naming `cron` when there is none. */
  private nextSlotOrRefuse(cron: string, timezone: string): Date {
    try {
      return nextSlot(cron, timezone, new Date());
    } catch (error) {
      if (error instanceof NoCronSlotError) throw new ServiceError("VALIDATION", `cron: ${error.message}`);
      throw error;
    }
  }

  /** `parseCron`'s refusal as the 400 it is, naming the field. */
  private assertCron(cron: string, timezone: string): void {
    const check = parseCron(cron, timezone);
    if (!check.ok) throw new ServiceError("VALIDATION", `${check.field}: ${check.message}`);
  }

  /**
   * A schedule's `render.urls` against the crawl it will fire (final review
   * I2): everything `crawl_render` checks of a caller's list that is knowable
   * before there is a crawl — the URL policy, the allowlist posture and the
   * planned config's `renderMaxPages` (`checkRenderUrlList`) — with the
   * process trust and allowlist `crawl_render` uses. Refused with
   * `crawl_render`'s own code and sentence, its path prefixed `render.`. That
   * each URL is a 200 page of the fired crawl is only knowable at fire time:
   * a miss there fails the render link (`schedule_chain_failed`).
   */
  private async assertScheduleRender(render: ChainRender | null, config: StoredConfig): Promise<void> {
    if (render?.urls === undefined) return;
    try {
      await checkRenderUrlList(
        render.urls,
        config,
        this.config.crawlDefaults?.allowPrivate === true,
        (host) => this.crawlHostAllowed(host),
        "schedule",
      );
    } catch (error) {
      if (error instanceof ServiceError) throw new ServiceError(error.code, `render.${error.message}`);
      throw error;
    }
  }

  private scheduleOut(row: ScheduleView): ScheduleOut {
    return {
      scheduleId: row.id,
      siteUrl: row.siteUrl,
      cron: row.cron,
      timezone: row.timezone,
      enabled: row.enabled,
      nextRunAt: row.nextRunAt === null ? null : row.nextRunAt.toISOString(),
      lastCrawlId: row.lastCrawlId,
      render: row.render,
      credentials: redactedCredentials(storedCredentialShape(row.crawlConfig, row.id)),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /**
   * `schedule_create` / `POST /schedules`: a schedule that fires `crawl` on
   * `cron` in `timezone`. `crawl` is planned now, as `crawl_start` plans it, so
   * every refusal `crawl_start` gives is given here (path prefixed `crawl.`);
   * its credentials are stored encrypted beside the schedule, in the one
   * transaction that inserts it. A cron with no slot in the next 366 days is a
   * 400 naming `cron`.
   */
  async createSchedule(tenant: TenantId, raw: unknown): Promise<ScheduleOut> {
    if (this.closed) {
      throw new ServiceError("CONFLICT", "the server is shutting down and is not accepting schedules");
    }
    const body = parseScheduleBody(raw, "create");
    const cron = body.cron as string;
    const timezone = body.timezone as string;
    this.assertCron(cron, timezone);
    const { crawl, credentials } = await this.planScheduleCrawl(body.crawl);
    await this.assertScheduleRender(body.render ?? null, crawl.config);
    const enabled = body.enabled ?? true;
    const nextRunAt = enabled ? this.nextSlotOrRefuse(cron, timezone) : null;
    const id = newScheduleId();
    const row = await this.db.transaction(async (tx) => {
      const inserted = await insertSchedule(tx, {
        id,
        tenant,
        siteUrl: crawl.config.siteUrl,
        crawl,
        render: body.render ?? null,
        cron,
        timezone,
        enabled,
        nextRunAt,
      });
      if (credentials !== undefined) await this.vault.writeSchedule(tx, tenant, id, credentials);
      return inserted;
    });
    return this.scheduleOut(row);
  }

  /** `schedule_list` / `GET /schedules`: the tenant's schedules, newest first. */
  async listSchedules(tenant: TenantId, opts: { limit?: number; cursor?: string } = {}): Promise<Page<ScheduleOut>> {
    const page = await listSchedules(this.db, tenant, opts);
    return { items: page.items.map((row) => this.scheduleOut(row)), nextCursor: page.nextCursor };
  }

  /** The tenant's schedule `id`; another tenant's is a schedule that does not exist. */
  private async scheduleRow(tenant: TenantId, id: string): Promise<ScheduleView> {
    const row = await getSchedule(this.db, tenant, id);
    if (row === null) throw new ServiceError("NOT_FOUND", `no such schedule '${clip(id)}'`);
    return row;
  }

  /** `schedule_get` / `GET /schedules/:id`. */
  async getSchedule(tenant: TenantId, id: string): Promise<ScheduleOut> {
    return this.scheduleOut(await this.scheduleRow(tenant, id));
  }

  /**
   * `schedule_update` / `PATCH /schedules/:id`. Any key may be omitted and
   * stays as it is. `crawl` replaces the stored crawl AND its credentials
   * together (call C8): a `crawl` that carries none removes the stored ones,
   * as a new `crawl_start` would carry none. `nextRunAt` is recomputed from now
   * when the cron or zone changes or the schedule is enabled; `enabled: false`
   * clears it.
   */
  async updateSchedule(tenant: TenantId, id: string, raw: unknown): Promise<ScheduleOut> {
    if (this.closed) {
      throw new ServiceError("CONFLICT", "the server is shutting down and is not accepting schedules");
    }
    // Ownership first, so a foreign id is the missing answer whatever the body is.
    await this.scheduleRow(tenant, id);
    const body = parseScheduleBody(raw, "update");
    // The expensive part, outside the transaction: the plan reads nothing of the row.
    const planned = body.crawl === undefined ? null : await this.planScheduleCrawl(body.crawl);
    const slotMoved = body.cron !== undefined || body.timezone !== undefined;
    const row = await this.db.transaction(async (tx) => {
      // THE ROW, LOCKED, AND EVERYTHING BELOW DERIVED FROM IT. `FOR NO KEY
      // UPDATE`: it serialises against another update and against the
      // scheduler's claim of the same row (also NO KEY UPDATE), but not
      // against a fired crawl's event inserts (KEY SHARE through the foreign
      // key). A cron, zone or `enabled` read before the lock may have been
      // changed since, and `next_run_at` is null exactly when `enabled` is
      // false (the table's check), so a slot computed from a stale read could
      // commit a row that check refuses. The view, not the full row: a list
      // crawl's stored URLs are not needed here (final review M2).
      const [stored] = await tx
        .select(scheduleViewColumns)
        .from(schedules)
        .where(and(eq(schedules.id, id), eq(schedules.tenantId, tenant)))
        .for("no key update");
      if (stored === undefined) throw new ServiceError("NOT_FOUND", `no such schedule '${clip(id)}'`);
      // The render list and the crawl as they will stand together, read under
      // the lock: a new list against the stored crawl, a new crawl against the
      // stored list, or both new (final review I2).
      if (planned !== null || body.render !== undefined) {
        await this.assertScheduleRender(
          body.render === undefined ? stored.render : body.render,
          planned === null ? stored.crawlConfig : planned.crawl.config,
        );
      }
      const cron = body.cron ?? stored.cron;
      const timezone = body.timezone ?? stored.timezone;
      const enabled = body.enabled ?? stored.enabled;
      if (slotMoved) this.assertCron(cron, timezone);
      let nextRunAt: Date | null | undefined;
      if (!enabled) nextRunAt = null;
      else if (slotMoved || !stored.enabled) nextRunAt = this.nextSlotOrRefuse(cron, timezone);
      const updated = await updateSchedule(tx, tenant, id, {
        ...(planned === null ? {} : { siteUrl: planned.crawl.config.siteUrl, crawl: planned.crawl }),
        ...(body.render === undefined ? {} : { render: body.render }),
        ...(body.cron === undefined ? {} : { cron }),
        ...(body.timezone === undefined ? {} : { timezone }),
        ...(body.enabled === undefined ? {} : { enabled }),
        ...(nextRunAt === undefined ? {} : { nextRunAt }),
      });
      if (updated === null) throw new ServiceError("NOT_FOUND", `no such schedule '${clip(id)}'`);
      if (planned !== null) {
        if (planned.credentials === undefined) await this.vault.removeSchedule(tx, id);
        else await this.vault.writeSchedule(tx, tenant, id, planned.credentials);
      }
      return updated;
    });
    return this.scheduleOut(row);
  }

  /**
   * `schedule_delete` / `DELETE /schedules/:id`. The crawls it fired stay,
   * with their history; its own fire and skip events and its credentials go
   * with it (`deleteSchedule`).
   */
  async deleteSchedule(tenant: TenantId, id: string): Promise<{ scheduleId: string; deleted: true }> {
    if (!(await deleteSchedule(this.db, tenant, id))) {
      throw new ServiceError("NOT_FOUND", `no such schedule '${clip(id)}'`);
    }
    return { scheduleId: id, deleted: true };
  }

  /** `schedule_history` / `GET /schedules/:id/history`: its fire and skip events, oldest first. */
  async scheduleHistory(
    tenant: TenantId,
    id: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<Page<CrawlEvent>> {
    await this.scheduleRow(tenant, id);
    return listEvents(this.db, { tenant, scheduleId: id }, opts);
  }

  /**
   * A crawl's judgement: its current block (with `findingCap` folded in from
   * the config, where its bytes live), every overridable threshold as that
   * block leaves it, the stamp of the last rules run and whether the block has
   * moved since. `crawl_config_get` and `GET /crawls/:id/config`.
   *
   * One read of the crawl row (`loadJudgementView`), so the block, the stamp
   * and the staleness describe one instant. Refuses as the read surfaces do: a
   * stored override of a rule this ruleset lacks is a 409 naming it, which
   * `setCrawlConfig` is the way out of.
   */
  async getCrawlConfig(tenant: TenantId, crawlId: string): Promise<CrawlConfigOut> {
    await this.assertCrawl(tenant, crawlId);
    // ONE read of the row, `loadJudgementView`'s columns plus `scope_changed_at`,
    // so the settings, the judgement and the stamp describe one instant.
    const rows = await this.db
      .select({
        config: crawls.config,
        discovery: crawls.discovery,
        judgement: crawls.judgement,
        rulesJudgedWith: crawls.rulesJudgedWith,
        rulesRunAt: crawls.rulesRunAt,
        scopeChangedAt: crawls.scopeChangedAt,
      })
      .from(crawls)
      .where(and(eq(crawls.id, crawlId), eq(crawls.tenantId, tenant)))
      .limit(1);
    const row = rows[0];
    if (row === undefined) throw new ServiceError("NOT_FOUND", `no such crawl '${clip(crawlId)}'`);
    return crawlConfigOf(crawlId, judgementViewOf(row, crawlId, this.registry), row.scopeChangedAt);
  }

  /**
   * Change a crawl's config: `crawl_config_set` and `PATCH /crawls/:id/config`,
   * body `{crawl?: {...}, judgement?: {...}}`, at least one, applied in ONE
   * transaction — a refusal in either half writes nothing.
   *
   * `crawl` is a shallow set of new values, each checked with its field's own
   * schema from `CRAWL_FIELDS` (start's messages), and only a `whenPaused`
   * field on a queued or paused crawl may change (`never` is a CONFLICT, as is
   * the wrong status; `maxPages` may not drop below `pages_crawled`). A `crawl`
   * change is refused while a render pass or rules run holds the crawl
   * (`refuseWhileBusy`); the merged config must pass `validateCrawlConfig`.
   * The queue runner re-reads the stored config when it dequeues, and a resume
   * reads it again, so a change here is what the next run uses (the earned
   * spacing in `host_spacing_jsonb` still wins, rule 9).
   *
   * `judgement` is an RFC 7396 merge-patch (`mergePatch`) of the stored block:
   * objects merge key by key, and a `null` removes a key, so
   * `rules: {"title.too-long": null}` drops that rule's override and
   * `thresholds: {SLOW_MS: null}` returns the threshold to its default. The
   * merged block is parsed against the ruleset (`parseJudgement`) before
   * anything is written; a refusal writes nothing.
   *
   * ## `findingCap` is the one exception to "null removes"
   *
   * For this key null is a VALUE everywhere on the surface: uncapped, the
   * billed-audit setting `crawl_start` documents and `crawl_status` reports.
   * Reading `judgement.findingCap: null` as "remove the key" would turn an
   * agent's "list everything" into the engine's default of 200 without a word,
   * and the audit would come back truncated. So here, as at `crawl_start`,
   * null sets uncapped, and the default is restored by naming it — 200 judges
   * exactly as an absent key does (`resolveRuleCaps`, and `staleReasons`
   * compares the resolved caps). Every state stays reachable and none is
   * reached by accident. The cap is written to `config_jsonb.findingCap`,
   * never into `judgement_jsonb` (plan Deviation 1).
   *
   * ## Refusals
   *
   *  - any key other than `crawl` and `judgement`: VALIDATION;
   *  - a body with neither `crawl` nor `judgement`, or a `crawl` null, a field with
   *    a null value, an unknown field, or an operator-only field whose value
   *    differs from the stored one: VALIDATION;
   *  - a `never` field, or a key the server reports (`REPORTED_CRAWL_KEYS`),
   *    whose value differs from what `crawl_config_get` shows: CONFLICT. ANY
   *    key sent with the value `crawl_config_get` shows is "no change" — not
   *    written, not refused (Ruling 12, extended in 27c T9 to `whenPaused`
   *    keys on any status and to a credential sent back `[redacted]`) — and
   *    every such key is decided before any status check, so the refusal does
   *    not depend on key order;
   *  - a changed `whenPaused` field on a crawl that is not queued or paused, or
   *    on a queued crawl this server's runner has already dequeued (it is
   *    starting now and has read its config): CONFLICT;
   *  - an `exclude` / `include` pattern naming another site's host
   *    (`patternFamilyError`), or a credential value `credentialFieldError`
   *    refuses or carrying the `[redacted]` marker: VALIDATION, naming the
   *    field and names, never a value;
   *  - a credential change that would keep a kind the row needs while no
   *    readable stored copy of it exists: CREDENTIALS_REQUIRED
   *    (`nextCredentials`);
   *  - a `judgement` that is null or not an object: VALIDATION — a null
   *    here would mean "delete the whole block", including a cap whose null is
   *    a value, so clearing is spelled per section instead;
   *  - a merged block `parseJudgement` refuses: VALIDATION, naming the path;
   *  - a rules run in flight for the crawl in this process: CONFLICT. Refused,
   *    not queued — the run read its judgement when it started and stamps
   *    what it read;
   *  - no such crawl: NOT_FOUND.
   *
   * ## Credentials and the scope lists (27c T9)
   *
   * A credential field's VALUE never reaches the row: the change writes the
   * new values through the vault, encrypted, in the same transaction as the
   * config (28b; or removes the stored copy when no kind is left), and only
   * the new `credentialShape` (names) is merged into the config. A runner
   * that reads the crawl after the commit gets the new values with the new
   * shape, and one that read it before gets the old pair: the 27d R17
   * same-shape window is gone. A changed `exclude`
   * or `include` stamps `scope_changed_at`; the resumed run re-files the
   * pending URLs the new lists refuse (`refileOutOfScope`, Task 4).
   *
   * The read-merge-write is one transaction holding the crawl row
   * (`for no key update`), so two concurrent patches cannot each lose the other's
   * key. The in-flight check is in-process, as `runRulesForCrawl`'s own is
   * (see there for why the hold is not in the database). A run that claims the
   * crawl between that check and this write reads either block, and stamps the
   * one it read, so `judgementStale` reports the outcome truthfully either way.
   */
  async setCrawlConfig(tenant: TenantId, crawlId: string, patch: unknown): Promise<CrawlConfigOut> {
    if (!isPlainObject(patch)) {
      throw new ServiceError("VALIDATION", "request body must be a JSON object");
    }
    const others = Object.keys(patch).filter((key) => key !== "crawl" && key !== "judgement");
    if (others.length > 0) {
      // The first refused key by position and a count of the rest, never a
      // key as sent (27d spec §4).
      throw new ServiceError("VALIDATION", unknownKeysMessage("body", patch, others, CONFIG_SET_FIELDS));
    }
    const crawlPatch = patch["crawl"];
    const judgementPatch = patch["judgement"];
    if (crawlPatch === undefined && judgementPatch === undefined) {
      throw new ServiceError(
        "VALIDATION",
        "the body must carry `crawl` (new values for crawl settings) or `judgement` (the " +
          "merge-patch to apply to the crawl's judgement block), or both",
      );
    }
    if (judgementPatch !== undefined && !isPlainObject(judgementPatch)) {
      throw new ServiceError(
        "VALIDATION",
        "judgement must be a JSON object (a merge-patch of the block); to clear every " +
          'override send {"rules": null, "thresholds": null}',
      );
    }
    const crawlSet = crawlPatch === undefined ? null : this.parseCrawlPatch(crawlPatch);
    // Ownership BEFORE the busy check: a refusal naming what this server is
    // doing to the crawl is a fact about it, and another tenant's crawl
    // answers as missing.
    await this.assertCrawl(tenant, crawlId);
    await this.refuseWhileConfigBusy(this.db, crawlId, crawlSet !== null);

    const { findingCap: capPatch, ...blockPatch } = judgementPatch ?? {};
    await this.db.transaction(async (tx) => {
      const rows = await tx
        .select({
          config: crawls.config,
          judgement: crawls.judgement,
          status: crawls.status,
          pagesCrawled: crawls.pagesCrawled,
          scopeChangedAt: crawls.scopeChangedAt,
        })
        .from(crawls)
        .where(and(eq(crawls.id, crawlId), eq(crawls.tenantId, tenant)))
        .limit(1)
        .for("update");
      const row = rows[0];
      if (row === undefined) throw new ServiceError("NOT_FOUND", `no such crawl '${clip(crawlId)}'`);

      let config: Record<string, unknown> | undefined = undefined;
      /**
       * What the change does to the stored credentials, applied with the row's
       * write below: written anew, removed, or (null) left alone.
       */
      let credentialWrite: { kind: "write"; values: CrawlCredentials } | { kind: "remove" } | null = null;
      /** Whether the crawl half changes any value (Ruling 12 drops unchanged keys). */
      let crawlChanges = false;
      /** Whether `exclude` or `include` changed, which stamps `scope_changed_at`. */
      let scopeChanged = false;

      if (crawlSet !== null) {
        if (!isPlainObject(row.config)) {
          throw new ServiceError("CONFLICT", `crawl ${crawlId}: stored config is not readable`);
        }
        const storedConfig = row.config;
        // RULING 12, EXTENDED (27c T9): a key whose value deep-equals what
        // `crawl_config_get` SHOWS is "no change" — not written, not refused —
        // so get → edit → set with the whole `crawl` object works on any
        // status: a `never`, operator-only or reported key, a `whenPaused` key
        // (on a running crawl too), and a credential field sent back exactly as
        // shown, `[redacted]`. Any change is refused as before. Every such key
        // is decided FIRST, before any status check, so which refusal an agent
        // reads does not depend on the order of its keys.
        const shown = crawlViewOf(crawlId, storedConfig, row.scopeChangedAt);
        const unchanged = (key: string, ...candidates: unknown[]): boolean =>
          Object.hasOwn(shown, key) &&
          candidates.some((value) => isDeepStrictEqual(value, shown[key]));
        for (const [key, value] of Object.entries(crawlSet.operatorOnly)) {
          if (!unchanged(key, value)) {
            throw new ServiceError(
              "VALIDATION",
              `field '${clip(key)}' is set by the operator, not over the API`,
            );
          }
        }
        for (const [key, value] of Object.entries(crawlSet.reported)) {
          if (!unchanged(key, value)) {
            throw new ServiceError(
              "CONFLICT",
              `field '${key}' is reported by the server, never set (mutability: never)`,
            );
          }
        }
        const wire: Record<string, { mutable: Mutability } | undefined> = CRAWL_FIELDS;
        const changes: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(crawlSet.values)) {
          const mutable = wire[key]?.mutable;
          if (unchanged(key, crawlSet.sent[key], value)) continue;
          if (mutable === "never") {
            throw new ServiceError(
              "CONFLICT",
              `field '${key}' is never mutable after a crawl starts (mutability: never)`,
            );
          }
          if (mutable !== "whenPaused") {
            throw new Error(`crawl_config_set: field '${key}' has mutability ${String(mutable)}`);
          }
          changes[key] = value;
        }
        // The credential fields: shown back unchanged is no change; anything
        // else is a new value, validated here (names in the message, never a
        // value) and never merged into the config — only its shape is.
        const secretChanges: Partial<Record<CredentialField, unknown>> = {};
        for (const field of CREDENTIAL_FIELDS) {
          if (!Object.hasOwn(crawlSet.secrets, field)) continue;
          const value = crawlSet.secrets[field];
          if (unchanged(field, value)) continue;
          if (field === "httpAuth" && value === null) {
            // Removing Basic auth from a crawl that has none is no change.
            if (Object.hasOwn(shown, "httpAuth")) secretChanges[field] = null;
            continue;
          }
          const why = credentialInputError(field, value);
          if (why !== null) throw new ServiceError("VALIDATION", why);
          secretChanges[field] = value;
        }
        const changed = [...Object.keys(changes), ...Object.keys(secretChanges)];
        for (const key of changed) {
          if (row.status !== "queued" && row.status !== "paused") {
            throw new ServiceError(
              "CONFLICT",
              `field '${key}' can change only while the crawl is queued or paused ` +
                `(mutability: whenPaused); crawl ${crawlId} is ${row.status}. ` +
                "Pause it with crawl_pause, set the field, then crawl_resume",
            );
          }
        }
        await this.refuseWhileStarting(tx, crawlId, row.status, changed.length > 0);
        const maxPages = changes["maxPages"];
        if (typeof maxPages === "number" && maxPages < row.pagesCrawled) {
          throw new ServiceError(
            "VALIDATION",
            `field 'maxPages' is ${maxPages}, below the ${row.pagesCrawled} pages this crawl ` +
              "has already crawled; a budget cannot be lowered past what was spent",
          );
        }
        crawlChanges = changed.length > 0;
        scopeChanged = Object.hasOwn(changes, "exclude") || Object.hasOwn(changes, "include");
        let merged: Record<string, unknown> = { ...storedConfig, ...changes };
        if (Object.keys(secretChanges).length > 0) {
          const next = await this.nextCredentials(tx, crawlId, storedConfig, secretChanges);
          const { credentialShape: _previous, ...rest } = merged;
          const shape = next === null ? null : shapeOf(next);
          merged = shape === null ? rest : { ...rest, credentialShape: shape };
          credentialWrite = next === null || shape === null ? { kind: "remove" } : { kind: "write", values: next };
        }
        // The merged config is validated as a stored one is read — with the
        // operator's `allowPrivate`, which is never stored — and written back
        // through the same strip a start applies.
        let readable: CrawlConfig;
        try {
          readable = parseStoredConfig(merged, crawlId);
        } catch (error) {
          throw new ServiceError("CONFLICT", messageOf(error));
        }
        // A pattern that could never match (`patternFamilyError`): refused
        // here as at start (`patternFamilyError`), the first per list.
        for (const key of ["exclude", "include"] as const) {
          if (!Object.hasOwn(changes, key)) continue;
          for (const pattern of readable[key] ?? []) {
            const why = patternFamilyError(pattern, readable.siteUrl);
            if (why !== null) throw new ServiceError("VALIDATION", `${key} ${why}`);
          }
        }
        // A list crawl's budget may not fall below its list, the rule a start
        // applies (Deviation 4): a listed URL left pending would never end in
        // a classified row (27c final wave M14).
        if (
          Object.hasOwn(changes, "maxPages") &&
          readable.mode === "list" &&
          readable.listUrlCount !== undefined &&
          readable.maxPages < readable.listUrlCount
        ) {
          throw new ServiceError(
            "VALIDATION",
            `field 'maxPages': ${listBudgetShortfall(readable.maxPages, readable.listUrlCount)}`,
          );
        }
        try {
          validateCrawlConfig({
            ...readable,
            allowPrivate: this.config.crawlDefaults?.allowPrivate === true,
          });
        } catch (error) {
          throw new ServiceError("VALIDATION", messageOf(error));
        }
        config = merged;
      }

      let judgementWrite: { judgement: ReturnType<typeof storableBlock> } | null = null;
      if (judgementPatch !== undefined) {
        // The stored block is what the patch merges onto, so it must be one.
        // The ONE refusal let through is an override of a rule this ruleset no
        // longer defines: removing it is the repair the read surfaces point
        // here for, and the merged block is parsed below either way — an
        // override the patch leaves in place is refused there, naming it.
        try {
          readStoredJudgement(row.judgement, crawlId, this.registry);
        } catch (error) {
          if (!(error instanceof JudgementError && error.reason === "unknown-rule")) throw error;
        }

        const merged = mergePatch(row.judgement ?? {}, blockPatch) as Record<string, unknown>;
        const block = this.parseJudgementInput(
          capPatch === undefined ? merged : { ...merged, findingCap: capPatch },
          judgementPatch,
        );

        if (block.findingCap !== undefined) {
          // Read through the same validation every reader of the key uses, so a
          // config this cannot read is refused rather than overwritten.
          try {
            storedFindingCap(row.config, crawlId);
          } catch (error) {
            throw new ServiceError("CONFLICT", messageOf(error));
          }
          config = {
            ...(config ?? (row.config as Record<string, unknown>)),
            findingCap: block.findingCap,
          };
        }
        judgementWrite = { judgement: storableBlock(block) };
      }

      // Again, before the write: the check above was several `await`s ago, and
      // a pass may have claimed the crawl since — or a runner its crawl job.
      // Read under this transaction's row lock, which a new job's key lock on
      // the row waits behind, so none can start between here and the commit.
      await this.refuseWhileConfigBusy(tx, crawlId, crawlSet !== null);
      await this.refuseWhileStarting(tx, crawlId, row.status, crawlChanges);
      // The values with the shape that names them, in this transaction (28b).
      if (credentialWrite?.kind === "write") {
        await this.vault.write(tx, tenant, crawlId, credentialWrite.values);
      } else if (credentialWrite?.kind === "remove") {
        await this.vault.remove(tx, crawlId);
      }
      await tx
        .update(crawls)
        .set({
          ...(judgementWrite ?? {}),
          ...(config === undefined ? {} : { config: storableConfig(config as unknown as CrawlConfig) }),
          // When the lists last changed, for `crawl_config_get` (spec "Changed
          // while paused"); the resumed run re-files against them.
          ...(scopeChanged ? { scopeChangedAt: new Date() } : {}),
        })
        .where(eq(crawls.id, crawlId));
      await this.config.afterConfigWrite?.("written");
    });
    return await this.getCrawlConfig(tenant, crawlId);
  }

  /**
   * The credentials a `crawl_config_set` leaves the crawl with: its stored
   * copy, with each field the patch sends REPLACED (a field is replaced whole;
   * an empty `requestHeaders` or `cookies`, or `httpAuth: null`, drops that
   * kind), or null when nothing is left.
   *
   * The stored copy is read inside the change's transaction (`tx`), which
   * holds the crawl row, so no other write lands between this read and the
   * change's own. A field the row's stored shape names and the patch does not
   * replace must be readable there — there may be no stored copy (it was
   * swept, or the row predates 28b), or this server may not be able to
   * decrypt it. Its value cannot be made up, and a shape naming a value
   * nobody holds would only fail the next resume, so that is
   * `CREDENTIALS_REQUIRED` now, naming what to send with the change (names
   * only).
   */
  private async nextCredentials(
    tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
    crawlId: string,
    storedConfig: Record<string, unknown>,
    replace: Partial<Record<CredentialField, unknown>>,
  ): Promise<CrawlCredentials | null> {
    let required: CredentialShape | null;
    try {
      required = storedCredentialShape(storedConfig, crawlId);
    } catch (error) {
      throw new ServiceError("CONFLICT", messageOf(error));
    }
    let held: CrawlCredentials | undefined;
    if (required !== null) {
      const stored = storedCredentialsOf(crawlId, required, await this.vault.read(crawlId, tx), this.log);
      if (stored.kind === "ok") {
        held = stored.credentials;
      } else {
        const missing: CredentialShape = {
          requestHeaderNames: Object.hasOwn(replace, "requestHeaders") ? [] : required.requestHeaderNames,
          httpAuth: Object.hasOwn(replace, "httpAuth") ? false : required.httpAuth,
          cookieNames: Object.hasOwn(replace, "cookies") ? [] : required.cookieNames,
        };
        if (missing.requestHeaderNames.length > 0 || missing.httpAuth || missing.cookieNames.length > 0) {
          throw new ServiceError(
            "CREDENTIALS_REQUIRED",
            `crawl ${crawlId} needs ${describeShape(missing)}, and ${stored.why}, so this change ` +
              "cannot keep them: send them in the same crawl_config_set",
          );
        }
      }
    }
    const next: { -readonly [K in CredentialField]?: CrawlCredentials[K] } = { ...(held ?? {}) };
    // `httpAuth: null` is a removal, not a value to validate.
    const { httpAuth: auth, ...values } = replace;
    const given =
      credentialsInputOf((auth === null ? values : replace) as CrawlCredentials) ?? {};
    for (const field of CREDENTIAL_FIELDS) {
      if (!Object.hasOwn(replace, field)) continue;
      // `credentialsInputOf` dropped an empty list: that kind goes.
      if (field === "requestHeaders") {
        if (given.requestHeaders === undefined) delete next.requestHeaders;
        else next.requestHeaders = given.requestHeaders;
      } else if (field === "cookies") {
        if (given.cookies === undefined) delete next.cookies;
        else next.cookies = given.cookies;
      } else if (auth === null) {
        delete next.httpAuth;
      } else if (given.httpAuth !== undefined) {
        next.httpAuth = given.httpAuth;
      }
    }
    return shapeOf(next) === null ? null : next;
  }

  /**
   * The `crawl` half of a config patch, parsed: every key a field the wire
   * knows, every value that field's own schema accepts (the messages are
   * start's), no null. The lifecycle and budget checks need the crawl row and
   * are made in the transaction.
   */
  private parseCrawlPatch(raw: unknown): CrawlPatch {
    if (!isPlainObject(raw)) {
      throw new ServiceError("VALIDATION", "crawl must be a JSON object of new setting values");
    }
    const wire: Record<string, CrawlField | undefined> = CRAWL_FIELDS;
    const out: Record<string, unknown> = {};
    const sent: Record<string, unknown> = {};
    const operatorOnly: Record<string, unknown> = {};
    const reported: Record<string, unknown> = {};
    const secrets: Partial<Record<CredentialField, unknown>> = {};
    // The first unknown key by position, the rest counted, never quoted (27d
    // spec §4) — one refusal however many there are.
    const keys = Object.keys(raw);
    const unknown = keys.filter(
      (key) => !OPERATOR_ONLY_FIELDS.includes(key) && !REPORTED_CRAWL_KEYS.includes(key) && !Object.hasOwn(wire, key),
    );
    const first = unknown[0];
    if (first !== undefined) {
      throw new ServiceError(
        "VALIDATION",
        unknownField(first, keys.indexOf(first) + 1, "crawl", CRAWL_PATCH_FIELDS, unknown.length - 1),
      );
    }
    for (const [key, value] of Object.entries(raw)) {
      if (OPERATOR_ONLY_FIELDS.includes(key)) {
        // Decided against the stored value in the transaction (Ruling 12): an
        // unchanged one is no change, a changed one is refused there.
        operatorOnly[key] = value;
        continue;
      }
      if (REPORTED_CRAWL_KEYS.includes(key)) {
        // Decided against the reported value in the transaction, likewise.
        reported[key] = value;
        continue;
      }
      if (key === "findingCap") {
        throw new ServiceError(
          "VALIDATION",
          "findingCap belongs to the judgement: set it as judgement.findingCap",
        );
      }
      const field = wire[key];
      if (field === undefined) {
        throw new Error(`api: crawl patch key at ${keys.indexOf(key) + 1} passed the unknown-key check`);
      }
      // `httpAuth: null` removes Basic auth (27c T9 fix 1, controller ruling):
      // the one credential kind with no empty form, so null is its "none" —
      // symmetric with an empty `requestHeaders` or `cookies`.
      if (value === null && key !== "httpAuth") {
        throw new ServiceError(
          "VALIDATION",
          `field '${key}' is null: name the value you want; a crawl field has no unset`,
        );
      }
      // A credential is never merged into the stored config: its value would
      // land in `config_jsonb` (27c). Kept raw and apart, for the transaction
      // to tell a `[redacted]` echo from a new value (see `CrawlPatch.secrets`).
      if (field.secret === true) {
        secrets[key as CredentialField] = value;
        continue;
      }
      const parsed = field.schema.safeParse(value);
      if (!parsed.success) {
        throw new ServiceError(
          "VALIDATION",
          parsed.error.issues[0]?.message ?? `field '${key}' is invalid`,
        );
      }
      out[key] = parsed.data;
      sent[key] = value;
    }
    return { values: out, sent, operatorOnly, reported, secrets };
  }

  /**
   * The refusal `setCrawlConfig` gives while this process works on the crawl:
   * either pass for a `crawl` change (`refuseWhileBusy`), a rules run alone for
   * a judgement-only one, which a render pass does not read.
   */
  private async refuseWhileConfigBusy(reader: Writer, crawlId: string, touchesCrawl: boolean): Promise<void> {
    if (touchesCrawl) await this.refuseWhileBusy(reader, crawlId, "crawl_config_set");
    else await this.refuseWhileJudging(reader, crawlId);
  }

  /**
   * The refusal `crawl_resume`, `crawl_cancel`, `crawl_delete` and a crawl
   * config change give while a render pass or a rules run holds the crawl
   * (27b). Neither pass can be interrupted, and each has already read the
   * crawl it is working on, so a command that would change the crawl under it
   * is refused (409), naming the operation and the pass. Since 28b the hold is
   * the crawl's `running` render or rules job, read on `reader` — the pool, or
   * a transaction that has locked the crawl row so no new job can start — and
   * only while the process running it is LIVE (28b T4b): a dead process's pass
   * is interrupted already, and must not refuse every command until a reaper
   * settles its row (in-process mode runs no reaper).
   */
  private async refuseWhileBusy(reader: Writer, crawlId: string, operation: string): Promise<void> {
    const holder = await liveJobOf(reader, crawlId, this.timing.deadAfter);
    if (holder === null || holder.kind === "crawl" || !holder.live) return;
    throw new ServiceError("CONFLICT", busySentences.busy(crawlId, operation, holder.kind));
  }

  /**
   * The refusal `setCrawlConfig` gives for a crawl change to a `queued` crawl
   * whose crawl job a runner has already claimed (27b; a job fact since 28b).
   * The runner reads the stored config when it claims, while the row still
   * says `queued`, so a change accepted now would answer 200 and not apply to
   * the run that is starting. Checked after the row read and again inside the
   * write's transaction, after the row lock.
   *
   * WHAT IT DOES NOT CLOSE: a claim between that last check and this
   * transaction's commit reads the config as committed before it. Postgres
   * would have to hold the runner's read behind this row lock to close that,
   * and a plain read is not blocked by one; the window is the write's own
   * round trip.
   */
  private async refuseWhileStarting(
    reader: Writer,
    crawlId: string,
    status: string,
    changes: boolean,
  ): Promise<void> {
    if (!changes || status !== "queued") return;
    const holder = await liveJobOf(reader, crawlId, this.timing.deadAfter);
    // A dead claimer is starting nothing (28b T4b): its job is the reaper's,
    // and a `crawl_resume` adopts the crawl.
    if (holder?.kind === "crawl" && holder.status === "running" && holder.live) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} is starting now: this server has taken it off its queue and ` +
          `read its config, so a change would not apply to the run. Pause it with ` +
          `crawl_pause, set the field, then crawl_resume`,
      );
    }
  }

  /** The refusal `setCrawlConfig` gives while a rules run of a live process holds the crawl. */
  private async refuseWhileJudging(reader: Writer, crawlId: string): Promise<void> {
    const holder = await liveJobOf(reader, crawlId, this.timing.deadAfter);
    if (holder?.kind === "rules" && holder.live) {
      throw new ServiceError("CONFLICT", busySentences.judgingConfig(crawlId));
    }
  }

  /**
   * The whole ruleset as a catalog — and, when a crawl is named, what each rule
   * found on it. `GET /rules` and `rules_catalog`.
   *
   * This is the checklist a dashboard renders. `listIssues` answers "what is
   * wrong with this site" and therefore names only the rules that fired;
   * a UI has to draw the OTHER rows too — the checks that passed, and the
   * checks that exist at all before any crawl has been run. Those rows cannot
   * be reconstructed from a findings listing, because an absence there has no
   * name.
   *
   * ## Not paginated, and that is not an oversight
   *
   * Obligation 1 forbids a full export inline. This is not one: it is a CLOSED
   * resource whose size is the ruleset's, not the crawl's. It does not grow
   * with pages, findings or links — the three things that make an export an
   * export — and it is the same rows on a 5-page site and a 50k-page one. A
   * cursor over it would make every consumer loop to assemble a checklist they
   * need whole in order to draw anything at all. The listings that DO scale
   * with the data are all paginated, and none of them is this.
   *
   * BOUNDED IS NOT THE SAME AS SMALL, and the tool description says so rather
   * than letting a caller find out: every rule's full client-facing copy is
   * tens of kilobytes in one answer (about 80KB at ruleset 0.7.0 — roughly
   * 20k tokens for an agent deciding whether to spend the context on it).
   *
   * ## One walk, one query
   *
   * The registry is walked in memory (it is built once, at construction) and
   * joined against a SINGLE grouped count over `issues`. Never a count per
   * rule: that would be one round trip per rule for one dashboard paint, and it
   * would let the counts come from as many different snapshots.
   *
   * Sorted by severity then id for the rules that FIND — the order `listIssues`
   * returns its groups in, so a UI that renders both puts the same rule in the
   * same place twice — and by the DECLARED table order then id for the rules
   * that measure, which form one block at the end (see `catalogOrder`).
   */
  async rulesCatalog(tenant: TenantId, opts: { crawlId?: string } = {}): Promise<RulesCatalog> {
    // Scoped only when a crawl is named: the bare catalog is the registry's,
    // the same for every tenant.
    if (opts.crawlId !== undefined) await this.assertCrawl(tenant, opts.crawlId);
    const ordered = [...this.registry.all()].sort(catalogOrder);
    // With a crawl named, its judgement: the copy is rendered with the
    // thresholds its findings were judged with, and type, priority and
    // `disabled` are its own after overrides. Without one, the registry's
    // defaults — the rendering every rule carries.
    const view = opts.crawlId === undefined ? null : await this.judgementView(opts.crawlId);
    const rendered = view === null ? null : copyRenderer(view.copyThresholds);
    const copy = (rule: AnyRule): CatalogRule => ({
      id: rule.id,
      kind: rule.kind,
      severity: rule.severity,
      // Absent on a metric rule, which has no findings to triage — spread, for
      // the `marker` discipline below.
      ...(rule.kind === "metric"
        ? {}
        : view === null
          ? { type: rule.type, priority: rule.priority }
          : triageFields(view, rule.id)),
      ...(view !== null && view.disabledRules.includes(rule.id)
        ? { disabled: true as const }
        : {}),
      category: rule.category,
      checkIds: [...rule.checkIds],
      ...(rendered === null
        ? { title: rule.title, explanation: rule.explanation, howToFix: rule.howToFix }
        : rendered(rule.id)),
      // Absent on a metric rule for `columns`' own reason (it writes no finding
      // row), spread rather than set to undefined so `"columns" in rule` and a
      // truthiness test agree — the `marker` discipline, one field along.
      ...(rule.kind === "metric"
        ? {
            table: {
              columns: metricTableColumns(rule.table),
              summary: metricTableSummary(rule.table),
              // The declared position, spread for the `marker` discipline: the
              // key is on a table that states one and absent on a table that
              // does not, so a client can tell "position 0" from "no position".
              ...(rule.table.order === undefined ? {} : { order: rule.table.order }),
            },
          }
        : { columns: columnsFor(rule) }),
      // The registry's flag, mirrored exactly: the key exists on a marker and
      // on nothing else. Spreading a `marker: undefined` instead would put the
      // key on all 96 rows and make "is this a marker" a truthiness question
      // about a value that is sometimes absent — see `CatalogRule.marker`.
      ...(rule.marker === undefined ? {} : { marker: rule.marker }),
    });

    // NO CRAWL, NO `fired` KEY AT ALL. Not `null`, which means "this crawl was
    // never judged" — a claim about a crawl nobody named would be an answer to
    // a question nobody asked.
    if (opts.crawlId === undefined || view === null) {
      return { rulesetVersion: RULESET_VERSION, rules: ordered.map(copy) };
    }

    const { judged, fired } = await this.firedByRule(opts.crawlId);
    const firedFor = (rule: AnyRule): RuleFired => {
      const counted = fired.get(rule.id) ?? { count: 0 };
      // A metric rule's zero is structural, not a verdict: it measures rather
      // than finds, so it writes no issues on any crawl. The flag rides the
      // payload rather than the tool description because a dashboard reads the
      // payload — see `RuleFired`.
      return rule.kind === "metric" ? { ...counted, measuresOnly: true } : counted;
    };
    return {
      rulesetVersion: RULESET_VERSION,
      rules: ordered.map((rule) => ({
        ...copy(rule),
        // The whole distinction, in one expression: unjudged is null for every
        // rule, and judged is a count for every rule — zero where the rule
        // wrote nothing, which is a measurement rather than a silence.
        fired: judged ? firedFor(rule) : null,
      })),
      judgementStale: view.judgementStale,
      thresholds: { ...view.copyThresholds },
    };
  }

  /**
   * One crawl's judged-state and its findings-per-rule, from ONE statement.
   *
   * The marker and the counts ride together for the reason `crawlRowWithCounts`
   * spells out: `runRules` clears `rules_run_at` and deletes the crawl's issues
   * in a single transaction, so two reads on two pool connections could compose
   * `{judged: true, counts: none}` — a state that never existed, and precisely
   * the one a dashboard would paint as a clean site. A `left join lateral`
   * keeps them in one snapshot and still answers for a crawl with no findings
   * at all (one row, `rule_id` null).
   *
   * A rule id the current ruleset does not define is a refusal, not a dropped
   * row (`ruleFor`, the same 409 `listIssues` raises). Silently skipping it
   * would leave the catalog's counts no longer summing to `findingsCount`, with
   * nothing on the wire saying why.
   */
  private async firedByRule(
    crawlId: string,
  ): Promise<{ judged: boolean; fired: Map<string, RuleFired> }> {
    const result = await this.db.execute<{
      judged: boolean;
      rule_id: string | null;
      n: number | null;
      truncation: unknown;
    }>(sql`
      select c.rules_run_at is not null as judged,
             g.rule_id,
             g.n,
             g.truncation
        from crawls c
        left join lateral (
          select i.rule_id,
                 count(*)::int as n,
                 ${truncationNote(crawlId)} as truncation
            from issues i
           where i.crawl_id = c.id
           group by i.rule_id
        ) g on true
       where c.id = ${crawlId}`);

    const rows = result.rows;
    const first = rows[0];
    if (first === undefined) {
      throw new ServiceError("NOT_FOUND", `no such crawl '${clip(crawlId)}'`);
    }

    const fired = new Map<string, RuleFired>();
    for (const row of rows) {
      // The left join's own row for a crawl that holds no findings.
      if (row.rule_id === null) continue;
      this.ruleFor(row.rule_id, crawlId, "issues");
      if (typeof row.n !== "number") {
        throw new Error(
          `firedByRule: rule '${row.rule_id}' counted as ${typeof row.n}, not a number`,
        );
      }
      const note = truncationOf(row.truncation, row.rule_id);
      fired.set(
        row.rule_id,
        note.truncated === true ? { count: row.n, atLeast: true } : { count: row.n },
      );
    }
    return { judged: first.judged === true, fired };
  }

  /**
   * The crawl's findings, grouped by rule: the triage view.
   *
   * GROUPED BY (rule, severity) rather than by rule alone, and the pair is the
   * sort key. A rule's severity is single-sourced from its identity
   * (`queryFinding`, `pageRule`), so today the two group the same way — but the
   * severity in the answer is read from the ROWS, not from the registry,
   * because it is a fact about what was recorded rather than copy. If a crawl
   * ever holds rows for one rule at two severities (a re-judge across a ruleset
   * change), both appear, in their own places in the order, rather than one
   * being picked arbitrarily and the other vanishing.
   *
   * The copy — title, category, checkIds — is joined from the registry here,
   * at read time. A rule id the current ruleset does not define is a 409 naming
   * it: the alternative is a findings table rendered with blank titles, which
   * is a report a client cannot act on and a silence hard rule 7 forbids.
   *
   * ## The truncation note
   *
   * A capped rule stamps its magnitude onto one of its findings
   * (`noteTruncation` / `noteAtLeastTruncation`), and that fact is lifted onto
   * the group as `truncated` + `total` | `atLeast` (`IssueTruncation`). Without
   * it `count: 200` on a rule that stops listing at 200 reads as "200 cases",
   * which is what the Phase 6 gate's auditor was told to report.
   *
   * The note is read RULE-WIDE — a subquery over this crawl and this rule id,
   * outside the filters the caller supplied — for one reason: no filter may be
   * able to HIDE a truncation. The note lives on a single row, so a `pageType`
   * or `severity` filter that happened to exclude that row would answer a
   * capped listing with no note at all, and silence here reads as "count is the
   * total". Over-reporting the magnitude is the survivable direction; hiding it
   * is not.
   *
   * The consequence, stated rather than left to be discovered: under a
   * `pageType` filter `count` is the cohort's rows while `total`/`atLeast`
   * remain the RULE's magnitude, so the two are not two ends of one fraction.
   * The field names a property of the rule's run; the count names the rows in
   * front of you.
   */
  async listIssues(
    tenant: TenantId,
    crawlId: string,
    opts: IssueQuery = {},
  ): Promise<
    Page<IssueGroup> & {
      disabledRules: string[];
      notMeasured: NotMeasured;
      judgementStale: JudgementStale;
    }
  > {
    await this.assertCrawl(tenant, crawlId);
    const view = await this.judgementView(crawlId);
    const limit = parseLimit(opts.limit);
    const cursor = opts.cursor === undefined ? null : decodeIssueCursor(opts.cursor);
    const copy = copyRenderer(view.copyThresholds);

    // A disabled rule's findings are stored and left out HERE, in SQL (hard
    // rule 3); `disabledRules` on the answer says which, so a reader can tell
    // "filtered out" from "did not fire".
    const where: SQL[] = [sql`i.crawl_id = ${crawlId}`, notDisabled(view.disabledRules)];
    if (opts.severity !== undefined) where.push(sql`i.severity = ${parseSeverity(opts.severity)}`);
    const ruleIds = this.filterRuleIds(opts);
    // `in ${ids}` rather than `= any(${ids})`: drizzle spreads an array in a
    // template into a parenthesised parameter list, so the `any` spelling
    // compiles to `any(($1))` — a record where an array was meant, which
    // Postgres refuses. `filterRuleIds` never returns an empty list, which is
    // the one shape `in ()` could not express.
    if (ruleIds !== null) where.push(sql`i.rule_id in ${ruleIds}`);
    if (opts.pageType !== undefined) {
      const match = await this.pageTypeCondition(crawlId, opts.pageType);
      // Reaches through the finding's page, which means a SITE-WIDE finding
      // (page_id null) is not in a page-type cohort — correctly: it is not a
      // fact about that template, or about any template.
      where.push(
        sql`exists (select 1 from pages p where p.crawl_id = ${crawlId} and p.id = i.page_id and ${match})`,
      );
    }
    if (cursor !== null) {
      where.push(
        sql`(${SEVERITY_RANK}, i.rule_id) > (${cursor.rank}::int, ${cursor.ruleId}::text)`,
      );
    }

    const result = await this.db.execute<{
      rule_id: string;
      severity: string;
      severity_rank: number;
      n: number;
      sample_urls: string[] | null;
      truncation: unknown;
    }>(sql`
      select i.rule_id,
             i.severity,
             ${SEVERITY_RANK} as severity_rank,
             count(*)::int as n,
             (array_agg(distinct i.details_jsonb->>'pageUrl'
                        order by i.details_jsonb->>'pageUrl')
                filter (where i.details_jsonb->>'pageUrl' is not null)
             )[1:${sql.raw(String(ISSUE_SAMPLE_URLS))}] as sample_urls,
             ${truncationNote(crawlId)} as truncation
      from issues i
      where ${sql.join(where, sql` and `)}
      group by i.rule_id, i.severity
      order by severity_rank asc, i.rule_id asc
      limit ${limit + 1}`);

    const rows = result.rows;
    const items = rows.slice(0, limit).map((row) => {
      const rule = this.ruleFor(row.rule_id, crawlId, "issues");
      return {
        ruleId: row.rule_id,
        checkIds: [...rule.checkIds],
        severity: row.severity,
        ...triageFields(view, row.rule_id),
        category: rule.category,
        // Rendered with the thresholds the findings were judged with, so a
        // title that quotes a number quotes the one the rule used.
        title: copy(row.rule_id).title,
        count: row.n,
        // Null is what Postgres returns for an aggregate over no rows that
        // pass the filter — a rule whose every finding is site-wide. An empty
        // list is the honest reading and the one a caller can iterate.
        sampleUrls: row.sample_urls ?? [],
        ...truncationOf(row.truncation, row.rule_id),
      };
    });
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      items,
      nextCursor:
        last === undefined
          ? null
          : encodeCursor(String(last.severity_rank), last.rule_id),
      disabledRules: view.disabledRules,
      // A rule this list crawl did not run answers an empty page here, which
      // is "not measured", not "clean" — named beside the disabled ones.
      notMeasured: view.notMeasured,
      judgementStale: view.judgementStale,
    };
  }

  /**
   * The Issues Overview: one row per rule with the crawl's judgement applied
   * (`overview.ts`). `issues_overview` and the `issues_overview` CSV view are
   * both this one answer.
   */
  async issuesOverview(
    tenant: TenantId,
    crawlId: string,
    opts: { includeZero?: boolean } = {},
  ): Promise<IssuesOverview> {
    await this.assertCrawl(tenant, crawlId);
    return (await this.issuesOverviewRead(crawlId, opts.includeZero === true)).overview;
  }

  /**
   * The Issues Overview with the judgement view it was built from, both read
   * inside the builder's one snapshot (Ruling 14). The CSV renders its copy
   * from this same view instead of reading the crawl row a second time.
   */
  private async issuesOverviewRead(
    crawlId: string,
    includeZero: boolean,
  ): Promise<{ overview: IssuesOverview; view: JudgementView }> {
    return await buildIssuesOverview(
      this.db,
      crawlId,
      this.registry,
      (id) => this.ruleFor(id, crawlId, "issues"),
      includeZero,
    );
  }

  /**
   * The Crawl Overview: sectioned counts that describe the crawl
   * (`buildCrawlOverview`). `crawl_overview` and the `crawl_overview` CSV view
   * are both this one answer. The `urls` section is `getCrawl`'s own fields, so
   * it reconciles with `crawl_status` by construction; an unknown crawl is the
   * `NOT_FOUND` `getCrawl` answers.
   */
  async crawlOverview(tenant: TenantId, crawlId: string): Promise<CrawlOverview> {
    await this.assertCrawl(tenant, crawlId);
    return (await this.crawlOverviewRead(crawlId)).overview;
  }

  /**
   * `crawlDetailOn` plus the scope-excluded counts, read on the same reader so
   * they share the overview's snapshot (27a Ruling 14). Null when the crawl's
   * config has neither `exclude` nor `include`.
   */
  private async overviewDetailOn(db: SnapshotReader, crawlId: string): Promise<CrawlOverviewDetail> {
    const detail = await this.crawlDetailOn(db, crawlId);
    const scoped = await db.execute<{ scoped: boolean }>(sql`
      select (jsonb_array_length(coalesce(config_jsonb->'exclude', '[]'::jsonb)) > 0
           or jsonb_array_length(coalesce(config_jsonb->'include', '[]'::jsonb)) > 0) as scoped
        from crawls where id = ${crawlId}`);
    const isScoped = scoped.rows[0]?.scoped;
    if (typeof isScoped !== "boolean") {
      throw new Error(`overviewDetailOn: scoped came back as ${typeof isScoped}, not a boolean`);
    }
    if (!isScoped) return { ...detail, excluded: null };
    const rows = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from pages p
       where p.crawl_id = ${crawlId} and p.fetch_class = 'excluded'`);
    const n = rows.rows[0]?.n;
    if (typeof n !== "number") {
      throw new Error(`overviewDetailOn: excluded count came back as ${typeof n}, not a number`);
    }
    return { ...detail, excluded: { recorded: n, dropped: detail.excludedDropped } };
  }

  /** `crawlOverview` with the judgement view it was built under (one snapshot). */
  private async crawlOverviewRead(
    crawlId: string,
  ): Promise<{ overview: CrawlOverview; view: JudgementView }> {
    return await buildCrawlOverview(
      this.db,
      crawlId,
      this.registry,
      (reader) => this.overviewDetailOn(reader, crawlId),
      (id) => this.ruleFor(id, crawlId, "issues"),
    );
  }

  /**
   * One rule's findings, URL by URL — the action-plan tab feed.
   *
   * Ordered by URL, with `dedupe_key` breaking ties. That pair is a TOTAL order
   * (the `issues_dedupe` unique index is on crawl, rule and dedupe key), which
   * is what makes the cursor exact rather than approximately right.
   *
   * The sort key coalesces a null `pageUrl` to the empty string, so site-wide
   * findings sort first and stay INSIDE the keyset comparison. A row comparison
   * against a null is null — neither true nor false — so ordering on the raw
   * column would have dropped exactly those rows from every page after the
   * first: the quiet kind of pagination bug that looks like a clean site. The
   * empty string is unambiguous here because a `pageUrl` is either absent or a
   * URL, and no URL is empty (the `sitemap_urls.url_normalised` precedent).
   */
  async listIssueUrls(
    tenant: TenantId,
    crawlId: string,
    ruleId: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<IssueUrlPage> {
    await this.assertCrawl(tenant, crawlId);
    const view = await this.judgementView(crawlId);
    const rule = this.findingRule("ruleId", ruleId);
    // A disabled rule is refused rather than answered: its findings are stored,
    // and an empty page would read as "this rule found nothing".
    refuseIfDisabled(view, crawlId, ruleId);
    // So is a rule this list crawl did not run: an empty page would read
    // "clean" where nobody looked (27c final wave M16).
    refuseIfNotMeasured(view, crawlId, ruleId);
    const limit = parseLimit(opts.limit);
    const cursor = opts.cursor === undefined ? null : decodeCursor(opts.cursor, 2);

    const where: SQL[] = [sql`i.crawl_id = ${crawlId}`, sql`i.rule_id = ${ruleId}`];
    if (cursor !== null) {
      where.push(
        sql`(coalesce(i.details_jsonb->>'pageUrl', ''), i.dedupe_key) >
            (${cursor[0]}::text, ${cursor[1]}::text)`,
      );
    }

    // THE JOIN IS A LEFT JOIN, and that is the whole shape of the standard
    // columns. A finding names a page (`issues.page_id`), names a URL with no
    // page row behind it, or names nothing at all — an inner join would drop the
    // last two silently, which is a listing that says a rule found fewer things
    // than it did (hard rule 7). The nine columns are the projection
    // `indexabilityOf` reads and nothing else: this is a listing, not
    // `pages_query`.
    const result = await this.db.execute<{
      url: string | null;
      url_key: string;
      evidence: unknown;
      dedupe_key: string;
      page_url: string | null;
      status_code: number | null;
      fetch_class: string | null;
      content_type: string | null;
      robots_meta: string | null;
      x_robots_tag: string | null;
      is_indexable: boolean | null;
      canonical_html: string | null;
      canonical_header: string | null;
    }>(sql`
      select i.details_jsonb->>'pageUrl' as url,
             coalesce(i.details_jsonb->>'pageUrl', '') as url_key,
             i.details_jsonb as evidence,
             i.dedupe_key,
             p.url as page_url, p.status_code, p.fetch_class, p.content_type,
             p.robots_meta, p.x_robots_tag, p.is_indexable,
             p.canonical_html, p.canonical_header
      from issues i
      -- The crawl is on BOTH sides of the join, not just in the WHERE. A page
      -- id is unique across the database today, so this is belt and braces —
      -- and it is the kind of belt Talos obligation 6 asks for: a join that can
      -- only ever reach rows of the crawl the caller named cannot serve one
      -- tenant's page beside another's finding, whatever a future id scheme
      -- does.
      left join pages p on p.id = i.page_id and p.crawl_id = i.crawl_id
      where ${sql.join(where, sql` and `)}
      order by url_key asc, i.dedupe_key asc
      limit ${limit + 1}`);

    const rows = result.rows;
    const items = rows.slice(0, limit).map((row): IssueUrl => {
      // `fetch_class` is `not null` on a `pages` row, so a null here is the
      // left join finding nothing — there is no page, and the three derived
      // columns are null rather than guessed.
      const judged =
        row.fetch_class === null
          ? null
          : indexabilityOf({
              url: row.page_url ?? "",
              fetchClass: row.fetch_class,
              statusCode: row.status_code,
              contentType: row.content_type,
              robotsMeta: row.robots_meta,
              xRobotsTag: row.x_robots_tag,
              isIndexable: row.is_indexable,
              canonicalHtml: row.canonical_html,
              canonicalHeader: row.canonical_header,
            });
      return {
        url: row.url,
        address: row.url,
        statusCode: row.fetch_class === null ? null : row.status_code,
        indexability: judged === null ? null : judged.indexability,
        indexabilityStatus: judged === null ? null : judged.status,
        evidence: asEvidence(row.evidence, crawlId, ruleId),
      };
    });
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      columns: columnsFor(rule),
      items,
      nextCursor: last === undefined ? null : encodeCursor(last.url_key, last.dedupe_key),
    };
  }

  /**
   * THE COMPANION INLINKS REPORT for the three rules that report a linked
   * TARGET (`INLINK_REPORT_TARGETS`): every internal link that points at a
   * broken or robots-blocked target, one row per LINK.
   *
   * `GET /crawls/:id/issues/:rule/inlinks` and the `issue_inlinks` tool. It
   * exists because `links.broken-internal`, `links.to-server-error` and (Phase
   * 23 T3) `robots.blocks-internal-urls` report the TARGET — one dead or
   * blocked URL linked from two hundred pages is one thing to fix,
   * and two hundred findings would bury it — while the person who makes the fix
   * edits the SOURCE page's markup. The finding's `sampleSources` is a sample of
   * ten; this is the list, and it is the same list Screaming Frog's "inlinks"
   * export beside each issue is (`Source`, `Destination`, `Anchor`,
   * `Status Code`).
   *
   * SQL ONLY, hard rule 3: the `links` table is never loaded into memory. One
   * keyset-cursored, bounded query over `(source_page_id, target_url, position)`
   * — the same total order the CSV views ride, and the same the `links` primary
   * key is built on.
   *
   * IT READS THE LINKS, NOT THE FINDINGS. The predicate is the target page's
   * own `fetch_class`, which is exactly what the rule fires on, so the rows here
   * are the links behind the rule's findings whether or not a rules pass has
   * ever run — and a rule that CAPPED its findings still gets a complete inlinks
   * report, because the cap is on how many targets were listed and this is
   * about the links.
   *
   * THE PRICE OF THAT, STATED: on a capped run this report can name a
   * destination that has no row in `/urls` at all, because the rule's listing
   * stopped before reaching it. The two answers are the same crawl read through
   * different limits, not a disagreement — but a client joining one to the other
   * has to expect destinations the findings page never showed it.
   */
  async listIssueInlinks(
    tenant: TenantId,
    crawlId: string,
    ruleId: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<IssueInlinkPage> {
    await this.assertCrawl(tenant, crawlId);
    const view = await this.judgementView(crawlId);
    this.findingRule("ruleId", ruleId);
    // Refused for a disabled rule, as `listIssueUrls` is, although this report
    // reads the links rather than the findings: it is the rule's report, and
    // the crawl's judgement says the rule is not reported on.
    refuseIfDisabled(view, crawlId, ruleId);
    const target = INLINK_REPORT_TARGETS[ruleId];
    if (target === undefined) {
      // A 404, not an empty page: "this rule has no inlinks report" and "this
      // rule's inlinks report is empty" are different sentences, and answering
      // the second to the first question is the silent failure hard rule 7
      // forbids. The message names the rules that DO have one, so a caller that
      // guessed is told what to ask for instead.
      throw new ServiceError(
        "NOT_FOUND",
        `rule '${clip(ruleId)}' has no inlinks report: only ` +
          `${Object.keys(INLINK_REPORT_TARGETS).sort().join(", ")} report the links that ` +
          "point at what they found — every other rule reports the page itself, and its " +
          "rows are on /issues/:rule/urls",
      );
    }
    const limit = parseLimit(opts.limit);
    const cursor = opts.cursor === undefined ? null : decodeCursor(opts.cursor, 3);
    const after = cursor ?? ["", "", "-1"];
    const position = Number(after[2]);
    if (!Number.isInteger(position)) {
      throw new ServiceError("VALIDATION", "cursor is not a cursor this listing issued");
    }

    const result = await this.db.execute<{
      source: string;
      destination: string;
      anchor: string | null;
      status_code: number | null;
      source_page_id: string;
      position: number;
    }>(sql`
      select src.url as source, l.target_url as destination, l.anchor,
             tgt.status_code, l.source_page_id, l.position
      from links l
      join pages src on src.crawl_id = ${crawlId} and src.id = l.source_page_id
      join pages tgt on tgt.crawl_id = ${crawlId} and tgt.url = l.target_url
      where l.crawl_id = ${crawlId}
        and l.is_internal
        and ${target}
        and (l.source_page_id, l.target_url, l.position) >
            (${after[0]}::text, ${after[1]}::text, ${position}::int)
      order by l.source_page_id asc, l.target_url asc, l.position asc
      limit ${limit + 1}`);

    const rows = result.rows;
    const items = rows.slice(0, limit).map((row) => ({
      source: row.source,
      destination: row.destination,
      anchor: row.anchor,
      statusCode: row.status_code,
    }));
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      columns: INLINK_COLUMNS,
      items,
      nextCursor:
        last === undefined
          ? null
          : encodeCursor(last.source_page_id, last.destination, String(last.position)),
    };
  }

  /**
   * Two crawls of one site, rule by rule: what appeared, what went away, what
   * is still there. `GET /compare` and `crawl_compare`.
   *
   * ## Identity: `(rule_id, url)`, and why it is not `dedupe_key`
   *
   * `dedupe_key` is the column the `issues_dedupe` unique index is built on, so
   * it is tempting to read it as "which finding this is". It is not, and the
   * reference data says so in four different shapes. The key is whatever a rule
   * chose to make its findings distinct WITHIN ONE CRAWL, and the ruleset uses
   * it four ways:
   *
   *  1. **The page URL** — most rules (`links.orphan`, `title.too-long`,
   *     `meta-description.missing`, `links.broken-internal`, …).
   *  2. **A CONTENT HASH** — `title.duplicate`, `meta-description.duplicate`,
   *     `h1.duplicate-text` key on a hash of the duplicated VALUE;
   *     `content.exact-duplicate` and `content.near-duplicate` key on a content
   *     hash or a hash of a URL PAIR.
   *  3. **A COMPOSITE naming a second URL or a code** —
   *     `hreflang.missing-return-link` is `<pageUrl>→<member>`, the hreflang
   *     cluster rules are `<pageUrl>#<code>`.
   *  4. **The literal string `"site"`** — every rule whose finding is about the
   *     crawl rather than a page (`sitemap.missing`, `robots.missing`,
   *     `schema.none-on-site`).
   *
   * Only shape 1 is stable across crawls in the way a diff needs. Shape 2 moves
   * the moment the site edits the text: a page whose title is still duplicated,
   * with a word changed, hashes differently — and a `dedupe_key` diff would
   * report that as one finding resolved and one new, which is the opposite of
   * what happened. Shape 3 is stable only while BOTH endpoints are, so one
   * removed page invents a resolution on every page that pointed at it. Shape 4
   * is a constant and would compare correctly, which is the exception that
   * proves the rule rather than a reason to use the column.
   *
   * The page URL is the one identity every finding shares and the only one that
   * means the same thing in two crawls, so the join is `(rule_id, pageUrl)` —
   * read from `details_jsonb->>'pageUrl'`, which `runRules` writes onto every
   * row from the finding's own `pageUrl` (src/rules/run.ts).
   *
   * **What that costs, stated rather than discovered.** A rule that fires more
   * than once on a page COLLAPSES TO PER-URL PRESENCE. On the reference crawl
   * `images.oversized` — one finding per IMAGE — wrote 833 findings across 157
   * URLs; this comparison sees 157 things, and a page that went from one
   * oversized image to nine is `persisting`, not `new`. (`content.near-duplicate`
   * was this paragraph's example while it reported PAIRS; since Phase 19 §11 it
   * is one row per page and no longer multi-fires.) That is why `baseCount` and
   * `headCount` (rows — the numbers `issues_list` reports) travel beside
   * `baseUrls` and `headUrls` (the diff's own denominators), and why the two
   * invariants are stated on the URL counts:
   * `headUrls == new + persisting` and `baseUrls == resolved + persisting`.
   *
   * A SITE-LEVEL finding has no page URL. It compares by RULE PRESENCE — the
   * key is the empty string, which no URL can be (`listIssueUrls`' precedent) —
   * and it surfaces in the drill-down as `url: null`.
   *
   * ## The refusals, in the order they are checked
   *
   *  1. **Either crawl unknown, or another tenant's** — 404 naming it, one
   *     answer for both. The pair is read WITH the tenant, so a foreign crawl
   *     is missing here and never reaches the site check in (3), whose
   *     refusal would name its host.
   *  2. **The same crawl twice** — a diff of a crawl against itself is every
   *     rule `persisting` and every delta zero, which a dashboard would paint as
   *     "nothing changed on this site". It is a caller mistake with a
   *     plausible-looking answer, so it is refused rather than answered.
   *  3. **Different sites** — 400 naming both hosts. Before the judged check, on
   *     purpose: a caller who names another tenant's crawl must not learn from
   *     the refusal whether that crawl has been judged (obligation 6).
   *  4. **Either crawl unjudged** — 400 naming which. `rulesRunAt` null means no
   *     complete rules pass is on record, so an empty side is "nobody looked",
   *     and diffing it would report every finding on the other side as new or
   *     resolved. The reference crawl `crawl_2af4daf1` is exactly this: 1,314
   *     findings in the table and `rules_run_at` null.
   *  5. **Where a crawl landed cannot be told, or path matching is ambiguous** —
   *     409 (`pairingFor`). The page URL is read where each crawl landed, so a
   *     site that moved from http to https between the crawls pairs page by
   *     page (`matchedBy: "path"`); a spider crawl with no stored start page, or
   *     two of one rule's base URLs that read as one head URL, is refused by
   *     name rather than paired by a guess.
   *
   * A RULESET MISMATCH IS NOT A REFUSAL. It is `comparable: false` with a caveat
   * naming both versions, and the counts are returned — the engine states what
   * it knows and the consumer decides whether to draw the Change column. Nor is
   * a finding-cap mismatch, which gets its own caveat and also clears
   * `comparable`: on the reference pair the base was capped at 200 per listing
   * and the head was uncapped, and `links.orphan` moves 200 → 243 for that
   * reason alone.
   *
   * ## One snapshot
   *
   * Both statements run inside one `repeatable read, read only` transaction.
   * `runRules` clears `rules_run_at` and deletes the crawl's issues in a single
   * transaction (src/rules/run.ts), so a re-judge landing between the crawl-row
   * read and the aggregate would compose a comparison neither state ever had:
   * "judged, and every finding resolved". This is `crawlRowWithCounts`' argument
   * where the two facts cannot be put in one statement.
   */
  async compareCrawls(
    tenant: TenantId,
    baseCrawlId: string,
    headCrawlId: string,
  ): Promise<CrawlComparison> {
    return await this.db.transaction(
      async (tx) => {
        const { base, head } = await comparePair(tx, tenant, baseCrawlId, headCrawlId);
        const { rebase, baseLanding, headLanding } = await pairingFor(tx, base, head, "compare");
        const rows = await compareRuleRows(tx, baseCrawlId, headCrawlId, rebase);

        const caveats: CompareCaveat[] = [];
        const rules: CompareRule[] = [];
        let baseFindings = 0;
        let headFindings = 0;
        for (const row of rows) {
          const rule = this.ruleFor(row.rule_id, row.base_n > 0 ? baseCrawlId : headCrawlId, "issues");
          const baseSevs = row.base_sevs ?? [];
          const headSevs = row.head_sevs ?? [];
          const worst = (list: string[]): string =>
            [...list].sort((a, b) => severityRank(a) - severityRank(b))[0] ?? rule.severity;
          // The head's reading is the current one. A rule that fired only in the
          // base has no head reading, and its own is what there is.
          const severity = headSevs.length > 0 ? worst(headSevs) : worst(baseSevs);
          if (baseSevs.length > 0 && headSevs.length > 0 && !sameSet(baseSevs, headSevs)) {
            caveats.push({
              code: "severity-changed",
              message:
                `rule '${row.rule_id}' is recorded at ${[...baseSevs].sort().join("/")} in ` +
                `${baseCrawlId} and ${[...headSevs].sort().join("/")} in ${headCrawlId}: the ` +
                `row reports the head severity (${severity}), and a severity column charted ` +
                `across the two crawls is charting a ruleset change rather than the site`,
            });
          }
          baseFindings += row.base_n;
          headFindings += row.head_n;
          rules.push({
            ruleId: row.rule_id,
            severity,
            category: rule.category,
            checkIds: [...rule.checkIds],
            title: rule.title,
            baseCount: row.base_n,
            headCount: row.head_n,
            baseUrls: row.base_u,
            headUrls: row.head_u,
            new: row.added,
            resolved: row.removed,
            persisting: row.kept,
            baseTruncated: row.base_trunc,
            headTruncated: row.head_trunc,
          });
        }
        rules.sort(
          (a, b) => severityRank(a.severity) - severityRank(b.severity) || a.ruleId.localeCompare(b.ruleId),
        );

        const baseSide: CompareSide = {
          ...base, landedOn: baseLanding, rulesetVersions: versionsOf(rows, "base"), findingsCount: baseFindings,
        };
        const headSide: CompareSide = {
          ...head, landedOn: headLanding, rulesetVersions: versionsOf(rows, "head"), findingsCount: headFindings,
        };
        // BOTH CHECKS RUN, ALWAYS. `&&` would short-circuit, and the pair that
        // most needs both sentences is exactly the one where the first fails:
        // the reference pair is judged by two rulesets AND under two finding
        // caps, and a reader told only about the ruleset would attribute
        // `links.orphan` 200 → 243 to a ruleset change. The caveats are the
        // answer; `comparable` is only their conjunction.
        const rulesetAgrees = rulesetCaveat(baseSide, headSide, caveats);
        const capsAgree = capCaveat(baseSide, headSide, caveats);
        const comparable = rulesetAgrees && capsAgree;
        // Not part of `comparable`: the counts above are the stored findings,
        // disabled rules included, so they ARE comparable — but a reader who
        // holds them beside either crawl's issues_list deserves to know why
        // that listing is shorter. Read inside this snapshot.
        await this.overridesCaveats(tx, [baseCrawlId, headCrawlId], caveats);
        // Severity caveats are appended above, inside the rule walk; sorting the
        // list puts the whole-comparison ones first whatever order they were
        // found in, so a reader meets the reason `comparable` is false before the
        // per-rule notes.
        caveats.sort((a, b) => CAVEAT_ORDER.indexOf(a.code) - CAVEAT_ORDER.indexOf(b.code));
        return {
          base: baseSide, head: headSide, matchedBy: rebase === null ? "url" : "path", comparable, caveats, rules,
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  /**
   * `GET /diff` and `crawl_diff` (Phase 29c T7): a field-level summary of two
   * judged crawls of one site, joined on `pages.url`. `comparePair` runs first,
   * in the same repeatable-read snapshot, so the refusals (same crawl twice,
   * different sites, ownership, "never been judged") are `compareCrawls`' own,
   * in the same order. A rules run in flight has cleared `rules_run_at` in its
   * first transaction, so a diff then is refused as never judged and cannot
   * read half-written link columns. One SQL statement, O(1) memory in pages
   * (`src/api/crawl-diff.ts`).
   */
  async crawlDiff(
    tenant: TenantId,
    baseCrawlId: string,
    headCrawlId: string,
    thresholds: Partial<Record<keyof DiffThresholds, unknown>> = {},
  ): Promise<CrawlDiff> {
    // Parsed before any read, so a bad parameter is the refusal whatever the ids.
    const t = parseDiffThresholds(thresholds);
    return await this.db.transaction(
      async (tx) => {
        const { base, head } = await comparePair(tx, tenant, baseCrawlId, headCrawlId);
        const { rebase, baseLanding, headLanding } = await pairingFor(tx, base, head, "diff");
        const result = await tx.execute<DiffSummaryRow>(diffSummarySql(baseCrawlId, headCrawlId, t, rebase));
        const row = result.rows[0];
        if (row === undefined) throw new Error("crawl_diff: the summary statement answered no row");
        const count = (name: string): number => {
          const value = row[name];
          if (typeof value !== "number") throw new Error(`crawl_diff: the summary has no '${name}'`);
          return value;
        };
        return {
          base: {
            crawlId: base.crawlId, siteUrl: base.siteUrl, landedOn: baseLanding,
            rulesRunAt: base.rulesRunAt, pages: count("base_pages"),
          },
          head: {
            crawlId: head.crawlId, siteUrl: head.siteUrl, landedOn: headLanding,
            rulesRunAt: head.rulesRunAt, pages: count("head_pages"),
          },
          matchedBy: rebase === null ? "url" : "path",
          thresholds: t,
          urls: { common: count("common"), added: count("added"), removed: count("removed") },
          fields: diffFieldsOf(row),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  /**
   * `GET /diff/urls` and `crawl_diff_urls` (Phase 29c T8): the urls behind one
   * of `crawlDiff`'s counts, keyset-paged on the stored url, with the value on
   * each side. The listing and the summary share `fieldChangedWhere` and
   * `fieldNotComparableWhere`, so a listing walked to its end has exactly as
   * many urls as the count said. `comparePair` runs first, in the same
   * repeatable-read snapshot, so the refusals are `crawlDiff`'s own.
   * `field` / `state` / thresholds are parsed before any read.
   */
  async listDiffUrls(
    tenant: TenantId,
    baseCrawlId: string,
    headCrawlId: string,
    field: string,
    opts: { state?: string; limit?: number; cursor?: string } & Partial<Record<keyof DiffThresholds, unknown>> = {},
  ): Promise<Page<DiffUrl> & { field: string; state: DiffState | null; thresholds: DiffThresholds }> {
    const { state, limit: rawLimit, cursor: rawCursor, ...rawThresholds } = opts;
    const t = parseDiffThresholds(rawThresholds);
    const req = parseDiffUrlsRequest(field, state);
    const limit = parseLimit(rawLimit);
    const cursor = rawCursor === undefined ? null : decodeCursor(rawCursor, 1)[0];
    return await this.db.transaction(
      async (tx) => {
        const { base, head } = await comparePair(tx, tenant, baseCrawlId, headCrawlId);
        const { rebase } = await pairingFor(tx, base, head, "diff");
        const result = await tx.execute<DiffUrl>(diffUrlsSql(baseCrawlId, headCrawlId, req, t, cursor, limit, rebase));
        const rows = result.rows;
        const items = rows.slice(0, limit);
        const last = rows.length > limit ? rows[limit - 1] : undefined;
        return {
          items,
          nextCursor: last === undefined ? null : encodeCursor(last.url),
          field: req.field,
          state: req.state,
          thresholds: t,
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  /**
   * The `judgement-overrides` caveat for each side whose stored judgement
   * disables a rule, naming the crawl and how many. Inside the comparison's
   * transaction, so the blocks are read from the same snapshot as the counts.
   */
  private async overridesCaveats(
    tx: Pick<Db, "select">,
    crawlIds: string[],
    caveats: CompareCaveat[],
  ): Promise<void> {
    const ids = [...new Set(crawlIds)];
    const rows = await tx
      .select({
        id: crawls.id,
        config: crawls.config,
        discovery: crawls.discovery,
        judgement: crawls.judgement,
        rulesJudgedWith: crawls.rulesJudgedWith,
        rulesRunAt: crawls.rulesRunAt,
      })
      .from(crawls)
      .where(inArray(crawls.id, ids));
    for (const id of ids) {
      const row = rows.find((r) => r.id === id);
      if (row === undefined) {
        throw new Error(`compareCrawls: crawl ${id} vanished inside the comparison's snapshot`);
      }
      const { disabledRules } = judgementViewOf(row, id, this.registry);
      if (disabledRules.length === 0) continue;
      const n = disabledRules.length;
      caveats.push({
        code: "judgement-overrides",
        message:
          `crawl '${id}' has ${n} rule${n === 1 ? "" : "s"} disabled by its judgement ` +
          `(${disabledRules.join(", ")}): their stored findings are counted in this ` +
          "comparison, but issues_list and the exports leave them out of that crawl's " +
          "listings, so the two will not agree for those rules",
      });
    }
  }

  /**
   * One rule's URLs in one of a comparison's three sets — the drill-down behind
   * the counts. `GET /compare/urls` and `compare_urls`.
   *
   * The counts are on the summary and the URLs are only here, which is
   * obligation 1's shape: a chat agent gets `new: 243` in one small object and
   * asks for the list when it wants the list.
   *
   * **The set arithmetic is SQL's** (rule 3). An anti-join (`new`, `resolved`)
   * or a join (`persisting`) over two `select distinct`s that each ride the
   * `issues_crawl_rule` index; the keyset predicate goes INSIDE the leading
   * side's select, where it is a filter on the ordering column rather than on
   * the result of the set operation, so the plan stays a bounded scan of one
   * rule's rows and this process never holds more than a page. The base's keys
   * are its page urls read in the head's landing origin when the two crawls
   * landed on different ones (`pairingFor`), and each row carries the base's
   * own url beside the key (`baseUrl`).
   *
   * Ordered by the URL key, which is a total order (the two sets are sets of
   * distinct keys), so the cursor is exact rather than approximately right. The
   * empty-string key sorts first and comes back as `url: null` — the site-level
   * finding, which compares by rule presence.
   */
  async listCompareUrls(
    tenant: TenantId,
    baseCrawlId: string,
    headCrawlId: string,
    ruleId: string,
    set: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<Page<CompareUrl>> {
    this.findingRule("ruleId", ruleId);
    const which = parseCompareSet(set);
    const limit = parseLimit(opts.limit);
    const cursor = opts.cursor === undefined ? null : decodeCursor(opts.cursor, 1)[0];

    return await this.db.transaction(
      async (tx) => {
        const { base, head } = await comparePair(tx, tenant, baseCrawlId, headCrawlId);
        const { rebase } = await pairingFor(tx, base, head, "compare");
        // Which side leads IS the definition of the set: `new` and `persisting`
        // are questions about the head's URLs, `resolved` is a question about the
        // base's. The keyset predicate rides the leading side for that reason —
        // it is the side whose rows are being ordered.
        const ownKey = sql`coalesce(i.details_jsonb->>'pageUrl', '')`;
        const baseKey = rebasedUrlSql(ownKey, rebase);
        const after = (key: SQL): SQL => (cursor === null ? sql`` : sql`and ${key} > ${cursor}`);
        const set =
          which === "new"
            ? sql`select hk.k, null::text as base_k from hk
                   where not exists (select 1 from bk where bk.k = hk.k)`
            : which === "resolved"
              ? sql`select bk.k, bk.base_k from bk
                     where not exists (select 1 from hk where hk.k = bk.k)`
              : sql`select hk.k, bk.base_k from hk join bk on bk.k = hk.k`;
        // `pairingFor` refused a rule whose base keys collide under the rebase,
        // so `bk` holds one `base_k` per `k` and the join cannot fan out.
        const result = await tx.execute<{ k: string; base_k: string | null }>(sql`
          with bk as (
                 select distinct ${baseKey} as k, ${ownKey} as base_k
                   from issues i
                  where i.crawl_id = ${baseCrawlId} and i.rule_id = ${ruleId}
                    ${which === "resolved" ? after(baseKey) : sql``}),
               hk as (
                 select distinct ${ownKey} as k
                   from issues i
                  where i.crawl_id = ${headCrawlId} and i.rule_id = ${ruleId}
                    ${which === "resolved" ? sql`` : after(ownKey)})
          select k, base_k from (${set}) s
          order by k asc
          limit ${limit + 1}`);

        const rows = result.rows;
        const items = rows.slice(0, limit).map((row) => ({
          url: row.k === "" ? null : row.k,
          baseUrl: row.base_k === null || row.base_k === "" ? null : row.base_k,
        }));
        const last = rows.length > limit ? rows[limit - 1] : undefined;
        return { items, nextCursor: last === undefined ? null : encodeCursor(last.k) };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  /**
   * The crawl's metrics, with the registry's copy joined.
   *
   * `value` crosses the wire exactly as the metric rule wrote it. A metric is a
   * measurement, and reshaping one in the API layer would put a second opinion
   * about what was counted between the rule and the reader.
   */
  async listMetrics(
    tenant: TenantId,
    crawlId: string,
    opts: MetricQuery = {},
  ): Promise<Page<MetricRow> & { notMeasured: NotMeasured; judgementStale: JudgementStale }> {
    // The crawl's judgement, for `judgementStale` and `notMeasured` only: a
    // metric is a stored measurement of the run that wrote it (`site.health`
    // counted the rules that run left enabled), so the flag says whether the
    // block has moved since — the rows themselves are served as written. A
    // metric a list crawl's run did not measure has no rows, and
    // `notMeasured` says so rather than letting the empty page read "clean"
    // (27c final wave M16).
    await this.assertCrawl(tenant, crawlId);
    const view = await this.judgementView(crawlId);
    const limit = parseLimit(opts.limit);
    const cursor = opts.cursor === undefined ? null : decodeCursor(opts.cursor, 3);

    const where: SQL[] = [sql`m.crawl_id = ${crawlId}`];
    if (opts.metricId !== undefined) {
      const rule = this.rules.get(opts.metricId);
      if (rule === undefined || rule.kind !== "metric") {
        throw new ServiceError(
          "VALIDATION",
          `metricId '${clip(opts.metricId)}' is not a metric this ruleset defines`,
        );
      }
      where.push(sql`m.metric_id = ${opts.metricId}`);
    }
    if (opts.scope !== undefined) {
      if (!(METRIC_SCOPES as readonly string[]).includes(opts.scope)) {
        throw new ServiceError(
          "VALIDATION",
          `scope '${clip(opts.scope)}' is not a metric scope (one of: ${METRIC_SCOPES.join(", ")})`,
        );
      }
      where.push(sql`m.scope = ${opts.scope}`);
    }
    if (opts.scopeValue !== undefined) {
      // Free text — a template name or a sitemap URL — so it is validated
      // against the crawl's own rows rather than a closed list. A name this
      // crawl never measured is a typo, and an empty page would read as "that
      // cohort has no metrics" (which is a different, false statement).
      await this.assertExists(
        sql`select 1 from metrics where crawl_id = ${crawlId} and scope_value = ${opts.scopeValue} limit 1`,
        `scopeValue '${clip(opts.scopeValue)}' names nothing crawl ${crawlId} measured`,
      );
      where.push(sql`m.scope_value = ${opts.scopeValue}`);
    }
    if (cursor !== null) {
      where.push(
        sql`(m.metric_id, m.scope, m.scope_value) >
            (${cursor[0]}::text, ${cursor[1]}::text, ${cursor[2]}::text)`,
      );
    }

    const result = await this.db.execute<{
      metric_id: string;
      scope: string;
      scope_value: string;
      value: unknown;
    }>(sql`
      select m.metric_id, m.scope, m.scope_value, m.value_jsonb as value
      from metrics m
      where ${sql.join(where, sql` and `)}
      order by m.metric_id asc, m.scope asc, m.scope_value asc
      limit ${limit + 1}`);

    const rows = result.rows;
    const items = rows.slice(0, limit).map((row) => {
      const rule = this.ruleFor(row.metric_id, crawlId, "metrics");
      return {
        metricId: row.metric_id,
        scope: row.scope,
        scopeValue: row.scope_value,
        value: row.value,
        title: rule.title,
        explanation: rule.explanation,
        checkIds: [...rule.checkIds],
        category: rule.category,
      };
    });
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      items,
      nextCursor:
        last === undefined
          ? null
          : encodeCursor(last.metric_id, last.scope, last.scope_value),
      notMeasured: view.notMeasured,
      judgementStale: view.judgementStale,
    };
  }

  /**
   * ONE METRIC AS A TABLE: the rows it wrote for this crawl, shaped by its own
   * declaration into a header and rows (`MetricTableOut`).
   *
   * ## Why the rows are read whole, and what bounds them
   *
   * Every other listing on this surface is a keyset cursor, because its rows are
   * a table that grows with the site. These are not: one metric's rows for one
   * crawl are one row per COHORT — a page type, a sitemap document, or the site
   * — and the cohorts are the crawler's collapsed template set, tens of rows on
   * a real site. The shaping needs them together anyway (a table has one header
   * and one order), so this reads them in one statement and shapes them in one
   * place rather than paginating a page the client would have to reassemble.
   * `metrics_get` is still the paginated read of the same rows for an agent that
   * wants the raw values.
   *
   * ## The three empty answers, which are three different sentences
   *
   *  - **An unknown metric id is a 404**, not an empty table: the id is the
   *    RESOURCE here, where on `metrics_get` it is a filter (and a 400 there).
   *    `retired.metric` and `redirect.volme` are both "no such thing", and a
   *    table rendered with no columns would say "this metric measured nothing".
   *  - **A crawl nobody judged is a 404** naming that fact. Metrics are written
   *    by `crawl_rules`; until it has run there is no answer, and serving
   *    `rows: []` would be "this site has nothing" where the truth is "nobody
   *    has looked" (hard rule 7, and §5 of the surface contract).
   *  - **A judged crawl whose metric wrote nothing, or wrote rows whose list is
   *    empty, is `rows: []` WITH A NOTE** saying which of the two it is. That is
   *    a measurement, and the note is what keeps it from reading as the refusals
   *    above.
   */
  async metricTable(tenant: TenantId, crawlId: string, metricId: string): Promise<MetricTableOut> {
    await this.assertCrawl(tenant, crawlId);
    return await this.metricTableRead(crawlId, metricId);
  }

  /** `metricTable` over a crawl its caller has already resolved for the tenant. */
  private async metricTableRead(crawlId: string, metricId: string): Promise<MetricTableOut> {
    // `judgementStale` rides the table for `listMetrics`' reason.
    const { judgementStale, notMeasured } = await this.judgementView(crawlId);
    const rule = this.rules.get(metricId);
    if (rule === undefined || rule.kind !== "metric") {
      throw new ServiceError(
        "NOT_FOUND",
        `'${clip(metricId)}' is not a metric in ruleset ${RULESET_VERSION}` +
          (rule === undefined
            ? ""
            : " — it is a rule that finds, and its table is /crawls/:id/issues/:ruleId/urls") +
          ": rules_catalog names the metrics this engine measures",
      );
    }

    const result = await this.db.execute<{
      scope: string;
      scope_value: string;
      value: unknown;
    }>(sql`
      select m.scope, m.scope_value, m.value_jsonb as value
      from metrics m
      where m.crawl_id = ${crawlId} and m.metric_id = ${metricId}
      order by m.scope asc, m.scope_value asc`);

    const stored: StoredMetricRow[] = result.rows.map((row) => ({
      scope: row.scope,
      scopeValue: row.scope_value,
      value: row.value,
    }));
    const shaped = shapeMetricTable(metricId, rule.table, stored);
    const copy = {
      metricId,
      title: rule.title,
      explanation: rule.explanation,
      howToFix: rule.howToFix,
    };

    if (shaped.rows.length > 0) return { ...copy, ...shaped, judgementStale };

    // Empty, so this answer has to say WHICH empty. The judged check is one
    // column and is only asked here, on the path where the difference matters.
    const judged = await this.db
      .select({ rulesRunAt: crawls.rulesRunAt })
      .from(crawls)
      .where(eq(crawls.id, crawlId))
      .limit(1);
    const rulesRunAt = judged[0]?.rulesRunAt ?? null;
    if (stored.length === 0 && rulesRunAt === null) {
      throw new ServiceError(
        "NOT_FOUND",
        `crawl ${crawlId} holds no rows for metric '${clip(metricId)}' and has never been ` +
          "judged (rulesRunAt is null): run the rules over it before reading its metrics — " +
          "an empty table here would read as 'this site measured nothing'",
      );
    }
    // A metric a list crawl's run left out wrote nothing because it did not
    // run: the note says THAT, never "nothing to measure" (27c final wave M16).
    const note =
      stored.length === 0 && notMeasured.some((n) => n.id === metricId)
        ? `crawl ${crawlId} is a list crawl and metric '${metricId}' was not measured: it ` +
          "needs the whole site or a sitemap read the crawl did not make (crawl.list-mode " +
          "names it), so it did not run — the table is empty because nobody looked"
        : stored.length === 0
        ? `crawl ${crawlId} was judged and metric '${metricId}' wrote no rows: the table is ` +
          "empty because there was nothing to measure, not because nobody looked"
        : `metric '${metricId}' wrote ${stored.length} row(s) for crawl ${crawlId} and the ` +
          "list they expand into rows is empty: nothing was found to list";
    return { ...copy, ...shaped, note, judgementStale };
  }

  /**
   * The crawl's pages, filtered and slim.
   *
   * Ordered by URL, which is a total order within a crawl (`pages_crawl_url` is
   * unique), so the cursor is one column and exact.
   */
  async listPages(tenant: TenantId, crawlId: string, opts: PageQuery = {}): Promise<Page<PageRow>> {
    await this.assertCrawl(tenant, crawlId);
    const limit = parseLimit(opts.limit);
    const cursor = opts.cursor === undefined ? null : decodeCursor(opts.cursor, 1);

    const where: (SQL | undefined)[] = [eq(pages.crawlId, crawlId)];
    if (opts.pageType !== undefined) {
      where.push(await this.pageTypeCondition(crawlId, opts.pageType, sql`${pages.pageType}`));
    }
    if (opts.statusCode !== undefined) {
      if (!Number.isInteger(opts.statusCode) || opts.statusCode < 100 || opts.statusCode > 599) {
        throw new ServiceError(
          "VALIDATION",
          `statusCode must be an HTTP status between 100 and 599, got ${clip(String(opts.statusCode))}`,
        );
      }
      where.push(eq(pages.statusCode, opts.statusCode));
    }
    // `is_indexable` is nullable, and the null means "no verdict" — a page the
    // crawl never got an answer for. `indexable=false` therefore matches rows
    // that ARE false, never rows that are unknown; a caller after the unknowns
    // reads them off the listing, where they come back as null.
    if (opts.indexable !== undefined) where.push(eq(pages.isIndexable, opts.indexable));
    if (opts.rendered !== undefined) where.push(eq(pages.rendered, opts.rendered));
    // Both of these are CLOSED vocabularies owned by the crawl layer, and both
    // are validated against the real one rather than passed through: a value
    // the crawler cannot write selects no rows, and an empty page would read as
    // "no page of this crawl was blocked" — which is the opposite of what a
    // caller who typo'd `blocked` needs to hear.
    if (opts.fetchClass !== undefined) {
      if (!(FETCH_CLASSES as readonly string[]).includes(opts.fetchClass)) {
        throw new ServiceError(
          "VALIDATION",
          `fetchClass '${clip(opts.fetchClass)}' is not a fetch class ` +
            `(one of: ${FETCH_CLASSES.join(", ")})`,
        );
      }
      where.push(eq(pages.fetchClass, opts.fetchClass));
    }
    if (opts.discoveredVia !== undefined) {
      if (!(DISCOVERED_VIA as readonly string[]).includes(opts.discoveredVia)) {
        throw new ServiceError(
          "VALIDATION",
          `discoveredVia '${clip(opts.discoveredVia)}' is not a discovery kind ` +
            `(one of: ${DISCOVERED_VIA.join(", ")})`,
        );
      }
      where.push(eq(pages.discoveredVia, opts.discoveredVia));
    }
    if (cursor !== null) where.push(gt(pages.url, cursor[0]));

    const rows = await this.db
      // The field allowlist IS this projection: named columns, never `select()`
      // and a spread. A column added to `pages` tomorrow does not appear on the
      // wire because nobody named it (Talos obligation 6).
      .select(PAGE_FIELDS)
      .from(pages)
      .where(and(...where))
      .orderBy(asc(pages.url))
      .limit(limit + 1);

    const items = rows.slice(0, limit);
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return { items, nextCursor: last === undefined ? null : encodeCursor(last.url) };
  }

  /**
   * The crawl's structured data, one row per page (Phase 29a): the pages that
   * carry at least one block, or a JSON-LD parse error or microdata error.
   *
   * Ordered by URL with `listPages`' one-column cursor. Every count is summed in
   * SQL over the page's own blocks (`blockWarnings` / `blockInfos`), so the
   * memory is O(limit) and never O(blocks).
   *
   * The filters select PAGES; the row is always the whole page. A `format=rdfa`
   * page still lists its JSON-LD types beside the RDFa ones, because the row is
   * a fact about the page and a filtered row would undercount its problems.
   *
   * Refused, never an empty page, on a crawl the rules have not judged and on
   * one judged before the validation derivation existed
   * (`assertStructuredDataJudged`). The refusal and the read share one
   * repeatable-read snapshot, for `buildIssuesOverview`'s reason: a judged
   * marker read before a `crawl_rules` commit beside blobs read after it is a
   * state that never existed.
   */
  async listStructuredData(
    tenant: TenantId,
    crawlId: string,
    opts: StructuredDataQuery = {},
  ): Promise<Page<StructuredDataPageRow> & { notMeasured: NotMeasured }> {
    await this.assertCrawl(tenant, crawlId);
    const limit = parseLimit(opts.limit);
    const cursor = opts.cursor === undefined ? null : decodeCursor(opts.cursor, 1);
    const format = opts.format === undefined ? null : parseStructuredDataFormat(opts.format);
    const cohort = opts.pageType === undefined ? null : await this.pageTypeCondition(crawlId, opts.pageType);

    const readable = validationReadable(sql`sd.validation_jsonb`);
    const where: SQL[] = [
      sql`p.crawl_id = ${crawlId}`,
      sql`(exists (select 1 from structured_data sd
                    where sd.crawl_id = ${crawlId} and sd.page_id = p.id)
           or p.structured_data_parse_errors > 0
           or p.structured_data_microdata_errors > 0)`,
    ];
    if (cohort !== null) where.push(cohort);
    if (format !== null) {
      where.push(sql`exists (select 1 from structured_data sd
                              where sd.crawl_id = ${crawlId} and sd.page_id = p.id
                                and sd.format = ${format})`);
    }
    if (cursor !== null) where.push(sql`p.url > ${cursor[0]}`);

    return await this.db.transaction(
      async (tx) => {
        await this.assertStructuredDataJudged(tx, crawlId);
        const result = await tx.execute<{
          url: string;
          page_type: string | null;
          is_indexable: boolean | null;
          parse_errors: number;
          microdata_errors: number | null;
          skips: unknown;
          extraction_version: number | null;
          formats: string[];
          types: string[];
          nodes: unknown;
          warning_count: number;
          info_count: number;
          unreadable: number;
          blocks_at_cap: boolean;
          problems_capped: boolean;
          info_at_least: boolean;
        }>(sql`
          select p.url, p.page_type, p.is_indexable,
                 p.structured_data_parse_errors as parse_errors,
                 p.structured_data_microdata_errors as microdata_errors,
                 p.structured_data_skips as skips,
                 p.extraction_version,
                 coalesce(b.formats, '{}'::text[]) as formats,
                 -- Every type the page's top-level nodes state, in authored
                 -- order (block, then the node's own order), each once (final
                 -- review I2) — not the first-stated schema_type column.
                 coalesce((select array_agg(x.type order by x.sid, x.nord, x.tord)
                             from (select distinct on (t.type) t.type, sd.id as sid, n.ord as nord, t.ord as tord
                                     from structured_data sd
                                    cross join lateral jsonb_array_elements(sd.validation_jsonb -> 'nodes')
                                          with ordinality as n(node, ord)
                                    cross join lateral jsonb_array_elements_text(n.node -> 'types')
                                          with ordinality as t(type, ord)
                                    where sd.crawl_id = ${crawlId} and sd.page_id = p.id and ${readable}
                                    order by t.type, sd.id, n.ord, t.ord) x),
                          '{}'::text[]) as types,
                 coalesce((select jsonb_agg(jsonb_build_object(
                                     'format', sd.format,
                                     'path', n.node -> 'path',
                                     'type', n.node -> 'type',
                                     'types', n.node -> 'types',
                                     'typesCapped', n.node -> 'typesCapped',
                                     'properties', n.node -> 'properties',
                                     'propertiesCapped', n.node -> 'propertiesCapped')
                                   order by sd.id, n.ord)
                             from structured_data sd
                            cross join lateral jsonb_array_elements(sd.validation_jsonb -> 'nodes')
                                  with ordinality as n(node, ord)
                            where sd.crawl_id = ${crawlId} and sd.page_id = p.id and ${readable}),
                          '[]'::jsonb) as nodes,
                 (coalesce(b.warnings, 0)
                   + p.structured_data_parse_errors
                   + coalesce(p.structured_data_microdata_errors, 0))::int as warning_count,
                 coalesce(b.infos, 0)::int as info_count,
                 coalesce(b.unreadable, 0)::int as unreadable,
                 coalesce(b.blocks >= ${MAX_STRUCTURED_DATA_BLOCKS}, false) as blocks_at_cap,
                 (coalesce(b.problems_capped, false) or coalesce(b.unresolved > ${UNRESOLVED_CAPPED_AT}, false)) as problems_capped,
                 (coalesce(b.ids_truncated, false) and ${referencesMeasured(crawlId)}) as info_at_least
            from pages p
            left join lateral (
              select array_agg(distinct sd.format order by sd.format) as formats,
                     bool_or(case when ${readable}
                                  then ${blockProblemsCapped(sql`sd.validation_jsonb`)} end) as problems_capped,
                     sum(case when ${readable}
                              then ${blockUnresolved(sql`sd.validation_jsonb`, crawlId, sql`sd.page_id`, sql`sd.id`)} end) as unresolved,
                     bool_or(case when ${readable} then ${blockIdsTruncated(sql`sd.validation_jsonb`)} end) as ids_truncated,
                     sum(case when ${readable} then ${blockWarnings(sql`sd.validation_jsonb`)} end) as warnings,
                     sum(case when ${readable}
                              then ${blockInfos(sql`sd.validation_jsonb`, crawlId, sql`sd.page_id`, sql`sd.id`)} end) as infos,
                     count(*) filter (where ${readable} is not true) as unreadable,
                     count(*) as blocks
                from structured_data sd
               where sd.crawl_id = ${crawlId} and sd.page_id = p.id
            ) b on true
           where ${sql.join(where, sql` and `)}
           order by p.url asc
           limit ${limit + 1}`);

        const rows = result.rows;
        const items = rows.slice(0, limit).map((row): StructuredDataPageRow => {
          // The snapshot already refused a null blob; what is left unreadable
          // is a blob this engine did not write, and a count of zero for it
          // would read as a clean block.
          if (row.unreadable > 0) {
            throw new Error(
              `listStructuredData: crawl ${crawlId}, page ${row.url}: ${row.unreadable} ` +
                "structured_data row(s) hold a validation blob that is not a BlockValidation " +
                "(one written before the 29a rework is not): re-run the rules (crawl_rules)",
            );
          }
          const facts = projectSkipFacts(row.skips, row.extraction_version, `crawl ${crawlId}, page ${row.url}`);
          return {
            url: row.url,
            pageType: row.page_type,
            indexable: row.is_indexable,
            formats: row.formats.map((f) => storedFormat(f, crawlId, row.url)),
            types: row.types,
            nodes: projectNodes(row.nodes, crawlId, row.url),
            warningCount: row.warning_count,
            infoCount: row.info_count,
            infoCountAtLeast: row.info_at_least,
            jsonLdParseErrors: row.parse_errors,
            microdataErrors: row.microdata_errors,
            skips: facts.skips,
            // From extraction 5 the writer says how many blocks it dropped, which is
            // exact; below it the stored count reaching the cap is the only signal.
            blocksAtCap: facts.blocksDropped === null ? row.blocks_at_cap : facts.blocksDropped > 0,
            blocksDropped: facts.blocksDropped,
            nodesDropped: facts.nodesDropped,
            problemsCapped: row.problems_capped,
          };
        });
        const last = rows.length > limit ? rows[limit - 1] : undefined;
        return {
          items,
          nextCursor: last === undefined ? null : encodeCursor(last.url),
          notMeasured: await this.structuredDataNotMeasured(tx, crawlId),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  /**
   * Which anchor texts the crawl's internal links use, target page by target
   * page (Phase 29c, ruling R6; `src/api/anchors.ts` says what is counted).
   *
   * One row per page with at least one internal inlink, any fetch class,
   * ordered by URL with `listPages`' one-column cursor. Refused with CONFLICT,
   * never an empty page, on a crawl the rules have not judged and on one judged
   * before link counts existed (`assertAnchorsJudged`): the listing's rows are
   * selected on `inlinks_internal`, and a null there would read as "no page is
   * linked to". The refusal and the read share one repeatable-read snapshot.
   */
  async listAnchorsByTarget(
    tenant: TenantId,
    crawlId: string,
    opts: AnchorsByTargetQuery = {},
  ): Promise<Page<AnchorsByTargetRow>> {
    await this.assertCrawl(tenant, crawlId);
    const limit = parseLimit(opts.limit);
    const cursor = opts.cursor === undefined ? null : decodeCursor(opts.cursor, 1)[0];
    const cohort = opts.pageType === undefined ? null : await this.pageTypeCondition(crawlId, opts.pageType);
    return await this.db.transaction(
      async (tx) => {
        await this.assertAnchorsJudged(tx, crawlId);
        const result = await tx.execute<AnchorsByTargetRaw>(
          anchorsByTargetSql(crawlId, cursor, limit + 1, cohort),
        );
        const rows = result.rows;
        const last = rows.length > limit ? rows[limit - 1] : undefined;
        return {
          items: rows.slice(0, limit).map(anchorsByTargetRow),
          nextCursor: last === undefined ? null : encodeCursor(last.url),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  /**
   * The refusals `anchors_by_target` and its CSV view share: an unjudged crawl
   * (the counts are written by the rules run) and one judged before 29c (any
   * page's `inlinks_internal` null).
   */
  private async assertAnchorsJudged(reader: SnapshotReader, crawlId: string): Promise<void> {
    const result = await reader.execute<{ judged: boolean; unset: boolean }>(sql`
      select c.rules_run_at is not null as judged,
             exists (select 1 from pages p
                      where p.crawl_id = c.id and p.inlinks_internal is null) as unset
        from crawls c
       where c.id = ${crawlId}`);
    const row = result.rows[0];
    if (row === undefined) {
      throw new ServiceError("NOT_FOUND", `no such crawl '${clip(crawlId)}'`);
    }
    if (!row.judged) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} has not been judged: run crawl_rules first — the link counts are ` +
          "written by the rules run, and an empty anchors listing would read as a site no page links to",
      );
    }
    if (row.unset) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} was judged before link counts existed — re-run the rules (crawl_rules)`,
      );
    }
  }

  /**
   * The two refusals the structured-data surfaces share, from one statement.
   *
   *  - **Unjudged** (`rules_run_at` null): the blobs are written by the rules
   *    run, so there is nothing to answer with — the 409 `issues_overview`
   *    gives an unjudged crawl, in its words.
   *  - **Judged before the derivation existed** (any block's
   *    `validation_jsonb` null on a judged crawl — a crawl judged by 0.25.1):
   *    counted as zero it would read as valid markup. A 409 that says to
   *    re-run the rules, never an empty page.
   */
  private async assertStructuredDataJudged(reader: SnapshotReader, crawlId: string): Promise<void> {
    const result = await reader.execute<{ judged: boolean; underived: boolean; stale: boolean }>(sql`
      select c.rules_run_at is not null as judged,
             -- Only blocks whose page exists: an orphan block (persist.ts, flushPages)
             -- is left unvalidated by design and is read by no surface.
             exists (select 1 from structured_data sd
                       join pages p on p.crawl_id = sd.crawl_id and p.id = sd.page_id
                      where sd.crawl_id = c.id and sd.validation_jsonb is null) as underived,
             exists (select 1 from structured_data sd
                       join pages p on p.crawl_id = sd.crawl_id and p.id = sd.page_id
                      where sd.crawl_id = c.id and sd.validation_jsonb is not null
                        and ${staleBlob(sql`sd.validation_jsonb`)}) as stale
        from crawls c
       where c.id = ${crawlId}`);
    const row = result.rows[0];
    if (row === undefined) {
      throw new ServiceError("NOT_FOUND", `no such crawl '${clip(crawlId)}'`);
    }
    if (!row.judged) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} has not been judged: run crawl_rules first — an empty structured ` +
          "data listing would read as a site whose markup has no problems",
      );
    }
    if (row.underived) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} was judged before structured data validation existed — re-run the ` +
          "rules (crawl_rules)",
      );
    }
    // A blob in the shape written before the 29a rework (no `nodes` list):
    // refused here as a 409, before a row or a byte, not met mid-read (review M2).
    if (row.stale) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} holds structured data validated by an earlier ruleset — re-run the ` +
          "rules (crawl_rules)",
      );
    }
  }

  /**
   * What the structured-data surfaces do not count on this crawl: unresolved
   * references, on a crawl not wholly at extraction 4 (`referencesMeasured`,
   * the rule's own gate). `[]` otherwise.
   */
  private async structuredDataNotMeasured(reader: SnapshotReader, crawlId: string): Promise<NotMeasured> {
    const result = await reader.execute<{ measured: boolean }>(
      sql`select ${referencesMeasured(crawlId)} as measured`,
    );
    return result.rows[0]!.measured ? [] : [UNRESOLVED_NOT_MEASURED];
  }

  /**
   * Write one dataset of a crawl to a gzipped JSONL file, and answer with the
   * path.
   *
   * NEVER INLINE, and that is obligation 1 rather than a preference: the caller
   * on the other end of this surface is a chat agent with a context window, and
   * a 50k-row findings dump is the one response shape that cannot be made safe
   * by pagination because the caller asked for all of it. The file is for the
   * humans and the pipelines; the agent gets a path and a count.
   *
   * The rows are streamed — a keyset page in, a gzip write out, and let go —
   * so the memory cost is O(`EXPORT_BATCH`) rather than O(rows) (hard rule 6).
   * There is no array of findings in this method and there must never be one.
   *
   * ## The name is deterministic, and the write is atomic
   *
   * One file per (crawl, dataset): `<crawl>-<dataset>.jsonl.gz`, overwritten by
   * the next export of the same pair. A timestamped name never collides and
   * never stops accumulating either — an agent that loops over `/export` fills
   * a disk, and nothing in the surface would say so.
   *
   * A deterministic name makes two callers meeting on one path ROUTINE rather
   * than a same-millisecond accident, so the bytes go to a temp file and are
   * `rename`d into place, which is atomic within a directory: a reader either
   * sees the previous complete export or the new complete one, never the half
   * of one that a crashed writer left behind. The temp name carries the pid AND
   * a random suffix, because two concurrent requests in THIS process share a
   * pid and would otherwise write over each other's temp file.
   *
   * A write that fails takes its temp file with it and leaves any existing
   * export standing: a truncated `.jsonl.gz` is a file a pipeline would read as
   * a short crawl. The error surfaces either way.
   */
  async exportCrawl(
    tenant: TenantId,
    crawlId: string,
    opts: { dataset?: string; format?: string; view?: string; ruleId?: string } = {},
  ): Promise<ExportResult | CsvExportResult> {
    await this.assertCrawl(tenant, crawlId);
    const request = parseExportRequest(opts, (field, id) => this.findingRule(field, id));

    if (request.format === "csv") {
      const stream = await this.csvStream(
        crawlId,
        request.view,
        request.ruleId,
        request.metricId,
      );
      const { written, bytes, path } = await this.writeExport(
        tenant,
        stream.filename,
        new PassThrough(),
        stream.records(),
      );
      return {
        format: "csv",
        view: stream.view,
        ...(stream.ruleId === null ? {} : { ruleId: stream.ruleId }),
        ...(stream.metricId === null ? {} : { metricId: stream.metricId }),
        path,
        // The header is written and is not a row. `written` counts records.
        rows: written - 1,
        bytes,
        ...(stream.disabledRules === null ? {} : { disabledRules: stream.disabledRules }),
        ...(stream.notMeasured === null ? {} : { notMeasured: stream.notMeasured }),
      };
    }

    const { dataset } = request;
    // The findings dataset applies the crawl's judgement, read once before the
    // first byte: a disabled rule's findings are left out (in SQL), the copy is
    // rendered with the thresholds they were judged with, and the answer names
    // what was left out. The other two datasets are not findings.
    const view = dataset === "issues" ? await this.judgementView(crawlId) : null;
    const { written, bytes, path } = await this.writeExport(
      tenant,
      `${slug(crawlId)}-${dataset}.jsonl.gz`,
      createGzip(),
      this.jsonlRecords(crawlId, dataset, view),
    );
    return {
      dataset,
      path,
      rows: written,
      bytes,
      ...(view === null
        ? {}
        : { disabledRules: view.disabledRules, notMeasured: view.notMeasured }),
    };
  }

  /** The JSONL dataset as text records — one JSON object per line, as it always was. */
  private async *jsonlRecords(
    crawlId: string,
    dataset: ExportDataset,
    view: JudgementView | null,
  ): AsyncGenerator<string> {
    for await (const row of this.exportRows(crawlId, dataset, view)) {
      yield `${JSON.stringify(row)}\n`;
    }
  }

  /**
   * Write a stream of records into the export directory, atomically.
   *
   * The `sink` is what the records are written through — `createGzip()` for the
   * JSONL datasets, a `PassThrough` for CSV, which is the whole difference
   * between the two formats at this level. Everything else (the name check, the
   * temp file, the backpressure, the rename) is one implementation because the
   * failure it defends against is one failure.
   */
  private async writeExport(
    tenant: TenantId,
    filename: string,
    sink: Duplex,
    records: AsyncIterable<string>,
  ): Promise<{ written: number; bytes: number; path: string }> {
    // Each tenant's exports live in a directory of their own, `<exportDir>/<tenant>/`.
    // The tenant is `parseTenant` output (no separator, never `.` or `..`), and
    // the containment check below holds the file to that directory regardless.
    const tenantDir = tenantExportDir(this.exportDir, tenant);
    await mkdir(tenantDir, { recursive: true });
    // The crawl id reaches this from the request path, so it is slugged before
    // it becomes a filename and the result is checked to be inside the tenant's
    // export directory. A caller names a crawl, never a path.
    const file = joinPath(tenantDir, filename);
    if (!resolvePath(file).startsWith(tenantDir + pathSep)) {
      throw new Error(`export: refusing to write outside the tenant's export directory (${file})`);
    }
    const temp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;

    // THE HANDLER IS ATTACHED AT CREATION, and that placement is the whole
    // point. The write side fails on its own schedule — ENOSPC, a directory
    // removed underneath us, EACCES on open — and control spends most of this
    // method parked in the row generator's database awaits. A `pipeline()`
    // promise whose rejection has no handler AT THE MOMENT IT REJECTS is an
    // unhandled rejection, and an unhandled rejection ends the process in Node
    // 22: a full disk would take the API server down with it. Catching here
    // turns that into a value, which the loop below checks and re-throws as its
    // own error (the same reasoning as the queue runner's catch in `pump`).
    let writeError: unknown = null;
    const written = pipeline(sink, createWriteStream(temp)).catch((error: unknown) => {
      writeError = error;
    });

    let count = 0;
    try {
      for await (const record of records) {
        if (writeError !== null) throw writeError;
        // Backpressure honoured: the sink's buffer says when to wait, so a slow
        // disk slows the reader rather than filling memory with pending writes.
        if (!sink.write(record)) await once(sink, "drain");
        count += 1;
      }
      sink.end();
      await written;
      if (writeError !== null) throw writeError;
      // The rename is the publish step: everything above wrote a temp file
      // nobody was reading.
      await rename(temp, file);
    } catch (error) {
      sink.destroy();
      await written;
      await unlink(temp).catch(() => undefined);
      throw error;
    }

    const { size } = await stat(file);
    return { written: count, bytes: size, path: file };
  }

  /**
   * A CSV view of a crawl, validated and ready to stream — the HTTP transport's
   * half of `export_crawl`.
   *
   * NOT A FILE. The dashboard's "Bulk export" block is a download: Talos proxies
   * these bytes straight to a browser, so the response body IS the file and
   * nothing is written to this server's disk. The MCP transport, whose caller
   * has no browser, gets the file-writing half (`exportCrawl` with
   * `format: "csv"`) — same rows, same writer, one place they are decided.
   *
   * Everything that can be refused is refused HERE, before a byte is streamed:
   * once the 200 and the `text/csv` header are on the wire there is no status
   * code left to change, and a half-written file that a client reads as a
   * complete export is exactly the silent failure hard rule 7 forbids. That
   * includes the refusal that is NOT about the request — a crawl holding
   * findings for a rule this ruleset has retired (see `assertViewAnswerable`).
   */
  async prepareCsvExport(
    tenant: TenantId,
    crawlId: string,
    opts: {
      dataset?: string;
      format?: string;
      view?: string;
      ruleId?: string;
      metricId?: string;
    } = {},
  ): Promise<CsvStream> {
    await this.assertCrawl(tenant, crawlId);
    const request = parseExportRequest(
      { ...opts, format: opts.format ?? "csv" },
      (field, id) => this.findingRule(field, id),
    );
    if (request.format !== "csv") {
      throw new ServiceError(
        "VALIDATION",
        `this route streams CSV; format '${request.format}' writes a file — ask for it ` +
          "without format=csv and read the path it answers with",
      );
    }
    return this.csvStream(crawlId, request.view, request.ruleId, request.metricId);
  }

  /**
   * The one refusal a CSV view can hit that the REQUEST does not contain: a
   * stored finding whose rule this ruleset no longer defines.
   *
   * `issues` joins every row's copy out of the registry at read time, exactly as
   * `issues_list` does, and `ruleFor` refuses a row it cannot join rather than
   * writing blank titles into a client's spreadsheet. Left to fire inside the
   * generator, that refusal arrives AFTER the header — a 200 and a torn socket,
   * where every JSON surface answers the same crawl a clean 409 telling the
   * caller to re-run the rules. So the rule ids are asked for first: one
   * `select distinct rule_id`, which rides the `issues_crawl_rule` index and
   * costs milliseconds against the 17,659-finding reference crawl, and the same
   * `ruleFor` that would have thrown later throws now, before a byte.
   *
   * `issue_urls` needs none of this — `parseExportRequest` has already put its
   * one rule through `findingRule`. The other six views never touch the
   * registry at all.
   */
  private async assertViewAnswerable(
    crawlId: string,
    view: CsvViewName,
    disabledRules: readonly string[],
  ): Promise<void> {
    if (view !== "issues") return;
    // The disabled rules' rows are not in the file, so they are not asked about.
    const result = await this.db.execute<{ rule_id: string }>(
      sql`select distinct i.rule_id from issues i
           where i.crawl_id = ${crawlId} and ${notDisabled(disabledRules)}`,
    );
    for (const row of result.rows) this.ruleFor(row.rule_id, crawlId, "issues");
  }

  /**
   * The prepared stream itself. The validation is the caller's; this reads rows.
   *
   * TWO KINDS OF VIEW MEET HERE. Eight are a keyset read of a table and stream
   * in batches of `EXPORT_BATCH` (`CSV_QUERY_VIEWS`); `metric_table` is one
   * metric's rows shaped by its own declaration, which is not a query at all —
   * see `metricTableStream`, which is where its refusals happen and where the
   * bound on its size is argued.
   */
  private async csvStream(
    crawlId: string,
    view: CsvViewName,
    ruleId: string | null,
    metricId: string | null,
  ): Promise<CsvStream> {
    if (view === "metric_table") {
      if (metricId === null) {
        // Unreachable through `parseExportRequest`, which requires the id — and
        // stated rather than defaulted, because an export named for a metric
        // nobody asked for is worse than a refusal.
        throw new Error("csvStream: the metric_table view was prepared without a metricId");
      }
      return await this.metricTableStream(crawlId, metricId);
    }
    if (view === "issues_overview") return await this.issuesOverviewStream(crawlId);
    if (view === "crawl_overview") return await this.crawlOverviewStream(crawlId);
    // The two findings views apply the crawl's judgement, read once before the
    // header (a refusal after it is a torn socket): a disabled rule's findings
    // are left out in SQL, `issue_urls` of a disabled rule is refused outright
    // as `issue_urls` the listing is, and the copy is rendered with the
    // thresholds the findings were judged with. No other view reads findings.
    const judged =
      view === "issues" || view === "issue_urls" ? await this.judgementView(crawlId) : null;
    if (judged !== null && ruleId !== null) {
      refuseIfDisabled(judged, crawlId, ruleId);
      refuseIfNotMeasured(judged, crawlId, ruleId);
    }
    const disabledRules = judged === null ? [] : judged.disabledRules;
    const copy = judged === null ? null : copyRenderer(judged.copyThresholds);
    await this.assertViewAnswerable(crawlId, view, disabledRules);
    // The structured-data view reads blobs the rules run writes: refused before
    // the header, as the listing is, on a crawl with none to read. What it does
    // not count (unresolved references below extraction 4) is named in the
    // export answer's `notMeasured`, as the listing names it.
    let notMeasured: NotMeasured | null = judged === null ? null : judged.notMeasured;
    if (view === "anchors_by_target") await this.assertAnchorsJudged(this.db, crawlId);
    if (view === "structured_data_nodes") {
      await this.assertStructuredDataJudged(this.db, crawlId);
      notMeasured = await this.structuredDataNotMeasured(this.db, crawlId);
    }
    const def = CSV_VIEW_DEFS[view];
    const ctx: CsvViewContext = {
      // `columnsFor` rather than the rule's own `columns`: the four standard
      // columns are the surface's, and a spreadsheet that omitted them would be
      // a different table from the one the JSON listing serves.
      rule: (id) => {
        const rule = this.ruleFor(id, crawlId, "issues");
        if (judged === null || copy === null) {
          throw new Error(
            `csvStream: view '${view}' asked for rule copy, which only the findings views read`,
          );
        }
        const triage = triageFields(judged, id);
        return {
          title: copy(id).title,
          category: rule.category,
          checkIds: rule.checkIds,
          type: triage.type,
          priority: triage.priority,
          columns: columnsFor(rule),
        };
      },
      evidence: (value, id) => asEvidence(value, crawlId, id),
    };
    const db = this.db;
    return {
      view,
      ruleId,
      metricId: null,
      filename: csvFilename(slug(crawlId), view, ruleId === null ? null : slug(ruleId)),
      disabledRules: judged === null ? null : judged.disabledRules,
      notMeasured,
      async *records(): AsyncGenerator<string> {
        // THE HEADER IS UNCONDITIONAL. A zero-row CSV with no header is a file
        // that cannot say what it failed to contain, and a reader would have to
        // guess whether the export ran at all.
        yield csvRecord(def.header(ruleId, ctx));
        let cursor: readonly string[] = def.start;
        for (;;) {
          const result = await db.execute<Record<string, unknown>>(
            def.query(crawlId, cursor, EXPORT_BATCH, ruleId, disabledRules),
          );
          if (result.rows.length === 0) return;
          // Read a batch, write it, let it go: RAM is O(EXPORT_BATCH) and never
          // O(rows), which is hard rule 3 for the links-derived views and hard
          // rule 6 for the rest. Nothing here accumulates.
          for (const row of result.rows) yield csvRecord(def.cells(row, ctx));
          const last = result.rows[result.rows.length - 1];
          if (last === undefined) return;
          cursor = def.next(last);
        }
      },
    };
  }

  /**
   * `issues_overview` as a stream: header, then the overview's rows. Built whole
   * before the first byte, for `metricTableStream`'s reason: its refusals (an
   * unjudged crawl, a stored finding of an unknown rule) must be a clean 409,
   * not a torn socket. At most one row per rule, so the table is bounded by the
   * ruleset and not by the site.
   */
  private async issuesOverviewStream(crawlId: string): Promise<CsvStream> {
    const { overview, view } = await this.issuesOverviewRead(crawlId, false);
    const copy = copyRenderer(view.copyThresholds);
    return {
      view: "issues_overview",
      ruleId: null,
      metricId: null,
      filename: csvFilename(slug(crawlId), "issues_overview", null),
      disabledRules: overview.disabledRules,
      notMeasured: overview.notMeasured,
      async *records(): AsyncGenerator<string> {
        yield csvRecord(ISSUES_OVERVIEW_HEADER);
        for (const row of overview.rows) {
          yield csvRecord(issuesOverviewCells(row, copy(row.ruleId)));
        }
      },
    };
  }

  /**
   * `crawl_overview` as a stream: header, one row per entry, then one row per
   * not-measured section or entry. Built whole before the first byte, for
   * `issuesOverviewStream`'s reason (its refusals must be a clean status, not a
   * torn socket); bounded by the sections, not by the site.
   */
  private async crawlOverviewStream(crawlId: string): Promise<CsvStream> {
    const { overview, view } = await this.crawlOverviewRead(crawlId);
    return {
      view: "crawl_overview",
      ruleId: null,
      metricId: null,
      filename: csvFilename(slug(crawlId), "crawl_overview", null),
      // Its issues grid leaves the disabled rules' findings out.
      disabledRules: view.disabledRules,
      // The overview's own, so the export answer equals `crawl_overview`'s.
      notMeasured: overview.notMeasured,
      async *records(): AsyncGenerator<string> {
        yield csvRecord(CRAWL_OVERVIEW_HEADER);
        for (const cells of crawlOverviewRecords(overview)) yield csvRecord(cells);
      },
    };
  }

  /**
   * `metric_table` as a stream: the shaped table, header then rows.
   *
   * THE WHOLE TABLE IS BUILT BEFORE THE FIRST BYTE, and that is deliberate
   * rather than a shortcut. `metricTable` is where this view's refusals live —
   * an unknown metric, a crawl nobody judged — and a refusal that fires inside
   * the generator arrives after the 200 and the header, which is a torn socket
   * where the JSON surface answers a clean 404 (`prepareCsvExport`'s rule, one
   * view along). The table is also what the view IS: its rows are a
   * transformation of the metric's stored rows, not a window onto them, so
   * there is nothing to page.
   *
   * The size is bounded by the metric, not by the site: one stored row per
   * cohort, expanded by the shaper within the metric's own caps
   * (`CSV_QUERY_VIEWS` states the argument). The largest today is
   * `inlinks.sources-by-type` at cohorts × `SOURCE_TYPE_CAP`.
   *
   * A NOTE ON AN EMPTY TABLE IS NOT WRITTEN INTO THE FILE. The header is, so the
   * file says what it failed to contain, and the sentence explaining WHY it is
   * empty is on the JSON route and the MCP tool where a reader can act on it —
   * a comment line in a CSV is a row to every parser that opens it.
   */
  private async metricTableStream(crawlId: string, metricId: string): Promise<CsvStream> {
    const table = await this.metricTableRead(crawlId, metricId);
    return {
      view: "metric_table",
      ruleId: null,
      metricId,
      filename: csvFilename(slug(crawlId), "metric_table", slug(metricId)),
      disabledRules: null,
      notMeasured: null,
      async *records(): AsyncGenerator<string> {
        yield csvRecord(metricTableHeader(table));
        for (const row of table.rows) yield csvRecord(metricTableCells(table, row));
      },
    };
  }

  /**
   * Stop the queue: stop this service's runner, which aborts the crawl in
   * flight and waits for it to close its row.
   *
   * The abort is the crawl loop's own graceful path — the run ends `paused`
   * (reason `shutdown`) with its frontier intact, resumable, and its job
   * `abandoned` in the same close. Then the instance is marked STOPPED: it is
   * not live from that moment (Ruling R10), so the crawl jobs still queued
   * for it — they stay `queued`, pinned to it, and are logged by id — are
   * nobody's: `queuePosition` null, `crawl_mark_failed` retires one and
   * `crawl_resume` from any server adopts it. Before 28b they were stranded.
   */
  async close(): Promise<void> {
    this.closed = true;
    // The scheduler first: nothing is fired into a service that is closing.
    try {
      await this.stopScheduler();
    } catch (error) {
      // Said, not thrown: its client is ended either way, and the session's
      // end releases the lock it held.
      this.log(`api: the scheduler did not stop cleanly — ${detailOf(error)}`);
    }
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    if (this.sweeping !== null) await this.sweeping;
    const building = this.runner;
    // A runner whose build failed told its caller so; there is nothing to stop.
    const runner = building === null ? null : await building.catch(() => null);
    // Keep heartbeating while the runner drains: a drain longer than deadAfter
    // must not let a reaper abandon the job (the crawl would end worker_lost
    // instead of shutdown). The beat stops only once the runner has.
    try {
      if (runner !== null) await runner.stop();
    } finally {
      if (this.beat !== null) clearInterval(this.beat);
      this.beat = null;
    }
    const registering = this.instance;
    if (registering === null) return;
    // A registration that failed told its caller so; no instance to stop.
    const instanceId = await registering.catch(() => null);
    if (instanceId === null) return;
    try {
      await stopInstance(this.db, instanceId);
    } catch (error) {
      // Said, not thrown: the shutdown itself has happened (the runner is
      // stopped, the beat is cleared), and what the failed write costs is
      // bounded and named — the instance reads live until its last beat is
      // `deadAfter` old, and only then is its queued work nobody's.
      this.log(
        `api: instance ${instanceId} could not be marked stopped — ${detailOf(error)}; its ` +
          `queued crawls read as held until its last heartbeat is ${this.timing.deadAfter} ms old`,
      );
    }
    const waiting = await this.db
      .select({ crawlId: jobs.crawlId })
      .from(jobs)
      .where(and(eq(jobs.pinnedTo, instanceId), eq(jobs.kind, "crawl"), eq(jobs.status, "queued")))
      .orderBy(asc(jobs.queuedAt), asc(jobs.id));
    if (waiting.length > 0) {
      this.log(
        `api: ${waiting.length} crawl(s) left queued and unstarted ` +
          `(${waiting.map((w) => w.crawlId).join(", ")}); their rows and their crawl jobs stay ` +
          `queued, pinned to this instance (${instanceId}), which is now stopped: this process ` +
          `will not run them, and crawl_resume from any server adopts them`,
      );
    }
    // A fired crawl's chain link (28c) queued for this instance: no other
    // process runs it, and its schedule skips its slots as `overlap` while it
    // stands. Said, by crawl, with the two ways it ends (final review M7): an
    // agent's crawl_rules / crawl_render adopts it, or — where a worker or the
    // API in workers mode shares the database — that process's reaper abandons
    // it and records `schedule_chain_failed` (src/worker/reaper.ts, step 1).
    // Kept, because an in-process deployment runs no reaper (R10): there the
    // log line is the only place the stranded link is named.
    const links = await this.db
      .select({ crawlId: jobs.crawlId, kind: jobs.kind })
      .from(jobs)
      .where(and(eq(jobs.pinnedTo, instanceId), inArray(jobs.kind, ["render", "rules"]), eq(jobs.status, "queued")))
      .orderBy(asc(jobs.queuedAt), asc(jobs.id));
    if (links.length > 0) {
      this.log(
        `api: ${links.length} schedule chain link(s) left queued and unstarted ` +
          `(${links.map((l) => `${l.kind} of ${l.crawlId}`).join(", ")}), pinned to this instance ` +
          `(${instanceId}), which is now stopped: no other process runs them, and each one's schedule ` +
          "skips its slots as overlap while the link stands. crawl_rules (crawl_render for a render " +
          "link) on the crawl, from any server, adopts the link and runs it; where a worker or the API " +
          "in workers mode shares this database, its reaper instead ends the chain and records " +
          "schedule_chain_failed",
      );
    }
  }

  // ---------------------------------------------------------------- internals

  /**
   * Run one claimed crawl job: the in-process runner's `execute`
   * (`crawlJobExecutor`, src/worker/crawl-job.ts, with this service's vault,
   * process trust and log). Named as the pre-28b queue runner was.
   */
  private runQueued(job: ClaimedJob, signal: AbortSignal): Promise<void> {
    return crawlJobExecutor({
      db: this.db,
      vault: this.vault,
      // The same gate that accepted the crawl, asked again where it runs.
      hostAllowed: (host) => this.crawlHostAllowed(host),
      processTrust: this.processTrustConfig(),
      log: this.log,
      logPrefix: "api",
    })(job, signal);
  }

  /**
   * Run one claimed chain link (28c): the in-process runner's `execute` for
   * `render` and `rules` jobs (`chainJobExecutor`, src/worker/chain-job.ts),
   * with this service's registry, allowlist gate and process trust. A render
   * keeps its documents under this server's `renderDir`, as `crawl_render`'s do.
   */
  private runChainLink(job: ClaimedJob, signal: AbortSignal): Promise<void> {
    return chainJobExecutor({
      db: this.db,
      vault: this.vault,
      registry: this.registry,
      renderHtmlDir: this.renderDir,
      allowPrivate: this.config.crawlDefaults?.allowPrivate === true,
      hostAllowed: (host) => this.crawlHostAllowed(host),
      ...(this.config.resolveAddress === undefined ? {} : { resolveAddress: this.config.resolveAddress }),
      log: this.log,
      logPrefix: "api",
    })(job, signal);
  }

  /**
   * The two TEST-ONLY crawl-config fields `storableConfig` strips from every
   * row (`allowPrivate`, `recheckMinGapMs`), re-asserted from this process's
   * `crawlDefaults` — the process-trust seam, never a row or a request. The
   * queue runner adds them to the stored config it reads when it claims.
   */
  private processTrustConfig(): Pick<CrawlConfig, "allowPrivate" | "recheckMinGapMs"> {
    const defaults = this.config.crawlDefaults;
    return {
      allowPrivate: defaults?.allowPrivate === true,
      ...(defaults?.recheckMinGapMs === undefined
        ? {}
        : { recheckMinGapMs: defaults.recheckMinGapMs }),
    };
  }

  /**
   * Where a crawl stands in its runner's queue, from the jobs table (28b,
   * `queuePositionOf`): 0 while its crawl job is running, `1 + n` while it is
   * queued behind `n` crawl jobs of the same pool, null with no live crawl job.
   */
  async queuePosition(crawlId: string): Promise<number | null> {
    return queuePositionOf(this.db, crawlId, this.timing.deadAfter);
  }

  /**
   * The allowlist, applied to the hosts `legacyHosts` adds to the crawl.
   *
   * WHY THIS EXISTS AT ALL. `legacyHosts` is not decoration: `probeHostVariants`
   * fetches the origin root of every one of them, up to five hops each, and
   * those fetches are — by host-probe.ts's own account — the ONLY fetches in
   * the crawler not covered by robots.txt, because which host's robots.txt
   * governs the site is exactly what the probe is trying to find out. Gating
   * only `siteUrl` therefore left `{siteUrl: <allowed>, legacyHosts:
   * ["victim.example"]}` as a way to point a branded crawler at any host on the
   * internet with an operator's allowlist in force and no rules read first.
   *
   * WHAT IS GATED, precisely: the hosts the probe would fetch that are NOT the
   * site's own spellings. `hostProbeStarts(siteUrl)` is the family the crawler
   * already treats as this one site — apex/www × http/https, the same variants
   * `isSameOrigin` admits into the crawl — and an allowlist entry authorises
   * that family (see `isHostAllowed`). Everything `legacyHosts` ADDS is a
   * different site by every definition the engine has, so each one must be
   * allowlisted in its own right, and each one gets the URL policy applied to
   * it as well.
   *
   * The subtraction is done with `hostProbeStarts` itself rather than by
   * re-deriving the spellings here, for the reason its own docblock gives: it
   * is the probe's contract, and the host rules already subtract with it.
   *
   * RUN EVEN WHEN `probeHosts` IS FALSE. Nothing is fetched in that case, but
   * the entries are still written to the crawl row, and a resume that turns
   * probing on would fetch hosts this server never authorised. The row must not
   * carry a host the allowlist would have refused.
   *
   * A malformed entry is a 400 here — `hostProbeStarts` throws on one — rather
   * than an error the crawl discovers after it has been accepted, queued and
   * started.
   *
   * ANSWERS the refusal rather than throwing it, so `checkStartBody` can list
   * it beside the others; `resumeCrawl` throws it (`throwIfRefused`).
   */
  private async checkLegacyHosts(
    siteUrl: string,
    legacyHosts: readonly string[] | undefined,
    allowPrivate: boolean,
  ): Promise<ConfigError | null> {
    if (legacyHosts === undefined || legacyHosts.length === 0) return null;

    let ownSpellings: string[];
    let everyStart: string[];
    try {
      ownSpellings = hostProbeStarts(siteUrl);
      everyStart = hostProbeStarts(siteUrl, legacyHosts);
    } catch (error) {
      return { path: "legacyHosts", code: "invalid", message: messageOf(error) };
    }

    return await this.checkAddedHosts("legacyHosts", everyStart, ownSpellings, allowPrivate, {
      allowlist: (host) =>
        `legacyHosts names '${host}', which is not in this server's crawl allowlist: ` +
        `the host probe fetches every legacy host, and those fetches are the only ` +
        `ones the crawler makes before it has read anybody's robots.txt`,
      policy: (host, reason) => `legacyHosts entry '${host}' refused by the URL policy: ${reason}`,
    });
  }

  /**
   * The sitemap documents a client handed the crawl, checked on exactly the
   * terms `legacyHosts` is.
   *
   * WHY THE FIELD EXISTS. The crawler never probes `/sitemap.xml` on spec (the
   * P1 ruling in src/crawl/discovery.ts): a document nobody pointed at is not
   * something this engine invents a request for, and reporting whatever comes
   * back as the site's published sitemap would be a fact we made up. That
   * leaves a real site — one whose sitemap exists and whose robots.txt never
   * says so — uncrawlable through its sitemap, and this is the other half of
   * the ruling: somebody who KNOWS where the document is says so, once, at
   * crawl start. The undeclared sitemap is still reported (`sitemap.missing`,
   * CHECK-06), because it is still worth fixing.
   *
   * WHAT IS GATED. Each entry must be an absolute http(s) URL — a 400 naming
   * the entry, here, rather than a walk failure the operator would read as the
   * site's — and each must be a URL this server may point a fetch at: the
   * site's own family (apex/www × http/https) is authorised by the crawl
   * itself, and anything else must be on the allowlist in its own right. A
   * sitemap on a CDN or a subdomain is ordinary and is exactly what the second
   * clause is for; `{siteUrl: <allowed>, sitemapUrls: ["https://victim/x.xml"]}`
   * is what it refuses.
   *
   * The order matters: unreadable URLs are named first (a 400 the caller can
   * fix from the message), then the allowlist, then the URL policy — the same
   * order and the same authority as `checkStartBody`'s own checks. Answered,
   * not thrown, as `checkLegacyHosts` is.
   *
   * The count is the start-body schema's bound; it is checked here too because
   * a RESUME reads the list back from a row, which no schema parsed.
   */
  private async checkSitemapUrls(
    siteUrl: string,
    sitemapUrls: readonly string[] | undefined,
    allowPrivate: boolean,
  ): Promise<ConfigError | null> {
    if (sitemapUrls === undefined || sitemapUrls.length === 0) return null;

    if (sitemapUrls.length > MAX_SUPPLIED_SITEMAPS) {
      return { path: "sitemapUrls", code: "out_of_range", message: tooManySitemaps(sitemapUrls.length) };
    }

    const targets: string[] = [];
    for (const entry of sitemapUrls) {
      // `normalizeUrl` is parse and canonicalisation in one, and it rejects
      // every scheme the crawler does not speak. The entry is quoted back as
      // the caller wrote it; the crawl fetches that spelling too (discovery
      // normalises only to compare documents, never to rewrite one).
      if (normalizeUrl(entry) === null) {
        return {
          path: "sitemapUrls",
          code: "invalid",
          message:
            `sitemapUrls entry '${clip(entry)}' is not an absolute http(s) URL. A sitemap ` +
            `document is named in full ('https://site.example/sitemap.xml'); the walk ` +
            `resolves nothing relative`,
        };
      }
      targets.push(entry);
    }

    let ownSpellings: string[];
    try {
      ownSpellings = hostProbeStarts(siteUrl);
    } catch (error) {
      return { path: "sitemapUrls", code: "invalid", message: messageOf(error) };
    }

    return await this.checkAddedHosts("sitemapUrls", targets, ownSpellings, allowPrivate, {
      allowlist: (host) =>
        `sitemapUrls names a document on '${host}', which is neither a spelling of this ` +
        `crawl's own site nor in this server's crawl allowlist: the walk fetches every ` +
        `document it is handed, so each host must be permitted in its own right`,
      policy: (host, reason) =>
        `sitemapUrls entry on '${host}' refused by the URL policy: ${reason}`,
    });
  }

  /**
   * The allowlist and the URL policy, applied to the hosts a request ADDS to a
   * crawl beyond the seed's own family.
   *
   * One implementation for the two fields that add them (`legacyHosts` and
   * `sitemapUrls`) rather than a copy each: the posture is a single decision —
   * the site's own spellings are authorised by the crawl, everything else is a
   * different site and is allowlisted or refused — and two copies of it would
   * be two chances to fix a hole once. Callers supply the sentences, because a
   * refusal that does not say which field it is about is a refusal nobody can
   * act on.
   *
   * `own` is the site's own start URLs (`hostProbeStarts(siteUrl)`), compared
   * by hostname; `targets` are absolute URLs. One check per distinct added
   * host — the policy's verdict is about the host and the scheme, not the path.
   * The first refusal is answered, under the field's `path`.
   */
  private async checkAddedHosts(
    path: string,
    targets: readonly string[],
    own: readonly string[],
    allowPrivate: boolean,
    refusal: {
      allowlist: (host: string) => string;
      policy: (host: string, reason: string) => string;
    },
  ): Promise<ConfigError | null> {
    const ownHosts = new Set(own.map((start) => new URL(start).hostname));
    const checked = new Set<string>();
    for (const target of targets) {
      const host = new URL(target).hostname;
      if (ownHosts.has(host)) continue;
      if (checked.has(host)) continue;
      checked.add(host);

      if (!this.crawlHostAllowed(host)) {
        return { path, code: "not_allowed", message: refusal.allowlist(host) };
      }
      const verdict = await isUrlAllowed(target, { allowPrivate });
      if (!verdict.allowed) {
        return {
          path,
          code: "url_policy",
          message: refusal.policy(host, verdict.reason ?? "no reason given"),
        };
      }
    }
    return null;
  }

  /**
   * A judgement block from a request (`crawl_start`, `crawl_config_set`),
   * parsed against this server's ruleset. Every refusal — an unknown rule id
   * included, which on a REQUEST is the caller's mistake rather than a stored
   * row's drift — is a 400 carrying `parseJudgement`'s "<path>: <reason>".
   */
  private parseJudgementInput(raw: unknown, sent: unknown = raw): JudgementBlock {
    try {
      return parseJudgement(raw, this.registry, sent);
    } catch (error) {
      if (error instanceof JudgementError) throw new ServiceError("VALIDATION", error.message);
      throw error;
    }
  }

  /**
   * The crawl identity a request runs with (Phase 29d). The request's own three
   * fields win as a set: a request naming a preset must not collide with the
   * operator's `userAgent` default, so the operator's fields apply only when the
   * request names none, so `robotsUserAgent` alone on a server whose default
   * `userAgent` is custom is refused (it is not merged with that default).
   * Throws `CrawlIdentityError`.
   */
  private identityOf(input: CrawlRequestFields): CrawlIdentity {
    const requested = stripUndefined({
      userAgentPreset: input.userAgentPreset,
      userAgent: input.userAgent,
      robotsUserAgent: input.robotsUserAgent,
    });
    if (Object.keys(requested).length > 0) return resolveCrawlIdentity(requested);
    const defaults = this.config.crawlDefaults;
    return resolveCrawlIdentity(
      stripUndefined({
        userAgent: defaults?.userAgent,
        robotsUserAgent: defaults?.robotsUserAgent,
        userAgentPreset: defaults?.userAgentPreset ?? undefined,
      }),
    );
  }

  /**
   * The crawl config a request runs with. `listCount` is a list crawl's
   * distinct URLs (null for a spider crawl, or before the list is checked);
   * `credentials` the values, whose shape joins the config beside them (the
   * shape is stored, the values are stripped by `storableConfig`).
   */
  private effectiveConfig(
    siteUrl: string,
    input: CrawlRequestFields,
    listCount: number | null,
    credentials: CrawlCredentials | undefined,
    identity: CrawlIdentity,
  ): CrawlConfig {
    const shape = credentials === undefined ? null : shapeOf(credentials);
    // Precedence, low to high: the engine's defaults (with the 27c fields
    // spelled out, so `effective` shows a spider crawl's mode and empty scope
    // rather than leaving them to be inferred), the API's own maxPages — a list
    // crawl's is twice its distinct URLs (Deviation 4) — the process-trust
    // overrides, then the request. `stripUndefined` on the request half
    // because an absent optional field must not overwrite a default with
    // `undefined`. The list count and the credentials come from the request
    // alone (`REQUEST_ONLY_CRAWL_KEYS`).
    return {
      ...CRAWL_DEFAULTS,
      mode: "spider",
      exclude: [],
      include: [],
      ...(listCount === null ? API_CRAWL_DEFAULTS : { maxPages: 2 * listCount }),
      ...stripUndefined(this.config.crawlDefaults ?? {}),
      ...stripUndefined({ ...input, siteUrl }),
      // After the request: the resolved trio is what is stored, whichever of
      // the three the request spelled.
      ...identity,
      ...(listCount === null ? {} : { listUrlCount: listCount }),
      ...(credentials === undefined || shape === null ? {} : { credentials, credentialShape: shape }),
    } as CrawlConfig;
  }

  /**
   * The rows one export dataset is made of, streamed by keyset cursor.
   *
   * A generator rather than a list, and the reason is the memory contract: the
   * caller writes each row into a gzip stream and drops it, so at no point does
   * a crawl's worth of findings exist in this process. Every dataset starts its
   * cursor at the empty string(s), which sort before every real key, so there
   * is no "first page" branch to get wrong.
   */
  private async *exportRows(
    crawlId: string,
    dataset: ExportDataset,
    view: JudgementView | null,
  ): AsyncGenerator<Record<string, unknown>> {
    if (dataset === "issues") {
      if (view === null) {
        throw new Error(
          `exportRows: the issues dataset of crawl ${crawlId} was asked for without its judgement`,
        );
      }
      const copy = copyRenderer(view.copyThresholds);
      let ruleId = "";
      let dedupeKey = "";
      for (;;) {
        const result = await this.db.execute<{
          rule_id: string;
          severity: string;
          url: string | null;
          evidence: unknown;
          dedupe_key: string;
        }>(sql`
          select i.rule_id, i.severity,
                 i.details_jsonb->>'pageUrl' as url,
                 i.details_jsonb as evidence,
                 i.dedupe_key
          from issues i
          where i.crawl_id = ${crawlId}
            and ${notDisabled(view.disabledRules)}
            and (i.rule_id, i.dedupe_key) > (${ruleId}::text, ${dedupeKey}::text)
          order by i.rule_id asc, i.dedupe_key asc
          limit ${EXPORT_BATCH}`);
        if (result.rows.length === 0) return;
        for (const row of result.rows) {
          const rule = this.ruleFor(row.rule_id, crawlId, "issues");
          // The crawl's type and priority, after its overrides — the same
          // `triageFields` reading the `issues` CSV view's columns take.
          const triage = triageFields(view, row.rule_id);
          yield {
            ruleId: row.rule_id,
            checkIds: [...rule.checkIds],
            severity: row.severity,
            type: triage.type,
            priority: triage.priority,
            category: rule.category,
            title: copy(row.rule_id).title,
            url: row.url,
            evidence: asEvidence(row.evidence, crawlId, row.rule_id),
          };
        }
        const last = result.rows[result.rows.length - 1];
        if (last === undefined) return;
        ruleId = last.rule_id;
        dedupeKey = last.dedupe_key;
      }
    }

    if (dataset === "pages") {
      let url = "";
      for (;;) {
        const rows = await this.db
          .select(PAGE_FIELDS)
          .from(pages)
          .where(and(eq(pages.crawlId, crawlId), gt(pages.url, url)))
          .orderBy(asc(pages.url))
          .limit(EXPORT_BATCH);
        if (rows.length === 0) return;
        for (const row of rows) yield { ...row };
        const last = rows[rows.length - 1];
        if (last === undefined) return;
        url = last.url;
      }
    }

    let metricId = "";
    let scope = "";
    let scopeValue = "";
    for (;;) {
      const result = await this.db.execute<{
        metric_id: string;
        scope: string;
        scope_value: string;
        value: unknown;
      }>(sql`
        select m.metric_id, m.scope, m.scope_value, m.value_jsonb as value
        from metrics m
        where m.crawl_id = ${crawlId}
          and (m.metric_id, m.scope, m.scope_value) >
              (${metricId}::text, ${scope}::text, ${scopeValue}::text)
        order by m.metric_id asc, m.scope asc, m.scope_value asc
        limit ${EXPORT_BATCH}`);
      if (result.rows.length === 0) return;
      for (const row of result.rows) {
        const rule = this.ruleFor(row.metric_id, crawlId, "metrics");
        yield {
          metricId: row.metric_id,
          scope: row.scope,
          scopeValue: row.scope_value,
          value: row.value,
          title: rule.title,
          explanation: rule.explanation,
          checkIds: [...rule.checkIds],
          category: rule.category,
        };
      }
      const last = result.rows[result.rows.length - 1];
      if (last === undefined) return;
      metricId = last.metric_id;
      scope = last.scope;
      scopeValue = last.scope_value;
    }
  }

  /**
   * The rule ids an issue filter selects, or null when no rule-shaped filter
   * was given.
   *
   * `ruleId`, `checkId` and `category` are three ways of naming the same thing,
   * so they INTERSECT rather than compete — and a combination that selects no
   * rule at all is a 400 naming both halves. An empty page would be read as
   * "nothing is wrong with this site", which is a false statement about a
   * question that was never asked.
   */
  private filterRuleIds(opts: IssueQuery): string[] | null {
    const chosen: { field: string; value: string; ids: string[] }[] = [];

    if (opts.ruleId !== undefined) {
      this.findingRule("ruleId", opts.ruleId);
      chosen.push({ field: "ruleId", value: opts.ruleId, ids: [opts.ruleId] });
    }
    if (opts.checkId !== undefined) {
      const ids = this.findingRulesByCheck.get(opts.checkId);
      if (ids === undefined) {
        throw new ServiceError(
          "VALIDATION",
          this.allChecks.has(opts.checkId)
            ? `checkId '${clip(opts.checkId)}' is claimed only by metric rules in ruleset ` +
              `${RULESET_VERSION}: it is measured, not found — ask /crawls/:id/metrics`
            : `checkId '${clip(opts.checkId)}' is claimed by no rule in ruleset ${RULESET_VERSION}`,
        );
      }
      chosen.push({ field: "checkId", value: opts.checkId, ids });
    }
    if (opts.category !== undefined) {
      const ids = this.findingRulesByCategory.get(opts.category);
      if (ids === undefined) {
        throw new ServiceError(
          "VALIDATION",
          // THE `allCategories` ARM IS DEFENSIVE AND CURRENTLY UNREACHABLE:
          // every category a metric rule uses is also used by a finding rule in
          // this ruleset, so the set of metric-only categories is empty and no
          // test can reach it. It is kept because a future metric-only category
          // (a `performance` group, say) would otherwise be refused as "not a
          // category" — true of the finding rules, and misleading about the
          // ruleset. The checkId arm above IS reachable (CHECK-29 is claimed
          // only by `url.param-volumes`) and is tested.
          this.allCategories.has(opts.category)
            ? `category '${clip(opts.category)}' holds only metric rules in ruleset ` +
              `${RULESET_VERSION} — ask /crawls/:id/metrics`
            : `category '${clip(opts.category)}' is not a rule category in ruleset ${RULESET_VERSION}`,
        );
      }
      chosen.push({ field: "category", value: opts.category, ids });
    }

    const first = chosen[0];
    if (first === undefined) return null;
    let ids = first.ids;
    for (const next of chosen.slice(1)) ids = ids.filter((id) => next.ids.includes(id));
    if (ids.length === 0) {
      throw new ServiceError(
        "VALIDATION",
        `no rule matches ${chosen.map((c) => `${c.field}='${clip(c.value)}'`).join(" and ")}: ` +
          `these filters select no rule, so an empty answer would say nothing was found ` +
          `rather than that nothing was asked`,
      );
    }
    return ids;
  }

  /** A finding rule by id, refusing an unknown id and a metric rule by name. */
  private findingRule(field: string, id: string): AnyRule {
    const rule = this.rules.get(id);
    if (rule === undefined) {
      throw new ServiceError(
        "VALIDATION",
        `${field} '${clip(id)}' is not a rule in ruleset ${RULESET_VERSION}`,
      );
    }
    if (rule.kind === "metric") {
      throw new ServiceError(
        "VALIDATION",
        `${field} '${clip(id)}' names a metric rule, which measures rather than finds: ` +
          `it writes no issues — ask /crawls/:id/metrics`,
      );
    }
    return rule;
  }

  /** The crawl's judgement as the read surfaces apply it (`judgement-view.ts`). */
  private async judgementView(crawlId: string): Promise<JudgementView> {
    return await loadJudgementView(this.db, crawlId, this.registry);
  }

  /**
   * The rule a stored row belongs to — the read-time copy join.
   *
   * A row whose rule the current ruleset does not define is refused rather than
   * rendered with blank copy: an issues table with no titles is a report a
   * client cannot act on, and the caller can fix this by re-running the rules
   * (which is what the message says).
   */
  private ruleFor(id: string, crawlId: string, table: "issues" | "metrics"): AnyRule {
    const rule = this.rules.get(id);
    if (rule === undefined) {
      throw new ServiceError(
        "CONFLICT",
        `crawl ${crawlId} holds ${table} rows for '${clip(id)}', which ruleset ` +
          `${RULESET_VERSION} does not define, so there is no copy to answer with: ` +
          `re-run the rules over this crawl`,
      );
    }
    return rule;
  }

  /**
   * The SQL for one page-type cohort, after checking the crawl HAS that cohort.
   *
   * `page_type` is not a closed set — it is the client's patterns plus detected
   * URL templates — so it is validated against the crawl's own rows. A name
   * this crawl never produced is a typo, and answering it with an empty page
   * would say "no pages of that template have this problem" about a template
   * that does not exist here.
   *
   * `UNTYPED` is the one reserved name, and it means what it means everywhere
   * else in the engine (see the metric cohorts): the pages the crawler could
   * not type, which are a cohort rather than an absence.
   */
  private async pageTypeCondition(
    crawlId: string,
    pageType: string,
    column: SQL = sql`p.page_type`,
  ): Promise<SQL> {
    const untyped = pageType === UNTYPED;
    await this.assertExists(
      untyped
        ? sql`select 1 from pages where crawl_id = ${crawlId} and page_type is null limit 1`
        : sql`select 1 from pages where crawl_id = ${crawlId} and page_type = ${pageType} limit 1`,
      `pageType '${clip(pageType)}' names no page in crawl ${crawlId}`,
    );
    return untyped ? sql`${column} is null` : sql`${column} = ${pageType}`;
  }

  /**
   * A crawl id that exists AND belongs to `tenant`, or a 404 — every crawl
   * route's first question. The two misses are one answer, from one statement:
   * another tenant's crawl is a crawl that does not exist (obligation 6), with
   * the same code and the same sentence.
   */
  private async assertCrawl(tenant: TenantId, crawlId: string): Promise<void> {
    const rows = await this.db
      .select({ id: crawls.id })
      .from(crawls)
      .where(and(eq(crawls.id, crawlId), eq(crawls.tenantId, tenant)))
      .limit(1);
    if (rows.length === 0) {
      throw new ServiceError("NOT_FOUND", `no such crawl '${clip(crawlId)}'`);
    }
  }

  /** Run an existence probe, refusing with `message` when it finds nothing. */
  private async assertExists(probe: SQL, message: string): Promise<void> {
    const result = await this.db.execute(probe);
    if (result.rows.length === 0) throw new ServiceError("VALIDATION", message);
  }

  /** The crawl row, matched on id AND tenant; a 404 for either miss, as `assertCrawl`. */
  private async crawlRow(tenant: TenantId, crawlId: string): Promise<typeof crawls.$inferSelect> {
    const rows = await this.db
      .select()
      .from(crawls)
      .where(and(eq(crawls.id, crawlId), eq(crawls.tenantId, tenant)))
      .limit(1);
    const row = rows[0];
    if (row === undefined) {
      throw new ServiceError("NOT_FOUND", `no such crawl '${clip(crawlId)}'`);
    }
    return row;
  }

  /**
   * The crawl row and the two counts read beside it, from ONE statement and
   * therefore one snapshot of the database.
   *
   * The subqueries are what make `rulesRunAt`, `findingsCount` and
   * `pagesScanned` describe the same instant — see `getCrawl` for what a
   * two-snapshot read would compose out of a rules run's opening transaction.
   * `count(*)` over `issues (crawl_id)` and over `pages (crawl_id)` are both
   * index-only scans; the pairing is what this costs a round trip for, and it
   * costs nothing else.
   *
   * BOTH SUBQUERIES ARE BUILT, NOT WRITTEN, and that is the fix for a live
   * defect rather than a style preference. A column interpolated into a `sql`
   * template inside the select list of a single-table select renders
   * UNQUALIFIED (a `where` clause and a joined query's projection both qualify
   * it — this one case does not), so
   * `` sql`… from ${pages} where ${pages.crawlId} = ${crawls.id}` `` came out as
   * `where "crawl_id" = "id"` — and Postgres resolves BOTH names in the inner
   * scope, against `pages.id`, so the correlated subquery correlated with
   * nothing and counted 0 on every crawl. The findings count written the same
   * way is right only by accident: `issues` has no `id` column, so `"id"` has
   * nothing to bind to inside and falls out to `crawls.id`. Add an `id` to
   * `issues` and every judged crawl would start reporting `findingsCount: 0` —
   * silently, and reading as "the site is clean". `eq()` inside a select
   * builder renders `"pages"."crawl_id" = "crawls"."id"`, which says what it
   * means and keeps the compile-error-on-rename the schema objects are here
   * for.
   */
  private async crawlRowWithCounts(
    crawlId: string,
    db: SnapshotReader = this.db,
  ): Promise<{ row: typeof crawls.$inferSelect; findingsCount: number; pagesScanned: number }> {
    const findingRows = db
      .select({ n: sql<number>`count(*)::int` })
      .from(issues)
      .where(eq(issues.crawlId, crawls.id));
    const pageRows = db
      .select({ n: sql<number>`count(*)::int` })
      .from(pages)
      .where(eq(pages.crawlId, crawls.id));

    const rows = await db
      .select({
        ...getTableColumns(crawls),
        findingsCount: sql<number>`(${findingRows})`,
        pagesScanned: sql<number>`(${pageRows})`,
      })
      .from(crawls)
      .where(eq(crawls.id, crawlId))
      .limit(1);
    const row = rows[0];
    if (row === undefined) {
      throw new ServiceError("NOT_FOUND", `no such crawl '${clip(crawlId)}'`);
    }
    const { findingsCount, pagesScanned, ...rest } = row;
    if (typeof findingsCount !== "number") {
      throw new Error(`crawlRowWithCounts: findingsCount came back as ${typeof findingsCount}, not a number`);
    }
    if (typeof pagesScanned !== "number") {
      throw new Error(`crawlRowWithCounts: pagesScanned came back as ${typeof pagesScanned}, not a number`);
    }
    return { row: rest, findingsCount, pagesScanned };
  }

  /**
   * Leases with a deadline still in the future, of either kind.
   *
   * Deliberately keyed on `lease_id is not null and leased_until > now()`
   * rather than on the row's state, because the two kinds of lease live in
   * different states: a crawl lease moves the row to `leased`, a render lease
   * leaves it at `render_pending` (see `heldRenderLeases`). "Is anyone working
   * this crawl" has to be true of both.
   */
  private async liveLeaseCount(crawlId: string, db: SnapshotReader = this.db): Promise<number> {
    const rows = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(frontier)
      .where(
        and(
          eq(frontier.crawlId, crawlId),
          isNotNull(frontier.leaseId),
          sql`${frontier.leasedUntil} > now()`,
        ),
      );
    const n = rows[0]?.n;
    if (typeof n !== "number") {
      throw new Error(`liveLeaseCount: count came back as ${typeof n}, not a number`);
    }
    return n;
  }

  /**
   * Pages this crawl recorded as `blocked`.
   *
   * A count, not a sample: what the polling shape needs is one number that can
   * be compared with the previous poll.
   *
   * THE URLS THEMSELVES ARE ONE QUERY AWAY, and now they really are: the pages
   * listing takes `fetchClass=blocked` (`listPages`), which is the filter this
   * comment used to say did not exist and ought to. Every blocked row carries
   * its `fetchReason` too — the status, the attempts and the spacing the engine
   * had escalated to — so "crawl slower" and "this site refuses us" are
   * distinguishable from the listing rather than only from a re-crawl.
   */
  private async blockedPageCount(crawlId: string, db: SnapshotReader = this.db): Promise<number> {
    const rows = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(pages)
      .where(and(eq(pages.crawlId, crawlId), eq(pages.fetchClass, "blocked")));
    const n = rows[0]?.n;
    if (typeof n !== "number") {
      throw new Error(`blockedPageCount: count came back as ${typeof n}, not a number`);
    }
    return n;
  }

  /**
   * `CrawlDetail.renderDocuments` (28c C7), derived from the pages: "kept" when
   * any page of the crawl has a rendered document on disk, "not kept" otherwise
   * (a crawl never rendered, or rendered by a worker's chain, which keeps none).
   */
  private async renderDocumentsState(crawlId: string, db: SnapshotReader = this.db): Promise<"kept" | "not kept"> {
    const rows = await db.execute<{ kept: boolean }>(sql`
      select exists (
        select 1 from pages p where p.crawl_id = ${crawlId} and p.rendered_html_path is not null
      ) as kept`);
    const kept = rows.rows[0]?.kept;
    if (typeof kept !== "boolean") {
      throw new Error(`renderDocumentsState: exists came back as ${typeof kept}, not a boolean`);
    }
    return kept ? "kept" : "not kept";
  }

  /**
   * The robots-blocked page rows (`CrawlDetail.robotsBlocked.recorded`): the
   * class AND the robots reason (`ROBOTS_BLOCKED`), so a url-policy refusal is
   * not counted as a robots.txt block.
   */
  private async robotsBlockedCount(crawlId: string, db: SnapshotReader = this.db): Promise<number> {
    const rows = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from pages p
      where p.crawl_id = ${crawlId} and ${ROBOTS_BLOCKED("p")}`);
    const n = rows.rows[0]?.n;
    if (typeof n !== "number") {
      throw new Error(`robotsBlockedCount: count came back as ${typeof n}, not a number`);
    }
    return n;
  }

}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One of the crawl config's string lists (`legacyHosts`, `sitemapUrls`) off a
 * stored config, checked rather than cast.
 *
 * Absent is `[]` and that is the honest reading: both fields are optional, and
 * a crawl started without one was told about no legacy domain and handed no
 * sitemap. A value of the wrong SHAPE is a different matter — it is a config
 * this engine did not write, and echoing `[]` for it would report "nothing was
 * configured" about a row that says otherwise (hard rule 7).
 * `parseStoredConfig` refuses the same shape for the same reason; this is the
 * read-only half of it, which does not demand the rest of the config be
 * readable in order to answer a status poll.
 */
function configStringList(config: unknown, field: string, crawlId: string): string[] {
  if (!isRecord(config)) {
    throw new ServiceError("CONFLICT", `crawl ${crawlId} has a stored config that is not an object`);
  }
  const value = config[field];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new ServiceError(
      "CONFLICT",
      `crawl ${crawlId} has a stored config.${field} that is not an array of strings`,
    );
  }
  return value as string[];
}

/**
 * The finding cap this crawl will be judged under, for `CrawlDetail`.
 *
 * Through the rules layer's own reader and resolver rather than a second copy of
 * the mapping: `runRules` reads this row with exactly these two functions, so
 * what the detail reports and what the judgement applies cannot drift. A stored
 * value of the wrong shape is a refusal rather than a guess, and it is mapped to
 * the same 409 `configStringList` raises one field along — the crawl's config is
 * unreadable, which is a state of the row rather than a fault in the request.
 */
function configFindingCap(config: unknown, crawlId: string): number | null {
  try {
    return resolveRuleCaps(storedFindingCap(config, crawlId)).listing;
  } catch (error) {
    throw new ServiceError("CONFLICT", messageOf(error));
  }
}

/**
 * `crawl_config_get`'s answer from a judgement view: the block with the
 * config's `findingCap` folded back in (absent when the config has none), and
 * every overridable threshold as the block leaves it.
 */
function crawlConfigOf(
  crawlId: string,
  view: JudgementView,
  scopeChangedAt: Date | null,
): CrawlConfigOut {
  const block = view.block ?? {};
  const effective = effectiveThresholds(view.block);
  const thresholds = Object.fromEntries(
    (Object.entries(OVERRIDABLE_THRESHOLDS) as [ThresholdName, (typeof OVERRIDABLE_THRESHOLDS)[ThresholdName]][]).map(
      ([name, row]) => [
        name,
        {
          value: effective[name],
          default: row.default,
          min: row.min,
          max: row.max,
          overridden: block.thresholds?.[name] !== undefined,
        },
      ],
    ),
  ) as Record<ThresholdName, ThresholdSetting>;
  if (!isPlainObject(view.config)) {
    throw new ServiceError("CONFLICT", `crawl ${crawlId}: stored config is not readable`);
  }
  const crawl = crawlViewOf(crawlId, view.config, scopeChangedAt);
  const wire: Record<string, { mutable: Mutability } | undefined> = CRAWL_FIELDS;
  const mutability: Record<string, Mutability> = {};
  for (const key of Object.keys(crawl)) mutability[key] = wire[key]?.mutable ?? "never";
  mutability["judgement"] = "always";
  return {
    crawlId,
    crawl,
    mutability,
    judgement: {
      ...block,
      ...(view.findingCap === undefined ? {} : { findingCap: view.findingCap }),
    },
    thresholds,
    judgedWith: view.judgedWith,
    judgementStale: view.judgementStale,
  };
}

/**
 * Whether this crawl ran the resource fetch pass, for `CrawlDetail`.
 *
 * RESOLVED, like `configFindingCap`: an absent key is the engine's default,
 * which is `true` — every crawl since the pass shipped asks, and every crawl
 * written before it also reports `true`, honestly, because nobody chose
 * otherwise (what such a crawl lacks is the rows, and `resources.seen` is where
 * that shows).
 *
 * A stored value that is neither absent nor a boolean is a 409 on the same
 * terms as `configStringList`'s: `"false"` is truthy in JavaScript, so guessing
 * would report "this crawl asked the site about its files" about a crawl that
 * did not, which is the whole failure this field exists to prevent. The crawl
 * loop refuses the same shape at `parseStoredConfig`, so a resume and a reader
 * agree.
 */
function configFetchResources(config: unknown, crawlId: string): boolean {
  if (!isRecord(config)) return true;
  const value = config["fetchResources"];
  if (value === undefined || value === null) return true;
  if (typeof value !== "boolean") {
    throw new ServiceError(
      "CONFLICT",
      `crawl ${crawlId} has a stored config.fetchResources that is not a boolean`,
    );
  }
  return value;
}

// ------------------------------------------------------- the cross-crawl diff

/**
 * The reader `compareCrawls` and `listCompareUrls` share — a transaction handle,
 * not the pool, because both run every statement of one answer in one snapshot.
 */
type Reader = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The order the caveats are presented in: the whole comparison, then the rules. */
const CAVEAT_ORDER: CompareCaveat["code"][] = [
  "ruleset-mismatch",
  "ruleset-unrecorded",
  "ruleset-mixed",
  "finding-cap-differs",
  "judgement-overrides",
  "severity-changed",
];

/** `set`, validated against the one list both transports advertise. */
function parseCompareSet(value: string): CompareSet {
  const found = COMPARE_SETS.find((s) => s === value);
  if (found === undefined) {
    throw new ServiceError(
      "VALIDATION",
      `set '${clip(value)}' is not one of: ${COMPARE_SETS.join(", ")}`,
    );
  }
  return found;
}

/** Two lists of severities, compared as sets. */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((value) => right.has(value));
}

/** The `crawl_diff` answer (Phase 29c T7). */
export interface CrawlDiff {
  /**
   * `landedOn` is the origin the crawl's start url's redirect chain ended on
   * (`landingOf`), null for a list crawl, which has no start page.
   */
  base: { crawlId: string; siteUrl: string; landedOn: string | null; rulesRunAt: string; pages: number };
  head: { crawlId: string; siteUrl: string; landedOn: string | null; rulesRunAt: string; pages: number };
  /**
   * `url` when the two crawls landed on one origin, or either is a list crawl
   * (pages paired on the exact url); `path` when they landed on two (the base's
   * urls on its landing origin read in the head's first, `src/api/crawl-diff.ts`).
   */
  matchedBy: "url" | "path";
  thresholds: DiffThresholds;
  urls: { common: number; added: number; removed: number };
  fields: CrawlDiffField[];
}

/**
 * Where one crawl landed: the origin of the last stored page of its start
 * url's redirect chain (`landingSql`), or null for a list crawl, which fetched
 * the urls it was given and has no start page. A spider crawl that stored no
 * page for its start url is a row this engine did not write (the seed is always
 * written, even when robots.txt or the policy refuses it): a loud CONFLICT,
 * never a guess from the typed address.
 */
async function landingOf(reader: Reader, crawlId: string, siteUrl: string): Promise<string | null> {
  const mode = await reader.execute<{ mode: string | null }>(
    sql`select config_jsonb->>'mode' as mode from crawls where id = ${crawlId}`,
  );
  const row = mode.rows[0];
  if (row === undefined) throw new Error(`landingOf: crawl ${crawlId} vanished inside the diff's snapshot`);
  if (row.mode === "list") return null;
  const seed = normalizeUrl(siteUrl);
  if (seed === null) {
    throw new Error(`landingOf: crawl ${crawlId}'s site URL passed comparePair but does not normalise`);
  }
  const chain = await reader.execute<{ url: string; hops: number }>(landingSql(crawlId, seed));
  const last = chain.rows[0];
  if (last === undefined) {
    throw new ServiceError(
      "CONFLICT",
      `crawl '${clip(crawlId)}' holds no page for its start URL '${clip(seed)}', so where it ` +
        `landed cannot be told and its pages cannot be matched to another crawl's`,
    );
  }
  return new URL(last.url).origin;
}

/**
 * How two crawls' pages are paired, by where each landed (`landingOf`): the
 * rebase `crawl_diff` / `crawl_diff_urls` apply to the base's page urls and
 * `crawl_compare` / `compare_urls` to the base's finding keys, and the refusal
 * when path matching would be ambiguous. Two base urls that read as one head
 * url (the base stored `http://a.example/x` AND `https://a.example/x`, say)
 * cannot both be "the" page the head's continues, and choosing one would hide
 * the other's change: a loud CONFLICT naming both, never a guess. The diff
 * checks the base's pages; the comparison checks its finding keys rule by
 * rule, since that is what it pairs. Inside the caller's snapshot, after
 * `comparePair`.
 */
async function pairingFor(
  reader: Reader,
  base: { crawlId: string; siteUrl: string },
  head: { crawlId: string; siteUrl: string },
  answer: "diff" | "compare",
): Promise<{ rebase: DiffRebase | null; baseLanding: string | null; headLanding: string | null }> {
  const baseLanding = await landingOf(reader, base.crawlId, base.siteUrl);
  const headLanding = await landingOf(reader, head.crawlId, head.siteUrl);
  const rebase = diffRebaseOf(baseLanding, headLanding);
  if (rebase === null) return { rebase, baseLanding, headLanding };
  if (answer === "diff") {
    const result = await reader.execute<{ match_url: string; urls: string[] }>(
      diffRebaseCollisionSql(base.crawlId, rebase),
    );
    const clash = result.rows[0];
    if (clash !== undefined) {
      throw pairingClash(base.crawlId, head.crawlId, rebase, `crawl '${clip(base.crawlId)}' holds`, clash, "diff");
    }
  } else {
    const result = await reader.execute<{ rule_id: string; match_url: string; urls: string[] }>(
      compareRebaseCollisionSql(base.crawlId, rebase),
    );
    const clash = result.rows[0];
    if (clash !== undefined) {
      const where = `rule '${clash.rule_id}' in crawl '${clip(base.crawlId)}' found`;
      throw pairingClash(base.crawlId, head.crawlId, rebase, where, clash, "comparison");
    }
  }
  return { rebase, baseLanding, headLanding };
}

/** `pairingFor`'s refusal: two base urls that read as one head url, named. */
function pairingClash(
  baseCrawlId: string,
  headCrawlId: string,
  rebase: DiffRebase,
  where: string,
  clash: { match_url: string; urls: string[] },
  answer: "diff" | "comparison",
): ServiceError {
  return new ServiceError(
    "CONFLICT",
    `crawls '${clip(baseCrawlId)}' and '${clip(headCrawlId)}' landed on different addresses ` +
      `(${rebase.from} and ${rebase.to}), so pages are matched on path, and ${where} ` +
      `${clash.urls.map((u) => `'${clip(u)}'`).join(" and ")}, which both match ` +
      `'${clip(clash.match_url)}': the ${answer} cannot say which one that page continues`,
  );
}

/**
 * Under a rebase, the first (rule, head-address key) that two of the base's
 * finding keys both read as, with those keys (sorted), or no row. Per rule:
 * the comparison pairs `(rule_id, key)`, so two keys collide only inside one
 * rule.
 */
function compareRebaseCollisionSql(baseCrawlId: string, rebase: DiffRebase): SQL {
  const key = sql`coalesce(i.details_jsonb->>'pageUrl', '')`;
  return sql`
    select rule_id, match_url, array_agg(k order by k) as urls
      from (select distinct i.rule_id, ${key} as k, ${rebasedUrlSql(key, rebase)} as match_url
              from issues i where i.crawl_id = ${baseCrawlId}) b
     group by rule_id, match_url
    having count(*) > 1
     order by rule_id, match_url
     limit 1`;
}

/** One side as `comparePair` reads it: the facts every pairing needs first. */
type PairSide = Omit<CompareSide, "landedOn" | "rulesetVersions" | "findingsCount">;

/**
 * Both crawls' comparison-relevant facts, and every refusal that depends on
 * them — the shared pre-flight of `compareCrawls` and `listCompareUrls`.
 *
 * ONE STATEMENT for both rows so the two sides are read in one snapshot, and
 * inside the caller's transaction so the aggregate that follows is in it too.
 * The refusal ORDER is argued in `compareCrawls`' header; it is stated here as
 * code because both entry points must refuse identically — a drill-down that
 * answered a cross-site question the summary refuses would be the whole guard
 * with a hole in it.
 */
async function comparePair(
  reader: Reader,
  tenant: TenantId,
  baseCrawlId: string,
  headCrawlId: string,
): Promise<{ base: PairSide; head: PairSide }> {
  if (baseCrawlId === headCrawlId) {
    throw new ServiceError(
      "VALIDATION",
      `baseCrawlId and headCrawlId both name '${clip(baseCrawlId)}': a crawl compared with ` +
        `itself reports every rule as persisting and every change as zero, which is not a ` +
        `fact about the site`,
    );
  }

  const result = await reader.execute<{
    id: string;
    site_url: string;
    rules_run_at: string | null;
    config_jsonb: unknown;
  // `rules_run_at` IS FORMATTED IN SQL, not parsed here. `execute` is the raw
  // driver path: drizzle's own column mapping — what turns a `timestamptz` into
  // a `Date` on a `select()` — is not in it, so the value arrives as Postgres'
  // text spelling, a space where ISO-8601 wants a T. This produces the exact
  // string `getCrawl` answers with, from the database rather than reconstructed
  // from a format JavaScript only mostly parses. `to_char` of null is null, so
  // the column still answers the judged question.
  }>(sql`
    select id,
           site_url,
           to_char(rules_run_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as rules_run_at,
           config_jsonb
      from crawls
     where id in (${baseCrawlId}, ${headCrawlId})
       and tenant_id = ${tenant}`);
  const rows = new Map(result.rows.map((row) => [row.id, row]));
  const missing = [baseCrawlId, headCrawlId].filter((id) => !rows.has(id));
  if (missing.length > 0) {
    throw new ServiceError(
      "NOT_FOUND",
      `no such crawl${missing.length > 1 ? "s" : ""} ${missing.map((id) => `'${clip(id)}'`).join(" and ")}`,
    );
  }
  const baseRow = rows.get(baseCrawlId);
  const headRow = rows.get(headCrawlId);
  if (baseRow === undefined || headRow === undefined) {
    throw new Error("comparePair: a row present in the map is absent from it");
  }

  // BEFORE the judged check. A caller who names a crawl of another site must
  // learn only that it is another site (obligation 6).
  //
  // A `site_url` that is not a URL is a 409 rather than a 500, by `getRobots`'
  // argument: every row this engine writes went through `normalizeUrl`, so it is
  // a row we did not write, and that is a state of the row rather than a fault
  // in the request. It must NEVER be read as "these are different sites" — that
  // would refuse a legitimate comparison for a reason nobody could act on.
  let baseHost: string;
  let headHost: string;
  try {
    baseHost = new URL(baseRow.site_url).hostname;
    headHost = new URL(headRow.site_url).hostname;
  } catch {
    throw new ServiceError(
      "CONFLICT",
      `one of crawls '${clip(baseCrawlId)}' and '${clip(headCrawlId)}' has a site URL that ` +
        `is not a URL, so whether they are the same site cannot be decided`,
    );
  }
  if (!sameHostFamily(baseRow.site_url, headRow.site_url)) {
    throw new ServiceError(
      "VALIDATION",
      `crawls of different sites cannot be compared: '${clip(baseCrawlId)}' crawled ` +
        `'${baseHost}' and '${clip(headCrawlId)}' crawled '${headHost}'`,
    );
  }

  const unjudged = [
    ...(baseRow.rules_run_at === null ? [baseCrawlId] : []),
    ...(headRow.rules_run_at === null ? [headCrawlId] : []),
  ];
  if (unjudged.length > 0) {
    throw new ServiceError(
      "VALIDATION",
      `${unjudged.map((id) => `'${clip(id)}'`).join(" and ")} ` +
        `${unjudged.length > 1 ? "have" : "has"} never been judged (rulesRunAt is null), so ` +
        `there is nothing to compare — run the rules over ` +
        `${unjudged.length > 1 ? "them" : "it"} first. Findings already in the table belong ` +
        `to a pass that did not complete`,
    );
  }

  const side = (
    row: { id: string; site_url: string; rules_run_at: string | null },
    config: unknown,
  ): PairSide => {
    if (row.rules_run_at === null) throw new Error("comparePair: an unjudged side survived");
    return {
      crawlId: row.id,
      siteUrl: row.site_url,
      rulesRunAt: row.rules_run_at,
      findingCap: configFindingCap(config, row.id),
    };
  };
  return { base: side(baseRow, baseRow.config_jsonb), head: side(headRow, headRow.config_jsonb) };
}

/** One row of the comparison, straight out of the one statement that builds it. */
interface CompareRuleRow extends Record<string, unknown> {
  rule_id: string;
  base_n: number;
  head_n: number;
  base_u: number;
  head_u: number;
  base_sevs: string[] | null;
  head_sevs: string[] | null;
  base_versions: string[] | null;
  head_versions: string[] | null;
  base_trunc: boolean;
  head_trunc: boolean;
  added: number;
  removed: number;
  kept: number;
}

/**
 * The whole comparison, as one statement — the set arithmetic included.
 *
 * RULE 3 IN ITS SHARPEST FORM. The alternative shape is two `select` statements
 * of URLs and a `Set` difference in JavaScript, which is O(findings) in this
 * process's memory: 17,659 rows on the reference crawl and unbounded on a 50k
 * gate crawl. Every set here is built and differenced by Postgres, and what
 * crosses into this process is one row per rule — at most the ruleset's 86.
 *
 * The `materialized` CTEs are the reason the whole thing is one pass per crawl:
 * each side's rows are read once, and everything derived from them (row count,
 * distinct-URL count, severity set, ruleset set, truncation flag) reads that one
 * materialisation instead of re-scanning `issues`. Without the keyword Postgres
 * is free to inline a CTE and scan the table again per reference.
 *
 * The `full join` is on `(rule_id, k)` and is what makes the three sets one
 * pass: a null on the base side is a URL only the head has (`new`), a null on
 * the head side is one only the base had (`resolved`), and a row with both is
 * `persisting`. The nulls are the JOIN's own — a site-level finding's key is the
 * empty string, never null — which is why the coalesce is inside the CTEs.
 *
 * ## Why each side's aggregate is three small groupings joined, not one
 *
 * The obvious spelling is one `group by rule_id` over the side's rows carrying
 * `count(*)`, `count(distinct k)` and two `array_agg(distinct …)`. It is 3.4×
 * slower on the reference pair and it scales worse, both for one reason: a
 * `distinct` aggregate makes Postgres sort the WHOLE side by `(rule_id, k)`
 * before it can group, so the 17,659-row head became a `GroupAggregate` over a
 * 2,725kB quicksort — **112 ms of a 143 ms query**. Split as below, the row
 * count and the truncation flag are a hash aggregate over the raw rows, the URL
 * count is a hash aggregate over the already-distinct key set, and the two
 * `distinct` aggregates run over `…stamp` — at most a handful of rows per rule —
 * so nothing sorts the big side at all. Measured: **143 ms → 41.8 ms**, and the
 * sort that went away is the term that would have spilled to disk on a 50k-page
 * crawl's findings table rather than merely costing milliseconds.
 *
 * `u` is computed from the key set rather than derived as `kept + added`, even
 * though the two are equal by construction. That equality is the invariant the
 * transport tests assert (`headUrls == new + persisting`), and an invariant
 * whose two sides come from one expression checks nothing.
 */
async function compareRuleRows(
  reader: Reader,
  baseCrawlId: string,
  headCrawlId: string,
  rebase: DiffRebase | null,
): Promise<CompareRuleRow[]> {
  /**
   * One side: its rows, its key set, its distinct stamps, and the aggregate.
   * The base's keys are read in the head's landing origin under a rebase
   * (`pairingFor`); the head's are its own.
   */
  const side = (prefix: string, crawlId: string, keyRebase: DiffRebase | null): SQL => {
    const raw = sql.raw(`${prefix}raw`);
    const keys = sql.raw(`${prefix}k`);
    const stamp = sql.raw(`${prefix}stamp`);
    return sql`
      ${raw} as materialized (
        select i.rule_id,
               i.severity,
               i.ruleset_version,
               ${rebasedUrlSql(sql`coalesce(i.details_jsonb->>'pageUrl', '')`, keyRebase)} as k,
               (i.details_jsonb->'truncated' is not null) as trunc
          from issues i
         where i.crawl_id = ${crawlId}),
      ${keys} as (select distinct rule_id, k from ${raw}),
      ${stamp} as (select distinct rule_id, severity, ruleset_version from ${raw}),
      ${sql.raw(prefix)} as (
        select counts.rule_id, counts.n, counts.trunc, urls.u, stamps.sevs, stamps.versions
          from (select rule_id, count(*)::int as n, bool_or(trunc) as trunc
                  from ${raw} group by rule_id) counts
          join (select rule_id, count(*)::int as u
                  from ${keys} group by rule_id) urls using (rule_id)
          join (select rule_id,
                       array_agg(distinct severity) as sevs,
                       array_agg(distinct ruleset_version) as versions
                  from ${stamp} group by rule_id) stamps using (rule_id))`;
  };

  const result = await reader.execute<CompareRuleRow>(sql`
    with ${side("b", baseCrawlId, rebase)},
         ${side("h", headCrawlId, null)},
         d as (
           select coalesce(bk.rule_id, hk.rule_id) as rule_id,
                  count(*) filter (where bk.k is null)::int as added,
                  count(*) filter (where hk.k is null)::int as removed,
                  count(*) filter (where bk.k is not null and hk.k is not null)::int as kept
             from bk full join hk on bk.rule_id = hk.rule_id and bk.k = hk.k
            group by 1),
         ids as (select rule_id from b union select rule_id from h)
    select ids.rule_id,
           coalesce(b.n, 0) as base_n,
           coalesce(h.n, 0) as head_n,
           coalesce(b.u, 0) as base_u,
           coalesce(h.u, 0) as head_u,
           b.sevs as base_sevs,
           h.sevs as head_sevs,
           b.versions as base_versions,
           h.versions as head_versions,
           coalesce(b.trunc, false) as base_trunc,
           coalesce(h.trunc, false) as head_trunc,
           coalesce(d.added, 0) as added,
           coalesce(d.removed, 0) as removed,
           coalesce(d.kept, 0) as kept
      from ids
      left join b on b.rule_id = ids.rule_id
      left join h on h.rule_id = ids.rule_id
      left join d on d.rule_id = ids.rule_id`);
  return result.rows;
}

/**
 * The ruleset versions one side's findings are stamped with, sorted and
 * deduplicated across the rules.
 *
 * The FINDINGS' stamp, never `crawls.ruleset_version`: the crawl column records
 * the ruleset at CRAWL time and the rows record the ruleset that judged them,
 * and on the reference data they differ by a whole version (a 0.6.0 crawl
 * re-judged at 0.7.0). An empty list is a judged crawl that wrote no findings —
 * nothing to read the version off.
 */
function versionsOf(rows: readonly CompareRuleRow[], side: "base" | "head"): string[] {
  const seen = new Set<string>();
  for (const row of rows) {
    for (const version of (side === "base" ? row.base_versions : row.head_versions) ?? []) {
      seen.add(version);
    }
  }
  return [...seen].sort();
}

/** How a version list reads in a caveat, empty strings included. */
function versionList(versions: readonly string[]): string {
  return versions.map((v) => (v === "" ? "(unstamped)" : v)).join(", ");
}

/**
 * The ruleset half of `comparable`, with its caveat. Returns whether the two
 * sides agree.
 *
 * Three ways to disagree, each named separately because each is a different
 * thing for a consumer to do about it: the versions differ (the counts are of
 * different questions), one side has no version at all (nothing to check), or
 * one side holds findings from more than one ruleset (a crawl judged across a
 * change, including the `""` rows written before the stamp existed).
 *
 * ## `""` IS NOT A VERSION, and this is the subtle one
 *
 * `issues.ruleset_version` defaults to the empty string, which schema.ts calls
 * "written before the stamp existed" — deliberately NOT backfilled, because a
 * version number nobody can check is a claim rather than a record. Two such
 * sides would compare `"" === ""` and come out `comparable: true` with no
 * caveat at all: the strongest possible answer, produced from the total absence
 * of evidence. It is the same shape of error as reading `findingsCount: 0` on
 * an unjudged crawl as "this site is clean" (hard rule 7), and it is worse here
 * because two unstamped crawls are exactly what an OLD pair looks like.
 *
 * So an unstamped side is `ruleset-unrecorded`, alongside the side that wrote
 * no findings at all: in both cases nothing on any row says which rules ran,
 * and the honest answer is that there is nothing to check rather than that the
 * check passed. The caveat names WHICH of the two it is per side, because the
 * remedy differs — a crawl with no findings may simply be clean, while an
 * unstamped one is old and wants re-judging.
 */
function rulesetCaveat(base: CompareSide, head: CompareSide, caveats: CompareCaveat[]): boolean {
  const mixed = [base, head].filter((side) => side.rulesetVersions.length > 1);
  if (mixed.length > 0) {
    for (const side of mixed) {
      caveats.push({
        code: "ruleset-mixed",
        message:
          `'${side.crawlId}' holds findings stamped with more than one ruleset version ` +
          `(${versionList(side.rulesetVersions)}), so no single version describes what judged ` +
          `it: re-run the rules over it before reading a change`,
      });
    }
    return false;
  }
  // Two ways for a side to record no version: it wrote no rows, or its rows
  // carry the pre-stamp empty string. `every` rather than `[0] === ""` so the
  // predicate stays true if the `mixed` guard above is ever loosened.
  const unrecorded = [base, head].filter(
    (side) => side.rulesetVersions.length === 0 || side.rulesetVersions.every((v) => v === ""),
  );
  if (unrecorded.length > 0) {
    const why = (side: CompareSide): string =>
      side.rulesetVersions.length === 0
        ? `'${side.crawlId}' wrote no findings`
        : `'${side.crawlId}' holds findings written before the ruleset stamp existed ` +
          `(${versionList(side.rulesetVersions)})`;
    caveats.push({
      code: "ruleset-unrecorded",
      message:
        `${unrecorded.map(why).join(", and ")}, so the ruleset that judged ` +
        `${unrecorded.length > 1 ? "them" : "it"} is not recorded on any row and cannot be ` +
        `checked against the other side: re-run the rules before reading a change`,
    });
    return false;
  }
  const baseVersion = base.rulesetVersions[0] ?? "";
  const headVersion = head.rulesetVersions[0] ?? "";
  if (baseVersion !== headVersion) {
    // The message states the row-comparability claim in its own words and cites
    // NOTHING OF OURS. It shipped citing `docs/gates/phase-8.md §7.2` — the
    // precedent that argument comes from, and still cited in `CrawlComparison`'s
    // own documentation above — but a caveat is a PAYLOAD string: a Talos
    // dashboard renders it to a tenant who has no such file, cannot read it, and
    // learns from it only that this engine keeps documents somewhere (Talos
    // obligation 6, the Phase 10 tenant-safety sweep). The reference belongs in
    // the code, where the reader can follow it.
    caveats.push({
      code: "ruleset-mismatch",
      message:
        `these crawls were judged by different rulesets: '${base.crawlId}' at ` +
        `${versionList([baseVersion])} and '${head.crawlId}' at ${versionList([headVersion])}. ` +
        `A rule can change what it looks for, what it calls a finding and how severely it ` +
        `reports one between versions, so a count that moved may be the ruleset moving rather ` +
        `than the site. These rows are not row-comparable: read each side as its own report ` +
        `rather than subtracting one from the other`,
    });
    return false;
  }
  return true;
}

/** The finding-cap half of `comparable`, with its caveat. */
function capCaveat(base: CompareSide, head: CompareSide, caveats: CompareCaveat[]): boolean {
  if (base.findingCap === head.findingCap) return true;
  const say = (cap: number | null): string => (cap === null ? "uncapped" : `capped at ${cap}`);
  caveats.push({
    code: "finding-cap-differs",
    message:
      `these crawls were judged under different finding caps: '${base.crawlId}' ${say(base.findingCap)} ` +
      `and '${head.crawlId}' ${say(head.findingCap)}. A listing rule stops writing rows at its ` +
      `cap, so a count that moved may be the cap moving rather than the site — the per-rule ` +
      `baseTruncated and headTruncated flags say which rules were actually cut`,
  });
  return false;
}

/**
 * The `pages` field allowlist — ONE definition, three readers.
 *
 * The listing and the export both project through this object, so a column
 * added to `pages` tomorrow reaches neither until somebody names it here. Two
 * hand-maintained copies of a projection is how one of them eventually gains a
 * column the other refuses (Talos obligation 6).
 *
 * Exported for the third reader, which reads only the KEYS:
 * `test/skills/identifier-guard` checks that every page field the skills tell an
 * agent to read is a field this projection publishes.
 */
export const PAGE_FIELDS = {
  url: pages.url,
  statusCode: pages.statusCode,
  fetchClass: pages.fetchClass,
  /**
   * Why the row has no usable body or target, when that needed saying: a URL
   * the policy refused, a dropped redirect target, a coding we could not read,
   * and — since Task 6b — a block, with the attempts it took and the per-host
   * spacing the engine had escalated to before giving up.
   *
   * Named here deliberately. `fetchClass: "blocked"` on its own cannot tell an
   * agent whether the crawl went in too fast or the site refuses us outright,
   * and that is the difference between re-crawling slower and calling the site's
   * owner. It is safe to expose by the same discipline that builds it: the
   * reason is composed from the response and the URL policy only, never from a
   * stack trace or a local path (see FetchResult.disallowedReason).
   */
  fetchReason: pages.fetchReason,
  pageType: pages.pageType,
  indexable: pages.isIndexable,
  depth: pages.depth,
  /**
   * CLICKS FROM THE HOME PAGE, beside the discovery depth above and never
   * instead of it.
   *
   * The two answer different questions and an agent needs both: `depth` is where
   * the crawler's frontier found the URL — and since every sitemap entry is
   * enqueued as a seed, a page nothing links to is recorded there at 0 —
   * while this is the shortest path a visitor could walk to it. Null is the
   * finding: no internal link path reaches the page at all.
   *
   * Named here because CHECK-31 asks for a per-bucket table (depth 0, 1, 2 …,
   * plus the unreachable pages) and the click-depth METRIC gives percentiles
   * rather than buckets. Without this column an agent could see the shape of the
   * distribution and could not name a single page in it.
   */
  clickDepth: pages.clickDepth,
  /** Link facts (29c): see `PageRow`. The raw score is deliberately not published. */
  inlinksInternal: pages.inlinksInternal,
  outlinksInternal: pages.outlinksInternal,
  outlinksExternal: pages.outlinksExternal,
  linkScore: pages.linkScore,
  /**
   * How the crawler reached this URL — seed, link, sitemap or redirect.
   *
   * Named here because it is half of the orphan cross-check: a page whose only
   * discovery was `sitemap` was never linked to from anywhere the crawl walked,
   * and `links.orphan`'s finding is checkable against the page list only if the
   * list says so. It is a fact about our own walk, not about the visitor's site,
   * and it is written by the crawl loop's four `enqueue` call sites.
   */
  discoveredVia: pages.discoveredVia,
  /**
   * Every word of visible text the HTML carried.
   *
   * SEMANTICS: template content is NOT counted (Phase 7); rows written before
   * that change counted it, and carry the old meaning. See `pages.word_count`.
   */
  wordCount: pages.wordCount,
  /**
   * The same count minus the words the page's own MARKUP says are not shown —
   * `hidden`, inline `display:none`, a closed `<dialog>`, a closed `<details>`'
   * body. Always <= `wordCount`, and the number `content.soft-404`'s length
   * ceiling is applied to. (`content.thin` judged on it between Phase 7 and
   * Phase 19 §11 and now judges on the page's MAIN-content count, which its
   * finding carries as `mainWords`.)
   *
   * BOTH COLUMNS, SIDE BY SIDE, deliberately. The surface used to publish only
   * `wordCount`, which on a page that hides half its markup is a number nobody
   * can see on the page — an agent reading the page list was quoting the
   * inflated figure. It is still here because it is what the HTML carries, and
   * the gap between the two is evidence about the page rather than an error in
   * either.
   *
   * NULL IS A GATE, not a zero: it means no Phase-7-or-later analyzer wrote the
   * row, so the correction was never computed. A page the analyzer never ran on
   * at all — a PDF, a 404 — is null in both columns, which is a different fact.
   */
  renderableWordCount: pages.renderableWordCount,
  rendered: pages.rendered,
  renderedWordCount: pages.renderedWordCount,
  /**
   * THE OTHER HALF OF `content.csr-dependent`'s COMPARISON (P8-T1), and the
   * reason it is on the wire at all.
   *
   * `renderedWordCount` above is the browser's `innerText`; this is the crawl's
   * own analyzer run over the serialised post-JavaScript DOM, so it and
   * `renderableWordCount` are two readings by ONE instrument and the rule
   * subtracts them. Publishing it is not decoration: the audit skill tells an
   * agent to check that a diff rule COULD have fired before recording its
   * silence as a PASS, and that check is exactly "read these two columns on the
   * rendered pages". Without it the instruction is unfollowable and the Phase 7
   * disposition (CHECK-01 recorded as a SKIP with the arithmetic in the notes)
   * could not have been reached from the surface.
   *
   * Null on a page nobody rendered, and on every page of a crawl rendered
   * before Phase 8 — which is a crawl `content.csr-dependent` refuses outright
   * rather than judges.
   */
  renderedRenderableWordCount: pages.renderedRenderableWordCount,
  renderError: pages.renderError,
  /**
   * WHEN THE FIRST OBSERVATION WAS TAKEN — the timestamp the page writer stamps
   * on every row (migration 0016). Null only on a row written before it.
   *
   * Named here because it is the other end of the recheck's gap: the second
   * observation's `recheckAt` beside it is what says how long the site had to
   * recover, and a gap nobody can compute is a claim nobody can check.
   */
  fetchedAt: pages.fetchedAt,
  /**
   * THE SECOND OBSERVATION, in the same `fetchClass` vocabulary as the first —
   * the 5xx re-verification pass's answer for this page (Phase 17).
   *
   * The projection is documented as deliberately slim, so this is a decision
   * rather than a drift: the recheck is the ONLY mechanism on this surface that
   * turns a `critical` into a `warning` (`http.server-error` becomes
   * `http.server-error-transient` when the second look got a non-5xx answer),
   * and an agent that cannot see the second observation cannot check the
   * engine's arithmetic before quoting it to a client.
   *
   * NULL MEANS NOBODY ASKED, and it never means "it was fine": the pass only
   * ever asks about a row whose FIRST fetch was `server_error`, so it is null on
   * every healthy page of every crawl. `recheckReason` beside it separates "the
   * pass never reached this row" (both null) from "the pass declined to ask, and
   * says why" (a reason with a null class).
   *
   * Tenant-safe by the same construction as `fetchReason`: composed from the
   * response and the URL policy, never from a stack trace or a local path.
   */
  recheckFetchClass: pages.recheckFetchClass,
  /** The status the second look got, or null when there was no response. */
  recheckStatusCode: pages.recheckStatusCode,
  /**
   * Why, in the fetch layer's own words — `fetchReason`'s twin for the second
   * observation, null on a recheck that simply worked, and the column that
   * carries the pass's own `recheck-cap` on a row it never got to.
   */
  recheckReason: pages.recheckReason,
  /**
   * When the pass SETTLED this row. Moves with `recheckFetchClass`: both null or
   * both non-null, over the whole table.
   */
  recheckAt: pages.recheckAt,
} as const;

const SEVERITIES: readonly Severity[] = ["critical", "warning", "info"];

/** A severity the ruleset can actually produce, or a 400 naming the field. */
function parseSeverity(value: string): string {
  if (!(SEVERITIES as readonly string[]).includes(value)) {
    throw new ServiceError(
      "VALIDATION",
      `severity '${clip(value)}' is not a severity (one of: ${SEVERITIES.join(", ")})`,
    );
  }
  return value;
}

/**
 * What an export was asked for — the two formats' vocabularies, kept apart.
 *
 * `dataset` belongs to `jsonl.gz` and `view` belongs to `csv`, and mixing them
 * is refused rather than resolved. A caller who wrote `format=csv&dataset=pages`
 * was thinking of one thing and asking for another; answering the half we
 * understood would hand them a file that is not the one they meant, with a 200
 * on it. The same argument as `checkQuery`'s unknown-parameter refusal.
 *
 * The rule id is validated through `findingRule`, so the two refusals that
 * matter arrive in the caller's words: a rule this ruleset does not define, and
 * a METRIC rule, which writes no findings at all — a header with no rows under
 * it would read as "this rule found nothing".
 */
function parseExportRequest(
  opts: { dataset?: string; format?: string; view?: string; ruleId?: string; metricId?: string },
  findingRule: (field: string, id: string) => AnyRule,
): ExportRequest {
  const format = parseFormat(opts.format);

  if (format === "jsonl.gz") {
    for (const [field, value] of [
      ["view", opts.view],
      ["ruleId", opts.ruleId],
      ["metricId", opts.metricId],
    ] as const) {
      if (value !== undefined) {
        throw new ServiceError(
          "VALIDATION",
          `'${field}' belongs to the CSV export: ask for format=csv, or drop it and ` +
            `name a dataset (one of: ${EXPORT_DATASETS.join(", ")})`,
        );
      }
    }
    return { format, dataset: parseDataset(opts.dataset) };
  }

  if (opts.dataset !== undefined) {
    throw new ServiceError(
      "VALIDATION",
      "'dataset' belongs to the jsonl.gz export; the CSV export takes a 'view' " +
        `(one of: ${CSV_VIEWS.join(", ")})`,
    );
  }

  const view = parseCsvView(opts.view);

  // THE ONE VIEW THAT IS NOT A KEYSET READ, and the one that takes a metric
  // rather than a rule. Its subject is required for `issue_urls`' reason: the
  // view IS one metric's table, and there is no such thing as all of them.
  if (view === "metric_table") {
    if (opts.ruleId !== undefined) {
      throw new ServiceError(
        "VALIDATION",
        "'ruleId' narrows the issue_urls view; the metric_table view is one METRIC's table " +
          "and takes a 'metricId'",
      );
    }
    if (opts.metricId === undefined || opts.metricId === "") {
      throw new ServiceError(
        "VALIDATION",
        "view 'metric_table' is one metric's table and needs a 'metricId' — rules_catalog " +
          "names the metrics this engine measures",
      );
    }
    return { format, view, ruleId: null, metricId: opts.metricId };
  }
  if (view === "issues_overview") {
    if (opts.ruleId !== undefined || opts.metricId !== undefined) {
      throw new ServiceError(
        "VALIDATION",
        "the issues_overview view is one row per rule over the whole crawl; it takes no " +
          "'ruleId' or 'metricId'",
      );
    }
    return { format, view, ruleId: null, metricId: null };
  }
  if (view === "crawl_overview") {
    if (opts.ruleId !== undefined || opts.metricId !== undefined) {
      throw new ServiceError(
        "VALIDATION",
        "the crawl_overview view is the whole crawl's overview sections; it takes no " +
          "'ruleId' or 'metricId'",
      );
    }
    return { format, view, ruleId: null, metricId: null };
  }
  if (opts.metricId !== undefined) {
    throw new ServiceError(
      "VALIDATION",
      `'metricId' names the metric_table view's subject; view '${view}' is not about one metric`,
    );
  }

  const needsRuleId = CSV_VIEW_DEFS[view].needsRuleId;
  if (needsRuleId && (opts.ruleId === undefined || opts.ruleId === "")) {
    throw new ServiceError(
      "VALIDATION",
      `view '${view}' is one rule's findings and needs a 'ruleId' — issues_list names ` +
        "the rules this crawl has findings for",
    );
  }
  if (!needsRuleId && opts.ruleId !== undefined) {
    throw new ServiceError(
      "VALIDATION",
      `'ruleId' narrows the issue_urls view; view '${view}' is not about one rule`,
    );
  }
  if (opts.ruleId !== undefined) findingRule("ruleId", opts.ruleId);
  return { format, view, ruleId: opts.ruleId ?? null, metricId: null };
}

/** The export format, defaulting to the one that shipped first. */
function parseFormat(value: string | undefined): ExportFormat {
  if (value === undefined) return "jsonl.gz";
  if (!(EXPORT_FORMATS as readonly string[]).includes(value)) {
    throw new ServiceError(
      "VALIDATION",
      `format '${clip(value)}' is not an export format (one of: ${EXPORT_FORMATS.join(", ")})`,
    );
  }
  return value as ExportFormat;
}

/** The CSV view, defaulting to the one an audit is usually after. */
function parseCsvView(value: string | undefined): CsvViewName {
  if (value === undefined) return "issues";
  if (!(CSV_VIEWS as readonly string[]).includes(value)) {
    throw new ServiceError(
      "VALIDATION",
      `view '${clip(value)}' is not an export view (one of: ${CSV_VIEWS.join(", ")})`,
    );
  }
  return value as CsvViewName;
}

/** The export dataset, defaulting to the one an audit is usually after. */
function parseDataset(value: string | undefined): ExportDataset {
  if (value === undefined) return "issues";
  if (!(EXPORT_DATASETS as readonly string[]).includes(value)) {
    throw new ServiceError(
      "VALIDATION",
      `dataset '${clip(value)}' is not an export dataset (one of: ${EXPORT_DATASETS.join(", ")})`,
    );
  }
  return value as ExportDataset;
}

/**
 * A crawl id as a filename component.
 *
 * The id reaches the export from the request path. It has already been matched
 * against a `crawls` row, so it is not attacker-chosen in practice — and it is
 * still slugged, because "the database vouches for it" is a property of today's
 * ids rather than of the filesystem. The caller of `exportCrawl` checks the
 * resulting path stays inside the export directory as well; neither check is
 * load-bearing alone.
 */
export function slug(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\.+/, "_");
  return cleaned.length > 80 ? cleaned.slice(0, 80) : cleaned;
}

/**
 * Lock the crawl row for the rest of the caller's transaction. A job inserted
 * for the crawl takes a key-share lock on the row (its foreign key), and only
 * FOR UPDATE conflicts with key share — FOR NO KEY UPDATE lets the insert
 * through (PR #30 review). Under FOR UPDATE that insert waits for this
 * transaction, and an insert already in flight is waited for here: so a busy
 * check read after it holds until the commit — no render pass or rules run can
 * take the crawl in between. As `deleteCrawl` and `setCrawlConfig` lock.
 */
async function lockCrawlRow(tx: Writer, crawlId: string): Promise<void> {
  await tx.select({ id: crawls.id }).from(crawls).where(eq(crawls.id, crawlId)).for("update");
}

/** The lifecycle refusals of `deleteCrawl`: a live crawl, or one with a request pending. */
function refuseDeleteWhile(crawlId: string, status: string, pending: ControlRequest | null): void {
  if (status === "queued" || status === "running") {
    throw new ServiceError(
      "CONFLICT",
      `crawl ${crawlId} is ${status}: pause or cancel it, wait until it has stopped, then delete it`,
    );
  }
  if (pending !== null) {
    throw new ServiceError(
      "CONFLICT",
      `crawl ${crawlId} has a ${pending} request pending: wait for it to be acted on, then delete it`,
    );
  }
}

/** Evidence as stored, or a refusal — never a `{}` standing in for a row. */
function asEvidence(value: unknown, crawlId: string, ruleId: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ServiceError(
      "CONFLICT",
      `crawl ${crawlId} holds a finding for '${clip(ruleId)}' whose evidence is not an ` +
        `object: re-run the rules over this crawl`,
    );
  }
  return value as Record<string, unknown>;
}

/** A config number that must be a positive whole number, refused naming its field. */
function assertPositiveWhole(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive whole number, got ${String(value)}`);
  }
}

function push(index: Map<string, string[]>, key: string, value: string): void {
  const existing = index.get(key);
  if (existing === undefined) index.set(key, [value]);
  else existing.push(value);
}

/** The crawls listing's cursor: an exact timestamp and an id. */
function decodeCrawlCursor(cursor: string): { startedAt: string; id: string } {
  const [startedAt, id] = decodeCursor(cursor, 2);
  if (id === "" || Number.isNaN(Date.parse(startedAt))) {
    throw new ServiceError("VALIDATION", "cursor is not a cursor this server issued");
  }
  return { startedAt, id };
}

/** The issues listing's cursor: a severity rank and a rule id. */
function decodeIssueCursor(cursor: string): { rank: number; ruleId: string } {
  const [rank, ruleId] = decodeCursor(cursor, 2);
  const parsed = Number(rank);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 3 || ruleId === "") {
    throw new ServiceError("VALIDATION", "cursor is not a cursor this server issued");
  }
  return { rank: parsed, ruleId };
}

/** A refusal a check answered, thrown as the `ServiceError` its code maps to. */
function throwIfRefused(refusal: ConfigError | null): void {
  if (refusal !== null) throw new ServiceError(serviceCodeOf(refusal.code), refusal.message);
}

/**
 * The field a crawl-loop range check is about, read off the start of its
 * message (`CrawlConfig.maxPages must be …`, `renderBudgetPct must be …`), or
 * "" — the effective config as a whole — when the message names no field.
 */
function loopCheckPath(message: string): string {
  const named = /^(?:CrawlConfig\.)?([A-Za-z]+)\b/.exec(message)?.[1];
  return named !== undefined && Object.hasOwn(CRAWL_FIELDS, named) ? named : "";
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The refusal a crawl_pause / crawl_cancel answers on a settled crawl, naming
 * its status. A status this engine never writes is not a refusal but a defect
 * of ours, and throws as one.
 */
function settledRefusal(crawlId: string, status: string, target: "paused" | "cancelled"): Error {
  if (status === "finished" || status === "failed" || status === "cancelled") {
    // The statuses each command accepts, named per target: a pause takes a
    // queued or running crawl, a cancel a paused one too.
    const accepted = target === "paused" ? "a queued or running" : "a queued, running or paused";
    return new ServiceError(
      "CONFLICT",
      `crawl ${crawlId} is '${status}': only ${accepted} crawl can be ${target}`,
    );
  }
  return new Error(`crawl ${crawlId} has status ${JSON.stringify(status)}, which this engine never writes`);
}

/** A control command's compare-and-swap found the row moved under it. */
function changedState(crawlId: string, status: string, verb: "pause" | "cancel"): ServiceError {
  return new ServiceError(
    "CONFLICT",
    `crawl ${crawlId} changed state while this ${verb} was being applied — it was ` +
      `'${status}' when the call began and something else has moved it since. ` +
      `Nothing was changed; read crawl_status and try again`,
  );
}

/**
 * Read a control command's compare-and-swap. Zero rows is `changedState`; a
 * missing row count means nobody knows whether the write landed, which is a
 * defect rather than a refusal (`resumeCrawl`'s reading of its own CAS).
 */
function requireMoved(
  result: { rowCount: number | null },
  crawlId: string,
  status: string,
  verb: "pause" | "cancel",
): void {
  if (result.rowCount === null) {
    throw new Error(
      `${verb}Crawl: the update of crawl ${crawlId} reported no row count, so whether ` +
        `the ${verb} was applied is unknown`,
    );
  }
  if (result.rowCount === 0) throw changedState(crawlId, status, verb);
}

/**
 * The refusal a settled crawl with nothing owed comes back with.
 *
 * It NAMES EVERY PLACE THAT WAS LOOKED, with its number, and that is the whole
 * design of the sentence. "Nothing to resume" on its own is unfalsifiable: the
 * caller cannot tell it from a bug in the check, and the one thing they want to
 * know — was the resource pass counted? — is exactly what a short refusal hides.
 * Three zeroes and the places they came from is a sentence an operator can argue
 * with (hard rule 7).
 *
 * The two conditional clauses are the two ways "zero" means something other than
 * "asked and answered": a crawl with the resource pass switched off has null
 * `fetch_class` rows that are a decision rather than owed work, and a crawl with
 * `render_pending` rows has visible unfinished work that belongs to a different
 * tool. Both would otherwise send a reader looking for a defect.
 */
function nothingToResume(crawlId: string, status: string, work: OwedWork): string {
  const parts = [
    `crawl ${crawlId} is '${status}' and has nothing left to resume: ` +
      `${work.pending} pending frontier row(s), ${work.expired} whose lease has expired, ` +
      `${work.resources} resource row(s) still unasked`,
  ];
  if (work.resourcesOff) {
    parts.push(
      `this crawl was configured with fetchResources: false, so its unfetched resource ` +
        `rows carry that decision and a resume would not ask about them`,
    );
  }
  if (work.renderPending > 0) {
    parts.push(
      `${work.renderPending} page(s) are render_pending — already crawled, awaiting the ` +
        `render pass, which is crawl_render's work and not a resume's`,
    );
  }
  parts.push(
    `a crawl that finished what it was asked to do is re-run as a new crawl, not continued`,
  );
  return parts.join(". ");
}
