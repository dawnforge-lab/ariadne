/**
 * The MCP transport: thirty-eight tools over the same service layer the HTTP
 * routes use. Twelve of them change something (`crawl_start`, `crawl_resume`,
 * `crawl_pause`, `crawl_cancel`, `crawl_delete`, `crawl_render`, `crawl_rules`,
 * `crawl_mark_failed`, `crawl_config_set`, `schedule_create`, `schedule_update`,
 * `schedule_delete`); every other one only reads.
 *
 * This is a SECOND TRANSPORT, not a second API. Every tool below is a schema, a
 * description written for an agent, and one call into `ApiService` — there is no
 * SQL in this file, no policy decision, and no copy of a rule's title. When a
 * filter's vocabulary changes in the service, it changes here for free, because
 * the refusal that names the accepted values comes from there.
 *
 * ## Trust model, stated rather than implied
 *
 * **HTTP is token-trust; MCP is process-trust.** `src/api/http.ts` authenticates
 * a network caller with a bearer token because anyone who can reach the port can
 * try. An MCP client on stdio does not reach a port: it either started this
 * process or was handed its pipes, so it is already inside the boundary the
 * token defends. Asking it for a credential this process itself printed would be
 * theatre. See `loadMcpConfig` for the boot-time half of the same argument, and
 * for what changes if this server is ever mounted on a network transport.
 *
 * **One tenant per process.** Process trust says who may ask; the tenant says
 * whose crawls they may ask about. It is fixed at boot (`config.tenant`, from
 * `ARIADNE_TENANT`) and every crawl-facing tool calls the service with it, so a
 * crawl of another tenant answers exactly like a crawl that does not exist.
 *
 * **The allowlist binds BOTH transports, and it binds them in one place.**
 * `ApiService.startCrawl` checks `allowedDomains` before it spends a URL-policy
 * verdict on the seed, and `checkLegacyHosts` checks every extra host the probe
 * would reach. Neither check is re-implemented here: an agent on stdio is
 * trusted to *ask*, and is no more entitled to point a branded crawler at an
 * arbitrary host than a token holder is (Talos obligation 2). An empty allowlist
 * refuses every crawl trigger and answers every query, exactly as over HTTP.
 *
 * **`crawlDefaults` stays code-level.** `allowPrivate` is not a tool argument at
 * any value: `crawl_start`'s input schema IS the crawl-start body schema
 * (src/api/config-schema.ts), which refuses it by name and with the reason
 * before the handler runs, and the handler passes what survives to the same
 * `startCrawl` the HTTP route calls — which parses it with that schema again.
 * A tool schema is a wire like any other.
 *
 * ## What a tool answers with
 *
 * One text content block holding compact JSON, and nothing else — no prose
 * wrapper, no markdown, no "Here are your results". The consumer is a program
 * that will `JSON.parse` it.
 *
 *  - **Success:** the service's own value, verbatim (`{items, nextCursor}` for
 *    every listing, an object for everything else).
 *  - **A refusal the caller can act on:** `isError: true` and
 *    `{"error": "<the service's message>"}` — the same body the HTTP transport
 *    puts behind a 400/403/404/409, because it is the same sentence.
 *  - **A defect of ours:** `isError: true` and
 *    `{"error": "internal error", "correlationId": "<uuid>"}`. The stack goes to
 *    the log under that id and nowhere else (Talos obligation 6). This is the
 *    tenant-safe discipline `http.ts` applies to a 500, applied to a tool.
 *  - **Arguments that do not fit the tool's schema** are refused by the SDK
 *    before the handler runs, as a tool error whose text is the validator's
 *    message naming the offending field. It is not the `{error}` JSON shape —
 *    it comes from the protocol layer, not from us — and it is still an
 *    `isError` result rather than a silent coercion, which is the property that
 *    matters: an agent that misspells `severity` is told, not handed an
 *    unfiltered listing to read as "these are the critical findings".
 */
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { Db } from "../db/client.js";
import { FETCH_CLASSES } from "../crawl/fetch-page.js";
import { DISCOVERED_VIA } from "../crawl/frontier.js";
import { RENDER_PASS_EVIDENCE } from "../rules/metric/render-metrics.js";
import { METRIC_SCOPES } from "../rules/registry/types.js";
import type { McpServerConfig } from "./config.js";
import { credentialInputSchemas } from "./config-schema.js";
import { ANCHORS_TOP_N } from "./anchors.js";
import { DIFF_FIELD_NAMES, DIFF_STATES, DIFF_THRESHOLD_SPECS, DIFF_URL_SETS } from "./crawl-diff.js";
import { CSV_VIEWS, EXPORT_FORMATS } from "./csv.js";
import { strictInput } from "./mcp-input.js";
import { STRUCTURED_DATA_FORMATS, STRUCTURED_DATA_PROBLEMS } from "./structured-data.js";
import {
  ApiService,
  COMPARE_SETS,
  EXPORT_DATASETS,
  PAGE_SIZE_DEFAULT,
  PAGE_SIZE_MAX,
  ServiceError,
  type ServiceErrorCode,
} from "./service.js";
import { refusalBody } from "./errors.js";

/** The metric scopes, as a tool description says them. */
const METRIC_SCOPES_HINT = METRIC_SCOPES.join(" | ");
/** The two closed page vocabularies, from the crawl layer that writes them. */
const FETCH_CLASS_HINT = FETCH_CLASSES.join(" | ");
const DISCOVERED_VIA_HINT = DISCOVERED_VIA.join(" | ");

/**
 * The tools this server advertises, as one list.
 *
 * It exists because the names are an INTERFACE the skills quote by hand
 * (`skills/**` tells an agent to call `crawl_status`, and nothing but a reader's
 * memory connected that sentence to this file). `test/skills/identifier-guard`
 * checks the documentation against this list; a tool renamed here fails there.
 *
 * Both directions are held: `named` types each registration against this list,
 * so a tool registered under a name the list does not carry fails to compile,
 * and `createMcpServer` throws if the list names a tool nobody registered.
 */
export const TOOL_NAMES = [
  "crawl_start",
  "crawl_status",
  "crawl_list",
  "crawl_mark_failed",
  "crawl_resume",
  "crawl_pause",
  "crawl_cancel",
  "crawl_delete",
  "crawl_render",
  "crawl_rules",
  "crawl_config_get",
  "crawl_config_set",
  "crawl_history",
  "schedule_create",
  "schedule_list",
  "schedule_get",
  "schedule_update",
  "schedule_delete",
  "schedule_history",
  "config_schema",
  "config_validate",
  "robots_get",
  "issues_list",
  "issues_overview",
  "crawl_overview",
  "issue_urls",
  "issue_inlinks",
  "metrics_get",
  "metric_table",
  "pages_query",
  "structured_data",
  "anchors_by_target",
  "export_crawl",
  "rules_catalog",
  "crawl_compare",
  "compare_urls",
  "crawl_diff",
  "crawl_diff_urls",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export interface CreateMcpServerOpts {
  db: Db;
  /**
   * The same policy an HTTP server is built with, plus the one tenant this
   * server acts for (see the module header). There is no default tenant.
   */
  config: McpServerConfig;
}

export interface AriadneMcpServer {
  /** The shared query/command layer. The HTTP transport mounts the same one. */
  service: ApiService;
  server: McpServer;
  /** Attach to a transport (stdio in production, in-memory in the tests). */
  connect(transport: Transport): Promise<void>;
  /** Close the protocol, then stop the crawl queue. */
  close(): Promise<void>;
}

/**
 * How an agent is told to use this server before it reads a single tool
 * description.
 *
 * Kept short and factual: the order of operations, the one pagination shape and
 * the one thing that is a policy rather than a bug (the allowlist). Everything
 * else belongs on the tool that owns it.
 */
const INSTRUCTIONS = `Ariadne is a crawl-and-audit engine. It produces FACTS — crawled pages, rule
findings, measured metrics — and leaves the judgement to you.

The order of operations is fixed by what the evidence means:
  1. crawl_start   accepts a crawl and returns a crawl id immediately. It is
                   queued, not finished; one crawl runs at a time per server.
  2. crawl_status  polls it. Poll until status is no longer 'queued'/'running'.
                   crawl_pause stops a crawl resumably and crawl_cancel stops
                   it for good. A 'paused' crawl — yours, or a server that shut
                   down mid-run — is continued with crawl_resume, which is the
                   same crawl and not a new one. 'cancelled' is final.
  3. crawl_render  (optional) re-fetches some pages in a real browser, so
                   client-side-rendered content is measured rather than guessed.
                   Either the engine picks them or you name them with 'urls'.
                   Run it BEFORE the rules if you want rendered evidence judged.
  4. crawl_rules   runs every rule over the finished crawl and writes the
                   findings. Refused while the crawl is still moving.
  5. issues_list / issue_urls / metrics_get / pages_query read the results.
                   anchors_by_target reads which anchor texts link to each page.
                   robots_get reads the robots.txt the crawl obeyed.
                   rules_catalog reads the checklist itself — every rule and,
                   with a crawlId, whether it fired on that crawl (including the
                   ones that found nothing, which no findings listing can name).
  6. crawl_compare compares two judged crawls of ONE site and says what appeared,
                   what went away and what is still there; compare_urls lists the
                   URLs behind any of those counts. crawl_list with a siteUrl is
                   how you find the pair. Read the comparison's 'comparable' flag
                   and its caveats before quoting a change: two crawls judged by
                   different rulesets, or under different finding caps, produce
                   different counts for reasons that are not the site.
                   crawl_diff compares the same pair page by page: how many
                   pages changed each stored field (status, title, word count,
                   inlinks, link score, ...), and how many could not be
                   compared, which is not the same as unchanged.
                   crawl_diff_urls lists the URLs behind any of those counts,
                   with the value on each side.

An empty findings or metrics answer is only 'nothing found' on a crawl that was
judged. crawl_status's rulesRunAt is the check: a timestamp means a rules pass
completed, null means none is on record.

Every listing answers {items, nextCursor}. Pass nextCursor back as 'cursor',
with the SAME filters, to get the next page; nextCursor null means the listing
ended. Never assume a page is the whole answer.

Crawl targets are restricted to an operator-configured allowlist. A refused
host is policy, not a fault: ask the operator to add the domain rather than
retrying or trying a different spelling of the host.`;

/**
 * Build the MCP server. Nothing is fetched, opened or listened to until
 * `connect` is given a transport.
 */
export function createMcpServer({ db, config }: CreateMcpServerOpts): AriadneMcpServer {
  const service = new ApiService(db, config);
  const tenant = config.tenant;
  const log = config.log ?? ((line: string) => console.error(line));
  const server = new McpServer(
    { name: "ariadne", version: "0.0.1" },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );

  /**
   * The one place a tool's answer is shaped, and the one place an error stops.
   *
   * Every handler is `() => service.something()`; the mapping from a thrown
   * `ServiceError` to a tool error, and from anything else to a correlation id,
   * lives here so no tool can forget it (the `http.ts` handler's catch, in the
   * shape MCP calls a result).
   */
  const run = async (tool: string, fn: () => Promise<unknown>): Promise<CallToolResult> => {
    try {
      return json(await fn());
    } catch (error) {
      if (error instanceof ServiceError) {
        return jsonError(refusalBody(error));
      }
      const correlationId = randomUUID();
      log(`mcp: internal error ${correlationId} ${tool} — ${stackOf(error)}`);
      return jsonError({ error: "internal error", correlationId });
    }
  };

  /** A tool's name, checked against `TOOL_NAMES` and recorded as registered. */
  const registered = new Set<ToolName>();
  const named = (name: ToolName): ToolName => {
    registered.add(name);
    return name;
  };

  // ------------------------------------------------------------------- crawls

  server.registerTool(
    named("crawl_start"),
    {
      title: "Start a crawl",
      description:
        "Accept a new crawl of a site and return its id immediately. The crawl is " +
        "QUEUED, not finished: poll crawl_status until its status is no longer " +
        "'queued' or 'running'. Answers {crawlId, status, queuePosition}; " +
        "queuePosition 0 means it is starting now.\n\n" +
        "PREREQUISITE: siteUrl's host must be on this server's crawl allowlist, " +
        "which the operator configures (ARIADNE_ALLOWED_DOMAINS). A host that is " +
        "not on it is refused, and so is every legacyHosts entry that is not on " +
        "it — the host probe fetches those before it has read anybody's " +
        "robots.txt. An empty allowlist refuses every crawl while leaving the " +
        "query tools working. Retrying, or spelling the host differently, will " +
        "not help; ask the operator.\n\n" +
        "Politeness is not optional and not a tuning knob for speed: robots.txt " +
        "and its crawl-delay are honoured, the user agent is branded, and " +
        "perHostDelayMs has a floor of 250ms — below it the crawl is refused, " +
        "not slowed. Leave the pacing fields alone unless the site's owner has " +
        "asked for something specific.\n\n" +
        "judgement sets how this crawl is JUDGED from the start — the same block " +
        "crawl_config_set changes later (see there for its shape). It is checked " +
        "against the ruleset before the crawl is accepted.\n\n" +
        "LIST MODE. mode 'list' with urls (1 to 10,000, all on siteUrl's own site: its " +
        "host or the www/apex twin, http or https) fetches exactly those URLs at depth 0, " +
        "follows their redirects (within maxRedirectHops) so each ends in a classified " +
        "row, records links without following them, obeys robots.txt and reads no " +
        "sitemap unless sitemapUrls is given. Beside the list it also requests the " +
        "host probe (the site root on up to four spellings; probeHosts: false turns " +
        "it off) and the known-404 probe (one random path), and the 5xx recheck, the " +
        "resource pass and the render pass run as configured — on a fragile site, " +
        "turn off what it should not see. maxPages defaults to twice the distinct " +
        "list. The answer adds listUrlCount and listDuplicates (two spellings of one URL " +
        "are collapsed and counted). Rules that need the whole site do not run on a list " +
        "crawl: the crawl.list-mode finding names them (notMeasured) and the target " +
        "checks judged only against what the list fetched (partiallyMeasured) — their " +
        "silence is 'not measured', never 'clean'. Use it to check a known set of pages, " +
        "not to audit a site.\n\n" +
        "SCOPE. exclude and include are URL patterns matched against the whole URL, '*' " +
        "for any run of characters ('*/cart*', 'https://example.com/blog/*'), anchored " +
        "at the URL's first character — a path rule needs its leading '*' ('/cart*' " +
        "can never match and is refused); exclude " +
        "wins, and a non-empty include admits only what matches. A refused URL is " +
        "recorded as a page row of fetch class 'excluded' naming the pattern, never " +
        "fetched; past the shared never-requested budget it is counted in " +
        "crawl_status.excludedDropped. A seed or listed URL the scope refuses, and a " +
        "pattern that can never match (a path with no leading '*', a host that is not " +
        "this site's, http:// on an https site), are refused at start and by " +
        "crawl_config_set.\n\n" +
        "CREDENTIALS. requestHeaders, httpAuth (Basic) and cookies reach only the site's " +
        "own hosts (never a CDN or another host, never https credentials over http), " +
        "are stored only encrypted (for the crawl's resumes and renders, across server " +
        "restarts) — never logged or answered — and are deleted on cancel and delete. If " +
        "the stored copy cannot be read, crawl_resume / crawl_render refuse with code " +
        "CREDENTIALS_REQUIRED until they are sent again there. They cannot change the " +
        "user agent, the pacing floor or robots.txt.\n\n" +
        "IDENTITY. userAgentPreset (ariadne, googlebot-smartphone, googlebot-desktop, " +
        "bingbot-desktop, bingbot-mobile) sets both the User-Agent header and the robots.txt token the site's " +
        "groups are matched with; a custom userAgent derives its token (set " +
        "robotsUserAgent when its derived token is 'mozilla', any case; robotsUserAgent alone, without " +
        "a custom userAgent, is refused). The default stays AriadneBot. " +
        "A spoofed bot identity fails any site that verifies bots by IP address or " +
        "reverse DNS (Cloudflare, most CDNs): a preset only helps on a site that " +
        "filters by user-agent alone, and it never bypasses a challenge.",
      // The crawl-start body schema itself: one declaration for both
      // transports, so an argument this refuses is a body POST /crawls refuses.
      inputSchema: service.startBodySchema(),
    },
    async (args) => run("crawl_start", () => service.startCrawl(tenant, args)),
  );

  server.registerTool(
    named("crawl_status"),
    {
      title: "Crawl status",
      description:
        "One crawl in full: status, siteUrl, timings, pagesCrawled, the frontier " +
        "counts (queued/leased/done/failed), the ruleset version it was judged " +
        "with, failureReason, queuePosition, job, liveLeases, blockedPages, robotsBlocked, " +
        "hostSpacingMs, throttle, platform, platformProfile, " +
        "legacyHosts, sitemapUrls, findingCap, rulesRunAt, judgementStale, " +
        "findingsCount, pagesScanned, fetchResources, resources and recheck.\n\n" +
        "WHY A FAILED CRAWL FAILED: failureReason, one sentence, and null on " +
        "every crawl that is not 'failed'. It is the difference between 'failed' " +
        "as a dead end and 'failed' as something you can act on — a crawl refused " +
        "before it began carries the classified sentence ('robots.txt unreachable " +
        "after 3 attempts (HTTP 502): complete disallow', which is a host that " +
        "could not serve its own robots.txt and therefore a complete disallow, " +
        "not a defect to retry harder against); a crawl that threw mid-run " +
        "carries the first line of what threw; a crawl somebody retired with " +
        "crawl_mark_failed says so in those words. NULL ON A FAILED CRAWL IS NOT " +
        "'no reason': it is a row this engine closed before the column existed. " +
        "Never a stack — it is a diagnostic sentence, not copy to hand a client " +
        "unedited.\n\n" +
        "IS THIS CRAWL JUDGED? rulesRunAt is the answer and the only one: it is " +
        "the timestamp of the last COMPLETED crawl_rules pass, and null means no " +
        "complete pass is on record — never judged, being judged right now, or " +
        "judged by a run that died part-way. Check it before you read anything " +
        "into an empty findings or metrics answer: findingsCount 0 with rulesRunAt " +
        "null is 'nobody has looked', and findingsCount 0 with a timestamp is " +
        "'looked, found nothing'. findingsCount is the live number of issue rows, " +
        "which is what issues_list's groups sum to when the crawl's judgement " +
        "disables no rule: a disabled rule's stored findings are counted here and " +
        "left out there (issues_list names them in disabledRules).\n\n" +
        "judgementStale {stale, reasons} says whether the crawl's judgement " +
        "(crawl_config_set) has changed since that pass: reasons are overrides " +
        "(the disabled set), thresholds and findingCap. Stale means the stored " +
        "findings and metrics were judged under the OLD settings; re-run " +
        "crawl_rules to clear it. Never stale on a crawl nobody has judged.\n\n" +
        "pagesScanned is how many pages a rules run over this crawl reads — the " +
        "crawl's page rows, which is exactly what crawl_rules counts as its own " +
        "pagesScanned. It describes the CRAWL, so it is answered on a crawl " +
        "nobody has judged too, and it is the denominator a finding count is " +
        "written against ('1,326 findings over 551 pages'). Read it from here " +
        "rather than re-running crawl_rules on a crawl somebody else judged: " +
        "re-judging shared state to learn a number is the wrong trade.\n\n" +
        "legacyHosts echoes the domains this crawl was told the site used to live " +
        "on (empty when none were named) — the host-probe findings about legacy " +
        "redirects mean nothing without it: no finding on an empty list is 'the " +
        "crawl was never given a legacy domain', not 'the redirects are fine'. " +
        "sitemapUrls echoes the sitemap documents the crawl was handed at start, " +
        "and reads the same way: this engine never probes for an undeclared " +
        "sitemap, so 'no sitemap declared' beside an empty sitemapUrls is a crawl " +
        "to re-run with the document, not yet a report to write.\n\n" +
        "findingCap is what this crawl's listing rules will be cut at when the rules " +
        "run: 200 when nobody chose (the default), null when the crawl was started " +
        "uncapped for a billed audit, or the number that was set. It is here so a " +
        "caller that passed findingCap to crawl_start can confirm it took — the cap " +
        "lives on the crawl row and crawl_rules has no argument to restate it.\n\n" +
        "resources is what this crawl knows about the images, stylesheets and " +
        "scripts its pages reference, COUNTED OFF THE DATABASE rather than off any " +
        "one pass's report — which matters because a resumed crawl's pass asks only " +
        "the rows still unfetched and would honestly report fetching nothing. seen " +
        "is every distinct file the pages point at; fetched is the files a server " +
        "answered about; failed is the files it could not answer for (a 4xx or 5xx, " +
        "a request that failed, a URL our own policy refused, a file robots.txt put " +
        "out of reach) — a count of files that could not be WEIGHED, not a count of " +
        "broken files, which is what the resources.broken finding judges. skipped is " +
        "SEEN BUT NOT ASKED: the pass has not run, was interrupted, hit a cap, or was " +
        "turned off. fetched + failed + skipped = seen, always.\n\n" +
        "Three fields beside them say what a bare number would hide. robotsDenied " +
        "and robotsUnreachable are both parts of failed that robots.txt put out of " +
        "reach, and they are two counts because they are two facts: robotsDenied is " +
        "'they said no' — the file's host served its rules and they forbid us — " +
        "while robotsUnreachable is 'we could not ask' — the host answered 5xx, timed " +
        "out or failed at the network, which RFC 9309 makes a complete disallow all " +
        "the same. An unreachable robots.txt is a complete disallow, so the BEHAVIOUR " +
        "is identical (no request was made either way) and the report is not: " +
        "robotsUnreachable is usually a transient condition on somebody's CDN, not a " +
        "policy the client chose. Each row's fetchReason names the host and the " +
        "reason, on the resources CSV view (export_crawl, format=csv, " +
        "view=resources). A crawl run before this split has every robots refusal in " +
        "robotsDenied — nothing was rewritten. capped is true when a resource cap " +
        "stopped the pass short of at least one file — one flag for both caps, " +
        "because the row records one reason whichever cap it was. Those caps are " +
        "budgets per RUN, not per crawl: crawl_resume grants the whole budget " +
        "again, so a crawl's lifetime total can exceed maxResources.\n\n" +
        "resourceRefsCappedPages sits OUTSIDE that block because it counts PAGES, " +
        "not files: how many of this crawl's pages carried more resource REFERENCES " +
        "than the analyzer's cap keeps (2,000 per page, the rest turned away). " +
        "References, not files — past the cap the analyzer stops resolving, so a " +
        "page whose 2,001st reference repeats its first is counted here and lost no " +
        "file at all. On those pages resources.seen MAY BE a floor: some of the " +
        "turned-away references would have been files nobody recorded, so counts " +
        "over the census may be counts over a sample of that page's references. " +
        "Which page it is true of is not knowable from any surface. null is not " +
        "zero: null means nobody counted (a crawl older than the counter, one still " +
        "running, or one whose process died before its first close — that null is " +
        "permanent, a later resume cannot recover the pages the dead run read), " +
        "while 0 means every page was read and none of them lost a reference. Do not " +
        "render the two the same way, and do not divide this by pagesCrawled: the " +
        "two are counted off different sources (analyses handed to the writer versus " +
        "the frontier's settled rows) and a ratio above 1 is legitimate on a crawl " +
        "that analysed one URL twice.\n\n" +
        "fetchResources says whether this crawl asked at all: true is the default and " +
        "false is an operator's decision, echoed here so it can be confirmed. false " +
        "beside fetched 0 is 'nobody asked'; true beside fetched 0 is a pass that has " +
        "not run, was capped before its first request, or could not finish. The " +
        "resources.not-fetched finding covers only the crawls where NOT ONE file was " +
        "decided (skipped equal to seen), and its evidence names which of those three " +
        "it was. A pass that asked and got only non-ok answers — fetched 0 with " +
        "failed above 0 — is the resources.all-unknown finding's case: every row was " +
        "DECIDED into an unknown class (refused, robots_denied, robots_unreachable, " +
        "fetch_error), so the four judging rules fire nothing and this marker reports " +
        "the per-class census with its dominant class named. The three markers are " +
        "mutually exclusive, and this block stays the discriminator each puts a name " +
        "to. On a crawl older than the resource " +
        "tables every number here is 0, which is not 'this site references no files' " +
        "— the resources.not-recorded finding is what says so.\n\n" +
        "recheck is what the 5xx RE-VERIFICATION pass knows about this crawl, " +
        "COUNTED OFF THE DATABASE like the block above it. Every page whose first " +
        "fetch ended 5xx is asked exactly once more at crawl end, at least 60 " +
        "seconds later, through the same politeness gate — because a 5xx seen once " +
        "may be a blip rather than a broken page, and only a second observation can " +
        "say which. serverErrors is how many pages answered 5xx on the FIRST look: " +
        "the denominator. confirmed is 5xx again — still broken. cleared is a " +
        "non-5xx ANSWER from the site, which is the transient case and the only " +
        "thing on this surface that turns a critical into a warning (the finding " +
        "becomes http.server-error-transient). inconclusive is re-asked with no " +
        "answer about the page — a timeout, a network error, a block (an answer " +
        "about our crawler, not the page), or a URL our own policy or robots.txt " +
        "refused on the second look — and it stays critical. pending is NOT ASKED " +
        "AT ALL. confirmed + cleared + inconclusive + pending = serverErrors, " +
        "always.\n\n" +
        "recheck.noResponse is the same pass over the pages whose FIRST fetch got " +
        "no HTTP response at all (a timeout, or a connection or DNS failure): " +
        "pages is the denominator, confirmed is still no response on the second " +
        "look (http.no-response stays critical), answered is ANY HTTP answer — a " +
        "5xx or a block included, because the URL responded — which turns the " +
        "finding into the http.no-response-transient warning, inconclusive is a " +
        "second look our policy or robots.txt refused, and pending is not asked " +
        "at all. confirmed + answered + inconclusive + pending = pages, always. " +
        "These rows are NOT in serverErrors or its four counts. Each block has its " +
        "own budget (500 rows for the 5xx, walked first; 100 for no-response), and " +
        "capped is one flag over both. A host whose no-response rechecks fail 3 " +
        "times in a row has its remaining no-response rows stamped " +
        "host-unresponsive and not requested; those count in noResponse.pending.\n\n" +
        "passAt is when a pass COMPLETED over this crawl, and null means no " +
        "complete pass is on record — never run, running right now, or stopped " +
        "part-way. READ IT WITH pending, because zeroes have two meanings here: " +
        "serverErrors 0 beside a passAt timestamp is 'this crawl saw no server " +
        "errors', while pending equal to serverErrors beside a null passAt is " +
        "'nobody looked' — those pages keep their critical findings and their " +
        "evidence says recheck: not run. capped is true when the pass's own budget " +
        "(500 rows) stopped it short of at least one page; those rows are counted " +
        "in pending, because nothing about them was decided. A crawl older than " +
        "the pass answers zeroes with a null passAt, which is the second reading, " +
        "not the first.\n\n" +
        "This is the polling tool. status is one of queued, running, paused, " +
        "finished, cancelled, failed. finished, cancelled and failed are terminal; " +
        "paused is a stop that crawl_resume continues, with pauseReason 'request' " +
        "(crawl_pause), 'shutdown' (the server stopped mid-run) or " +
        "'credentials_unreadable' (its stored credentials could not be read when it was " +
        "picked up, so nothing was fetched: crawl_resume with them continues it), " +
        "'not_allowed' (the worker that picked it up does not allow its site, a legacy host " +
        "or a sitemap host, so nothing was fetched: crawl_resume re-checks it) or " +
        "'worker_lost' (the process running it died). A worker-pool crawl paused 'shutdown' " +
        "is queued again by the engine itself, and one paused 'worker_lost' up to three times " +
        "in a row; " +
        "'request', 'credentials_unreadable' and 'not_allowed' wait for crawl_resume. cancelled is " +
        "final — crawl_resume refuses it; cancelledAt says when, and neverFetched " +
        "counts the URLs it never asked for (null on a crawl cancelled before it ran: " +
        "nothing was seen, which is not zero). controlRequested is a pause or cancel " +
        "asked of a running crawl and not yet acted on (null otherwise). Three fields answer the " +
        "question 'is anybody actually working on this'. job is the engine's work item " +
        "behind the status: {kind: crawl|render|rules, status: queued|running|done|failed|" +
        "abandoned, claimedBy?} for the crawl's latest job (claimedBy names the engine " +
        "process that took it), or null when no job ever ran it. queuePosition is a number " +
        "only while the crawl is 'queued' with a crawl job that a live engine process holds, " +
        "waiting or starting (0 = starting now, n = n-1 of YOUR crawls ahead of it; other " +
        "tenants' crawls are not counted, and a crawl whose site another crawl is fetching " +
        "waits for it whatever its position), and null otherwise; liveLeases counts " +
        "unexpired worker leases. A 'queued' crawl with " +
        "queuePosition null has no live process to run it — the one that accepted it stopped " +
        "or died, or it was queued by another engine version than the one running now, and " +
        "nobody will; hand it to crawl_resume, which adopts and continues the same " +
        "crawl, or retire it with crawl_mark_failed. queuePosition null with liveLeases 0 also answers a " +
        "'running' row long after its process died. A paused or " +
        "failed crawl that stopped with work owed is finished by crawl_resume, or " +
        "ended for good by crawl_cancel (paused) — never by crawl_mark_failed, " +
        "which closes only an orphaned queued or running row.\n\n" +
        "blockedPages counts pages a WAF or rate limiter answered instead of the " +
        "site (401/403/429/challenge). hostSpacingMs is how far the engine has " +
        "already backed off in response: the widest per-host gap it is enforcing, " +
        "in milliseconds, or null on a crawl that never reported one. READ THEM " +
        "TOGETHER. The engine reacts on its own — a refusal naming a rate (429, or " +
        "any Retry-After) doubles that host's spacing, a volley of refusals across " +
        "several URLs eventually does too, and each blocked URL is retried up to " +
        "three times under the widened spacing.\n\n" +
        "hostSpacingMs above the configured perHostDelayMs with blockedPages no " +
        "longer rising is the safety net having found the site's rate: the crawl " +
        "is slow BECAUSE it is working, and restarting it loses the progress and " +
        "the lesson. blockedPages still rising, or hostSpacingMs pinned at the " +
        "30000ms cap, is the engine out of room: re-crawl slower (maxConcurrency " +
        "1, perHostDelayMs 2000), or stop and talk to the site's owner. Never " +
        "faster.\n\n" +
        "throttle is the per-host record behind hostSpacingMs, keyed by host: " +
        "responses429, retryAfterSeen, escalations (cumulative; the level in force " +
        "is escalations minus recoveries), recoveries, recoveryLocked, " +
        "peakSpacingMs and finalSpacingMs. A host that stopped pushing back steps " +
        "down one level per clean run; recoveryLocked true means it pushed back " +
        "again after recovering and will not be stepped down further. It is crawl " +
        "evidence, not a finding: say how the site received the crawl, do not " +
        "report it as a defect of the site. Null means no record was ever stored " +
        "(the crawl predates the field, or failed before its first write), which " +
        "is not the same as no throttling; {} means a crawl that touched no host.\n\n" +
        "platform is the platform the site's own response headers named, read off " +
        "the first ok HTML page from the crawl's origin: 'shopify' (powered-by: " +
        "Shopify, or any x-shopify-* header) or null. Null means no platform was " +
        "named and the crawl ran at its configured settings; a Shopify store whose " +
        "CDN strips those headers is null too. platformProfile is null exactly when " +
        "platform is; otherwise {platform, applied, appliedAt, optedOut}. applied " +
        "holds what the crawl actually ran at after the profile: maxConcurrency, " +
        "perHostDelayMs, renderConcurrency, navigationTimeoutMs. A profile only " +
        "slows a crawl down (Shopify: 1 request in flight, at least 1000ms per " +
        "host, 1 render browser, 60000ms render navigation budget), and your own " +
        "setting stands wherever it was already slower. appliedAt is when it took " +
        "effect, mid-crawl if no host probe ran. optedOut true (applied and " +
        "appliedAt null) means the operator turned profiles off and nothing was " +
        "clamped. It is crawl configuration, not a finding.\n\n" +
        "robotsBlocked is NOT blockedPages: it is the internal URLs robots.txt " +
        "kept this crawl out of, which were never requested. recorded counts the " +
        "ones on record as pages (robots.blocks-internal-urls reports them with " +
        "their inlinks); dropped counts discoveries of blocked URLs turned away " +
        "once their own budget (default maxPages) was full — discoveries, not " +
        "distinct URLs, and non-zero means that rule's list is incomplete. " +
        "dropped null is a crawl from before this was counted, not zero.",
      inputSchema: strictInput({ crawlId: crawlIdField() }),
    },
    async ({ crawlId }) => run("crawl_status", () => service.getCrawl(tenant, crawlId)),
  );

  server.registerTool(
    named("crawl_list"),
    {
      title: "List crawls",
      description:
        "Every crawl this engine holds, newest first: {crawlId, siteUrl, status, " +
        "startedAt, finishedAt, pagesCrawled, renderPassCount}.\n\n" +
        "Use it to find the crawl id of work someone else started, or to check " +
        "whether a site has been crawled recently before crawling it again.\n\n" +
        "siteUrl narrows it to ONE SITE — this is the history of a site, which is " +
        "what you need before crawl_compare. The match is on the HOST and treats " +
        "the apex and www spellings as one site, ignoring the scheme and the port, " +
        "exactly as a crawl does: siteUrl 'https://example.com/' finds a crawl " +
        "seeded as 'http://www.example.com/'. The path is ignored — any URL on the " +
        "site will do. A siteUrl that is not an http(s) URL is refused by name " +
        "rather than treated as no filter.\n\n" +
        `Paginated: {items, nextCursor}; limit defaults to ${PAGE_SIZE_DEFAULT}, ` +
        `maximum ${PAGE_SIZE_MAX}. Pass nextCursor back as cursor to continue.`,
      inputSchema: strictInput({
        siteUrl: z
          .string()
          .describe(
            "Only crawls of this site. Any http(s) URL on it; the host's apex and www " +
              "spellings, and both schemes, all count as the same site.",
          )
          .optional(),
        limit: limitField(),
        cursor: cursorField(),
      }),
    },
    async (args) => run("crawl_list", () => service.listCrawls(tenant, defined(args))),
  );

  server.registerTool(
    named("crawl_resume"),
    {
      title: "Resume an interrupted crawl",
      description:
        "Continue a crawl that stopped with work still owed — a crawl that is " +
        "paused (crawl_pause, or a server that was shut down mid-crawl), a worker " +
        "that died, or a crawl that failed. A cancelled crawl is NOT resumable: a " +
        "cancel is final, and this tool refuses it. It is THE SAME CRAWL: same crawlId, same row, " +
        "same frontier, and pages already on record are never fetched again. " +
        "Answers {crawlId, status, queuePosition} exactly as crawl_start does, " +
        "with status 'queued' — the work is accepted here and runs later.\n\n" +
        "POLL crawl_status FOR WHAT IT FOUND. This tool reports nothing about the " +
        "resumed run, and that is deliberate: a resumed pass's own summary counts " +
        "what THAT run did, while crawl_status counts what the CRAWL holds. On the " +
        "Phase 11 gate crawl the two read 784 and 1,995 resources — both true, and " +
        "only the second one describes the site. The database is the truth.\n\n" +
        "WHAT IT COSTS THE SITE. Before it picks up where it left off a resume " +
        "re-reads robots.txt, re-walks the sitemap and re-runs the host probe, " +
        "because a crawl resumed hours later must honour the rules as they are " +
        "NOW — roughly a dozen paced requests. Then it does the owed work, and on " +
        "a crawl that hit its resource cap that is MORE than 'the remainder': the " +
        "engine's resource-fetch caps are budgets per RUN, not per crawl, so a " +
        "resume grants the whole budget again and may weigh a budget's worth of " +
        "further files. That is legitimate work on files the crawl saw and never " +
        "asked about — but it is a second round of requests to somebody's " +
        "servers, and crawl_status's resources block reports capped true on " +
        "exactly the crawls where it applies.\n\n" +
        "It also keeps the politeness the crawl earned: a host that pushed the " +
        "spacing to 8s is still crawled at 8s, never back at the configured " +
        "floor. Read that as a CRAWL-wide number, because that is what it is — " +
        "hostSpacingMs is the widest spacing any one host reached, so a resume " +
        "applies it to every host it touches, including ones that never pushed " +
        "back. A resumed crawl is therefore never faster than the one it " +
        "continues, and can be slower; the 30000ms cap still bounds it.\n\n" +
        "IT UNJUDGES THE CRAWL. rulesRunAt is cleared, because the crawl is about " +
        "to grow and a timestamp left standing would say a completed rules pass " +
        "describes pages that did not exist when it ran. Re-run crawl_rules after " +
        "the resumed crawl finishes; until you do, crawl_status reads " +
        "rulesRunAt null and any findings still in the table are a pass nobody " +
        "completed.\n\n" +
        "REFUSED, and each refusal says which: no such crawl; the crawl is " +
        "cancelled (final); a render pass or a rules run is working on it on this " +
        "server (wait for it to answer); this server is " +
        "already holding it; a pause or cancel is pending on it and the worker " +
        "that should act on it is gone (retire it with crawl_mark_failed, then " +
        "resume); the crawl still holds an unexpired lease (a worker is " +
        "on it — wait, a dead worker's leases expire on their own); a finished or " +
        "failed crawl with nothing owed, naming what was counted (pending frontier rows, " +
        "expired leases, unasked resource rows); the site's host is no longer on " +
        "this server's crawl allowlist, which is policy and not a fault; or the " +
        "crawl's state changed while the call was checking it, in which case " +
        "nothing was queued and crawl_status says what it is now. Pages waiting on " +
        "the render pass are NOT resumable work — that is crawl_render. A paused " +
        "crawl is never refused as having nothing owed: a stop skips whatever " +
        "epilogue work had not started — the known-404 probe if the stop came " +
        "during the page crawl; otherwise the rest of the 5xx recheck and the " +
        "resource pass — and a paused crawl may owe that work with no row " +
        "counting it, so the resume runs to find out.\n\n" +
        "CREDENTIALS. A crawl started with requestHeaders, httpAuth or cookies keeps " +
        "them stored encrypted, and a resume uses them without your sending them, after " +
        "a server restart too. When the stored copy cannot be read (the server's key " +
        "changed, or it was deleted after the crawl finished), a queued crawl is " +
        "paused 'credentials_unreadable' when a runner picks it up; this tool refuses with " +
        "code CREDENTIALS_REQUIRED (409) until you re-send the credentials, naming the fields and header/cookie names it needs — send exactly those " +
        "kinds and names (crawl_config_get shows them, values [redacted]); another " +
        "shape is a VALIDATION refusal. A crawl that needed them never runs without " +
        "them. Values sent replace the stored copy and are never logged or answered. A crawl started " +
        "without credentials cannot be given them here: set them with " +
        "crawl_config_set while it is paused.\n\n" +
        "SCOPE. Before its first fetch the resumed run re-applies the crawl's current " +
        "exclude and include (changed with crawl_config_set while paused), both ways: " +
        "pending URLs they now refuse become 'excluded' rows, and 'excluded' rows they " +
        "now admit go back into the frontier within maxPages. Pages already fetched " +
        "stay as they are.",
      inputSchema: strictInput({ crawlId: crawlIdField(), ...credentialInputSchemas() }),
    },
    async ({ crawlId, ...credentials }) =>
      run("crawl_resume", () => service.resumeCrawl(tenant, crawlId, defined(credentials))),
  );

  server.registerTool(
    named("crawl_pause"),
    {
      title: "Pause a crawl",
      description:
        "Stop a crawl so that it can be continued later with crawl_resume. Answers " +
        "{crawlId, status, controlRequested, immediate}.\n\n" +
        "A QUEUED crawl is paused at once: immediate true, status 'paused', and it " +
        "is taken out of this server's queue, so it will not start until you " +
        "resume it. A RUNNING crawl is asked to pause: immediate false, status " +
        "'running', controlRequested 'pause'. That is a REQUEST, not an outcome. " +
        "In-flight page fetches are aborted and go back to the frontier, never " +
        "recorded as failures. The status usually flips within about a second on a " +
        "small crawl; on a deep crawl it takes longer (the 50k-page gate crawl " +
        "flipped 5.3 s after the request). A stop during the sitemap walk waits for " +
        "the walk to finish, and one during the recheck or resource passes lets " +
        "the request in flight settle (up to 20 s). A crawl that finishes first " +
        "closes 'finished' instead. Then poll crawl_status until status is 'paused' " +
        "(pauseReason 'request').\n\n" +
        "A pause keeps everything a resume needs: the frontier, the per-host " +
        "spacing the crawl earned and its throttle record. A paused crawl stays " +
        "paused across a server restart, and nothing starts it but crawl_resume. " +
        "You can render it and run the rules on it while it is paused — looking at " +
        "partial results is a reason to pause — once it has run: a crawl paused " +
        "while still queued has nothing to judge, and crawl_rules refuses it.\n\n" +
        "Asking again while a pause is pending answers the same and changes " +
        "nothing. REFUSED: a crawl with a cancel pending (the cancel wins); a crawl " +
        "already paused; a finished, failed or cancelled crawl, naming its status.",
      inputSchema: strictInput({ crawlId: crawlIdField() }),
    },
    async ({ crawlId }) => run("crawl_pause", () => service.pauseCrawl(tenant, crawlId)),
  );

  server.registerTool(
    named("crawl_cancel"),
    {
      title: "Cancel a crawl",
      description:
        "Stop a crawl FOR GOOD. A cancel is final: crawl_resume refuses a cancelled " +
        "crawl. What a crawl cancelled after it ran had crawled stays judgeable — " +
        "crawl_rules runs on it as on a finished crawl. A crawl cancelled while " +
        "still queued never ran: there is nothing to judge, and crawl_rules " +
        "refuses it (409). crawl_status reports cancelledAt and neverFetched, the " +
        "URLs it never asked for (null on a crawl cancelled before it ran: " +
        "nothing was seen). A cancel skips whatever epilogue work had not " +
        "started — the 404 probe if it came during the page crawl; otherwise the " +
        "rest of the 5xx recheck and the resource pass — and the skipped checks " +
        "read as not measured, never as a pass. To stop a crawl you may want to " +
        "continue, use crawl_pause instead.\n\n" +
        "Answers {crawlId, status, controlRequested, immediate}. A QUEUED or " +
        "PAUSED crawl is cancelled at once: immediate true, status 'cancelled'. A " +
        "RUNNING crawl is asked to cancel: immediate false, status 'running', " +
        "controlRequested 'cancel' — a REQUEST, which outranks a pending pause; a " +
        "crawl that finishes before its next poll closes 'finished' instead. Then " +
        "poll crawl_status until status is 'cancelled'.\n\n" +
        "Asking again while a cancel is pending answers the same and changes " +
        "nothing. REFUSED: a finished, failed or cancelled crawl, naming its " +
        "status; and a crawl a render pass or a rules run is working on in this " +
        "server — neither can be interrupted, so wait for crawl_render or " +
        "crawl_rules to answer and ask again.",
      inputSchema: strictInput({ crawlId: crawlIdField() }),
    },
    async ({ crawlId }) => run("crawl_cancel", () => service.cancelCrawl(tenant, crawlId)),
  );

  server.registerTool(
    named("crawl_delete"),
    {
      title: "Delete a crawl",
      description:
        "Delete a crawl FOR GOOD: every row it owns (pages, links, issues, metrics, " +
        "frontier and the rest) and its files on this server (render artifacts and " +
        "exports). There is no undo and no soft delete: afterwards crawl_status, " +
        "crawl_list and crawl_compare know nothing of it. Answers {crawlId, rows, " +
        "files}: rows per table (crawls: 1 included) and {renders, exports}, the " +
        "files removed.\n\n" +
        "confirm must repeat crawlId exactly — it guards against deleting the wrong " +
        "crawl from a list. REFUSED: a missing or different confirm (400); a " +
        "queued or running crawl (409 — pause or cancel it, wait until it stops); a " +
        "crawl with a pause or cancel pending; a crawl a render pass or rules run is " +
        "working on in this server; a crawl a worker still holds leases on.",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        confirm: z.string().describe("The crawl id again, exactly as in crawlId."),
      }),
    },
    async ({ crawlId, confirm }) => run("crawl_delete", () => service.deleteCrawl(tenant, crawlId, confirm)),
  );

  server.registerTool(
    named("crawl_render"),
    {
      title: "Run the render pass",
      description:
        "Re-fetch some of a finished crawl's pages in a real browser and store " +
        "what JavaScript added, so content that only exists after rendering is " +
        "measured rather than guessed at. Answers counts — " +
        "{rendered, failures, unrendered, elapsedMs, requests:{paced, fromCache, " +
        "unpacedNetwork}, unpinnedHosts:[{host, reason}], selection:{mode, selected, " +
        "budget, suspects, sampled, truncated}} — never a page list; read the pages " +
        "themselves with pages_query (rendered=true).\n\n" +
        "WHICH PAGES. Without urls the engine selects for itself: pages whose HTML " +
        "looks incomplete, plus a few of every page type, cut to a budget — " +
        "selection.mode is 'auto' and the four numbers beside it describe that " +
        "decision. With urls you name the pages, which is what to do once you know " +
        "the site's templates: the home page and two or three representatives of " +
        "each real template beats a budget spent on whatever tripped a heuristic. " +
        "A named list REPLACES the automatic selection for that pass, " +
        "selection.mode is 'explicit', and budget/suspects/sampled/truncated come " +
        "back null because no automatic decision was made — not zero.\n\n" +
        "Every named URL must already be a page of this crawl that answered 200: " +
        "this pass re-visits pages, it never fetches a URL for the first time, and " +
        "one that is not there is refused by name. The list is capped at the " +
        "crawl's renderMaxPages and a longer one is refused rather than trimmed.\n\n" +
        "Run it AFTER the crawl has stopped and BEFORE crawl_rules if you want " +
        "the rules to judge rendered evidence. It is refused on a crawl that is " +
        "still queued or running, on one another worker is rendering, and on one " +
        "with no discovery evidence (there would be no robots crawl-delay to " +
        "honour). It is refused with code HOST_BUSY (409) while another crawl or " +
        "render pass is fetching the same site (the same host and port): two at " +
        "once would together break its politeness limits; ask again when that ends. " +
        "It is refused with SERVER_BUSY (503) when this server is at its run limit, " +
        "TENANT_BUSY (429) when this tenant is; retryAfterSeconds says when to ask again. " +
        "It is also refused before any page is rendered when the browser " +
        "cannot be pointed at the site: the error starts 'the render pass could not " +
        "start:' and ends with (CRAWL_TARGET_BLOCKED) — the crawl's own name " +
        "resolves to a private or internal address — or (DNS_RESOLUTION_FAILED) — " +
        "the name could not be looked up. That is a fact about the site's DNS; " +
        "report it as such.\n\n" +
        "PACING. The pass uses the crawl's user agent and a per-host gate seeded " +
        "from the crawl itself: each host (www. and the bare name each under its " +
        "own record) re-enters at the spacing it earned, its back-off level and its " +
        "recovery lock. EVERY same-origin request a page makes is paced — the page, " +
        "its scripts, stylesheets and data requests — not only the pages; images, " +
        "video, fonts and other domains are never fetched. A 429 during the render " +
        "slows the host exactly as during the crawl and is written into the crawl's " +
        "throttle record. The navigation budget grows with the spacing (15 s + 30 " +
        "spacings, at most 120 s; at least 60 s on Shopify); a page that cannot load " +
        "inside it fails with renderError 'timeout under pacing (N requests paced)', " +
        "which means too heavy to render politely, not a broken site. Every page " +
        "also has one deadline in total (the budget + 65 s); a page that runs it " +
        "out — one that never yields, never loads or never lets the checks run — " +
        "fails with renderError 'render over N s in total (during <phase>)' and " +
        "the pass carries on. So this is " +
        "not a second, ruder visit — a named list is no faster per page, only " +
        "better spent.\n\n" +
        "requests counts the pass's requests to the site: paced waited their turn " +
        "(pages included); fromCache came from the browser's cache and never " +
        "reached the site; unpacedNetwork reached the site without waiting — a " +
        "cache answer that was expected and did not come (at most once per URL), or " +
        "a prefetch the page asked the browser for, which cannot be switched off. A " +
        "few per page is normal on a prefetching site; far more than the pages " +
        "rendered is an engine problem for the operator. unpinnedHosts names a " +
        "spelling of the site (www. or bare) that could not be approved when the " +
        "pass started, with the reason: the pass still ran, and pages on that " +
        "spelling come back as 'policy refusal' render errors. '<host> has no A or " +
        "AAAA record' for www. is normal on a site with no www record.\n\n" +
        "CREDENTIALS. A crawl started with requestHeaders, httpAuth or cookies renders " +
        "with them, sent only to the site's own hosts, from the stored copy. After a " +
        "cancel, or when the stored copy cannot be read, this tool refuses with code " +
        "CREDENTIALS_REQUIRED (409) until you send them here, of exactly the shape " +
        "crawl_config_get shows. A crawl started without credentials cannot be " +
        "rendered with them: set them with crawl_config_set while it is paused, or " +
        "start a new crawl.",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        ...credentialInputSchemas(),
        urls: z
          .array(z.string())
          .describe(
            "Pages to render, in place of the automatic selection. Each must be a URL " +
              "this crawl already fetched with a 200. Omit to let the engine select.",
          )
          .optional(),
      }),
    },
    async ({ crawlId, ...input }) =>
      run("crawl_render", () => service.renderCrawl(tenant, crawlId, defined(input))),
  );

  server.registerTool(
    named("crawl_rules"),
    {
      title: "Run the rules",
      description:
        "Judge a finished crawl: run every rule in the registry over it and write " +
        "the findings and metrics. Answers the run summary — {pagesScanned, " +
        "findings, byRule, derived, derivedMs, derivedWaitMs, metrics, byMetric} — not " +
        "the findings themselves; read those with issues_list and metrics_get. Those " +
        "eight are the whole summary. derivedMs is the wall time in milliseconds of " +
        "each derivation, by name, and it also carries vacuumPages, the background " +
        "chain's closing VACUUM (ANALYZE, PARALLEL 0) pages, which is not a " +
        "derivation; derivedWaitMs is the milliseconds the run waited " +
        "for the background link derivations, 0 when they had already finished. " +
        "There is no whole-run duration, so time the call yourself if you want one.\n\n" +
        "pagesScanned here is the crawl's page count, and crawl_status answers " +
        "the same number without judging anything — so a crawl somebody else " +
        "judged does not need a second pass to be described.\n\n" +
        "Refused while the crawl is 'queued' or 'running': findings about a site " +
        "that is still being fetched change under the reader (an 'orphan' page is " +
        "only orphaned because the page linking to it has not been fetched yet). " +
        "Refused too for a crawl that never ran — paused or cancelled while still " +
        "queued, so it has no discovery evidence and nothing to judge. " +
        "Refused with SERVER_BUSY (503) when this server is at its run limit, " +
        "TENANT_BUSY (429) when this tenant is; retryAfterSeconds says when to ask again. " +
        "Running it a second time re-judges the crawl with the current ruleset.",
      inputSchema: strictInput({ crawlId: crawlIdField() }),
    },
    async ({ crawlId }) => run("crawl_rules", () => service.runRulesForCrawl(tenant, crawlId)),
  );

  server.registerTool(
    named("crawl_mark_failed"),
    {
      title: "Retire an abandoned crawl",
      description:
        "Close a crawl whose worker is gone: 'running' or 'queued' becomes " +
        "'failed'. Answers the crawl detail, as crawl_status does.\n\n" +
        "This is for cleaning up after a crashed server, NOT for cancelling work " +
        "in progress. It is refused if the crawl is already terminal, if this " +
        "server is holding it (running it, or holding it in its queue), or if it " +
        "still holds an unexpired lease — a live crawl between batches " +
        "momentarily holds none, which is exactly the window an impatient caller " +
        "would look in. If it is refused because a lease is live, wait: a dead " +
        "worker's leases expire on their own.\n\n" +
        "It is also not the only move on an abandoned crawl. crawl_resume takes " +
        "the same rows and CONTINUES them instead of retiring them, and it is the " +
        "better answer whenever the pages already fetched are worth keeping.",
      inputSchema: strictInput({ crawlId: crawlIdField() }),
    },
    async ({ crawlId }) => run("crawl_mark_failed", () => service.markCrawlFailed(tenant, crawlId)),
  );

  server.registerTool(
    named("crawl_history"),
    {
      title: "What happened to a crawl, in order",
      description:
        "A crawl's lifecycle events, oldest first: {id, at, kind, scheduleId, crawlId, " +
        "detail}. Use it to explain a crawl's status — why it is paused, who resumed it, " +
        "how many times a worker was lost — rather than guessing from crawl_status.\n\n" +
        "kind and its detail: queued (accepted); claimed {instanceId, role} (a runner took " +
        "it); started (the crawl loop began a run); paused {reason: request | shutdown | " +
        "credentials_unreadable | not_allowed}; worker_lost (the process running it died; " +
        "the engine paused it); resumed {auto} (back in the queue — auto true when the " +
        "engine requeued it after a lost worker or a shutdown, false when crawl_resume " +
        "did); cancelled; finished {pagesCrawled}; failed {reason}; render_queued, " +
        "render_started, render_finished {outcome: done | failed | abandoned}, and the " +
        "same three for rules_*. A crawl that ran in one go reads queued, claimed, " +
        "started, finished.\n\n" +
        `Paginated: {items, nextCursor}; limit defaults to ${PAGE_SIZE_DEFAULT}, ` +
        `maximum ${PAGE_SIZE_MAX}. Pass nextCursor back as cursor to continue. A page read ` +
        "while the crawl is still moving can miss an event committed late; a read from the " +
        "start (no cursor) once the crawl has settled is complete.",
      inputSchema: strictInput({ crawlId: crawlIdField(), limit: limitField(), cursor: cursorField() }),
    },
    async ({ crawlId, ...page }) => run("crawl_history", () => service.crawlHistory(tenant, crawlId, defined(page))),
  );

  // ---------------------------------------------------------------- schedules

  const scheduleIdField = () =>
    z.string().describe("The schedule id, as schedule_create returned it or schedule_list reported it.");
  const crawlBodyField = () =>
    z
      .record(z.string(), z.unknown())
      .describe(
        "A crawl_start body (config_schema lists its fields), planned now exactly as crawl_start " +
          "plans it: every refusal crawl_start gives is given here with its path prefixed 'crawl.'. " +
          "Credentials in it (requestHeaders, httpAuth, cookies) are stored encrypted for the " +
          "schedule's fires, never logged or answered.",
      );
  const cronField = () =>
    z
      .string()
      .describe(
        "Exactly five whitespace-separated fields: minute hour day-of-month month day-of-week " +
          "('30 1 * * *'). Six fields (seconds), '@daily'-style aliases and 'H' are refused, and so " +
          "is an expression with no slot in the next 366 days ('0 0 30 2 *').",
      );
  const timezoneField = () =>
    z.string().describe("An IANA zone name the cron is read in, such as Europe/London or UTC.");
  const enabledField = () =>
    z.boolean().describe("Whether the schedule fires. false keeps it, with nextRunAt null.");
  const renderField = () =>
    z
      .record(z.string(), z.unknown())
      .nullable()
      .describe(
        "What follows a fired crawl: null (the default) is the rules run alone; {} adds a render " +
          "pass over the engine's own selection; {urls: [...]} renders exactly those pages. The " +
          "urls are checked now as crawl_render checks them (URL policy, allowlist, at most " +
          "crawl.renderMaxPages distinct pages; refused with the path 'render.urls'). That each is " +
          "a page of the fired crawl that answered 200 is checked when the render runs: a page " +
          "missing from a fire's crawl ends that fire's chain (schedule_chain_failed, link render), " +
          "so it gets no rules run.",
      );

  server.registerTool(
    named("schedule_create"),
    {
      title: "Schedule a crawl",
      description:
        "Fire a crawl on a cron, unattended: answers the schedule {scheduleId, siteUrl, cron, " +
        "timezone, enabled, nextRunAt, lastCrawlId, render, credentials, createdAt, updatedAt}. " +
        "credentials shows the NAMES of the stored credentials, every value '[redacted]'.\n\n" +
        "crawl is a crawl_start body, validated now (a host off the allowlist is refused 403 " +
        "FORBIDDEN here as it is at crawl_start). Each slot fires one crawl of it, then the " +
        "rules run (and the render pass, when render asks for one). A slot that finds the " +
        "schedule's previous crawl still queued, running or paused is skipped, never stacked; " +
        "schedule_history says so.",
      inputSchema: strictInput({
        crawl: crawlBodyField(),
        cron: cronField(),
        timezone: timezoneField(),
        enabled: enabledField().optional(),
        render: renderField().optional(),
      }),
    },
    async (args) => run("schedule_create", () => service.createSchedule(tenant, args)),
  );

  server.registerTool(
    named("schedule_list"),
    {
      title: "Your schedules",
      description:
        "The caller's schedules, newest first: {items, nextCursor}, each as schedule_get " +
        `answers it. limit defaults to ${PAGE_SIZE_DEFAULT}, maximum ${PAGE_SIZE_MAX}. Pass ` +
        "nextCursor back as cursor to continue.",
      inputSchema: strictInput({ limit: limitField(), cursor: cursorField() }),
    },
    async (args) => run("schedule_list", () => service.listSchedules(tenant, defined(args))),
  );

  server.registerTool(
    named("schedule_get"),
    {
      title: "One schedule",
      description:
        "A schedule: {scheduleId, siteUrl, cron, timezone, enabled, nextRunAt, lastCrawlId, " +
        "render, credentials, createdAt, updatedAt}. nextRunAt is null while it is disabled.",
      inputSchema: strictInput({ scheduleId: scheduleIdField() }),
    },
    async ({ scheduleId }) => run("schedule_get", () => service.getSchedule(tenant, scheduleId)),
  );

  server.registerTool(
    named("schedule_update"),
    {
      title: "Change a schedule",
      description:
        "Change a schedule; send at least one of crawl, cron, timezone, enabled, render. What " +
        "you omit stays. crawl REPLACES the stored crawl and its credentials together: a crawl " +
        "without credential fields removes the stored ones. Changing the cron or timezone, or " +
        "enabling, recomputes nextRunAt from now; enabled false clears it. Answers the schedule " +
        "as schedule_get does. A refused request changes nothing.",
      inputSchema: strictInput({
        scheduleId: scheduleIdField(),
        crawl: crawlBodyField().optional(),
        cron: cronField().optional(),
        timezone: timezoneField().optional(),
        enabled: enabledField().optional(),
        render: renderField().optional(),
      }),
    },
    async ({ scheduleId, ...body }) =>
      run("schedule_update", () => service.updateSchedule(tenant, scheduleId, defined(body))),
  );

  server.registerTool(
    named("schedule_delete"),
    {
      title: "Delete a schedule",
      description:
        "Delete a schedule: {scheduleId, deleted: true}. Its stored credentials and its own " +
        "fire and skip history go with it. The crawls it already fired stay, as do their " +
        "findings and their lifecycle history.",
      inputSchema: strictInput({ scheduleId: scheduleIdField() }),
    },
    async ({ scheduleId }) => run("schedule_delete", () => service.deleteSchedule(tenant, scheduleId)),
  );

  server.registerTool(
    named("schedule_history"),
    {
      title: "What a schedule did, in order",
      description:
        "A schedule's own events, oldest first: {id, at, kind, scheduleId, crawlId, detail}. " +
        "kind is schedule_fired {crawlId} (a crawl was queued; look it up with crawl_status), " +
        "schedule_skipped {reason: overlap | not-allowed | credentials_unreadable | " +
        "identity_refused, crawlId on overlap: the crawl still holding the schedule, field on " +
        "identity_refused: a schedule stored before robots tokens whose userAgent names no " +
        "token of its own, fixed by schedule_update with a robotsUserAgent}, or schedule_chain_failed {link, " +
        "reason} (a fired crawl's render or rules link failed, or the process running it " +
        "stopped). " +
        `Paginated: {items, nextCursor}; limit defaults to ${PAGE_SIZE_DEFAULT}, ` +
        `maximum ${PAGE_SIZE_MAX}. A page read while events are still being written can miss ` +
        "one committed late; read again from the start (no cursor) for the complete list.",
      inputSchema: strictInput({ scheduleId: scheduleIdField(), limit: limitField(), cursor: cursorField() }),
    },
    async ({ scheduleId, ...page }) =>
      run("schedule_history", () => service.scheduleHistory(tenant, scheduleId, defined(page))),
  );

  server.registerTool(
    named("crawl_config_get"),
    {
      title: "A crawl's settings and how it is judged",
      description:
        "A crawl's stored settings and its JUDGEMENT — what you have changed about " +
        "how its findings are judged — and what its last rules run used. Answers " +
        "{crawlId, crawl, mutability, judgement, thresholds, judgedWith, " +
        "judgementStale}.\n\n" +
        "crawl is every setting the crawl was stored with, at its effective value " +
        "(findingCap is in judgement, not here); it is what config_validate " +
        "answered as effective for the body that started it, except that " +
        "credentials are shown, never their values: requestHeaders {name: " +
        "'[redacted]'}, httpAuth '[redacted]' and cookies [{name, value: " +
        "'[redacted]'}] appear when the crawl was given them. listUrlCount and " +
        "listDuplicates (a list crawl) and scopeChangedAt (when exclude or include " +
        "last changed through crawl_config_set, ISO, or null) are facts, never " +
        "set. mutability says, per " +
        "crawl key, whether it can change after the crawl starts: never, " +
        "whenPaused (only while the crawl is queued or paused) or always; the " +
        "operator's own budgets (maxResources, maxResourceHosts, maxBlockedUrls, " +
        "platformProfiles) are never, and judgement is always.\n\n" +
        "judgement is the crawl's block, {} when nothing is set: " +
        "{rules?: {[ruleId]: {disabled?: true, type?, priority?}}, " +
        "thresholds?: {[name]: number}, findingCap?: number | null}. findingCap " +
        "appears when the crawl's config sets one (null is uncapped) and is absent " +
        "when the default of 200 applies.\n\n" +
        "thresholds lists EVERY overridable threshold as {value, default, min, max, " +
        "overridden}: value is what the NEXT rules run will use, overridden is true " +
        "where the block sets it.\n\n" +
        "judgedWith is the stamp of the last completed rules run — {disabledRules, " +
        "thresholds (every one, at the effective values that run used), findingCap?} — " +
        "or null on a crawl nobody has " +
        "judged. judgementStale {stale, reasons} compares it with the current block " +
        "(reasons: overrides | thresholds | findingCap).",
      inputSchema: strictInput({ crawlId: crawlIdField() }),
    },
    async ({ crawlId }) => run("crawl_config_get", () => service.getCrawlConfig(tenant, crawlId)),
  );

  server.registerTool(
    named("crawl_config_set"),
    {
      title: "Change a crawl's settings or how it is judged",
      description:
        "Change a crawl's settings (crawl) and/or its judgement block, and answer " +
        "the result exactly as crawl_config_get does. Send at least one.\n\n" +
        "crawl is a set of NEW VALUES, {maxPages: 900}: each key is validated as " +
        "crawl_start validates it, and null is refused — a crawl field has no " +
        "unset. Only the fields crawl_config_get marks whenPaused can be changed " +
        "(maxPages, maxDepth, perHostDelayMs, maxConcurrency, renderBudgetPct, " +
        "renderMaxPages, renderSamplePerType, renderAccessibility, exclude, include, maxRedirectHops, " +
        "requestHeaders, httpAuth, cookies), and only while the crawl is queued " +
        "or paused: pause a running crawl with crawl_pause, set, then " +
        "crawl_resume. A never field (siteUrl, userAgent, userAgentPreset, robotsUserAgent, the host lists, " +
        "fetchResources, mode, urls, maxUrlLength) is refused 409 when its value " +
        "changes. ANY field sent with the value crawl_config_get shows is no " +
        "change, on any status — a credential sent back as '[redacted]' included — " +
        "so you may send back the whole crawl object crawl_config_get gave you " +
        "with one field edited. A changed exclude or include stamps scopeChangedAt, " +
        "and the resumed run files the pending URLs the new lists refuse as " +
        "excluded rows; pages already fetched stay. Credentials sent here replace " +
        "the stored ones (each field whole; an empty requestHeaders or " +
        "cookies, or httpAuth null — the one null accepted here — drops that kind), " +
        "stored only encrypted and never logged or answered; when the stored copy " +
        "cannot be read, a change must send every credential the crawl needs, or it " +
        "is refused CREDENTIALS_REQUIRED (409). A queued " +
        "crawl this server is already starting is refused 409 (pause it first). " +
        "maxPages cannot go below the pages " +
        "already crawled, nor, on a list crawl, below its distinct list; " +
        "perHostDelayMs keeps its floor, and a resumed crawl " +
        "never runs faster than the spacing it earned. A crawl change is also " +
        "refused while a render pass or crawl_rules is running over the crawl. " +
        "A refused request writes nothing, crawl and judgement alike.\n\n" +
        "judgement is a MERGE-PATCH (RFC 7396) of the " +
        "stored block: objects merge key by key, and null REMOVES a key — " +
        "{rules: {'title.too-long': null}} drops that rule's override, " +
        "{thresholds: {SLOW_MS: null}} returns SLOW_MS to its default, " +
        "{rules: null} clears every rule override. The one exception is findingCap, " +
        "where null is a value as it is at crawl_start: uncapped. Send 200 to return " +
        "to the default cap.\n\n" +
        "What can be set, per rule: disabled: true (re-enable by removing it), " +
        "type (issue | warning | opportunity) and priority (high | medium | low). " +
        "SEVERITY CANNOT BE SET — it is the engine's fact about the rule; change its " +
        "priority or disable it instead. Metric rules have no type or priority and " +
        "cannot be disabled. thresholds takes the names crawl_config_get lists, " +
        "each an integer within its bounds.\n\n" +
        "WHEN IT TAKES EFFECT. Rule overrides act on what is READ: a disabled " +
        "rule's findings leave issues_list, the CSV views and the exports at once, " +
        "and come back at once when it is re-enabled — they are stored either way. " +
        "Thresholds and findingCap change what a rules run PRODUCES, so they take " +
        "effect at the next crawl_rules; until then judgementStale says so. " +
        "Stored aggregates (site.health) are the last run's until the rules re-run.\n\n" +
        "REFUSED, each by name: a block the ruleset cannot apply (the message " +
        "names the path, e.g. rules.title.too-long.severity); and any change while " +
        "crawl_rules is running over the crawl — wait for it to answer, then set it. " +
        "Nothing is written when a change is refused.",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        crawl: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "New values for whenPaused crawl settings, e.g. {maxPages: 900, " +
              "perHostDelayMs: 500}. Only while the crawl is queued or paused.",
          ),
        judgement: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "The merge-patch to apply to the crawl's judgement block: {rules?, " +
              "thresholds?, findingCap?}. Validated against the ruleset after merging; " +
              "a refusal names the offending path.",
          ),
      }),
    },
    async ({ crawlId, crawl, judgement }) =>
      run("crawl_config_set", () =>
        service.setCrawlConfig(tenant, crawlId, {
          ...(crawl === undefined ? {} : { crawl }),
          ...(judgement === undefined ? {} : { judgement }),
        }),
      ),
  );

  server.registerTool(
    named("config_schema"),
    {
      title: "What crawl_start accepts",
      description:
        "The crawl_start arguments as a JSON Schema (draft 2020-12): {schema, " +
        "rulesetVersion}. Every field carries its description, its default where " +
        "it has one, and x-ariadne-mutable — never (fixed for the crawl's life: " +
        "siteUrl, userAgent, userAgentPreset, robotsUserAgent, probeHosts, legacyHosts, " +
        "sitemapUrls, fetchResources), " +
        "whenPaused (maxPages, maxDepth, perHostDelayMs, maxConcurrency, the " +
        "render budgets and renderAccessibility) or always (findingCap and the judgement block). The " +
        "judgement block lists every rule id it may name and every overridable " +
        "threshold with its minimum, maximum and default; rulesetVersion says which " +
        "ruleset those ids are from.\n\n" +
        "A default is what the ENGINE uses when the field is absent. The server's " +
        "operator may set their own defaults over it, so read config_validate's " +
        "effective config, not this, for what a crawl would actually run with.",
      inputSchema: strictInput({}),
    },
    async () => run("config_schema", () => Promise.resolve(service.configSchema())),
  );

  server.registerTool(
    named("config_validate"),
    {
      title: "Check crawl_start arguments without starting a crawl",
      description:
        "A dry run of crawl_start: {valid, errors: [{path, code, message}], " +
        "effective}. Nothing is created and nothing is fetched. valid: false is an " +
        "ANSWER, not a tool error — errors lists every refusal found, and the first " +
        "is the one crawl_start would refuse with, in the same words. code is " +
        "unknown_field | forbidden_field | invalid_type | out_of_range | invalid | " +
        "not_allowed | url_policy; the last two are the allowlist and the URL " +
        "policy, which are checked here exactly as at crawl_start, with no DNS " +
        "lookup (the seed's address is checked when the crawl runs).\n\n" +
        "effective, on a valid config, is what the crawl would be stored with: " +
        "the engine's defaults, then the server operator's, then yours, plus the " +
        "parsed judgement (null when none was given). It is null when invalid.",
      inputSchema: strictInput({
        config: z
          .unknown()
          .describe(
            "The crawl_start arguments to check, exactly as you would send them to " +
              "crawl_start: {siteUrl, maxPages?, …, judgement?}.",
          ),
      }),
    },
    async ({ config }) => run("config_validate", () => service.validateConfig(config)),
  );

  // -------------------------------------------------------------- the results

  server.registerTool(
    named("issues_list"),
    {
      title: "Findings, grouped by rule",
      description:
        "The triage view of a judged crawl: one row per rule that found " +
        "something — {ruleId, checkIds, severity, type, priority, category, title, " +
        "count, sampleUrls}. Ordered by severity (critical, warning, info) then rule id. " +
        "sampleUrls is at most five URLs and is a SAMPLE, not the list; get the " +
        "full list from issue_urls.\n\n" +
        "THE CRAWL'S JUDGEMENT IS APPLIED. type is issue | warning | opportunity " +
        "and priority is high | medium | low, after the crawl's overrides; " +
        "typeOverridden: true / priorityOverridden: true appear only where the " +
        "crawl's judgement sets that value. A rule the judgement disables still " +
        "ran and its findings are stored, but its group is left out here — the " +
        "answer's disabledRules names every such rule, so 'filtered out' and 'did " +
        "not fire' stay distinguishable. " +
        "On a LIST crawl, notMeasured names the rules its rules run did not run, as " +
        "{id, reason} (the crawl.list-mode marker's own list; [] on a spider crawl): an empty " +
        "answer for one of them is NOT MEASURED, never clean. " +
        "judgementStale {stale, reasons} says " +
        "whether the crawl's judgement has changed since its last rules run " +
        "(reasons: overrides | thresholds | findingCap); re-run crawl_rules to " +
        "clear it.\n\n" +
        "COUNTS AND CAPS. Some rules stop listing at a cap, so 'count' is the " +
        "number of rows the rule wrote. A capped row carries 'truncated': true " +
        "and one magnitude field: 'total' — the exact number of cases, of which " +
        "count were listed — or 'atLeast' — how many were SEEN before the rule " +
        "stopped looking, with the real number unknown. No 'truncated' field " +
        "means count IS the total. Quote total or 'at least atLeast' as the size " +
        "of the problem, never a capped count. (With a pageType filter, count is " +
        "that cohort's rows while total/atLeast stay the whole rule's magnitude.)\n\n" +
        "Filters, each refused by name if it names nothing this ruleset defines " +
        "(so an empty page always means 'nothing found', never 'you asked wrong'):\n" +
        "  severity  — critical | warning | info\n" +
        "  checkId   — an audit checklist id, e.g. CHECK-35. This is the filter " +
        "to use when you are walking a checklist.\n" +
        "  ruleId    — a single rule, e.g. links.orphan\n" +
        "  category  — a rule group, e.g. links, on-page, indexation\n" +
        "  pageType  — a page-template cohort as this crawl typed it, e.g. " +
        "product; '(untyped)' names the pages it could not type. Site-wide " +
        "findings belong to no cohort and are excluded by this filter.\n" +
        "ruleId, checkId and category intersect; a combination that can select no " +
        "rule is refused rather than answered with an empty page.\n\n" +
        `Paginated: {items, nextCursor, disabledRules, notMeasured, judgementStale}; limit ` +
        `defaults to ${PAGE_SIZE_DEFAULT}, maximum ${PAGE_SIZE_MAX}.`,
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        severity: z
          .string()
          .describe("Only findings at this severity: critical, warning or info.")
          .optional(),
        checkId: z
          .string()
          .describe(
            "Only findings from rules claiming this audit checklist id, e.g. 'CHECK-35'. " +
              "A check that only metric rules claim is refused with a pointer to metrics_get.",
          )
          .optional(),
        ruleId: z
          .string()
          .describe("Only findings from this rule, e.g. 'links.orphan'.")
          .optional(),
        category: z
          .string()
          .describe("Only findings from rules in this category, e.g. 'links'.")
          .optional(),
        pageType: z
          .string()
          .describe(
            "Only findings on pages of this template cohort, e.g. 'product'. Use " +
              "'(untyped)' for pages the crawl could not type. Validated against this " +
              "crawl's own pages.",
          )
          .optional(),
        limit: limitField(),
        cursor: cursorField(),
      }),
    },
    async ({ crawlId, ...rest }) => run("issues_list", () => service.listIssues(tenant, crawlId, defined(rest))),
  );

  server.registerTool(
    named("issues_overview"),
    {
      title: "Issues Overview: one row per rule",
      description:
        "THE ISSUES OVERVIEW of a judged crawl, with its judgement applied: " +
        "{crawlId, rulesetVersion, pagesJudged, rows, disabledRules, notMeasured, " +
        "judgementStale}. " +
        "One row per rule that found something — {ruleId, title, type, priority, " +
        "severity, category, checkIds, urls, percentOfJudged, marker?} — ordered by " +
        "type (issue, warning, opportunity), then priority (high, medium, low), then " +
        "urls descending, then ruleId. typeOverridden / priorityOverridden are present " +
        "(true) when the crawl's judgement sets them; severity is never overridable. " +
        "urls is the number of distinct URLs, as issue_urls lists them for the rule; " +
        "a finding that names no URL counts as one site-wide entry. issues_list's " +
        "count is FINDINGS and can exceed urls when a rule fires more than once per " +
        "URL. pagesJudged is site.health's Pages Judged as the rules " +
        "run stored it, and percentOfJudged is urls over it to one decimal place (it " +
        "can exceed 100 for a site-wide rule whose URLs are not judged pages, e.g. " +
        "sitemap.uncrawled, which lists sitemap URLs the crawl never fetched); both " +
        "are null when the crawl has no site.health row (and percentOfJudged when " +
        "pagesJudged is 0). Rules the crawl's judgement disables are left out and " +
        "named in disabledRules; rules a list crawl did not run are never a row, not " +
        "even a zero, and are named in notMeasured as {id, reason}; metric rules never appear. Not " +
        "paginated: one row per " +
        "rule, at most the ruleset's rule count.\n\n" +
        "A crawl no rules run has judged is refused (409): an empty overview would " +
        "read as a clean site. The same rows are a spreadsheet through export_crawl " +
        "(format=csv, view=issues_overview). issues_list is the grouped triage view " +
        "with sample URLs; this is the one-line-per-rule summary.",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        includeZero: z
          .boolean()
          .describe(
            "Also list every enabled page and query rule that found nothing, with urls 0. " +
              "Default false: only rules with at least one finding.",
          )
          .optional(),
      }),
    },
    async ({ crawlId, ...rest }) =>
      run("issues_overview", () => service.issuesOverview(tenant, crawlId, defined(rest))),
  );

  server.registerTool(
    named("crawl_overview"),
    {
      title: "Crawl Overview: counts that describe the crawl",
      description:
        "THE CRAWL OVERVIEW: counts that describe the crawl, not the site's quality: " +
        "{crawlId, sections, notMeasured, judgementStale}. Each section is " +
        "{id, entries: [{label, value, percent}]}; percent is value over the section's " +
        "total to one decimal place, null when that total is 0. Sections, in order:\n" +
        "  urls: Encountered, Fetched, Not fetched (frontier), Blocked by robots.txt " +
        "(stored), Blocked by robots.txt (dropped), and on a crawl with exclude or " +
        "include patterns Excluded by scope (stored) and Excluded by scope (dropped), " +
        "each taken from crawl_status's own " +
        "fields. Encountered is every frontier row (pending + leased + done + failed + " +
        "renderPending) plus robotsBlocked.recorded plus the stored excluded rows, and " +
        "the percents are against it. " +
        "Each dropped entry counts DISCOVERIES turned away, is not a subset of " +
        "Encountered, and its percent is null. The entries do not sum.\n" +
        "  fetch-class, status-class (2xx, 3xx, 4xx, 5xx, No response; Other status " +
        "only when a code outside 200-599 was stored), indexability (Indexable, then " +
        "each non-indexable reason), click-depth (0-9, 10+, Unreachable), discovery " +
        "(per discovered_via, then In a sitemap / Not in a sitemap), response-time: " +
        "each a partition of the crawl's pages, percent against the page count. " +
        "Indexability's Canonicalised reason uses the SQL rules' canonical predicate, " +
        "which counts a page with a relative, non-ASCII or dot-segment canonical as " +
        "Indexable. response-time buckets every page: Under 250 ms, 250–500 ms, " +
        "500–1000 ms, 1000–2000 ms, 2000+ ms (each [lo, hi)), and No response time; " +
        "then Over SLOW_MS (<n> ms), pages strictly over the crawl's SLOW_MS across " +
        "all pages, so it can exceed performance.slow-response's findings, which " +
        "count only judged pages.\n" +
        "  content: HTML: <page_type> (fetch class ok), Non-HTML: PDF|Image|CSS|" +
        "JavaScript|Other (fetch class non_html), Resource: Image|CSS|JavaScript. " +
        "Each percent is against its own group's subtotal. too_large and " +
        "unsupported_encoding pages are in neither page group.\n" +
        "  link-counts (judged crawls only): over the fetched-OK pages, inlinks, " +
        "outlinks (internal) and outlinks (external), each as p50, p90 and max; " +
        "integer counts, percent null.\n" +
        "  render: Pages rendered (live), then Render coverage (<ran|none|failed>) " +
        "from the stored render.coverage metric.\n" +
        "  issues-grid: finding rows by type/priority (issue/high … opportunity/low), " +
        "the crawl's overrides applied and the disabled rules' findings left out.\n\n" +
        "NOT MEASURED IS NAMED, NEVER ZERO. A section the crawl could not measure is " +
        "absent from sections and listed in notMeasured as {id, reason}: click-depth, " +
        "link-counts and issues-grid on a crawl no rules run has judged (never judged, " +
        "or a rules run in flight), link-counts on a crawl judged before link counts " +
        "existed (re-run the rules), render on a crawl that " +
        "never rendered. notMeasured MAY ALSO NAME ONE ENTRY of a measured section: " +
        "render-coverage (a rendered crawl not yet judged) and robots-blocked-dropped " +
        "(a crawl that predates the counter). An unjudged crawl is answered, not " +
        "refused. The same answer is a spreadsheet through export_crawl (format=csv, " +
        "view=crawl_overview).",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
      }),
    },
    async ({ crawlId }) => run("crawl_overview", () => service.crawlOverview(tenant, crawlId)),
  );

  server.registerTool(
    named("issue_urls"),
    {
      title: "One rule's findings, as a table",
      description:
        "Every finding one rule recorded on one crawl, as the report a client " +
        "acts on: {columns, items, nextCursor}. This is the action-plan feed — the " +
        "list you hand a developer — and the counterpart to issues_list's " +
        "five-URL sample.\n\n" +
        "COLUMNS ARE THE ANSWER'S OWN HEADER: [{key, label}], the four standard " +
        "columns first (address, statusCode, indexability, indexabilityStatus) " +
        "and then the ones this rule declares. Render the table from it. A " +
        "column whose key is one of the standard four is read off the ITEM; " +
        "every other column's key is read off item.evidence. A column marked " +
        "optional: true is one the rule writes only sometimes, so that cell is " +
        "blank by design.\n\n" +
        "EVERY ROW CARRIES: address (the URL — url is the same string under its " +
        "old name and goes away next release), statusCode, indexability " +
        "('Indexable' or 'Non-Indexable') and indexabilityStatus, which is why " +
        "it is not indexable: '' when it is, else Noindex, Canonicalised, " +
        "Redirected, Client Error, Server Error, Blocked by robots.txt, " +
        "Blocked by bot protection, No Response or Not HTML. Quote that word " +
        "rather than re-deriving it. All " +
        "three are NULL when the crawl has no page row for the URL — a site-wide " +
        "finding, a host variant that was probed but never crawled, a sitemap " +
        "URL the frontier never reached. Null there means NOBODY FETCHED IT, " +
        "never that it was fine.\n\n" +
        "It reads findings crawl_rules wrote. On a crawl that has not been judged " +
        "every rule answers {items: []}, and so does a rule that simply found " +
        "nothing — the two are indistinguishable here, so an empty answer means NOT " +
        "MEASURED YET until you have confirmed the rules ran. Confirm it with " +
        "crawl_status: rulesRunAt is the timestamp of the last completed rules " +
        "pass, and null means no complete pass is on record. Reach this tool " +
        "through issues_list, which only names rules that actually found something.\n\n" +
        "address is null for a site-wide finding (a fact about the crawl, not " +
        "about a page). evidence is the rule's own testimony, verbatim, and " +
        "carries the rule's own pageUrl key; columns is what says which of its " +
        "fields to print and under what heading. ruleId must name a rule that " +
        "FINDS; a metric rule measures instead and is refused with a pointer to " +
        "metrics_get.\n\n" +
        "For links.broken-internal, links.to-server-error and " +
        "robots.blocks-internal-urls there is a companion report: issue_inlinks " +
        "lists the links that POINT AT what this one found, which is where the " +
        "fix is made.\n\n" +
        "A rule the crawl's judgement disables is refused (409) rather than " +
        "answered with an empty page: its findings are stored, and an empty page " +
        "would read as 'this rule found nothing'. issues_list's disabledRules " +
        "names them. So is a rule a list crawl did not run (issues_list's " +
        "notMeasured): its empty page would read as clean where nobody looked.\n\n" +
        `Paginated: {items, nextCursor}; limit defaults to ${PAGE_SIZE_DEFAULT}, ` +
        `maximum ${PAGE_SIZE_MAX}. A large rule can have thousands of rows — ` +
        "follow the cursors, or use export_crawl if you want all of them at once.",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        ruleId: z
          .string()
          .describe("The rule whose findings to list, as issues_list reported it."),
        limit: limitField(),
        cursor: cursorField(),
      }),
    },
    async ({ crawlId, ruleId, ...rest }) =>
      run("issue_urls", () => service.listIssueUrls(tenant, crawlId, ruleId, defined(rest))),
  );

  server.registerTool(
    named("issue_inlinks"),
    {
      title: "The links that point at a broken target",
      description:
        "The companion report to issue_urls for the three rules that report a " +
        "TARGET the site links to: {columns, items, nextCursor}, one row per " +
        "LINK — {source, destination, anchor, statusCode}.\n\n" +
        "WHY IT EXISTS. links.broken-internal, links.to-server-error and " +
        "robots.blocks-internal-urls report the broken or robots-blocked URL, " +
        "once, however many pages link to it: one dead URL " +
        "linked from two hundred pages is one thing to fix, and two hundred " +
        "findings would bury it. But the fix is made in the SOURCE page's " +
        "markup, and a rule's sampleSources is a sample of ten. This is the " +
        "list. source is the page carrying the link, destination the URL it " +
        "points at, anchor the link's text (null for an image link or a bare " +
        "<a>), statusCode the destination's own crawled status — always null " +
        "for robots.blocks-internal-urls, whose destinations were never " +
        "requested.\n\n" +
        "ONLY THOSE THREE RULES HAVE ONE. Every other rule reports the page " +
        "itself, where 'what links here' is a different question from the " +
        "finding, and naming one is refused rather than answered with an empty " +
        "page — an empty page here would read as 'nothing links to it'.\n\n" +
        "It reads the links, not the findings, so it answers before crawl_rules " +
        "has ever run and a rule that CAPPED its findings still gets a complete " +
        "report here — which is also where the two reports stop lining up: on a " +
        "capped run this one can name a destination issue_urls never listed, " +
        "because the rule's listing stopped before reaching it.\n\n" +
        "A rule the crawl's judgement disables is refused (409), as issue_urls " +
        "refuses it.\n\n" +
        `Paginated: {items, nextCursor}; limit defaults to ${PAGE_SIZE_DEFAULT}, ` +
        `maximum ${PAGE_SIZE_MAX}. A site with many broken links has thousands ` +
        "of rows — follow the cursors, or export the links_to_4xx / links_to_5xx " +
        "CSV views for all of them at once.",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        ruleId: z
          .string()
          .describe(
            "The rule whose inlinks to list: 'links.broken-internal', " +
              "'links.to-server-error' or 'robots.blocks-internal-urls'. Any other " +
              "rule is refused — it has no inlinks " +
              "report.",
          ),
        limit: limitField(),
        cursor: cursorField(),
      }),
    },
    async ({ crawlId, ruleId, ...rest }) =>
      run("issue_inlinks", () => service.listIssueInlinks(tenant, crawlId, ruleId, defined(rest))),
  );

  server.registerTool(
    named("metrics_get"),
    {
      title: "Measured numbers",
      description:
        "What the crawl MEASURED rather than what it faulted: {metricId, scope, " +
        "scopeValue, value, title, explanation, checkIds, category}. These are the " +
        "quotable numbers for a report — value crosses verbatim as the metric rule " +
        "wrote it, so its shape belongs to the metric.\n\n" +
        "A crawl nobody has judged has no metrics AT ALL: crawl_rules is what " +
        "writes them, and until it has run this tool answers {items: []}. That " +
        "empty answer means NOT MEASURED YET — never 'this site has nothing worth " +
        "measuring'. The check is one field: crawl_status's rulesRunAt is the " +
        "timestamp of the last COMPLETED rules pass, and null means none is on " +
        "record (never judged, being judged now, or a run that died part-way). " +
        "Read it before you quote a number that is not there. " +
        "On a LIST crawl, notMeasured names the metrics (and rules) its rules run " +
        "did not run, as {id, reason} — an empty answer for one is NOT MEASURED; [] on a spider " +
        "crawl.\n\n" +
        "Filters, each refused by name if it names nothing this crawl measured:\n" +
        `  metricId   — a single metric, e.g. redirect.volume\n` +
        `  scope      — the cohort kind: ${METRIC_SCOPES_HINT}\n` +
        "  scopeValue — the cohort itself, e.g. a page type or a sitemap URL " +
        "(empty string for site scope)\n\n" +
        "judgementStale {stale, reasons} rides the answer, as on crawl_status: a " +
        "metric is a measurement the last rules run stored — site.health counted " +
        "the rules that run left enabled — so a stale judgement means these numbers " +
        "predate the crawl's current settings.\n\n" +
        `Paginated: {items, nextCursor, notMeasured, judgementStale}; limit defaults to ` +
        `${PAGE_SIZE_DEFAULT}, maximum ${PAGE_SIZE_MAX}.`,
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        metricId: z
          .string()
          .describe("Only this metric, e.g. 'redirect.volume'.")
          .optional(),
        scope: z
          .string()
          .describe(`Only metrics at this scope: ${METRIC_SCOPES_HINT}.`)
          .optional(),
        scopeValue: z
          .string()
          .describe(
            "Only metrics for this cohort value, e.g. the page type 'product'. Validated " +
              "against what this crawl actually measured.",
          )
          .optional(),
        limit: limitField(),
        cursor: cursorField(),
      }),
    },
    async ({ crawlId, ...rest }) => run("metrics_get", () => service.listMetrics(tenant, crawlId, defined(rest))),
  );

  server.registerTool(
    named("metric_table"),
    {
      title: "One metric as a table",
      description:
        "ONE METRIC, SHAPED INTO THE TABLE IT IS: {metricId, title, explanation, " +
        "howToFix, summary, columns, rows, note?, judgementStale}. judgementStale " +
        "is crawl_status's flag: true when the crawl's judgement has changed since " +
        "the rules run that wrote these rows. metrics_get serves a metric's " +
        "stored value verbatim, and its shape belongs to the metric — four " +
        "different shapes across the fourteen metrics, each needing its own " +
        "reader. This is the same numbers with the engine's own header on them.\n\n" +
        "columns is the header, in order: [{key, label}]. rows are objects keyed " +
        "by those keys — {[key]: string | number | boolean | null} — so a row is " +
        "rendered by walking columns and reading row[column.key] and nothing else. " +
        "The FIRST column is the row's scope wherever the rows are per scope: its " +
        "cell is the template name, the sitemap document's URL, or 'Site' for the " +
        "row that covers the whole crawl, and its label says which kind of row the " +
        "table holds (Template, Sitemap, or Scope where the site is the only row). " +
        "'(untyped)' is the cohort of pages the crawler could not type and " +
        "'(other)' the templates past a rollup cap; both are real cohorts and " +
        "print as they are.\n\n" +
        "summary is [{key, label, value}] — the SITE-LEVEL scalars that belong " +
        "above the table rather than in it (url.param-volumes' counts of the " +
        "site's parameters, which would otherwise repeat on every parameter row). " +
        "Empty on the metrics that have none, which is most of them.\n\n" +
        "A null cell is a value this metric did not write for that row — an empty " +
        "cell, never a zero. sitemap.structure is the one table whose two kinds of " +
        "row carry different facts: the site row counts the documents and the " +
        "per-document rows count their own entries, so the site-only columns are " +
        "null on a document row by design. Percentages are numbers under a label " +
        "ending '(%)'; byte counts are bytes; booleans are true/false.\n\n" +
        "note is present EXACTLY WHEN rows is empty, and it says which empty this " +
        "is: a judged crawl whose metric measured nothing, or a metric whose rows " +
        "hold an empty list. The two answers that are NOT an empty table are " +
        "refusals: a metricId this ruleset does not define, and a crawl no rules " +
        "pass has ever completed over — metrics are written by crawl_rules, and " +
        "'nobody has looked' is never served as 'there is nothing here'.\n\n" +
        "Not paginated: one metric's table is bounded by the crawl's cohorts and " +
        "by the metric's own caps, not by the size of the site. The same table is " +
        "a spreadsheet through export_crawl (format=csv, view=metric_table, " +
        "metricId), and its header — the same labels — is on rules_catalog's " +
        "`table` field so it can be laid out before the rows are asked for.",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        metricId: z
          .string()
          .describe(
            "The metric to table, e.g. 'site.health'. rules_catalog lists them (kind " +
              "'metric'); a rule that finds is refused here and has issue_urls instead.",
          ),
      }),
    },
    async ({ crawlId, metricId }) =>
      run("metric_table", () => service.metricTable(tenant, crawlId, metricId)),
  );

  server.registerTool(
    named("pages_query"),
    {
      title: "The crawled pages",
      description:
        "The crawl's pages, slim and filtered: {url, statusCode, fetchClass, " +
        "fetchReason, pageType, indexable, depth, clickDepth, inlinksInternal, " +
        "outlinksInternal, outlinksExternal, linkScore, discoveredVia, " +
        "wordCount, renderableWordCount, rendered, renderedWordCount, " +
        "renderedRenderableWordCount, renderError}. " +
        "Use it to answer questions about the site itself — how deep the blog is, " +
        "which product pages are non-indexable, which URLs only the sitemap knows " +
        "about, what a render actually added — rather than about its faults.\n\n" +
        "TWO DEPTHS, AND ONLY ONE OF THEM IS ABOUT THE SITE. depth is DISCOVERY " +
        "depth: how far into the crawl the frontier found the URL. Every sitemap " +
        "entry is enqueued as a starting point, so a page no link on the site " +
        "reaches is recorded at depth 0 — which is why a sitemapped site looks " +
        "flat here and means nothing by it. clickDepth is the shortest chain of " +
        "internal links from the home page: 0 is the home page, and NULL means no " +
        "chain of links reaches the page at all. Null is the finding — the page " +
        "exists only in the sitemap — and it is never to be read as zero. It is " +
        "also null on every page of a crawl the rules have not run over, since the " +
        "search that computes it runs with them; crawl_status's rulesRunAt is what " +
        "tells the two nulls apart.\n\n" +
        "LINK FACTS, written by crawl_rules. inlinksInternal is the number of distinct " +
        "internal pages linking to the URL (nofollow counted, self-links not), a 0 " +
        "included. outlinksInternal and outlinksExternal are the distinct targets on " +
        "a fetched-OK page. linkScore is 0-100: the share of internal link weight " +
        "the page holds (random-surfer model, damping 0.85), log-scaled so 100 is " +
        "the crawl's top page; null for a page outside the link graph. Every one is " +
        "null on a crawl the rules have never judged and on one judged before these " +
        "existed, which is not measured and never zero: run crawl_rules " +
        "(crawl_status's rulesRunAt tells an unjudged crawl apart). On a judged " +
        "crawl a non-null inlinksInternal beside a null linkScore means the page is " +
        "outside the link graph (not fetched OK), a value, not a gap.\n\n" +
        "TWO WORD COUNTS, AND THEY MEAN DIFFERENT THINGS. wordCount is every word " +
        "of visible text in the HTML. renderableWordCount is that count minus the " +
        "words the page's own markup says are not displayed (hidden attributes, " +
        "inline display:none, closed dialogs and details) — always the smaller of " +
        "the two, and the number a thin-content judgement is made on. Quote " +
        "renderableWordCount when you are asking whether a page has enough content; " +
        "the gap between them is markup that ships but does not show. It is null on " +
        "a page crawled before this measurement existed, which is 'never measured', " +
        "not zero — do not fall back to wordCount there, it counts something else.\n\n" +
        "AND TWO RENDERED WORD COUNTS, MEASURED BY DIFFERENT INSTRUMENTS. " +
        "renderedWordCount is the browser's innerText: what a reader sees, and no " +
        "rule reads it. renderedRenderableWordCount is the crawl's OWN analyzer run " +
        "over the post-JavaScript DOM — the same function that produced " +
        "renderableWordCount over the bytes the server sent — so those two are the " +
        "pair content.csr-dependent subtracts, and chrome present in both documents " +
        "cancels between them. Before recording that rule's silence as a pass, read " +
        "both on the rendered pages and satisfy yourself it had a way to fire. " +
        "renderedRenderableWordCount is null on every page of a crawl rendered " +
        "before the measurement existed, which such a crawl is REFUSED on rather " +
        "than judged.\n\n" +
        "fetchReason is why a row has no usable body, in plain words, and is null " +
        "for a page that fetched normally. On fetchClass 'blocked' it names the " +
        "status, how many attempts the URL got, and the per-host spacing the engine " +
        "had backed off to before giving up — read it before deciding whether a " +
        "blocked page means 'crawl slower' or 'this site refuses us'.\n\n" +
        "THE SECOND OBSERVATION, on the five fields that carry it. fetchedAt is " +
        "when the crawl fetched the page. The other four are the 5xx " +
        "re-verification pass's answer: every page whose first fetch ended 5xx is " +
        "asked once more at crawl end, at least 60 seconds later, and " +
        "recheckFetchClass, recheckStatusCode, recheckReason and recheckAt are what " +
        "it got. recheckFetchClass NULL MEANS NOBODY ASKED and never 'it was " +
        "fine' — the pass only ever asks about a server_error row, so null is what " +
        "every healthy page carries. server_error again is a confirmed outage; any " +
        "other ANSWER from the site (ok, redirect, client_error, non_html, " +
        "too_large, unsupported_encoding) is the transient case, and it is the one " +
        "thing that moves a page from http.server-error to " +
        "http.server-error-transient; timeout, network_error, blocked and " +
        "disallowed are the second look learning nothing, and the finding stays " +
        "critical. recheckReason with a NULL class is the pass declining to ask and " +
        "saying why (recheck-cap, its 500-row budget), which is a different fact " +
        "from both nulls together. recheckAt is null exactly when " +
        "recheckFetchClass is. crawl_status's recheck block is the same evidence " +
        "counted, and its passAt is what says whether a pass ran at all.\n\n" +
        "WHICH PASS WROTE WHAT, because a filter can outrun the evidence. The rows " +
        "themselves — url, statusCode, fetchClass, pageType, indexable, depth, " +
        "discoveredVia, wordCount, renderableWordCount — are written by the CRAWL, " +
        "so they are complete as soon as it finishes and crawl_rules is not needed " +
        "for them (crawl_status's rulesRunAt is what says whether the rules have " +
        "run; it says nothing about these). clickDepth is the exception among the " +
        "crawl's own columns: it is computed by crawl_rules, so it is null " +
        "everywhere until the rules have run over the crawl. rendered, " +
        "renderedWordCount, renderedRenderableWordCount and renderError are written " +
        "by crawl_render: before that " +
        "pass has run, rendered is false on every page and 'rendered: true' answers " +
        "{items: []}, which means NOT MEASURED YET rather than 'nothing was " +
        "rendered'. Check whether a pass ran before reading anything into a " +
        "rendered filter: render.coverage's renderPassEvidence answers it " +
        `('${RENDER_PASS_EVIDENCE.none}' means no pass left a trace; ` +
        `'${RENDER_PASS_EVIDENCE.failed}' means the LAST render pass could not start — ` +
        "renderLaunchError says why, the pages it selected are still pending and a later " +
        "crawl_render retries them; rows an earlier pass rendered (pagesRendered or " +
        "renderFailures above 0) are still that pass's evidence and its findings stand, " +
        "and NOT MEASURED applies only to what no pass rendered (to everything when both " +
        "counts are 0); it is neither 'rendered' nor 'no render needed'), while " +
        "crawl_status's renderPassCount is only the rendered-page count of the last pass " +
        "that LAUNCHED — a pass that could not start leaves it unchanged (read " +
        "renderPassEvidence for that) — and its 0 is also what a crawl nobody rendered " +
        "reports.\n\n" +
        "Filters:\n" +
        "  pageType   — a template cohort as this crawl typed it; '(untyped)' for " +
        "the pages it could not type\n" +
        "  statusCode — an exact HTTP status, 100..599\n" +
        "  indexable  — true or false. A 200 PDF is indexable unless its " +
        "X-Robots-Tag says noindex; other non-HTML answers are false. A page " +
        "whose indexability the crawl never " +
        "settled comes back with indexable null and matches NEITHER value; read " +
        "those off an unfiltered listing.\n" +
        "  rendered   — true or false: whether the render pass re-fetched it. " +
        "renderError is why an ATTEMPTED render produced nothing; null there is " +
        "not the same as 'it worked'.\n" +
        `  fetchClass — how the fetch ended: ${FETCH_CLASS_HINT}. ` +
        "'blocked' is the WAF/rate-limiter cohort crawl_status counts, listed URL " +
        "by URL.\n" +
        `  discoveredVia — how the crawler first reached the URL: ${DISCOVERED_VIA_HINT}. ` +
        "'sitemap' with no link ever found to the page is the orphan cross-check.\n\n" +
        "Ordered by URL. Paginated: {items, nextCursor}; limit defaults to " +
        `${PAGE_SIZE_DEFAULT}, maximum ${PAGE_SIZE_MAX}. This is not an export — a ` +
        "whole 50k-page crawl belongs in a file, not in your context; see " +
        "export_crawl.",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        pageType: z
          .string()
          .describe("Only pages of this template cohort, e.g. 'product', or '(untyped)'.")
          .optional(),
        statusCode: z
          .number()
          .describe("Only pages whose HTTP status was exactly this, e.g. 404.")
          .optional(),
        indexable: z
          .boolean()
          .describe("Only pages the crawl judged indexable (true) or not (false).")
          .optional(),
        rendered: z
          .boolean()
          .describe("Only pages the render pass re-fetched (true) or did not (false).")
          .optional(),
        fetchClass: z
          .string()
          .describe(`Only pages whose fetch ended this way: ${FETCH_CLASS_HINT}.`)
          .optional(),
        discoveredVia: z
          .string()
          .describe(
            `Only pages the crawler first reached this way: ${DISCOVERED_VIA_HINT}.`,
          )
          .optional(),
        limit: limitField(),
        cursor: cursorField(),
      }),
    },
    async ({ crawlId, ...rest }) => run("pages_query", () => service.listPages(tenant, crawlId, defined(rest))),
  );

  server.registerTool(
    named("structured_data"),
    {
      title: "The crawl's structured data, page by page",
      description:
        "One row per page that carries structured data — a JSON-LD, microdata or " +
        "RDFa block — or a JSON-LD parse error or microdata error: {url, pageType, " +
        "indexable, formats, types, nodes, warningCount, infoCount, infoCountAtLeast, " +
        "jsonLdParseErrors, microdataErrors, skips, blocksAtCap, blocksDropped, nodesDropped, problemsCapped}. A page with " +
        "neither is not listed. Use it to see which templates publish which markup, and where " +
        "the problems are, before reading the schema.* findings.\n\n" +
        "formats are the syntaxes found, distinct and sorted. types are every type the " +
        "page's top-level nodes state, in authored order, each once. nodes are the page's " +
        "top-level nodes (each @graph member is one; a member holding only an @id is a " +
        "reference, not a node), in block order: {format, path, type, types, typesCapped, " +
        "properties, propertiesCapped} — type the primary type as the markup states it " +
        "(null when untyped), types every type the node states (a microdata or RDFa node " +
        "lists every itemtype / typeof token from extraction 5; a page at extraction 4 kept only the first), properties " +
        "the node's property names; both lists are capped per node, with typesCapped and " +
        "propertiesCapped true when cut short. Structured data is judged by the " +
        "schema.org vocabulary and the JSON-LD, Microdata and RDFa specs; which " +
        "properties a page needs is yours to judge.\n\n" +
        "TWO COUNTS, NAMED AFTER THE SEVERITIES. warningCount is unknown types, " +
        "unknown properties, type mismatches, empty values, plus " +
        "jsonLdParseErrors and microdataErrors. infoCount is pending or " +
        "superseded properties and references (a bare @id) that no block of the " +
        "same page defines — linking to an entity defined elsewhere is legal, so " +
        "read those as facts to check. Ids are resolved against the page URL (or " +
        "a declared @base). On a crawl not wholly at extraction 4 references are " +
        "not counted, and notMeasured says so. blocksAtCap: the page had " +
        "blocks past the per-page limit, so an id may be defined in a block " +
        "that was not stored (from extraction 5 it is blocksDropped > 0). blocksDropped: " +
        "how many blocks past the per-page limit were not stored. nodesDropped: how many " +
        "nodes past the per-block limit were not stored. Both are null on a page crawled at " +
        "an extraction below version 5, which did not count them. problemsCapped: a block cut one of the lists these counts " +
        "read at its per-block limit, so the counts may be short; the unresolved-reference part of infoCount is " +
        "exact, a reference past the 50th included, and problemsCapped is also true when the page has more than " +
        "50 unresolved references (the finding lists 50 ids and gives the exact count, at least that many " +
        "when infoCountAtLeast). infoCountAtLeast: " +
        "a block left ids out of its verdict (an id over 2 KiB once resolved, or more than 256 KiB of ids), so " +
        "infoCount is a lower bound, at least that many, never a guess; false otherwise. The " +
        "problem-by-problem detail is the structured_data_nodes CSV view " +
        "(export_crawl format=csv), one row per block and problem; its unresolved-reference rows " +
        "are not cut at 50, say '(path not recorded)' and '(written form not recorded)' for a reference past " +
        "a block's first 50, and say the list " +
        "is incomplete when infoCountAtLeast is true.\n\n" +
        "NULL IS NOT ZERO. microdataErrors and skips are null on a page crawled " +
        "before microdata was read (extraction below version 4): nobody looked, " +
        "so warningCount there has no microdata errors in it. skips counts what " +
        "the reader dropped — itemref elements it does not follow, full-RDFa " +
        "constructs RDFa Lite does not interpret, values past the per-page cap.\n\n" +
        "REFUSED, never answered empty, on a crawl the rules have not judged " +
        "(the counts are written by crawl_rules) and on a crawl judged before " +
        "structured data validation existed: run crawl_rules and ask again.\n\n" +
        "Filters (each selects PAGES; the row is always the whole page):\n" +
        "  pageType — a template cohort as this crawl typed it; '(untyped)' for " +
        "the pages it could not type\n" +
        `  format   — ${STRUCTURED_DATA_FORMATS.join(", ")}: pages holding at least ` +
        "one block of that syntax\n\n" +
        "Ordered by URL. Paginated: {items, nextCursor, notMeasured}; limit defaults to " +
        `${PAGE_SIZE_DEFAULT}, maximum ${PAGE_SIZE_MAX}. The CSV view's Problem ` +
        `column is one of: ${STRUCTURED_DATA_PROBLEMS.join(", ")}. The CSV also ends with the ` +
        "page's Blocks Dropped and Nodes Dropped, repeated on each of its rows, empty where null.",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        pageType: z
          .string()
          .describe("Only pages of this template cohort, e.g. 'product', or '(untyped)'.")
          .optional(),
        format: z
          .string()
          .describe(
            `Only pages holding a block of this syntax: ${STRUCTURED_DATA_FORMATS.join(", ")}.`,
          )
          .optional(),
        limit: limitField(),
        cursor: cursorField(),
      }),
    },
    async ({ crawlId, ...rest }) =>
      run("structured_data", () => service.listStructuredData(tenant, crawlId, defined(rest))),
  );

  server.registerTool(
    named("anchors_by_target"),
    {
      title: "Which anchor texts link to each page",
      description:
        "One row per page that at least one other page of the crawl links to, any " +
        "fetch class: {url, pageType, inlinks, distinctAnchors, topAnchors, " +
        "emptyAnchors, nonDescriptiveAnchors, genericShare}. A page nothing links to " +
        "is not listed. Use it to see how the site describes its own pages in link " +
        "text, and which targets are linked with text that says nothing, before " +
        "reading links.non-descriptive-anchor, links.no-anchor-text and " +
        "links.anchors-generic-only.\n\n" +
        "WHAT IS COUNTED: DISTINCT SOURCE PAGES, throughout. inlinks is the page's " +
        "internal inlink count as pages_query's inlinksInternal gives it (distinct " +
        "pages linking to it, itself excluded, nofollow links counted). Every anchor " +
        "count is the number of distinct source pages using that anchor on a link to " +
        "the target, so a page that links twice with the same text counts once, and " +
        "no count passes inlinks.\n\n" +
        "Anchors are compared lower-cased, trimmed, with runs of whitespace collapsed. " +
        "distinctAnchors counts the distinct anchors, the empty one included. " +
        `topAnchors are the ${ANCHORS_TOP_N} most frequent NON-EMPTY anchors, {text, count}, ` +
        "count descending then text ascending. emptyAnchors is the source pages whose " +
        "link has no text at all (an aria-label does not give it any: this is about " +
        "link text). nonDescriptiveAnchors is the source pages whose link text is " +
        "wholly a generic phrase ('click here', 'read more', ...); a page counts in " +
        "each class any of its links to the target uses. genericShare is the source " +
        "pages EVERY ONE of whose links to the target is empty or non-descriptive, " +
        "over inlinks, to four places: a page with 'read more' and a descriptive link " +
        "does not count, so genericShare is 1 exactly when every inlink anchor is " +
        "generic, the condition links.anchors-generic-only fires on (once inlinks " +
        "reach its threshold). It never passes 1.\n\n" +
        "REFUSED, never answered empty, on a crawl the rules have not judged and on " +
        "one judged before link counts existed (409): run crawl_rules and ask again.\n\n" +
        "pageType filters the TARGETS by template cohort; '(untyped)' for the pages " +
        "the crawl could not type. Ordered by URL. " +
        `Paginated: {items, nextCursor}; limit defaults to ${PAGE_SIZE_DEFAULT}, ` +
        `maximum ${PAGE_SIZE_MAX}. Pass nextCursor back as cursor to continue. The ` +
        "same rows are a spreadsheet through export_crawl (format=csv, " +
        "view=anchors_by_target).",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        pageType: z
          .string()
          .describe("Only target pages of this template cohort, e.g. 'product', or '(untyped)'.")
          .optional(),
        limit: limitField(),
        cursor: cursorField(),
      }),
    },
    async ({ crawlId, ...rest }) =>
      run("anchors_by_target", () => service.listAnchorsByTarget(tenant, crawlId, defined(rest))),
  );

  server.registerTool(
    named("robots_get"),
    {
      title: "The site's robots.txt, as this crawl read it",
      description:
        "The robots.txt this crawl actually obeyed, out of its stored evidence: " +
        "{crawlId, robotsUrl, outcome, raw, truncated, crawlDelaySec, note, " +
        "sitemapSources, suppliedSitemaps, userAgent, robotsUserAgent}. Nothing is re-fetched — this is the text the " +
        "crawler read at crawl time, which is what its findings were judged " +
        "against. A file that has changed since is a fact about the site, and " +
        "fetching the current one here would hide it.\n\n" +
        "outcome is the fact to read first, because the three are not degrees of " +
        "the same thing: 'read' means the site's rules applied; 'absent' means the " +
        "site answered 4xx and there are no rules, so the crawl was allow-all — a " +
        "normal, reportable state; 'unreachable' means the site COULD NOT TELL US " +
        "its rules (5xx, timeout, refused), which is not the same as having none, " +
        "and note says what was done about it.\n\n" +
        "raw is the file's text, or null when there was nothing to read. truncated " +
        "true means raw is a 500KB PREFIX: a rule you cannot find in it may simply " +
        "be past the cap, so do not report 'robots.txt does not disallow X' from a " +
        "truncated copy. crawlDelaySec is the delay the crawl honoured. " +
        "sitemapSources are the Sitemap: lines THIS FILE declared; suppliedSitemaps " +
        "are the documents the crawl was handed at start (crawl_start's sitemapUrls), " +
        "which the walk read as well. The two are separate because the difference is " +
        "the finding: a sitemap that only appears in suppliedSitemaps is one the site " +
        "publishes and does not declare, and a document in both was declared and " +
        "re-supplied — the walk fetched it once. userAgent " +
        "is the header string the crawl identified as; robotsUserAgent is the one " +
        "product token its groups and crawl-delay were matched against (Googlebot, " +
        "bingbot, AriadneBot or a custom one) — the groups in the file that " +
        "governed it, which matters when the file has per-agent sections. " +
        "robotsUserAgent is null for a crawl stored before it existed, which " +
        "matched its full userAgent. A crawl started with a userAgentPreset " +
        "presented a spoofed bot identity: a site that verifies bots by IP " +
        "address or reverse DNS (Cloudflare, most CDNs) fails it, and a preset " +
        "never bypasses a challenge.\n\n" +
        "Refused for a crawl that never completed discovery: there is no stored " +
        "copy, and 'we have no record' must not be served as 'the site has no " +
        "robots.txt'.",
      inputSchema: strictInput({ crawlId: crawlIdField() }),
    },
    async ({ crawlId }) => run("robots_get", () => service.getRobots(tenant, crawlId)),
  );

  server.registerTool(
    named("rules_catalog"),
    {
      title: "Every rule this engine can apply",
      description:
        "The whole ruleset, with the client-facing copy each rule would report " +
        "with: {rulesetVersion, rules: [{id, kind, severity, type?, priority?, " +
        "category, checkIds, title, explanation, howToFix, columns?, table?, " +
        "marker?}]}. kind is page | query | metric, severity " +
        "is critical | warning | info, type is issue | warning | opportunity and " +
        "priority is high | medium | low (both absent on a metric rule, which " +
        "has no findings to triage), and checkIds trace each rule to the audit " +
        "checklist. The rules that FIND are ordered by severity then rule id — the " +
        "order issues_list returns its groups in. The METRIC rules follow them as " +
        "one block, in the order their tables declare (table.order, lower first, " +
        "ties by id), which is the order a client should lay the metric section " +
        "out in.\n\n" +
        "columns is the rule's REPORT, column by column — [{key, label, " +
        "optional?}], the same list issue_urls serves beside its rows, so a table " +
        "can be laid out before the rows are asked for. It is absent on a metric " +
        "rule, which writes no finding rows, and on every rule that finds it " +
        "begins with the four standard columns: address, statusCode, " +
        "indexability, indexabilityStatus.\n\n" +
        "table is the METRIC's report and is the mirror of columns: present on " +
        "every metric rule and on no other, absent on every rule that finds. It is " +
        "{columns: [{key, label}], summary: [{key, label}], order?} — the header of " +
        "that metric's table, the labels of the site-level scalars above it, and the " +
        "metric's place in the metric section; the same lists metric_table serves " +
        "beside its rows, so the table can be laid out before the numbers are asked " +
        "for. The two fields are never both present and never both absent.\n\n" +
        "This is the CHECKLIST: what the engine looks for, including the checks a " +
        "site passed and the checks nobody has run yet. issues_list can only name " +
        "the rules that found something, so it cannot answer 'what else was " +
        "examined'. Use this to render or walk the full list; use issues_list for " +
        "the findings themselves.\n\n" +
        "marker is present on a NOT MEASURED marker and on no other rule, and its " +
        "value is the crawl condition whose silence that marker explains. A marker " +
        "rule's findings say a check COULD NOT BE ANSWERED on this crawl — they are " +
        "facts about the crawl, not defects in the site — so do not file them with " +
        "the site's issues. They are all severity info, which is why severity alone " +
        "cannot tell them apart: read this field, not a list of your own.\n\n" +
        "WITH crawlId, every rule additionally carries `fired`, and it has THREE " +
        "states that mean three different things:\n" +
        "  fired absent      — no crawlId was given. Nobody has looked; this is " +
        "the bare checklist.\n" +
        "  fired: null       — the crawl exists and has never been judged: no rules " +
        "pass has completed over it (crawl_status's rulesRunAt is null). Nothing " +
        "is known about this rule on this site. Run crawl_rules first.\n" +
        "  fired: {count: N} — a rules pass completed, and this rule wrote N " +
        "findings. count: 0 is a real measurement: the rule ran and found nothing " +
        "on this site.\n" +
        "NEVER READ A NULL AS A ZERO. One is a clean check; the other is a " +
        "question nobody has asked yet.\n\n" +
        "fired.atLeast: true beside the count means the rule CAPPED its listing, " +
        "so count is a floor rather than the number of cases — report it as 'N or " +
        "more' and read the exact magnitude (truncated + total | atLeast) off " +
        "issues_list, which owns it. No atLeast means count is the whole number.\n\n" +
        "fired.measuresOnly: true marks a rule with kind 'metric', which measures " +
        "rather than finds: it writes no issues, so its count is 0 on EVERY judged " +
        "crawl whatever the site is like. That zero is structural and is not a " +
        "check the site passed — the flag is on the payload so it cannot be missed. " +
        "Its numbers are in metrics_get (which is also what issue_urls tells you " +
        "when you name a metric rule there).\n\n" +
        "WITH crawlId, the crawl's judgement is applied as well. type and " +
        "priority are that crawl's, after its overrides, with typeOverridden: " +
        "true / priorityOverridden: true where its judgement sets the value. " +
        "disabled: true marks a rule the crawl's judgement disables: it still " +
        "ran, and fired.count still counts its stored findings, which every " +
        "findings listing and export leaves out until it is re-enabled. The " +
        "copy is rendered with the thresholds the crawl's findings were judged " +
        "with, and the answer adds thresholds (those values, by name) and " +
        "judgementStale {stale, reasons} — stale when the crawl's judgement has " +
        "changed since its last rules run (reasons: overrides | thresholds | " +
        "findingCap), so a threshold override is in the copy only after " +
        "crawl_rules re-runs.\n\n" +
        "The copy is always the CURRENT ruleset's (rulesetVersion says which), " +
        "including when the named crawl was judged by an older one. A crawl " +
        "holding findings for a rule this ruleset no longer defines is refused " +
        "rather than answered with a count missing from the list — re-run " +
        "crawl_rules over it.\n\n" +
        "Not paginated: the ruleset is a fixed list that does not grow with the " +
        "size of a crawl — but it is not small, and there is no cursor to take it " +
        "in pieces. Every rule's full copy is tens of kilobytes in one answer " +
        "(about 200KB, roughly 50k tokens, at this ruleset), so spend the context " +
        "deliberately: if you only need the rules that FOUND something, " +
        "issues_list is a fraction of the size.",
      inputSchema: strictInput({
        crawlId: z
          .string()
          .describe(
            "Join this crawl's fired state onto every rule. Omit for the bare " +
              "checklist — the rules and their copy, with no `fired` field at all.",
          )
          .optional(),
      }),
    },
    async (args) => run("rules_catalog", () => service.rulesCatalog(tenant, defined(args))),
  );

  server.registerTool(
    named("crawl_compare"),
    {
      title: "What changed between two crawls of one site",
      description:
        "Two crawls of the SAME site, rule by rule: what appeared, what went away, " +
        "and what is still there. Answers {base, head, matchedBy, comparable, caveats, rules}.\n\n" +
        "base and head each carry {crawlId, siteUrl, landedOn, rulesRunAt, rulesetVersions, " +
        "findingCap, findingsCount}. rulesetVersions is read off the FINDINGS' own " +
        "stamp, not off the crawl row — a crawl made under one ruleset and judged " +
        "later under another is stamped with the one that judged it — and it is a " +
        "list because a crawl can hold rows from more than one. It is empty for a " +
        "judged crawl that wrote no findings.\n\n" +
        "Each row of rules is {ruleId, severity, category, checkIds, title, " +
        "baseCount, headCount, baseUrls, headUrls, new, resolved, persisting, " +
        "baseTruncated, headTruncated}, ordered by severity then rule id — the " +
        "order issues_list uses. Every rule with findings in EITHER crawl appears; " +
        "there is no cursor, because the list is bounded by the ruleset rather than " +
        "by the site.\n\n" +
        "WHERE A ROW'S FIELDS COME FROM, because the two halves differ. severity is " +
        "read off the ROWS — the head crawl's, which is the current reading, or the " +
        "base's for a rule that fired only there — so it is a fact about what was " +
        "recorded. category, checkIds and title are the CURRENT ruleset's copy, " +
        "joined at read time, exactly as issues_list and rules_catalog join it. On a " +
        "comparison across two rulesets that asymmetry is visible: both sides are " +
        "labelled with today's copy even where the older side's rule was titled or " +
        "filed differently when it ran. The counts are each crawl's own; the words " +
        "beside them are today's.\n\n" +
        "WHAT COUNTS AS THE SAME FINDING IN TWO CRAWLS: the pair (rule, page URL). " +
        "Nothing else survives a re-crawl — a finding's internal key is often a hash " +
        "of the CONTENT it found, which changes the moment the site edits a word, so " +
        "diffing on it would report an unchanged problem as one fixed and one new. " +
        "The consequence is that a rule which can fire more than once on a page " +
        "COLLAPSES TO PER-URL PRESENCE here: images.oversized files one finding per " +
        "IMAGE and wrote 833 of them across 157 URLs on the reference site, and this " +
        "tool sees 157 things. That is why every row carries both numbers — baseCount and " +
        "headCount are the finding ROWS (the numbers issues_list reports), baseUrls " +
        "and headUrls are the distinct URLs the diff is actually over — and why the " +
        "arithmetic that always holds is stated in URLs: headUrls = new + " +
        "persisting, and baseUrls = resolved + persisting. A site-wide finding has " +
        "no page URL and compares by rule presence alone; it appears in the " +
        "drill-down as url null.\n\n" +
        "WHERE EACH CRAWL LANDED. base.landedOn and head.landedOn are the origins " +
        "each crawl's start url's redirect chain ended on (null for a list crawl, " +
        "which has no start page) — the crawler follows the site's redirects and " +
        "stays where it is sent. Two crawls that landed on one origin pair findings " +
        "on the exact page URL (matchedBy url), whatever address each was typed as. " +
        "When they landed on different origins (the site moved between them, e.g. " +
        "http to https), matchedBy is path: each base page URL on the base's landing " +
        "origin is read in the head's first, so a moved site is not every finding " +
        "resolved and new; path and query still match exactly, and a base URL on any " +
        "other host is matched as it is. If two of one rule's base URLs would pair " +
        "with one head URL, the comparison is refused with 409 naming the rule and " +
        "both; a spider crawl with no stored page for its start url is refused with " +
        "409 too.\n\n" +
        "READ comparable BEFORE READING A CHANGE. It is false when the engine can " +
        "see that the two sides' numbers were produced under different conditions, " +
        "and every reason is in caveats as {code, message}:\n" +
        "  ruleset-mismatch    — the two were judged by different rulesets. A rule " +
        "can change what it looks for and how severely it reports it, so a count " +
        "that moved may be the ruleset moving rather than the site.\n" +
        "  ruleset-unrecorded  — a side records no ruleset at all: it wrote no " +
        "findings, or its findings predate the version stamp and carry an empty one. " +
        "Nothing says which rules ran, so there is nothing to check — never read " +
        "this as agreement.\n" +
        "  ruleset-mixed       — a side holds findings from more than one ruleset " +
        "version, so no single version describes it.\n" +
        "  finding-cap-differs — the two ran under different finding caps. A listing " +
        "rule stops writing rows at its cap, so a count that moved may be the cap " +
        "moving rather than the site; baseTruncated / headTruncated say which rules " +
        "were actually cut on which side.\n" +
        "  severity-changed    — a rule is recorded at different severities on the " +
        "two sides. The row reports the HEAD severity, which is the current reading.\n" +
        "  judgement-overrides — a side's judgement (crawl_config_set) disables rules; " +
        "the message names the crawl and how many. Their stored findings ARE counted " +
        "here, while that crawl's issues_list leaves them out. It does not change " +
        "comparable.\n" +
        "This is a STATEMENT, NOT A REFUSAL: the counts are returned either way, and " +
        "it is for you to decide whether to quote a change. comparable true is the " +
        "weaker claim it sounds — it says the stamps agree, not that the numbers " +
        "mean the same thing; engine behaviour has changed under one version before.\n\n" +
        "REFUSED, each by name: two crawls of different sites (never a cross-site " +
        "diff); the same crawl given twice; and a crawl that has never been judged " +
        "(rulesRunAt null) — findings sitting in an unjudged crawl belong to a pass " +
        "that did not complete, and diffing them would report the other crawl's " +
        "whole findings list as new.\n\n" +
        "The URLs are NOT here. Use compare_urls for the list behind any count.",
      inputSchema: strictInput({
        baseCrawlId: compareIdField("base", "the earlier crawl — what the site was"),
        headCrawlId: compareIdField("head", "the later crawl — what the site is now"),
      }),
    },
    async ({ baseCrawlId, headCrawlId }) =>
      run("crawl_compare", () => service.compareCrawls(tenant, baseCrawlId, headCrawlId)),
  );

  server.registerTool(
    named("compare_urls"),
    {
      title: "The URLs behind one comparison count",
      description:
        "One rule's URLs in one of crawl_compare's three sets: {url, baseUrl}. This is the " +
        "drill-down — crawl_compare gives you 'links.orphan: 43 new' in one small " +
        "object, and this gives you the 43 URLs when you want them.\n\n" +
        `set is one of: ${COMPARE_SETS.join(", ")}. new is URLs the head crawl has ` +
        "and the base did not; resolved is URLs the base had and the head does not; " +
        "persisting is URLs both carry. The counts come from crawl_compare and the " +
        "sets here are the same sets, so a set walked to its end has exactly as many " +
        "URLs as the count said.\n\n" +
        "url is null for a site-wide finding — a fact about the crawl rather than " +
        "about a page, which compares by whether the rule fired at all.\n\n" +
        "url is the URL the sets are keyed on: the head's own, or, when the two " +
        "crawls landed on different origins (crawl_compare's matchedBy path), a base " +
        "URL read in the head's origin. baseUrl is the base crawl's own stored URL " +
        "for that finding (resolved and persisting), null for new and for a " +
        "site-wide finding; it equals url unless the crawls landed apart.\n\n" +
        "A rule that fires more than once on a page appears ONCE per URL here, for " +
        "the reason crawl_compare's description sets out: the page URL is the only " +
        "identity a finding keeps across two crawls.\n\n" +
        "The same refusals as crawl_compare, in the same order — different sites, " +
        "the same crawl twice, a crawl nobody judged — plus a ruleId this ruleset " +
        "does not define, and a metric rule (which measures rather than finds and " +
        "writes no findings to compare).\n\n" +
        `Paginated: {items, nextCursor}; limit defaults to ${PAGE_SIZE_DEFAULT}, ` +
        `maximum ${PAGE_SIZE_MAX}. Pass nextCursor back as cursor, with the SAME ` +
        "baseCrawlId, headCrawlId, ruleId and set, until nextCursor is null.",
      inputSchema: strictInput({
        baseCrawlId: compareIdField("base", "the earlier crawl — what the site was"),
        headCrawlId: compareIdField("head", "the later crawl — what the site is now"),
        ruleId: z
          .string()
          .describe("The rule whose URLs you want, e.g. 'links.orphan'. It must be a rule that finds."),
        set: z
          .string()
          .describe(
            // THE SEPARATOR IS A PLAIN COMMA, and it is load-bearing. It used to
            // be " (head only), ", which pasted that parenthetical after EVERY
            // set name — rendering "resolved (head only)", which is backwards in
            // the one field where swapping base and head inverts the answer. The
            // list of names and the gloss of what each means are two different
            // sentences and are written as two.
            `Which set: ${COMPARE_SETS.join(", ")}. new is URLs only the HEAD crawl has, ` +
              "resolved is URLs only the BASE crawl had, persisting is URLs both carry.",
          ),
        limit: limitField(),
        cursor: cursorField(),
      }),
    },
    async ({ baseCrawlId, headCrawlId, ruleId, set, ...rest }) =>
      run("compare_urls", () =>
        service.listCompareUrls(tenant, baseCrawlId, headCrawlId, ruleId, set, defined(rest)),
      ),
  );

  server.registerTool(
    named("crawl_diff"),
    {
      title: "What changed on each page between two crawls of one site",
      description:
        "Two crawls of the SAME site, field by field, over what each crawl stored " +
        "(nothing is fetched). Answers {base, head, matchedBy, thresholds, urls, fields}. " +
        "base and head are {crawlId, siteUrl, landedOn, rulesRunAt, pages}. urls is {common, added, " +
        "removed}: URLs both crawls hold, URLs only the head holds, URLs only the " +
        "base held. Pages are paired on the stored url exactly, so '/Page' and " +
        "'/page', or '/a' and '/a/', are different pages and never one removed and " +
        "one added.\n\n" +
        "WHERE EACH CRAWL LANDED. The crawler follows redirects and stays on the " +
        "address the site sends it to, so base.landedOn and head.landedOn are the " +
        "origins each crawl's start url's redirect chain ended on (null for a list " +
        "crawl, which has no start page). Two crawls typed as http://example.com and " +
        "https://www.example.com of a site that redirects one to the other landed on " +
        "one origin and are paired on the exact url (matchedBy url). When they landed " +
        "on different origins (the site moved between them, e.g. http to https), " +
        "matchedBy is path: each base url on the base's landing origin is read in the " +
        "head's first (http://example.com/a pairs with https://www.example.com/a), so " +
        "a moved site diffs page by page; path and query still match exactly, and a " +
        "base url on any other host is matched as it is. The base's canonicals are " +
        "read the same way, so a self-canonical that moved with the site is unchanged " +
        "and a head canonical still naming the old address is a change. If two base " +
        "pages would pair with one head url, the diff is refused with 409 naming both; " +
        "a spider crawl with no stored page for its start url is refused with 409 too.\n\n" +
        "fields is one {field, changed, notComparable} per field, in this order: " +
        `${DIFF_FIELD_NAMES.join(", ")}. Counts are over the common URLs. ` +
        "changed is the pages whose value differs. notComparable is the pages where " +
        "the two sides cannot be compared for that field, which is NOT 'unchanged': " +
        "the content fields (title, metaDescription, h1, canonical, metaRobots, " +
        "wordCount, schemaTypes) are not comparable when either side did not fetch " +
        "ok (status and fetchClass already report that); metaRobots is not " +
        "comparable when either side was extracted before extraction 2, schemaTypes " +
        "before extraction 4; inlinks and linkScore are not comparable when either " +
        "crawl was judged before link counts existed (run crawl_rules on it). " +
        "clickDepth null means unreachable, which is a value.\n\n" +
        "WHAT 'CHANGED' MEANS. status, fetchClass, indexable, title, metaDescription, " +
        "h1, metaRobots and clickDepth: the stored value differs. canonical: the " +
        "HTML canonical or the header canonical differs. schemaTypes: the set of " +
        "schema types the page declares differs. wordCount: |head - base| as a " +
        "percentage of base exceeds wordCountChangePct. inlinks: the change is at " +
        "least inlinksChangeMin AND exceeds inlinksChangePct percent of base. " +
        "linkScore: scored on one side only, or the score moved by at least " +
        "linkScoreChangePoints.\n\n" +
        "The thresholds are request parameters, integers, echoed in every answer: " +
        "wordCountChangePct (default 20, 1 to 1000), inlinksChangePct (default 50, " +
        "1 to 1000), inlinksChangeMin (default 5, 1 to 100000), " +
        "linkScoreChangePoints (default 10, 1 to 100). One outside its range, or " +
        "not an integer, is refused naming it.\n\n" +
        "REFUSED, as crawl_compare refuses, in the same order: a crawl of another " +
        "tenant or one that does not exist (404), the same crawl twice, two crawls " +
        "of different sites, and a crawl that has never been judged (rulesRunAt " +
        "null). This is evidence, not a verdict: no rule judges a change here. The " +
        "URLs behind each count are not here: crawl_diff_urls lists them.",
      inputSchema: strictInput({
        baseCrawlId: compareIdField("base", "the earlier crawl — what the site was"),
        headCrawlId: compareIdField("head", "the later crawl — what the site is now"),
        wordCountChangePct: diffThresholdField("wordCountChangePct"),
        inlinksChangePct: diffThresholdField("inlinksChangePct"),
        inlinksChangeMin: diffThresholdField("inlinksChangeMin"),
        linkScoreChangePoints: diffThresholdField("linkScoreChangePoints"),
      }),
    },
    async ({ baseCrawlId, headCrawlId, ...thresholds }) =>
      run("crawl_diff", () => service.crawlDiff(tenant, baseCrawlId, headCrawlId, defined(thresholds))),
  );

  server.registerTool(
    named("crawl_diff_urls"),
    {
      title: "The URLs behind a crawl_diff count",
      description:
        "The pages behind one of crawl_diff's counts, with what each looked like in " +
        "the two crawls. Answers {items, nextCursor, field, state, thresholds}; each " +
        "item is {url, baseUrl, before, after}, ordered by url. url is the page's " +
        "address in the HEAD crawl's site (for a removed page, the base's url as it " +
        "was matched); baseUrl is the BASE crawl's own stored url, null for an added " +
        "page. The two differ only when crawl_diff's matchedBy is path. before is the BASE crawl's " +
        "stored value and after the HEAD crawl's, as stored (text is capped as it " +
        "was stored): a string for title, metaDescription, h1, fetchClass (the " +
        "fetch class, e.g. ok, client_error) and metaRobots (the robots meta content " +
        "as stored); a number for " +
        "status, wordCount, inlinks, clickDepth and linkScore; true or false for " +
        "indexable; {html, header} for canonical; a sorted array of schema types " +
        "for schemaTypes; null where the page had no value.\n\n" +
        `field is one of ${DIFF_FIELD_NAMES.join(", ")}, or ${DIFF_URL_SETS.join(" or ")}. ` +
        "added is URLs only the head crawl holds and removed is URLs only the base " +
        "held; both have a null before and after and no state. For any other field, " +
        `state is ${DIFF_STATES.join(" or ")}, default changed. changed lists the ` +
        "pages crawl_diff counted as changed for that field and notComparable the " +
        "pages it could not compare, which is NOT 'unchanged' (crawl_diff says why " +
        "for each field). The listing is defined by the same predicates as the " +
        "counts, so a field walked to its end has exactly as many URLs as " +
        "crawl_diff counted. Pass the same threshold parameters you gave " +
        "crawl_diff, or the two will count different pages; they are echoed here.\n\n" +
        "REFUSED: a field or state not listed above, a state given with added or " +
        "removed, a threshold outside its range, and every refusal crawl_diff makes " +
        "(another tenant's or a missing crawl, the same crawl twice, two sites, a " +
        "crawl never judged).\n\n" +
        `Paginated: {items, nextCursor}; limit defaults to ${PAGE_SIZE_DEFAULT}, ` +
        `maximum ${PAGE_SIZE_MAX}. Pass nextCursor back as cursor, with the SAME ` +
        "baseCrawlId, headCrawlId, field, state and thresholds, until nextCursor is null.",
      inputSchema: strictInput({
        baseCrawlId: compareIdField("base", "the earlier crawl — what the site was"),
        headCrawlId: compareIdField("head", "the later crawl — what the site is now"),
        field: z
          .string()
          .describe(
            `Which count to list: ${DIFF_FIELD_NAMES.join(", ")}, ${DIFF_URL_SETS.join(", ")}.`,
          ),
        state: z
          .string()
          .describe(
            `${DIFF_STATES.join(" or ")}. Defaults to changed. Not allowed with added or removed.`,
          )
          .optional(),
        wordCountChangePct: diffThresholdField("wordCountChangePct"),
        inlinksChangePct: diffThresholdField("inlinksChangePct"),
        inlinksChangeMin: diffThresholdField("inlinksChangeMin"),
        linkScoreChangePoints: diffThresholdField("linkScoreChangePoints"),
        limit: limitField(),
        cursor: cursorField(),
      }),
    },
    async ({ baseCrawlId, headCrawlId, field, ...rest }) =>
      run("crawl_diff_urls", () =>
        service.listDiffUrls(tenant, baseCrawlId, headCrawlId, field, defined(rest)),
      ),
  );

  server.registerTool(
    named("export_crawl"),
    {
      title: "Export a dataset or a spreadsheet view to a file",
      description:
        "Write one view of a crawl to a FILE on the server and answer with the path " +
        "and the row count — never the contents. A 50k-row findings dump is not " +
        "something to read into a context window; this is how you hand the whole " +
        "thing to a human or a pipeline instead.\n\n" +
        "TWO FORMATS, TWO VOCABULARIES.\n" +
        `  format=jsonl.gz (the default) writes a gzipped JSONL file of one DATASET: ` +
        `${EXPORT_DATASETS.join(", ")} (default issues) — one JSON object per line, ` +
        "evidence intact; an issues row carries the crawl's type and priority after " +
        "its overrides, as the issues CSV view does. Answers {dataset, path, rows, " +
        "bytes}, plus disabledRules " +
        "on the issues dataset: the rules the crawl's judgement disables, whose " +
        "findings the file leaves out (the issues and issue_urls CSV views leave " +
        "them out too, and issue_urls of a disabled rule is refused), and beside it " +
        "notMeasured, the rules a list crawl did not run, as {id, reason}.\n" +
        `  format=csv writes a spreadsheet of one VIEW: ${CSV_VIEWS.join(", ")} ` +
        "(default issues). issue_urls is one rule's findings and needs a ruleId; " +
        "metric_table is one metric's table and needs a metricId; issues_overview is " +
        "the issues_overview tool's one-row-per-rule table; crawl_overview is the " +
        "crawl_overview tool's sections as Section,Label,Value,Percent rows; the other " +
        "nine, like the two overviews, refuse both. Answers {format, view, path, rows, " +
        "bytes}, plus disabledRules on the four views that read findings (issues, " +
        "issue_urls, issues_overview, crawl_overview): the rules the crawl's judgement " +
        "disables, whose findings the file leaves out, with notMeasured beside it. " +
        "structured_data_nodes answers notMeasured alone: on a crawl not wholly at " +
        "extraction 4 it writes no unresolved-reference rows and names " +
        "schema.unresolved-reference there, as {id, reason}; [] otherwise.\n" +
        "  metric_table is the spreadsheet of the metric_table tool's table: the " +
        "header is the column LABELS, one row per table row, and the metric's " +
        "summary scalars lead every row as extra columns — a CSV has no place " +
        "above the rectangle, and dropping them would lose the site-wide counts " +
        "the rows are read against.\n" +
        "  links_to_4xx and links_to_5xx are the two inlinks worksheets — Source, " +
        "Destination, Anchor, Status Code, one row per internal link whose target " +
        "answered 4xx or 5xx, the same rows issue_inlinks paginates.\n" +
        "  structured_data_nodes is the structured_data listing's detail — URL, " +
        "Format, Schema Type, Path, Node Type, Problem, Detail, Blocks Dropped, Nodes Dropped — one row per block " +
        "and problem, and one row with an empty Problem for a block with none. " +
        "Refused, as the listing is, on a crawl the rules have not judged or judged " +
        "before structured data validation existed.\n" +
        "  anchors_by_target is the anchors_by_target listing as a file — url, " +
        "pageType, inlinks, distinctAnchors, emptyAnchors, nonDescriptiveAnchors, " +
        "genericShare, topAnchors (rendered 'text (n); text (n)'). Refused, as the " +
        "listing is, on a crawl the rules have not judged or judged before link counts " +
        "existed.\n" +
        "'dataset' is the first format's word and 'view' is the second's; asking " +
        "with both is refused rather than resolved.\n\n" +
        "WHAT THE CSV LOOKS LIKE, because a human opens it and you are the one who " +
        "can warn them. RFC 4180, UTF-8, CRLF line endings, and a header row " +
        "ALWAYS — including for a view with no rows. 'rows' counts DATA rows; the " +
        "header is not one of them, so it compares directly against findingsCount. " +
        "A list inside a cell (checkIds, a redirect chain, an evidence array) is " +
        "joined with '|'. An empty cell means the engine has no value there — " +
        "never zero, never false.\n" +
        "THE issue_urls VIEW IS THE RULE'S OWN TABLE: its header is the labels of " +
        "that rule's columns (rules_catalog's `columns`, the four standard ones " +
        "first), one cell per column, with an array cell comma-joined and a " +
        "trailing 'Truncated' column that is filled only on the one row carrying a " +
        "cap note. Every other view's evidence column is the older summary:\n" +
        "The evidence column is the finding's evidence FLATTENED to a deterministic " +
        "summary rather than a JSON blob: sorted key=value pairs joined with '; ', " +
        "dotted paths for nested objects (truncated.total=222), indices for arrays " +
        "of objects, long values clipped with '…' and the remainder counted as " +
        "'+N more'. The whole evidence stays on issues_list and issue_urls.\n" +
        "THREE VIEWS MEAN SOMETHING NARROWER THAN THEIR NAME, and quoting any " +
        "one wrongly misreports the site. links_to_4xx is INTERNAL links only: " +
        "the status comes from the target's own crawled page row, and an external " +
        "target is never fetched, so an external 4xx is ABSENT from this file " +
        "rather than clean. redirects is one row per REDIRECTING PAGE, not per " +
        "chain: a -> b -> c is two rows and the destination appears in both, so " +
        "the row count is how many URLs redirect and never how many chains there " +
        "are. resources is one row per FILE the SERVED HTML points at, not per " +
        "reference and not per request a browser makes: an image on four hundred " +
        "pages is one row with referencingPages 400, and a file a script injects " +
        "at runtime is absent from this file rather than clean, so an empty export " +
        "is 'the server sent no references' and never 'this site loads no assets'. " +
        "Read its fetchClass column before its status: an empty status means the " +
        "file was never asked about, refused by our own URL policy, put out of " +
        "reach by robots.txt, or asked about with no answer — none of which is a " +
        "broken file, and fetchReason is the sentence that says which.\n" +
        "Cells beginning '=', '+', '-' or '@' are written with a leading apostrophe. " +
        "A crawled page's title is attacker-controlled text and these files open in " +
        "Excel at somebody's desk; the apostrophe is what stops a title being " +
        "executed as a formula. It is part of the cell, not a defect.\n\n" +
        "The same CSV rows are streamed as text/csv over the HTTP transport " +
        "(GET /crawls/:id/export?format=csv&view=...), which is what a dashboard's " +
        "download button reads. Here they go to a file, because a stdio client has " +
        "nowhere to stream to. The file is named for the crawl, the format and the " +
        "view, and a re-export replaces it rather than piling up copies. The server " +
        "chooses the directory; there is no way to name a destination.",
      inputSchema: strictInput({
        crawlId: crawlIdField(),
        format: z
          .string()
          .describe(
            `Which file to write: ${EXPORT_FORMATS.join(" or ")}. Defaults to jsonl.gz, ` +
              "which takes a dataset; csv takes a view.",
          )
          .optional(),
        dataset: z
          .string()
          .describe(
            `Which dataset the jsonl.gz format writes: ${EXPORT_DATASETS.join(", ")}. ` +
              "Defaults to issues. Not accepted with format=csv.",
          )
          .optional(),
        view: z
          .string()
          .describe(
            `Which spreadsheet the csv format writes: ${CSV_VIEWS.join(", ")}. Defaults ` +
              "to issues. Requires format=csv.",
          )
          .optional(),
        ruleId: z
          .string()
          .describe(
            "The rule whose findings the issue_urls view writes, e.g. 'links.orphan'. " +
              "Required for that view and refused for every other one.",
          )
          .optional(),
        metricId: z
          .string()
          .describe(
            "The metric whose table the metric_table view writes, e.g. 'site.health'. " +
              "Required for that view and refused for every other one.",
          )
          .optional(),
      }),
    },
    async ({ crawlId, ...rest }) => run("export_crawl", () => service.exportCrawl(tenant, crawlId, defined(rest))),
  );

  // The other half of the list's guarantee: `named` cannot admit a name the
  // list does not carry, and this cannot let the list carry a name no tool was
  // registered under. A skill quoting such a name would be documenting a tool
  // that answers nothing (hard rule 7).
  const unregistered = TOOL_NAMES.filter((name) => !registered.has(name));
  if (unregistered.length > 0) {
    throw new Error(
      `createMcpServer: TOOL_NAMES names tools nobody registered: ${unregistered.join(", ")}`,
    );
  }

  return {
    service,
    server,
    async connect(transport: Transport) {
      await server.connect(transport);
    },
    async close() {
      // The protocol first, so no new tool call is accepted, then the queue —
      // whose close aborts the crawl in flight and waits for it to record
      // itself. The same order, and the same reason, as `ApiServer.close`.
      await server.close();
      await service.close();
    },
  };
}

// ------------------------------------------------------------------ the pieces

function crawlIdField() {
  return z
    .string()
    .describe("The crawl id, as crawl_start returned it or crawl_list reported it.");
}

/**
 * One side of a comparison. Named rather than reusing `crawlIdField` because
 * WHICH SIDE a crawl is on is the whole meaning of the answer — `new` and
 * `resolved` swap places if the two are handed over the wrong way round — and a
 * field description is where an agent finds that out.
 */
function compareIdField(side: "base" | "head", role: string) {
  return z
    .string()
    .describe(
      `The ${side} crawl's id: ${role}. Both crawls must be of the same site and ` +
        "both must have been judged (crawl_rules run over them).",
    );
}

function diffThresholdField(name: keyof typeof DIFF_THRESHOLD_SPECS) {
  const spec = DIFF_THRESHOLD_SPECS[name];
  return z
    .number()
    .describe(`An integer from ${spec.min} to ${spec.max}. Defaults to ${spec.def}.`)
    .optional();
}

function limitField() {
  return z
    .number()
    .describe(
      `Rows in this page, 1..${PAGE_SIZE_MAX}. Defaults to ${PAGE_SIZE_DEFAULT}. It is a ` +
        "page size, not a total: a smaller limit means more pages, never fewer rows.",
    )
    .optional();
}

function cursorField() {
  return z
    .string()
    .describe(
      "The nextCursor from the previous page of THIS listing, with the SAME filters. " +
        "Omit for the first page. A cursor from a different listing is refused rather " +
        "than answered with rows from the wrong place.",
    )
    .optional();
}

/**
 * Drop the keys the schema left `undefined` before they reach the service.
 *
 * The service's option objects distinguish "absent" from "present": `severity:
 * undefined` and no `severity` key mean the same thing to it today, but spreading
 * `undefined` into a typed optional is how a filter eventually gets applied as
 * the string "undefined". The tools pass what the caller actually sent.
 */
function defined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** The success shape: one text block of compact JSON, no prose. */
function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

/**
 * The refusal shape: the same body the HTTP transport sends — `{error, code}`
 * for a `ServiceError` (27c Deviation 10), with `retryAfterSeconds` when it
 * carries one (29f: `SERVER_BUSY`, `TENANT_BUSY`), `{error, correlationId}`
 * for a defect.
 */
function jsonError(body: {
  error: string;
  code?: ServiceErrorCode;
  retryAfterSeconds?: number;
  correlationId?: string;
}): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: true };
}

/** The log's view of a thrown value: message and stack, never a caller's. */
function stackOf(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return String(error);
}
