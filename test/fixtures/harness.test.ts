/**
 * The end-to-end net.
 *
 * One local HTTP site, crawled once by the REAL crawler, RENDERED once by a
 * real Chromium, judged once by the REAL rule runner, asserted from the
 * `issues` and `metrics` tables. Nothing here stubs a fetch, hand-builds a
 * `pages` row, or calls a rule directly: if the analyzer stops extracting a
 * signal, or the writer stops persisting it, or a rule stops reading it, this
 * file fails, and none of the unit suites would.
 *
 * The crawl, the render pass and the rule run happen once, in `beforeAll`, in
 * that order — which is the order production runs them, and the only order the
 * render pass permits: `runRenderPass` refuses a crawl whose row still says
 * `running`, and the diff rules read columns the render pass writes. Every
 * assertion below reads the same result, so adding a fixture costs a page fetch
 * and a render, not a crawl.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";

import { closeFetchAgents } from "../../src/crawl/http.js";
import { runCrawl, type CrawlConfig, type CrawlSummary } from "../../src/crawl/loop.js";
import { renderedHtmlFilename } from "../../src/crawl/render/renderer.js";
import { runRenderPass, type RenderPassSummary } from "../../src/crawl/render/run-render.js";
import { RENDER_DEFAULTS } from "../../src/crawl/render/select.js";
import { RENDER_PASS_EVIDENCE } from "../../src/rules/metric/render-metrics.js";
import {
  shapeMetricTable,
  type StoredMetricRow,
} from "../../src/rules/registry/metric-table.js";
import { closeDb, createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import {
  crawls,
  hreflang,
  issues,
  metrics,
  pages,
  renderA11y,
  resources,
  sitemapUrls,
} from "../../src/db/schema.js";
import { INDEXED_URL_MAX } from "../../src/crawl/parse/url-utils.js";
import { RESPONSE_HEADER_VALUE_CAP } from "../../src/crawl/response-headers.js";
import { EXTRACTION_VERSION, RENDER_CAPTURE_VERSION } from "../../src/crawl/versions.js";
import { A11Y_RULES } from "../../src/crawl/render/a11y.js";
import { measuredShare } from "../../src/rules/query/render-images.js";
import { indexabilityOf, isJudged, ROBOTS_BLOCKED } from "../../src/rules/helpers.js";
import { buildRegistry } from "../../src/rules/index.js";

import {
  NEAR_DUPLICATE_MIN_MAIN_WORDS,
  SOFT_404_WORDS,
  THIN_WORDS,
} from "../../src/rules/query/content.js";
import { runRules } from "../../src/rules/run.js";
import type { Registry } from "../../src/rules/registry/registry.js";
import type { PageRecord } from "../../src/rules/registry/types.js";
import { allFixtures } from "./fixture.js";
import { startFixtureApp, type FixtureApp } from "./app.js";
import {
  HEAVY_IMAGE_BYTES,
  P29B_CDN_IMAGE_PATH,
  P29B_IMAGE_PATHS,
  P29B_LARGE,
  P29B_SMALL,
  startAssetHost,
  type AssetHost,
} from "./assets.js";
import { P29B_IMAGE_PAGE_PATHS, P29B_MISSING_SCRIPT } from "./pages/authored-p29b.js";
import { LONG_CSP, P25_LONG_HEADER_PATH } from "./pages/authored-p25.js";
import {
  P11_BROKEN_PATH,
  P11_HEAVY_IMAGE,
  P11_HEAVY_PATH,
  P11_MISSING_IMAGE,
} from "./pages/authored-p11.js";
import { IMAGE_WEIGHT_WARN } from "../../src/rules/query/resources.js";
import {
  DUP_H1,
  DUP_META,
  DUP_TITLE,
  SHARED_META,
  SHARED_TITLE,
} from "./pages/absorbed.js";
import {
  P7_HIDDEN_CHROME_PATH,
  P7_RENDERABLE_WORD_COUNT,
  P7_SHARED_H1,
  P7_SHARED_H1_PATHS,
  P7_WORD_COUNT,
} from "./pages/authored-p7.js";
import {
  CSR_CHROME_WORDS,
  CSR_EXPECTED,
  JS_FILTERS_RENDERED_CANONICAL,
  JS_FILTERS_RENDERED_ROBOTS,
  JS_NAV_RENDERED_DESCRIPTION,
  JS_NAV_RENDERED_H1,
  JS_NAV_RENDERED_TITLE,
  startOffsiteHost,
  type OffsiteHost,
} from "./pages/render-p5.js";
import { LOCAL_TENANT } from "../../src/tenant.js";

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set for db tests (no fallback)");
  return url;
}

/**
 * Rules NO fixture can claim, because their firing condition is a property of an
 * unhealthy crawl, of a site this one cannot also be, or of the absence of
 * something another fixture had to publish.
 *
 * There is no second list beside this one any more. Phase 2 left ten rules
 * unclaimed and Phase 3 left twenty-two; Task 9 authored the pages, the sitemap
 * and the second host name they needed, and the assertion at the bottom of this
 * file is now the strict "every registered rule fires somewhere" it was always
 * meant to become. Adding an id here is a claim that no page could provoke it,
 * and it needs a paragraph of its own saying why, plus the test that covers the
 * rule directly.
 *
 * `links.orphan-skipped` fires only when the crawl did not finish — a frontier
 * that never drained, or a crawl stopped at its page cap. This harness asserts
 * the opposite in its first test (`frontier.pending === 0`, and `maxPages: 500`
 * against a site of a few dozen pages), so a fixture that made this rule speak
 * would be a fixture that broke the crawl. Its behaviour is covered by
 * `test/rules/link-graph-query.test.ts`, which builds the incomplete crawls
 * directly.
 *
 * `robots.missing` fires when the site ANSWERS 4xx for /robots.txt. The fixture
 * app serves one for the whole site — allow-all bar `/private/`, which is what
 * lets the crawl reach every fixture — and a robots.txt either exists for a site
 * or does not. No page could provoke this without removing the file the rest of
 * the harness depends on. `test/rules/robots-query.test.ts` builds both sites
 * directly.
 *
 * `robots.check-skipped` fires when the stored robots.txt cannot be re-parsed
 * soundly: a file past the 500KB read cap, or one the server never served. The
 * first would mean a fixture app serving half a megabyte of directives, the
 * second a crawl that fails outright (an unreachable robots.txt is a complete
 * disallow, so `runCrawl` closes the crawl as failed and nothing is crawled at
 * all). Both are properties of an unhealthy crawl, like `links.orphan-skipped`
 * above, and both are covered by the same DB test file.
 *
 * `host.probe-skipped` fires when the crawl recorded no host probe at all,
 * which happens only when a crawl is started with `probeHosts: false`. This
 * harness runs one crawl, with the probe on — asserted below, since
 * `host.http-serves-200` and `host.legacy-host-reachable` both fire from it — so
 * provoking this rule would mean turning off the evidence three other host rules
 * read. A property of how the crawl was started, like the two skips above, and
 * covered by `test/rules/host-query.test.ts`.
 *
 * `host.duplicate-host-200` needs the www and apex spellings of one host to
 * BOTH answer 200 over https. The fixture app is plain HTTP addressed by an IP
 * literal: an IP has no `www.` twin (see `hostnameSpellings`), and nothing on the
 * loopback serves TLS a crawl would accept, so neither half of the condition can
 * exist here however many pages or names are added. Its sibling
 * `host.legacy-host-reachable` IS claimed, by the second name this same server
 * answers to (`app.legacyBase`, passed as `legacyHosts`) — that one needs a
 * reachable extra origin, which is buildable, while this one needs two TLS
 * spellings of one host, which is not. Covered by the same DB test file, which
 * builds the probe rows directly.
 *
 * `sitemap.missing` fires when robots.txt declares no `Sitemap:` line. It fired
 * on every crawl of this site until Task 9, and it can never fire again: the
 * fixture app now declares two sitemaps, which is what the five rules joining
 * `sitemap_urls` to `pages` needed to have anything at all to read. The trade is
 * one way round — a site with a sitemap cannot also be a site without one — and
 * this is the direction that buys five claimed rules for one exempted. The rule
 * itself is covered directly by `test/rules/sitemap-query.test.ts`, which builds
 * a crawl whose discovery evidence names no sitemap source.
 *
 * `content.thin-skipped` fires on a CRAWL written before the analyzer computed
 * `main_word_count` — one where not a single page carries a count of its own
 * content (Phase 19 §11 moved it there from the pre-Phase-7 renderable column,
 * and made it site-scoped). This harness runs the real crawler, which computes
 * that count on the same pass as every other column, so the marker's condition
 * is false BY CONSTRUCTION here: producing the crawl it reports would mean
 * hand-writing `pages` rows, which is the one thing this file exists not to do.
 * Its firing, its silence on a current crawl, and its partition with the rule it
 * stands in for are covered directly in test/rules/content-query.test.ts. The
 * rule itself, `content.thin`, DOES fire here.
 *
 * `h1.duplicate-skipped` is the same shape as the thin skip, one column over.
 * It fires when a crawl stored H1 counts and no H1 TEXT — a row written before
 * `pages.h1_text` existed — and the real crawler writes both off one parse for
 * every page it reads, so no fixture can produce that crawl. Its condition is a
 * property of a pre-Phase-7 crawl rather than of a page, and building one here
 * would mean hand-writing `pages` rows, which is the one thing this file exists
 * not to do. Covered directly by test/rules/field-duplicates.test.ts, which
 * builds the pre-P7 shape and asserts the pair's partition over it — including
 * the case that must NOT skip, a site whose indexable pages genuinely carry no
 * h1 at all. The rule it stands in for, `h1.duplicate-text`, DOES fire here,
 * on a pair of pages authored to share a heading and nothing else.
 *
 * `schema.none-on-site` is the same trade in the structured-data family. Its
 * condition is "this crawl stored no JSON-LD of any type", and
 * `/authored3/product-partial` and `/authored3/reviews` publish some, for
 * `schema.self-serving-reviews` to be claimed at all (and for the Product type
 * to be one `schema.property-coverage` counts). One rule out, the rest in.
 * Its sibling `schema.breadcrumb-absent`
 * survives and is asserted below: no fixture publishes a `BreadcrumbList`, and
 * none should — it is the only site-scoped structured-data rule a site with
 * markup can still provoke. `test/rules/structured-data-query.test.ts` covers
 * the exempted rule directly, on a crawl with no blocks at all.
 *
 * `security.hsts-missing`, `security.headers-missing`, `security.http-url` and
 * `security.mixed-content` (Phase 26a) all judge an HTTPS page, and the fixture
 * app is plain HTTP on an IP literal: every page URL starts `http:`, so the
 * cohort they read (an HTTPS page fetched OK) is empty here however many pages
 * are added, and `security.http-url` needs a crawl whose site URL is `https:`.
 * The same limit exempts `host.duplicate-host-200` above, and nothing on the
 * loopback serves TLS a crawl would accept. They are proven by
 * `test/rules/security-query.test.ts`, which builds HTTPS crawls row by row, and
 * checked by hand on the lavishalice re-judge, an HTTPS site.
 *
 * `security.headers-not-recorded` is the NOT MEASURED marker for the crawl whose
 * pages were written without response headers: one before Phase 25, or one that
 * mixes old and new pages. It is the same shape as `content.thin-skipped` and
 * unprovokable for the same reason: this harness runs the current crawler, which
 * stamps every row and stores every header it receives, so the marker's
 * condition is false BY CONSTRUCTION, and it needs an HTTPS page to have judged
 * in any case. Producing the crawl it reports would mean hand-writing `pages`
 * rows, which is the one thing this file exists not to do. Its firing, its
 * silence on a current crawl and on a crawl with no HTTPS page, and the
 * silence of the two rules it stands in for are covered directly in
 * `test/rules/security-query.test.ts`.
 */
const SKIP_HARNESS_CLAIMS: string[] = [
  // Phase 29b Task 7, PERMANENT (confirmed in Task 8). `render.not-recorded`: a
  // crawl whose RENDERED pages lack a console capture, predate capture 3, or ran
  // accessibility disabled / timed out / interrupted / errored, or whose crawl
  // never sized its images (`fetchResources: false`, or `ok` image rows with no
  // size and no reason; 29b final review F4). This harness renders with the
  // current renderer, accessibility on, every axe run finishing, and every image
  // sized or given a reason, so the condition is false BY CONSTRUCTION, the
  // `extraction.not-recorded` shape below. Producing the crawl it reports would
  // mean hand-writing rows or a second crawl with accessibility or fetching off.
  // Its firing on each condition, and its silence on a current crawl and one
  // with no rendered page, are covered in `test/rules/render-a11y.test.ts`.
  "render.not-recorded",
  // Phase 26b Task 5. `extraction.not-recorded` is the NOT MEASURED marker for a
  // crawl with pages below extraction version 2. The fixture crawl is always
  // current: this harness runs the current crawler, which stamps every row with
  // `EXTRACTION_VERSION`, so the marker's condition is false BY CONSTRUCTION.
  // Producing the crawl it reports would mean hand-writing `pages` rows, the one
  // thing this file exists not to do. Its firing on a pre-bump, null-stamped and
  // mixed crawl, and its silence on a current, an empty and a nothing-fetched
  // crawl, are covered in `test/rules/page-facts-query.test.ts`.
  "extraction.not-recorded",
  "content.thin-skipped",
  // P19-T2's NOT MEASURED marker, unprovokable here for the same reason as the
  // thin skip above it: its condition is a property of a PRE-0018 CRAWL, not of
  // a page. It fires when the crawl holds auditable indexable pages and not one
  // of them carries a `main_simhash` — the main-content fingerprint the
  // near-duplicate rule compares — and this harness runs the current analyzer,
  // which computes that fingerprint on the same pass as every other column, for
  // every page with main content to measure. Every fixture page is served with
  // its whole body inside `<main>` (see `renderDocument` in test/fixtures/
  // render.ts), so the column is populated site-wide by the time the rules run
  // and the marker's condition is false BY CONSTRUCTION. Producing the crawl it
  // reports would mean hand-writing `pages` rows, which is the one thing this
  // file exists not to do. Its firing, its silence on a current crawl, its
  // silence on a crawl where only SOME pages lack the fingerprint, and its
  // partition with the rule it stands in for are covered directly in
  // test/rules/content-query.test.ts. The rule itself, `content.near-duplicate`,
  // DOES fire here — three pairs of the click-chain, pinned by distance below.
  "content.near-duplicate-skipped",
  // P11-T3's NOT MEASURED marker. It fires when a crawl holds no `resources`
  // rows at all while its pages counted images — a crawl written before
  // migration 0013, or one whose resource extraction never ran. This harness
  // runs the current crawler over a site that serves five images, one of them a
  // heavy PNG, plus one reference the app answers 404 for, so the table is full
  // by the time the rules run and the marker is unprovokable here BY
  // CONSTRUCTION rather than for want of a fixture. Its condition is covered
  // directly in test/rules/resources-query.test.ts, in both directions.
  "resources.not-recorded",
  // P12-T2's sibling marker, unprovokable here for the mirror-image reason. It
  // fires when a crawl recorded its files and asked about NONE of them — the
  // operator's `fetchResources: false`, or a pass interrupted before its first
  // request. This harness runs the pass to completion over a site that serves
  // real assets, so every row carries a class and the marker's condition (no row
  // decided) is false by construction. Both of its reasons are covered directly
  // in test/rules/resources-query.test.ts, along with the boundary against the
  // marker above it.
  "resources.not-fetched",
  // P13-T2's third and last marker, unprovokable here for the same
  // by-construction reason as its two siblings. It fires only when EVERY
  // resource row is a decided unknown class — refused, robots_denied,
  // robots_unreachable, fetch_error — with no `ok`, no broken and no unasked
  // row. This harness serves five real images (one weighed at 404), so the
  // census is dominated by `ok` and carries a `client_error`, and the marker's
  // condition (every row a decided unknown) is false by construction. Its
  // firing, its silence on partial/broken/unasked crawls, and the three-way
  // boundary against both siblings are covered directly in
  // test/rules/resources-query.test.ts.
  "resources.all-unknown",
  // P14-T1's fourth and last marker, unprovokable here for the same
  // by-construction reason as its three siblings. It fires only on a PARTIAL
  // pass whose decided rows are all a decided unknown class and whose rest is
  // still unasked (null), with no `ok` and no broken row. This harness runs the
  // pass to completion over a site that serves five real images (one weighed at
  // 404), so the census carries `ok` and `client_error` rows and no unasked
  // null — the mix this marker needs cannot occur. Its firing, its silence on
  // ok/broken/all-null/all-decided crawls, and the four-way boundary against its
  // siblings are covered directly in test/rules/resources-query.test.ts.
  "resources.partial-unknown",
  // P17-T3's transient half of the 5xx split, and the ONLY entry on this list
  // that is exempt because of what the fixture site DELIBERATELY IS NOT.
  //
  // It fires on a page whose first fetch was a server error and whose SECOND
  // — taken by the crawl's own recheck pass, INSERTION 3c — got a non-5xx
  // answer from the site. Provoking it needs a FLAPPING route: 503 to the crawl,
  // 200 to the look a minute later. The design ruled that route out of the
  // shared fixture app on purpose (§5.6): this app serves one site to one crawl
  // that every other file in the suite reads, and a stateful route would change
  // what that crawl sees depending on which test ran first and how many times
  // the page was fetched — the render pass, the resource pass and the 404 probe
  // all issue requests of their own. A fixture whose answer depends on request
  // ORDER is the one thing this file exists not to have.
  //
  // So `/status/server-error` stays a STATELESS 503, which means the recheck
  // asks it and gets 503 again — CONFIRMED, `http.server-error` at `critical`,
  // exactly as before the split. Both halves of that are asserted below ("the
  // 5xx re-verification pass ran on the fixture crawl"), including the negative
  // that belongs here: this rule fired on NO fixture, which is what proves the
  // split does not leak a confirmed outage into the transient bucket.
  //
  // The rule itself is covered end to end on servers that CAN flap: the pass's
  // nine cases in test/crawl/recheck.test.ts, the whole-loop wiring in
  // test/db/migration-0016.test.ts, and the rule's own predicate over the entire
  // `FetchClass` union — including the exclusivity guard that no 5xx page can
  // fire both rules or neither — in test/rules/status.test.ts.
  "http.server-error-transient",
  // Phase 23's no-response pair, exempt on exactly the argument above, one
  // fetch class along. `http.no-response-transient` fires on a URL that gave no
  // response to the crawl and DID answer the recheck — a flapping route, whose
  // answer depends on how many times it was asked, which this shared app rules
  // out. `/authored23/no-response` is a STATELESS reset, so its recheck resets
  // too and the confirmed half (`http.no-response`) is what this site proves.
  // The transient half is covered on servers that can flap: the pass's
  // "no-response rows" cases in test/crawl/recheck.test.ts, and the pair's
  // exclusivity guard over the whole `FetchClass` union in
  // test/rules/status.test.ts.
  "http.no-response-transient",
  "h1.duplicate-skipped",
  "host.duplicate-host-200",
  "host.probe-skipped",
  "links.orphan-skipped",
  // Phase 27c Task 7's NOT MEASURED marker. It fires on a LIST crawl only, and
  // this harness crawls the fixture site in spider mode, so the condition is false
  // BY CONSTRUCTION. Its firing, its silence on a spider crawl, and the rules it
  // names are covered in test/rules/list-mode.test.ts.
  "crawl.list-mode",
  "robots.check-skipped",
  "robots.missing",
  "schema.none-on-site",
  // Phase 26a: the four HTTPS rules and the headers marker, argued above.
  "security.headers-missing",
  "security.headers-not-recorded",
  "security.hsts-missing",
  "security.http-url",
  "security.mixed-content",
  "sitemap.missing",
  // Phase 26a Task 10. `sitemap.over-50k-urls` needs a sitemap document with
  // more than 50,000 distinct entries, and every `<loc>` a crawl reads is a URL
  // `discover` hands to the crawl loop as a frontier candidate: a 50,001-entry
  // fixture sitemap would put fifty thousand URLs into this crawl's frontier
  // (and as many pages rows, links and renders into every count this file
  // pins), which is the opposite of a fixture. Nothing smaller can fire it:
  // the threshold is the protocol's own `SITEMAP_URL_CAP`. It is proven where
  // the entries cost nothing, in test/rules/sitemap-entries-query.test.ts,
  // which inserts 50,001 `sitemap_urls` rows with `generate_series` in SQL
  // and checks the exact-cap row count is silent. The other three entry rules
  // have fixture pages (`/authored26/bad-lastmod`, `/long-loc`, `/cross-host-loc`).
  "sitemap.over-50k-urls",
  // Phase 26c Task 9. `sitemap.oversized` is PERMANENT, for the reason above
  // made larger: it needs a sitemap document past 50 MB (`SITEMAP_MAX_BYTES`)
  // uncompressed, and a fixture that size is a 50 MB response this suite would
  // generate and parse on every run. It is proven where the fact costs nothing,
  // in test/rules/sitemap-entries-query.test.ts (the finding, per recorded
  // document, and its silence), and the read itself, a generated 50 MB stream
  // that stops at the cap with the URLs read so far kept, in
  // test/crawl/sitemap-stream.test.ts and test/crawl/discovery.test.ts.
  "sitemap.oversized",
  // Phase 26c Task 4, PERMANENT (decided in Task 11). `social.image-insecure`
  // judges an `https:` page whose `og:image` is `http:`, and every page of this
  // site is `http:` on 127.0.0.1: the rule's first condition is false on every
  // row, the same limit that exempts the Phase 26a HTTPS rules above. An https
  // fixture is not a page but a second site: the crawler's connection pool
  // verifies certificates against the system store (`newAgent`,
  // src/crawl/http.ts) and has no test seam for a self-signed one, and an https
  // origin on another port is another origin, not a page of this crawl. Making
  // the whole fixture site https instead would turn every `http:` this file
  // pins, and trip the security rules on every page. The rule is proven by
  // test/rules/social.test.ts (fires on an https page with an http og:image and
  // no or an http secure_url, case-insensitively; silent on an https
  // secure_url, an http page, an https or relative og:image, a v2 and a v1 row,
  // a row with no social set and a page outside the judged cohort; and end to
  // end through the analyzer) and by test/crawl/analyzer-extensions.test.ts
  // (`og:image:secure_url` recorded beside `og:image`, capped).
  "social.image-insecure",
];

/**
 * The settle this harness renders with.
 *
 * Production settles for three seconds (`RENDERER_DEFAULTS.settleMs`), which
 * over seventy pages would be three and a half minutes of waiting for
 * scripts that finished in five milliseconds. The DEFAULT is pinned by
 * test/crawl/renderer.test.ts rather than exercised again by this file, so what
 * this number has to be is *wide enough that no fixture's script can lose the
 * race*, not realistic.
 *
 * THE MARGIN, stated: the slowest script on this site is either redirect page's
 * timer, armed for `REDIRECT_DELAY_MS` (5ms, test/fixtures/pages/render-p5.ts).
 * 500ms is a **100×** margin against it. The previous pairing here was 30ms
 * against 300ms — 10×, ledgered as such — and a 7.5× margin of exactly that
 * shape is what a loaded machine broke in test/crawl/renderer.test.ts during
 * the phase-5 review. A settle only ever ends by expiring, so widening it costs
 * wall and nothing else: 73 renders at concurrency 4 pay about 3.5 extra
 * seconds for it.
 */
const RENDER_SETTLE_MS = 500;

/**
 * THE RULES THE FIXTURE CRAWL ACTUALLY TRIPS, named.
 *
 * The column guard below can only speak for rules that wrote a finding on this
 * crawl — 71 of the 86 that find, the remainder being the site-scoped markers
 * and the rules `SKIP_HARNESS_CLAIMS` explains. It used to assert only "at
 * least twenty of them", which is a floor a fixture could fall fifty rules
 * through without going red.
 *
 * So the floor is this LIST. It is derived, not designed: it is what the crawl
 * produced when it was written, and it is checked as a SUBSET of what fires —
 * a rule joining the list is a fixture doing more and needs no edit here, a
 * rule leaving it is the guard going quiet about a rule and fails by name. The
 * static half of the same claim, over all 86 whether they fire or not, is
 * test/rules/registry.test.ts ("every declared column names a key its own
 * rule's source writes").
 */
const FIXTURE_COLUMN_RULES: readonly string[] = [
  "canonical.cross-domain",
  "canonical.html-header-conflict",
  "canonical.missing",
  "canonical.multiple",
  "canonical.non-200-target",
  "canonical.non-indexable-target",
  "canonical.points-elsewhere",
  "content.csr-dependent",
  "content.exact-duplicate",
  "content.near-duplicate",
  "content.placeholder",
  "content.soft-404",
  "content.thin",
  "crawl.blocked",
  "directive.canonical-noindex-conflict",
  "filters.js-only",
  "h1.duplicate-text",
  "headings.h1-missing",
  "headings.h1-multiple",
  "headings.level-skip",
  "host.http-serves-200",
  "host.legacy-host-reachable",
  "hreflang.alternates-not-crawled",
  "hreflang.declarations-incomplete",
  "hreflang.invalid-code",
  "hreflang.missing-return-link",
  "hreflang.missing-self-reference",
  "hreflang.missing-x-default",
  "hreflang.non-indexable-target",
  "http.server-error",
  "images.legacy-format",
  "images.missing-alt",
  "images.missing-dimensions",
  "images.oversized",
  "indexability.meta-header-conflict",
  "indexability.noindex",
  "links.anchors-generic-only",
  "links.broken-internal",
  "links.high-outlinks",
  "links.internal-nofollow",
  "links.localhost",
  "links.non-descriptive-anchor",
  "links.only-from-non-indexable",
  "links.orphan",
  "links.to-server-error",
  "meta-description.duplicate",
  "meta-description.missing",
  "meta-description.pixel-too-long",
  "meta-description.pixel-too-short",
  "meta-description.too-long",
  "meta-description.too-short",
  "mobile.viewport-missing",
  "nav.js-only",
  "pages.not-in-sitemap",
  "pagination.canonical-to-other",
  "pagination.loop",
  "pagination.next-not-linked",
  "pagination.next-target-uncrawled",
  "pagination.non-indexable-target",
  "pagination.sequence-error",
  "performance.slow-response",
  "redirect.chain",
  "redirect.js",
  "redirect.loop",
  "resources.broken",
  "resources.uncached",
  "robots.blocks-sitemap-urls",
  "schema.breadcrumb-absent",
  "schema.embedded-type-mismatch",
  "schema.empty-value",
  "schema.parse-error",
  "schema.property-pending-or-superseded",
  "schema.self-serving-reviews",
  "schema.template-inconsistent",
  "schema.unknown-property",
  "schema.unknown-type",
  "schema.unresolved-reference",
  "sitemap.invalid",
  "sitemap.non-200",
  "sitemap.non-indexable",
  "sitemap.redirected",
  "sitemap.uncrawled",
  "structure.deep-page",
  "title.duplicate",
  "title.missing",
  "title.pixel-too-long",
  "title.pixel-too-short",
  "title.too-long",
  "title.too-short",
  "url.internal-search",
  "url.multiple-slashes",
  "url.non-ascii",
  "url.normalisation-variants",
  "url.parameter-pages-indexable",
  "url.repetitive-path",
  "url.spaces",
  "url.tracking-params-internal",
  "url.underscores",
  "url.uppercase",
  // Phase 29b Task 8: the render pass's rules, now that a fixture provokes each.
  // The console rules' evidence keys were first checked here, and declared in
  // the same task. Every accessibility rule of the subset.
  "images.larger-than-displayed",
  "render.console-error",
  "render.failed-request",
  "render.js-exception",
  ...A11Y_RULES.map((r) => `a11y.${r.axeId}`),
];


/**
 * The render budget this harness runs with: 100% of the crawl, both other knobs
 * at their production defaults.
 *
 * Deliberate, and the whole reason `render.coverage`'s row below can be pinned
 * as arithmetic rather than as an outcome. At 100% the budget is the crawl's
 * page count (137), which is comfortably more than the 108 pages suspicion and
 * the per-type sample between them nominate — so nothing is cut, `truncated` is
 * false, and the selected set is exactly the candidate set. A smaller percentage
 * would make the assertion a statement about which candidates happened to sort
 * first, which proves nothing about the fixtures this task added. The BUDGET CUT
 * itself is covered directly by test/crawl/render-select.test.ts.
 */
const RENDER_BUDGET_PCT = 100;

let db: Db;
let app: FixtureApp;
/** The second origin `/render/js-redirect-offsite` sends the browser to. */
let offsite: OffsiteHost;
/** The third origin: the CDN the hub carries one image from (P11-T2). */
let assetHost: AssetHost;
let summary: CrawlSummary;
let render: RenderPassSummary;
/**
 * The two asset servers' request logs as they stood when `runCrawl` returned:
 * the crawl's own requests and the resource pass's, and nothing of the render
 * pass, which runs after it (Gate 29b clause 3).
 */
let crawlAssetRequests: string[];
let crawlCdnHits: string[];
/** What the two asset servers were asked during the render pass, and only then. */
let renderAssetRequests: string[];
let renderCdnHits: string[];
/**
 * Where this run's serialised post-JavaScript documents go.
 *
 * A temporary directory rather than the production `renders/`, and removed in
 * `afterAll` with the crawl row: a suite that left seventy HTML files in the
 * repository would be indistinguishable from a real pass's evidence, and the
 * next run's `crawlId` would make a second copy rather than replacing the
 * first.
 */
let renderHtmlRoot: string;
let registry: Registry;

/**
 * Path -> the `pages` row the crawl wrote for it. The whole row, not just the
 * path: an assertion about what a page fired means nothing without the fetch
 * outcome beside it, because most rules are gated on `isAuditable` and a page
 * that 404s or redirects fires nothing at all (see the control assertion).
 *
 * The key is pathname + query, and a collision throws rather than merging. Two
 * URLs that differ only in their query string are two pages and two sets of
 * findings; letting them share a key would let one page's finding satisfy
 * another page's expectation, which is the one failure this whole file exists
 * to prevent.
 */
const pageByPath = new Map<string, PageRecord>();
/** Path -> the rule ids that fired on the page at that path. */
const issuesByPath = new Map<string, Set<string>>();
/**
 * `${path}\n${ruleId}` -> the details the rule wrote. A rule id alone says a
 * finding landed; the details say it landed on the right evidence, which is
 * what makes a fixture load-bearing rather than decorative.
 *
 * **LAST WRITE WINS.** A rule that writes SEVERAL findings for one page — the
 * two hreflang join rules do, one per member of a cluster, and so does
 * `content.near-duplicate` per pair — leaves only the last of them here, and
 * which one that is depends on the order the rows came back in. Pin those from
 * the `issues` table instead, reading the whole set for the rule id and
 * asserting it as a set (`the hreflang clusters` and `the duplicate rules`
 * below do exactly that).
 */
const detailsByPath = new Map<string, unknown>();
/**
 * Findings that belong to no URL, by rule id, with the evidence each one wrote.
 *
 * An ARRAY per rule, because a site-scoped rule may legitimately speak more than
 * once: `host.http-serves-200` writes one finding per plaintext spelling, and
 * this site has two names. The keys are asserted exactly and the multi-finding
 * rules are asserted by their evidence, so a rule that changed shape — or one
 * whose skip condition started matching a healthy crawl — surfaces here instead
 * of vanishing.
 */
const siteFindings = new Map<string, unknown[]>();
/**
 * Path -> the hreflang codes the page at that path declared, sorted, read
 * straight from the `hreflang` table. This is the input side of the site-scoped
 * rule: it says which fixture contributed which declaration, so a fixture that
 * stopped contributing fails an assertion instead of quietly not mattering.
 */
const hreflangByPath = new Map<string, string[]>();
/**
 * Metric id -> its rows for this crawl, keyed by `"<scope>|<scopeValue>"`.
 *
 * The metric layer's half of this file. A metric rule writes no `issues` row —
 * it produces a table of numbers rather than an accusation — so none of the
 * maps above can see one, and until this map existed the harness could not tell
 * a metric that ran from a metric that did not.
 *
 * The key is the rest of the `metrics` primary key (`crawl, metric, scope,
 * scopeValue`), so a duplicate here would be a row the runner's upsert should
 * have collapsed; it throws rather than overwriting, for the same reason
 * `pageByPath` does.
 */
const metricsById = new Map<string, Map<string, unknown>>();

/** One metric's site row, or a failure naming the metric that has none. */
function siteMetric(metricId: string): unknown {
  const value = metricsById.get(metricId)?.get("site|");
  if (value === undefined) throw new Error(`${metricId} wrote no site row for this crawl`);
  return value;
}

/**
 * A details blob serialised with its keys in a fixed order, for sorting.
 *
 * `JSON.stringify` alone would not do: `issues.details` is a jsonb column, and
 * Postgres stores an object's keys ordered by length and then by bytes rather
 * than as written — so the first characters of the serialised form would be
 * whichever key happened to be shortest, and the sort below would order findings
 * by a field nobody chose. Sorting the keys puts the blob's fields in a fixed,
 * readable order instead, so the sequence an assertion is written against comes
 * from the evidence rather than from how Postgres happened to store it.
 */
function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, member]) => `${key}:${stableKey(member)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Every finding one rule wrote on this crawl, as its details blobs, sorted.
 *
 * The escape hatch from `detailsByPath` for a rule that writes SEVERAL findings
 * for one page: that map is keyed by path and rule and therefore keeps only the
 * last of them. The sort is by serialised content rather than by any one field,
 * because these queries have no ORDER BY and the row order is the planner's
 * business — the SET is what the assertion is about.
 */
async function findingSet(ruleId: string): Promise<unknown[]> {
  const rows = await db
    .select()
    .from(issues)
    .where(and(eq(issues.crawlId, summary.crawlId), eq(issues.ruleId, ruleId)));
  return rows
    .map((row) => row.details)
    .sort((a, b) => (stableKey(a) < stableKey(b) ? -1 : 1));
}

beforeAll(async () => {
  db = createDb(databaseUrl());
  await runMigrations(db);
  // Before the app: `/render/js-redirect-offsite` reads this origin on every
  // request and throws if it is not up, rather than serving a page that
  // redirects nowhere (see test/fixtures/pages/render-p5.ts).
  offsite = await startOffsiteHost();
  // Before the app for the same reason: the hub reads this origin on every
  // request and throws if it is not up (see test/fixtures/assets.ts).
  assetHost = await startAssetHost();
  app = await startFixtureApp(allFixtures());

  const config: CrawlConfig = {
    siteUrl: app.base,
    maxPages: 500,
    maxDepth: 10,
    userAgent: "AriadneBot-fixture", robotsUserAgent: "AriadneBot-fixture", userAgentPreset: null,
    perHostDelayMs: 0,
    maxConcurrency: 8,
    // The second name the fixture server answers to. It is the same machine and
    // the same site — which is exactly what a legacy domain from a rebrand is —
    // and it is the only way `host.legacy-host-reachable` can be exercised
    // through the real probe rather than from hand-built evidence.
    legacyHosts: [app.legacyBase],
    // The sanctioned test-only use: the fixture site is on 127.0.0.1.
    allowPrivate: true,
    // The second sanctioned test-only field (P17-T5). This site serves a 5xx
    // (`/status/server-error`), so the loop's INSERTION 3c re-asks it — and
    // would wait out the real `MIN_RECHECK_GAP_MS` first, a minute added to
    // every run of the slowest file in the suite. What this harness asserts
    // about the recheck is WHICH ROW carries a second observation and WHICH
    // RULE fires on it, and neither claim depends on the length of the gap; the
    // 60 seconds is asserted as the constant it is in test/crawl/recheck.test.ts.
    recheckMinGapMs: 200,
    // Stored on the `crawls` row by `startCrawl`, and read back out of it by
    // `render.coverage` — which is why the budget lives in the CRAWL config
    // rather than being handed to the render pass alone. The metric describes
    // the selection that actually happened, and it can only do that if the two
    // read the same object.
    renderBudgetPct: RENDER_BUDGET_PCT,
  };
  summary = await runCrawl(db, LOCAL_TENANT, config);
  // Gate 29b clause 3: what the two asset servers had been asked when the crawl,
  // and with it the resource pass, ended. Everything after this is the render
  // pass's (the rules fetch nothing, hard rule 2).
  crawlAssetRequests = [...app.assetRequests];
  crawlCdnHits = [...assetHost.hits];

  // The crawl is `finished` by the time `runCrawl` returns (`closeCrawl` writes
  // the status before the summary is built), which is what lets the render pass
  // run at all: it refuses a crawl whose row still says `running`.
  //
  // The same config object, plus the one knob that is not a crawl's business.
  // A `CrawlConfig` satisfies `RenderPassConfig` structurally on purpose, so
  // the render cannot end up with a different user agent or a different
  // per-host delay from the crawl it belongs to (hard rule 9).
  renderHtmlRoot = await mkdtemp(join(tmpdir(), "ariadne-harness-renders-"));
  render = await runRenderPass(db, summary.crawlId, {
    ...config,
    settleMs: RENDER_SETTLE_MS,
    renderHtmlDir: renderHtmlRoot,
  });
  renderAssetRequests = app.assetRequests.slice(crawlAssetRequests.length);
  renderCdnHits = assetHost.hits.slice(crawlCdnHits.length);

  registry = buildRegistry();
  await runRules(db, summary.crawlId, registry);

  const pageRows = await db.select().from(pages).where(eq(pages.crawlId, summary.crawlId));
  const pathById = new Map<string, string>();
  for (const page of pageRows) {
    const url = new URL(page.url);
    // Query included: `/x?a=1` and `/x` are two pages with two sets of
    // findings, and a fixture that asserts about one must never be handed the
    // other's. A collision is our defect, not a page to merge into.
    const key = `${url.pathname}${url.search}`;
    const existing = pageByPath.get(key);
    if (existing !== undefined) {
      throw new Error(
        `two pages rows share the key ${key}: ${existing.url} and ${page.url}`,
      );
    }
    pageByPath.set(key, page);
    pathById.set(page.id, key);
  }

  for (const row of await db.select().from(issues).where(eq(issues.crawlId, summary.crawlId))) {
    // A null page id is a site-scoped finding: it belongs to the crawl, not to
    // a URL, so it maps to no path — which is what keeps it off /control.
    if (row.pageId === null) {
      siteFindings.set(row.ruleId, [...(siteFindings.get(row.ruleId) ?? []), row.details]);
      continue;
    }
    const path = pathById.get(row.pageId);
    if (path === undefined) {
      throw new Error(`issue ${row.ruleId} names page ${row.pageId}, which has no pages row`);
    }
    const fired = issuesByPath.get(path) ?? new Set<string>();
    fired.add(row.ruleId);
    issuesByPath.set(path, fired);
    detailsByPath.set(`${path}\n${row.ruleId}`, row.details);
  }

  for (const row of await db
    .select()
    .from(hreflang)
    .where(eq(hreflang.crawlId, summary.crawlId))) {
    const path = pathById.get(row.pageId);
    if (path === undefined) {
      throw new Error(
        `hreflang ${row.hreflangCode} names page ${row.pageId}, which has no pages row`,
      );
    }
    const codes = hreflangByPath.get(path) ?? [];
    codes.push(row.hreflangCode);
    hreflangByPath.set(path, codes);
  }
  for (const codes of hreflangByPath.values()) codes.sort();

  for (const row of await db.select().from(metrics).where(eq(metrics.crawlId, summary.crawlId))) {
    const byScope = metricsById.get(row.metricId) ?? new Map<string, unknown>();
    const key = `${row.scope}|${row.scopeValue}`;
    if (byScope.has(key)) {
      throw new Error(`two metrics rows share the key ${row.metricId} ${key}`);
    }
    byScope.set(key, row.value);
    metricsById.set(row.metricId, byScope);
  }
}, 120_000);

afterAll(async () => {
  // The crawl row cascades to pages, issues and the frontier.
  if (db !== undefined && summary !== undefined) {
    await db.delete(crawls).where(eq(crawls.id, summary.crawlId));
  }
  if (db !== undefined) await closeDb(db);
  if (renderHtmlRoot !== undefined) await rm(renderHtmlRoot, { recursive: true, force: true });
  await closeFetchAgents();
  if (app !== undefined) await app.close();
  if (offsite !== undefined) await offsite.close();
  if (assetHost !== undefined) await assetHost.close();
});

describe("the fixture site end to end", () => {
  it("crawls cleanly and reaches every fixture", () => {
    expect(summary.status).toBe("finished");
    expect(summary.frontier.pending).toBe(0);
    // Exactly one: `/status/blocked`, the fixture that answers 403 to every
    // crawler. A block is retried three times under widening per-host spacing
    // (Task 6b) and then settles as a classified `blocked` page row and a
    // FAILED frontier row — the same disposition a spent timeout gets, because
    // in both cases the URL's own outbound links were never read.
    //
    // Two since Phase 23: `/authored23/no-response` spends its three attempts
    // on reset connections and settles the same way. Its recheck writes beside
    // the first observation and never reopens the frontier row.
    expect(summary.frontier.failed).toBe(2);

    // Asserted from the `pages` rows, not from the findings: a fixture that
    // fires nothing (the control) still has to have been fetched, and a fixture
    // the hub forgot to link would otherwise surface as a missing finding,
    // which reads like a broken rule rather than an unreachable page.
    for (const fixture of allFixtures()) {
      expect([...pageByPath.keys()], `${fixture.path} was never crawled`).toContain(
        fixture.path,
      );
    }
  });

  it("every fixture's expected issues fire on its path", () => {
    for (const fixture of allFixtures()) {
      const fired = [...(issuesByPath.get(fixture.path) ?? new Set<string>())].sort();

      // The authored fixtures declare the COMPLETE set (see `Fixture.exact`):
      // each is the control page with one thing deliberately broken, so a rule
      // they did not name is a rule that should not have fired, and a
      // containment assertion would let it through in silence.
      if (fixture.exact === true) {
        expect(
          fired,
          `${fixture.path} must fire exactly the issues it declares`,
        ).toEqual([...fixture.expectedIssues].sort());
        continue;
      }

      // The absorbed pages declare a floor: upstream built them to demonstrate
      // one issue, not to be quiet about the rest.
      for (const ruleId of fixture.expectedIssues) {
        expect(fired, `${fixture.path} should fire ${ruleId}`).toContain(ruleId);
      }
    }
  });

  /**
   * PHASE 22 §1, END TO END: the pages this site serves that are NOT judged —
   * four noindexed and six canonicalised elsewhere, noindex taking precedence
   * where a page is both — carry none of the rules that moved to the judged
   * cohort.
   *
   * The unit tests pin each rule's silence over rows inserted by hand; this
   * pins it over pages a real crawler fetched from a real server, on the two
   * fixtures the spec named (`/index/canonicalized`, `/index/noindex-meta`) and
   * on the eight beside them. Before this phase `/index/canonicalized` carried
   * `content.thin` and `/index/noindex-meta` carried it too — findings about
   * pages that had already handed their signals elsewhere or asked to be left
   * out of the index.
   */
  it("no rule that moved to the judged cohort fires on a page outside it", () => {
    // The list from the spec's §1, first list, as rule ids. Each is checked
    // against the registry first: a renamed rule would otherwise make this
    // sweep quietly weaker instead of failing.
    const MOVED = [
      "title.missing", "title.too-short", "title.too-long", "title.duplicate",
      "meta-description.missing", "meta-description.too-short",
      "meta-description.too-long", "meta-description.duplicate",
      "headings.h1-missing", "headings.h1-multiple", "headings.level-skip",
      "h1.duplicate-text", "content.placeholder", "content.thin",
      "content.near-duplicate", "content.exact-duplicate", "images.missing-alt",
      "images.missing-dimensions", "mobile.viewport-missing",
      "performance.slow-response",
      "schema.self-serving-reviews", "links.orphan", "structure.deep-page",
      "pages.not-in-sitemap", "url.parameter-pages-indexable",
    ];
    const known = new Set(registry.all().map((r) => r.id));
    expect(MOVED.filter((id) => !known.has(id)), "not rule ids any more").toEqual([]);

    const setAside: string[] = [];
    for (const [path, page] of pageByPath) {
      if (page.fetchClass !== "ok" || page.statusCode !== 200) continue;
      if (isJudged(page)) continue;
      setAside.push(path);
      const fired = [...(issuesByPath.get(path) ?? new Set<string>())];
      expect(
        fired.filter((id) => MOVED.includes(id)).sort(),
        `${path} is outside the judged cohort and must carry none of the moved rules`,
      ).toEqual([]);
    }

    // THE SWEEP IS NOT VACUOUS, in both directions. There are pages outside the
    // cohort on this site — the two the spec named among them — and the rules
    // above do fire on the pages that ARE judged, so the silence observed is
    // the cohort's doing and not a ruleset that stopped working.
    expect(setAside.sort()).toContain("/index/canonicalized");
    expect(setAside).toContain("/index/noindex-meta");
    // Ten until Phase 26a's chain pages: `/authored26/chain-a` and `/chain-b`
    // are 200s canonicalised elsewhere, so the cohort sets them aside; Task 8's
    // `/authored26/noindex-hub` is a 200 that says noindex, which is the
    // thirteenth.
    expect(setAside.length).toBe(13);
    //
    // EVERY ONE OF THE 26 FIRES SOMEWHERE ON THIS FIXTURE — the site was built
    // to trip them — so the anti-vacuity guard is that whole list rather than a
    // count over it. A threshold ("more than ten of them fired") passes while
    // fifteen rules sit silent site-wide; this fails and names them, which is
    // the difference between a guard and a formality. A rule that legitimately
    // stops applying to the fixture is removed from `MOVED` in the same commit
    // that changes the fixture, deliberately and in writing.
    const firedSomewhere = new Set([...issuesByPath.values()].flatMap((ids) => [...ids]));
    expect(
      MOVED.filter((id) => firedSomewhere.has(id)).sort(),
      "every moved rule must still fire somewhere on the fixture",
    ).toEqual([...MOVED].sort());
  });

  it("no rule fires on the control page", () => {
    // "Fired nothing" is only evidence if the page was actually audited. Almost
    // every page rule is gated on `isAuditable`, so a control that regressed to
    // a 404, a redirect or a body the analyzer could not read would fire
    // nothing and pass this assertion while proving the opposite of what it
    // claims. The fetch outcome is checked first, from the page row.
    const control = pageByPath.get("/control");
    if (control === undefined) {
      throw new Error("/control has no pages row: the control page was never crawled");
    }
    expect(control.fetchClass, "/control must be a clean fetch to prove anything").toBe("ok");
    expect(control.statusCode).toBe(200);
    // A null word count means no analysis ran — the page rules read a row with
    // nothing in it, which is silence for the wrong reason.
    expect(control.wordCount, "/control must have been analyzed").not.toBeNull();

    // The hub at `/` legitimately fires rules — it is a page, not the control.
    expect([...(issuesByPath.get("/control") ?? new Set<string>())]).toEqual([]);
  });

  it("the two word counts reach the database as the hidden-chrome page's own arithmetic", () => {
    // P7-T1's end-to-end claim. The fixture states both numbers as sums of the
    // words in each of its blocks (test/fixtures/pages/authored-p7.ts); the
    // analyzer unit test asserts `analyzePage` reproduces them from the same
    // markup; this asserts the row a REAL crawl of that page wrote, which is
    // the only assertion that covers the writer and the columns as well.
    const page = pageByPath.get(P7_HIDDEN_CHROME_PATH);
    if (page === undefined) {
      throw new Error(`${P7_HIDDEN_CHROME_PATH} has no pages row: it was never crawled`);
    }
    expect(page.fetchClass).toBe("ok");
    expect(page.statusCode).toBe(200);
    expect(page.wordCount).toBe(P7_WORD_COUNT);
    expect(page.renderableWordCount).toBe(P7_RENDERABLE_WORD_COUNT);
    // The template's words are in NEITHER column — the correction that moved
    // `word_count` itself — and the hidden blocks are in the first only.
    expect(page.wordCount! - page.renderableWordCount!).toBe(82);
    // And the h1 the analyzer captured for Task 2's rule to read, written by
    // the same pass and stored by the same writer.
    expect(page.h1Text).toBe("A page whose markup hides most of its words");
    // And the column Task 4 now writes: this page is linked from the hub and
    // from nowhere else, so it is one click from the home page. It was pinned as
    // NULL here while the column existed and nothing filled it — "not written
    // yet" being a state a test has to be able to state — and the click-depth
    // assertion further down is where that column is now measured in full.
    expect(page.clickDepth).toBe(1);
  });

  it("the site-scoped findings are the two host names, the sitemap's own faults and the missing breadcrumbs", async () => {
    // Ten rules write a null-page finding on this crawl (the ten ids asserted
    // below; `resources.uncached` carries its own comment on the list), and each
    // of them is a
    // statement about the SITE rather than about a URL:
    //
    //  - `host.http-serves-200` twice, because this server answers to two names
    //    and both of them serve a page over plain HTTP. That is CHECK-14, true
    //    of both spellings, and reporting it once would hide one of them.
    //  - `host.legacy-host-reachable` for the second of those names, which the
    //    crawl was given as `legacyHosts`: an origin that is not one of the
    //    site's own spellings and still serves the site under its own name.
    //    Between them these two prove the probe RAN, which is what puts
    //    `host.probe-skipped` in `SKIP_HARNESS_CLAIMS` rather than anywhere else.
    //  - `sitemap.cross-host-loc` for `/authored26/cross-host-loc`, whose sitemap
    //    entry is written on the legacy host name (Task 10). That entry is off
    //    the crawl's origin, so it has no page row and the finding is site-scoped;
    //    `sitemap.uncrawled` reports the same entry as never reached.
    //  - `robots.blocks-sitemap-urls` and `sitemap.uncrawled` for the same URL,
    //    `/private/hidden`: robots.txt disallows it, so the crawl never enqueued
    //    it, so it has no `pages` row. Two rules, two fixes — take it out of the
    //    sitemap, or stop disallowing it — which is why they are not one finding.
    //  - `sitemap.invalid` for the second declared document, which answers 200
    //    with an HTML error page.
    //  - `schema.breadcrumb-absent`, because no fixture publishes a
    //    `BreadcrumbList` and the site is well past the five-page floor.
    //  - `hreflang.alternates-not-crawled` (P19-T3), the NOT MEASURED marker
    //    for alternates this crawl never fetched. Two fixtures name a language
    //    version on a host that does not exist — `https://de.example/willkommen`
    //    and `https://en-gb.example/opening-hours` — so the return links and
    //    indexability of those two URLs are unknown, and the marker says so
    //    once for the crawl rather than staying silent about it. It is site-
    //    scoped because the gap is a property of the crawl, not of a page.
    //  - `hreflang.declarations-incomplete` (PR #24 review), the NOT MEASURED
    //    marker for hreflang not read in full: `/sitemap-broken.xml` could not
    //    be read, so whatever alternates it held are unknown. A FAILED document
    //    fires it and silences nothing (ruling R21), which is why the four
    //    absence-based hreflang rules still fire on this crawl below.
    //
    // Everything else must stay off this list. `links.orphan-skipped` and
    // `robots.check-skipped` write null-page findings only when the crawl was
    // incomplete or its robots.txt unreadable — this crawl drains its frontier,
    // stops well short of maxPages and reads a five-line robots.txt — and
    // `robots.missing` needs a site that answers 4xx for it. `sitemap.missing`
    // and `schema.none-on-site` were both live here until Task 9 and can never
    // fire again, which is what their `SKIP_HARNESS_CLAIMS` paragraphs are about.
    expect([...siteFindings.keys()].sort()).toEqual([
      "host.http-serves-200",
      "host.legacy-host-reachable",
      "hreflang.alternates-not-crawled",
      "hreflang.declarations-incomplete",
      // P11-T3. `/img/control-outline.svg` is served with no `cache-control`
      // and no `expires` (test/fixtures/assets.ts, where it says so), and the
      // rule speaks once for the site rather than once per file — which is why
      // a resource finding provoked by an image ON THE CONTROL PAGE leaves the
      // control page's own assertion of silence intact. A resource is not a
      // page, and the control's silence is about its markup.
      "resources.uncached",
      "robots.blocks-sitemap-urls",
      "schema.breadcrumb-absent",
      // Task 10: the entry for `/authored26/cross-host-loc` names the site's
      // second host, so it is a `<loc>` on another host than the document that
      // lists it. That host is outside the crawl's origin, so the entry has no
      // `pages` row to hang the finding on: site-scoped, like its
      // `sitemap.uncrawled` twin on the same entry.
      "sitemap.cross-host-loc",
      "sitemap.invalid",
      "sitemap.uncrawled",
    ]);

    // The breadcrumb finding carries how many pages of this site the ruleset
    // judged, and the number is checked against the `pages` rows the crawl
    // actually wrote rather than pinned as a literal, so adding a fixture does
    // not turn into an unrelated failure here. The evidence key is still
    // `indexablePages` — no key was removed in Phase 22 §1 — but the cohort
    // behind it is `isJudged`, read here through the rule layer's own predicate
    // so the two cannot drift.
    const indexablePages = [...pageByPath.values()].filter((p) => isJudged(p)).length;
    expect(indexablePages).toBeGreaterThanOrEqual(5);
    // `runRules` writes `pageUrl` into every details blob; a site-scoped finding
    // names no page, so it is null here.
    expect(siteFindings.get("schema.breadcrumb-absent")).toEqual([
      { pageUrl: null, indexablePages },
    ]);

    // Both plaintext spellings, each with the single hop its chain walked: the
    // fixture server answered the root itself rather than redirecting anywhere.
    // Sorted, because the order the two variants are probed in is the probe's
    // business and not something this assertion should depend on.
    const httpVariants = (siteFindings.get("host.http-serves-200") ?? [])
      .map((d) => (d as { variant: string }).variant)
      .sort();
    expect(httpVariants).toEqual([`${app.base}/`, `${app.legacyBase}/`].sort());
    for (const finding of siteFindings.get("host.http-serves-200") ?? []) {
      const variant = (finding as { variant: string }).variant;
      expect(finding).toMatchObject({
        pageUrl: variant,
        hops: [{ url: variant, statusCode: 200, fetchClass: "ok", location: null }],
      });
    }

    // The legacy name, and only that one: the site's own spellings are excluded
    // by subtraction from `hostProbeStarts`, so a rule that started reporting
    // them would show up here as a second entry rather than as a silent change.
    expect(siteFindings.get("host.legacy-host-reachable")).toEqual([
      {
        pageUrl: `${app.legacyBase}/`,
        variant: `${app.legacyBase}/`,
        hops: [
          { url: `${app.legacyBase}/`, statusCode: 200, fetchClass: "ok", location: null },
        ],
      },
    ]);

    // The blocked URL, from both sides. `matchedBy` quotes the line of the file
    // that decided, which is what makes the finding a place in a document rather
    // than a claim to be taken on trust.
    const blockedUrl = `${app.base}/private/hidden`;
    expect(siteFindings.get("robots.blocks-sitemap-urls")).toEqual([
      {
        pageUrl: blockedUrl,
        url: blockedUrl,
        userAgent: "AriadneBot-fixture", robotsUserAgent: "AriadneBot-fixture",
        matchedBy: { line: 3, text: "Disallow: /private/" },
      },
    ]);
    expect([...(siteFindings.get("sitemap.uncrawled") ?? [])].sort((a, b) => ((a as { url: string }).url < (b as { url: string }).url ? -1 : 1))).toEqual([
      // `attempted: false` is the shape that matters: there is no `pages` row at
      // all, because the crawl refused to enqueue a URL robots.txt disallows.
      // A URL that was fetched and failed would carry a fetch class instead.
      // `offOrigin: false` says which of the two never-attempted cases this is:
      // the URL is on this site and the robots disallow is the real reason, so
      // the copy's first cause is the true one here.
      { pageUrl: blockedUrl, url: blockedUrl, attempted: false, offOrigin: false },
      // Task 10's cross-host entry, the other never-attempted case: it names the
      // site's second host, which is not this crawl's origin, so the crawl
      // skipped it by design (`offOrigin: true`) and no page row exists.
      {
        pageUrl: `${app.legacyBase}/authored26/cross-host-loc`,
        url: `${app.legacyBase}/authored26/cross-host-loc`,
        attempted: false,
        offOrigin: true,
      },
    ]);
    expect(siteFindings.get("sitemap.cross-host-loc")).toEqual([
      {
        pageUrl: `${app.legacyBase}/authored26/cross-host-loc`,
        sitemap: `${app.base}/sitemap.xml`,
        loc: `${app.legacyBase}/authored26/cross-host-loc`,
      },
    ]);

    expect(siteFindings.get("sitemap.invalid")).toEqual([
      {
        pageUrl: null,
        failures: [
          {
            url: `${app.base}/sitemap-broken.xml`,
            // The HTML error page that document serves opens with a doctype, and
            // a DTD in a sitemap is refused before the XML parser is handed the
            // bytes. See the fixture app's own comment.
            reason: "refused: <!DOCTYPE declaration in a sitemap (entity-expansion risk)",
          },
        ],
        failureCount: 1,
      },
    ]);

    // The same unreadable document, as the hreflang marker reads it: one
    // sitemap not read, nothing cut short, no page at the pair cap. The
    // absence-based hreflang rules keep their findings below (ruling R21).
    expect(siteFindings.get("hreflang.declarations-incomplete")).toEqual([
      {
        pageUrl: null,
        reason:
          "1 sitemap could not be read, so a return link or self-reference reported missing may be in the unread file; fix the sitemap reported as Sitemaps: Sitemap could not be read and re-crawl.",
        hreflangLimited: false,
        entryLimited: false,
        docLimited: false,
        depthLimited: false, timeLimited: false, interrupted: false,
        sitemapDocsFailed: 1,
        sitemapDocsOversized: 0,
        alternatesCapped: 0,
        possiblyCappedPages: 0,
      },
    ]);
  });

  /**
   * NO RULE'S EVIDENCE MAY CARRY A `pageUrl` KEY.
   *
   * `runRules` writes a finding's details as `{pageUrl: f.pageUrl, ...f.evidence}`
   * (src/rules/run.ts). The spread is LAST, so a rule that happened to name a
   * field `pageUrl` inside its evidence would silently overwrite the page the
   * finding was filed against — and `pageUrl` is not decoration: P10-T3's
   * cross-crawl compare joins on `(rule_id, details_jsonb->>'pageUrl')`, so an
   * override would move a finding onto another URL in every diff, quietly and
   * for ever. Nothing else in the codebase would notice: the row is well formed,
   * the count is right, and the URL is a URL.
   *
   * ## Why this is a runtime check and not a source scan
   *
   * A source scan is the tempting version — it would cover every rule whether or
   * not it fires — and it does not survive contact with the ruleset. Of the 41
   * `evidence:` sites in `src/rules/`, forty are object literals a brace-match
   * could read, and the forty-first is `evidence: evidenceOf(row)` in
   * sitemap.ts, where `evidenceOf` is a PARAMETER and the real literals are
   * arrow functions passed in from the rule definitions below it. Following that
   * statically is writing a resolver, and a guard whose own correctness needs a
   * guard is not a guard. So this asserts the OBSERVABLE consequence over a real
   * judged crawl instead.
   *
   * ## What that covers, stated rather than implied
   *
   * The fixture site is built to trip rules, and the count of distinct rules
   * that actually fired is asserted below rather than described — so this test
   * says how much of the ruleset it speaks for, and a fixture change that
   * narrowed the run would fail here rather than quietly weakening the guard.
   *
   * Two gaps, both named where they sit: a rule that fires on NO fixture page is
   * not covered at all, and a finding with no `page_id` has no `pages` row to be
   * checked against (see the second assertion).
   */
  it("never lets a rule's evidence overwrite the page URL a finding was filed against", async () => {
    // THE OVERRIDE, in the only form it can take: a finding whose stored
    // `pageUrl` is not the URL of the page it names. `is distinct from` rather
    // than `<>` so a null on either side counts as a mismatch instead of
    // dropping out of the comparison.
    const moved = await db.execute<{ rule_id: string; page_url: string; evidence_url: string }>(sql`
      select i.rule_id, p.url as page_url, i.details_jsonb->>'pageUrl' as evidence_url
        from issues i
        join pages p on p.id = i.page_id
       where i.crawl_id = ${summary.crawlId}
         and i.details_jsonb->>'pageUrl' is distinct from p.url`);
    expect(moved.rows).toEqual([]);

    // A `page_id`-LESS FINDING IS NOT THE SAME AS A SITE-SCOPED ONE, and this
    // test asserted otherwise until the fixture said no. `host.http-serves-200`,
    // `host.legacy-host-reachable`, `robots.blocks-sitemap-urls` and
    // `sitemap.uncrawled` all name a real URL with a null `page_id`: a host
    // variant that was probed but never crawled, or a URL robots.txt kept out of
    // the frontier. There is no `pages` row to check them against, so there is no
    // independent source of truth for their `pageUrl` and no assertion here that
    // would be sound. THAT IS THE HOLE IN THIS GUARD, named rather than papered
    // over — and it is small, because the shape a mistake takes is a value that
    // is not a URL at all, which the next assertion does catch.
    const notAUrl = await db.execute<{ rule_id: string; url: string }>(sql`
      select i.rule_id, i.details_jsonb->>'pageUrl' as url
        from issues i
       where i.crawl_id = ${summary.crawlId}
         and i.details_jsonb->>'pageUrl' is not null
         and i.details_jsonb->>'pageUrl' !~ '^https?://'`);
    expect(notAUrl.rows).toEqual([]);

    // And the key is PRESENT on every row, null or not: `issue_urls` and the
    // compare both read it, and an absent key and a null one are the same
    // `->>` result but not the same fact.
    const keyless = await db.execute<{ rule_id: string }>(sql`
      select distinct i.rule_id from issues i
       where i.crawl_id = ${summary.crawlId}
         and not (i.details_jsonb ? 'pageUrl')`);
    expect(keyless.rows).toEqual([]);

    // HOW MUCH OF THE RULESET THIS SPEAKS FOR. Derived from the run, not
    // written down: the assertion is that the fixture site exercises a
    // substantial share of the ruleset, so a fixture change that stopped
    // tripping rules fails here instead of leaving the guard nominally green
    // over almost nothing.
    const fired = await db.execute<{ n: number }>(sql`
      select count(distinct rule_id)::int as n from issues where crawl_id = ${summary.crawlId}`);
    expect(Number(fired.rows[0]?.n ?? 0)).toBeGreaterThanOrEqual(
      FIXTURE_COLUMN_RULES.length,
    );
  });

  /**
   * EVERY COLUMN A RULE DECLARES IS A COLUMN THAT EXISTS, AND EVERY EVIDENCE
   * KEY IS A COLUMN SOMEBODY SEES.
   *
   * `RuleMeta.columns` is a claim about what a rule writes, and `defineRule`
   * cannot check it: a declaration is metadata and the evidence only exists
   * once a rule has run over a real crawl. This is where it is checked, in both
   * directions, because both directions are a real failure:
   *
   *  - a declared column that never appears is a HEADING WITH NOTHING UNDER IT
   *    — a report that promises a fact the rule cannot produce;
   *  - an evidence key no column names is a COLUMN NOBODY SEES. Evidence is the
   *    report now: a rule that measured something and did not declare it has
   *    put the answer where only a JSON reader will find it.
   *
   * ## The three keys a rule may write without declaring, and why each
   *
   *  - `pageUrl` — `runRules` writes it, not the rule (and the test above
   *    forbids a rule from writing one at all). It is the `address` column.
   *  - `truncated` — the CAP MACHINERY writes it onto the last finding of a
   *    capped run (`noteOnLast`, src/rules/query/crawl-evidence.ts). It is not a
   *    fact about the page in that row; every surface reads it as the listing's
   *    own note, and the CSV gives it a fixed trailing column of its own.
   *  - `statusCode` — nine rules record the status of the page their finding
   *    names, and the standard `Status Code` column already prints it FROM THE
   *    PAGE ROW. Declaring it would put two columns under one heading, filled
   *    from two sources. That exemption is only sound if the two sources always
   *    agree, so the second assertion below checks exactly that rather than
   *    trusting the paragraph.
   *
   * And `sampled`, on the five raw-versus-rendered divergence rules only
   * (`render.*-changed`, P23-T6), and only while it is the constant `true` on
   * every one of their findings. It says the finding comes from a SAMPLE — the
   * render pass opens a budgeted selection of pages — which is a property of the
   * rule, not of the row: a column of it would print `true` under every finding
   * the rule can ever produce. How much of the crawl the sample covered is the
   * `render.coverage` metric's number, and the task that added the key ruled it
   * evidence only, not a column. Checked below rather than listed, so a
   * `sampled: false`, or the key on any other rule, still fails.
   *
   * And one key a rule may write without declaring BECAUSE IT IS MEASURED to be
   * the address: a rule whose evidence restates the URL its finding is filed
   * against (`targetUrl` on the link rules, `url` on the sitemap rules,
   * `variant` on the host probes, `fromUrl` on the JavaScript redirect). The
   * exemption is not a list — it is computed from the rows: a key qualifies
   * only if EVERY finding of that rule has it equal to that finding's own
   * `pageUrl`. A rule whose key sometimes differs is a rule that is saying
   * something new, and it needs a column.
   */
  it("declares a column for every evidence key it writes, and writes every column it declares", async () => {
    const FRAMEWORK_KEYS = new Set(["pageUrl", "truncated", "statusCode"]);

    const rows = await db
      .select()
      .from(issues)
      .where(eq(issues.crawlId, summary.crawlId));
    const byRule = new Map<string, Record<string, unknown>[]>();
    for (const row of rows) {
      const blob = row.details as Record<string, unknown>;
      const list = byRule.get(row.ruleId);
      if (list === undefined) byRule.set(row.ruleId, [blob]);
      else list.push(blob);
    }
    // The guard speaks for the rules that FIRED, and this is the list of them —
    // named, not counted, because "at least twenty" was true of a fixture that
    // had stopped tripping fifty. A rule that falls out of the fixture fails
    // here by name; a rule that joins it is welcome and does not (the coverage
    // sweep at the end of this file is what makes joining compulsory).
    expect(
      [...byRule.keys()].sort(),
      "these rules used to write findings on the fixture crawl and no longer do — " +
        "the column guard is now silent about them",
    ).toEqual(expect.arrayContaining([...FIXTURE_COLUMN_RULES]));
    expect(byRule.size).toBeGreaterThanOrEqual(FIXTURE_COLUMN_RULES.length);

    const undeclared: string[] = [];
    const unwritten: string[] = [];
    for (const [ruleId, blobs] of byRule) {
      const rule = registry.all().find((r) => r.id === ruleId);
      if (rule === undefined) throw new Error(`no registry rule '${ruleId}'`);
      const declared = new Map((rule.columns ?? []).map((c) => [c.key, c]));

      const written = new Set<string>();
      for (const blob of blobs) for (const key of Object.keys(blob)) written.add(key);

      for (const key of written) {
        if (declared.has(key) || FRAMEWORK_KEYS.has(key)) continue;
        if (
          key === "sampled" &&
          /^render\.[a-z0-9-]+-changed$/.test(ruleId) &&
          blobs.every((blob) => blob[key] === true)
        ) {
          continue;
        }
        // Measured, not listed: does this key just restate the finding's URL?
        const restatesAddress = blobs.every(
          (blob) => !(key in blob) || blob[key] === blob["pageUrl"],
        );
        if (restatesAddress) continue;
        undeclared.push(`${ruleId}.${key}`);
      }
      for (const [key, column] of declared) {
        if (column.optional === true) continue;
        if (!blobs.some((blob) => key in blob)) unwritten.push(`${ruleId}.${key}`);
      }
    }

    expect(
      undeclared.sort(),
      "these evidence keys are columns nobody sees — declare them in the rule's " +
        "`columns`, or stop writing them",
    ).toEqual([]);
    expect(
      unwritten.sort(),
      "these declared columns are headings with nothing under them — the rule " +
        "never writes the key. Fix the key, or mark the column `optional: true` " +
        "if the rule writes it only sometimes",
    ).toEqual([]);
  });

  /**
   * THE EXEMPTION ABOVE, CHECKED RATHER THAN ASSERTED: a rule's own
   * `statusCode` is the status of the page its finding names.
   *
   * The standard `Status Code` column is read off the `pages` row through the
   * left join, and nine rules ALSO record a `statusCode` in their evidence. The
   * column-check above lets them, on the ground that the two are the same
   * number by construction. If they ever were not, the report would print one
   * of them and silently drop the other — so the ground is a query, not a
   * comment.
   */
  it("never lets a rule's own statusCode disagree with the page row the finding names", async () => {
    const disagreed = await db.execute<{ rule_id: string; page: number | null; said: string }>(sql`
      select i.rule_id, p.status_code as page, i.details_jsonb->>'statusCode' as said
        from issues i
        join pages p on p.id = i.page_id
       where i.crawl_id = ${summary.crawlId}
         and i.details_jsonb ? 'statusCode'
         and i.details_jsonb->>'statusCode' is distinct from p.status_code::text`);
    expect(disagreed.rows).toEqual([]);

    // THE OTHER HALF OF THE SAME EXEMPTION: a finding with no page row. The
    // join above cannot see one, and the standard `Status Code` column is null
    // beside it by construction (§4.4: null means NOBODY FETCHED IT). An
    // evidence `statusCode` there would be a number with nothing to check it
    // against, printed under a heading the surface says is null — so the rule
    // is that a page-less finding carries no status of its own. A null or
    // absent key is fine; it says the same nothing the column does.
    const unanchored = await db.execute<{ rule_id: string; said: string }>(sql`
      select i.rule_id, i.details_jsonb->>'statusCode' as said
        from issues i
       where i.crawl_id = ${summary.crawlId}
         and i.page_id is null
         and i.details_jsonb->>'statusCode' is not null`);
    expect(
      unanchored.rows,
      "these findings name no page row, so nothing can check the status they " +
        "record — drop the key, or file the finding against the page",
    ).toEqual([]);
  });

  it("the sitemap's deliberate mistakes land on the URLs that carry them", () => {
    // One entry per fault, each on the page the entry names — the join is
    // `sitemap_urls.url = pages.url` and these three assertions are what proves
    // the two spellings agree end to end, through the crawler that wrote both.
    expect(detailsByPath.get("/status/not-found\nsitemap.non-200")).toEqual({
      pageUrl: `${app.base}/status/not-found`,
      url: `${app.base}/status/not-found`,
      statusCode: 404,
      fetchClass: "client_error",
    });
    expect(detailsByPath.get("/redirect/chain-1\nsitemap.redirected")).toEqual({
      pageUrl: `${app.base}/redirect/chain-1`,
      url: `${app.base}/redirect/chain-1`,
      statusCode: 301,
      redirectUrl: `${app.base}/redirect/chain-2`,
    });
    expect(detailsByPath.get("/index/noindex-meta\nsitemap.non-indexable")).toEqual({
      pageUrl: `${app.base}/index/noindex-meta`,
      url: `${app.base}/index/noindex-meta`,
      // WHICH KIND, since Phase 22 §1 gave this rule the canonicalised case as
      // well. `/index/canonicalized` is the fixture that carries the other
      // value, and both are listed in this site's sitemap.
      reason: "noindex",
      robotsMeta: "noindex, follow",
      xRobotsTag: null,
    });

    // And the other direction: the indexable pages the sitemap does not list.
    // Two KINDS of omission — `/authored3/unlisted` is the page the file
    // forgot, and the deep click-path's seven rungs are left out because a
    // sitemap entry is enqueued at depth 0 and would flatten the chain (see
    // `Fixture.inSitemap`). Asserted as the exact set, so a fixture that fell
    // off the sitemap by accident fails here rather than passing quietly.
    const unlisted = [...issuesByPath]
      .filter(([, ids]) => ids.has("pages.not-in-sitemap"))
      .map(([path]) => path)
      .sort();
    expect(unlisted).toEqual([
      // Task 10: its entry is written on the legacy host, so no entry matches
      // the page the crawl fetched on the site's own host.
      "/authored26/cross-host-loc",
      "/authored3/unlisted",
      "/deep/1",
      "/deep/2",
      "/deep/3",
      "/deep/4",
      "/deep/5",
      "/deep/6",
      "/deep/7",
    ]);
  });

  it("a <loc> spelled with a fragment and unsorted parameters joins its own page", async () => {
    // The end-to-end half of the normalization seam. `/authored3/loc-variant`
    // is published by `/sitemap.xml` as `?sort=asc&ref=sitemap#top` and fetched
    // by the crawl as `?ref=sitemap&sort=asc`: one URL, two spellings, written
    // by two different parts of this system. Read from the tables rather than
    // asserted from the fixture constants, so what is proved is what the
    // crawler stored.
    const path = "/authored3/loc-variant?ref=sitemap&sort=asc";
    const published = `${app.base}/authored3/loc-variant?sort=asc&ref=sitemap#top`;
    const page = pageByPath.get(path);
    if (page === undefined) throw new Error("the loc-variant fixture was never crawled");

    // The published spelling is stored verbatim — the `<loc>` is evidence, and
    // normalising the column would destroy the line a client goes and edits —
    // and the join column beside it is the frontier key of the page above.
    const [entry] = await db
      .select()
      .from(sitemapUrls)
      .where(and(eq(sitemapUrls.crawlId, summary.crawlId), eq(sitemapUrls.url, published)));
    if (entry === undefined) throw new Error(`no sitemap_urls row for ${published}`);
    expect(entry.urlNormalised).toBe(page.url);

    // And so neither of the two findings that spelling used to invent exists.
    // They are looked for in two places because they land in two: an entry that
    // matches no page row is site-scoped and reaches `siteFindings`, while
    // `pages.not-in-sitemap` names the page and lands on its path.
    expect([...(issuesByPath.get(path) ?? new Set<string>())]).not.toContain(
      "pages.not-in-sitemap",
    );
    const uncrawled = (siteFindings.get("sitemap.uncrawled") ?? []).map(
      (d) => (d as { url: string }).url,
    );
    expect(uncrawled).not.toContain(published);
  });

  it("the paginated series proves all three pagination rules", () => {
    const url = (path: string): string => `${app.base}${path}`;

    // Page 2: the canonical folds it into page 1, and its rel=next names a page
    // nothing links to. Page 1 is the control for both and fires nothing, which
    // the exact-set assertion above already holds.
    expect(detailsByPath.get("/authored3/paged-2\npagination.canonical-to-other")).toEqual({
      pageUrl: url("/authored3/paged-2"),
      canonical: url("/authored3/paged-1"),
      resolvedTo: url("/authored3/paged-1"),
      relPrev: url("/authored3/paged-1"),
    });
    expect(detailsByPath.get("/authored3/paged-2\npagination.next-not-linked")).toEqual({
      pageUrl: url("/authored3/paged-2"),
      relNext: url("/authored3/paged-3"),
      resolvedTo: url("/authored3/paged-3"),
    });

    // Page 3: its own rel=next names a page no link and no sitemap entry
    // mentions, so the crawl never fetched it and the engine can say nothing
    // about it beyond that.
    expect(detailsByPath.get("/authored3/paged-3\npagination.next-target-uncrawled")).toEqual({
      pageUrl: url("/authored3/paged-3"),
      relNext: url("/authored3/paged-4"),
      resolvedTo: url("/authored3/paged-4"),
    });
    expect(pageByPath.has("/authored3/paged-4")).toBe(false);
  });

  it("the Phase 26a pagination fixtures prove loops, dead targets and sequence errors", () => {
    const url = (path: string): string => `${app.base}${path}`;
    const loop = ["/authored26/loop-1", "/authored26/loop-2", "/authored26/loop-3"];

    // The loop: each member once, each quoting the same three URLs, in walk
    // order from the loop's smallest URL (`loop-1`). The existing `/authored3/paged-*` series, whose prevs
    // are right, fires no `pagination.sequence-error` (the exact-set assertion
    // on those pages already holds that), and neither do the loop pages, whose
    // prevs name their predecessors.
    loop.forEach((path) => {
      const cycle = loop.map((p) => url(p));
      expect(detailsByPath.get(`${path}\npagination.loop`), path).toEqual({
        pageUrl: url(path),
        cycle,
        cycleLength: 3,
      });
    });

    // The dead next page: `/status/not-found` was fetched (the rest of the site
    // links it) and answered 404.
    expect(detailsByPath.get("/authored26/next-gone\npagination.non-indexable-target")).toEqual({
      pageUrl: url("/authored26/next-gone"),
      rel: "next",
      target: url("/status/not-found"),
      targetStatus: 404,
      targetFetchClass: "client_error",
      targetNoindex: false,
    });

    // The disagreeing pair: the finding is on the page that declared the next,
    // quoting the rel=prev of the page it names as authored.
    expect(detailsByPath.get("/authored26/sequence-a\npagination.sequence-error")).toEqual({
      pageUrl: url("/authored26/sequence-a"),
      next: url("/authored26/sequence-b"),
      nextsPrev: url("/"),
    });
  });

  it("the orphans are exactly the four pages nothing links to", () => {
    // All four reached the crawl through the sitemap and nothing else, which is what
    // `discoveredVia` and `inSitemap` say. `/authored3/paged-3` is the
    // load-bearing one: it renders its own URL as a link, the way a pagination
    // control does, and an anti-join that counted a page's link to ITSELF as an
    // inbound link would report it as reachable.
    const orphans = [...issuesByPath]
      .filter(([, ids]) => ids.has("links.orphan"))
      .map(([path]) => path)
      .sort();
    // `/authored26/chain-c` is the third, from Phase 26a: the self-canonical end of
    // a canonical chain, which the hub does not link and no page links either.
    //
    // `/authored26/hreflang-link-b` is the fourth, from Task 6: the alternate that
    // only an hreflang block and the sitemap name. Its twin links the hub, not it.
    expect(orphans).toEqual([
      "/authored26/chain-c",
      "/authored26/hreflang-link-b",
      "/authored3/paged-3",
      "/structure/orphan",
    ]);

    for (const path of orphans) {
      expect(detailsByPath.get(`${path}\nlinks.orphan`), path).toEqual({
        pageUrl: `${app.base}${path}`,
        inSitemap: true,
        discoveredVia: "sitemap",
        // The caveat, qualifying the finding: one URL (`/status/blocked`, the
        // 403 fixture) was never read, so its outbound links are unknown and
        // "nothing links to this page" is a verdict with one page missing from
        // the evidence. That is the caveat doing its job, not a defect. Two
        // since Phase 23: `/authored23/no-response` was never read either.
        caveat: { failedPages: 2 },
      });
    }
  });

  it("the hreflang fixtures' declarations reach the rules that judge them", async () => {
    // Which fixture declared what, asserted exactly — both as the map of
    // declarations that went in, and as the findings that came out.
    //
    // This is what makes each hreflang fixture load-bearing rather than
    // decorative. Asserting the rule id alone would be satisfied by whichever
    // page happened to declare a cluster, and the others could be deleted
    // without a test noticing. Pinning the codes, and the targets each finding
    // carries, means removing a page or changing what it declares fails here.
    expect(Object.fromEntries(hreflangByPath)).toEqual({
      "/authored/hreflang-bad-code": ["english-uk"],
      "/authored/hreflang-no-xdefault": ["de", "en"],
      "/authored26/hreflang-code-a": ["en", "fr", "x-default"],
      "/authored26/hreflang-code-b": ["en-gb", "fr", "x-default"],
      // Two `en` rows on each: one code for two addresses is the fixture.
      "/authored26/hreflang-dup-a": ["en", "en", "x-default"],
      "/authored26/hreflang-dup-b": ["en", "en", "x-default"],
      "/authored26/hreflang-link-a": ["en", "fr", "x-default"],
      "/authored26/hreflang-link-b": ["en", "fr", "x-default"],
      "/authored26/hreflang-self-only": ["en", "x-default"],
      "/authored3/hreflang-a": ["en", "fr", "x-default"],
      "/authored3/hreflang-b": ["en", "fr", "x-default"],
      "/authored3/hreflang-noindex": ["de", "en", "x-default"],
      "/authored3/hreflang-one-way": ["de", "en", "x-default"],
      "/p26b/lang-pair-en": ["en", "fr", "x-default"],
      "/p26b/lang-pair-fr": ["en", "fr", "x-default"],
      // Phase 26c: one row per SOURCE. The German page is annotated by its HTML
      // and by its `/sitemap.xml` entry (`xhtml:link`); the English page by
      // those two and its `Link` header as well. Same codes in every source;
      // which target each source gives `x-default` is pinned below.
      "/p26c/header-de": ["de", "de", "en", "en", "x-default", "x-default"],
      "/p26c/header-en": [
        "de", "de", "de", "en", "en", "en", "x-default", "x-default", "x-default",
      ],
    });

    // Phase 26c, `hreflang.source-conflict`: the three sources, end to end. The
    // English page's HTML and sitemap entry send `x-default` to the English
    // page, its `Link` header to the German one; `en` and `de` agree in all
    // three, so one code conflicts and no code is in one source only. The
    // German page has the same codes in two sources that agree, and is silent.
    const headerEn = `${app.base}/p26c/header-en`;
    const headerDe = `${app.base}/p26c/header-de`;
    expect(await findingSet("hreflang.source-conflict")).toEqual([
      {
        pageUrl: headerEn,
        code: "x-default",
        bySource: [
          { source: "header", targets: [headerDe] },
          { source: "html", targets: [headerEn] },
          { source: "sitemap", targets: [headerEn] },
        ],
        conflictingCodes: 1,
        onlyIn: [],
      },
    ]);
    // Each source wrote its own rows: the table, per page and source.
    const p26cSources = await db.execute<{ path: string; source: string; n: number }>(sql`
      select substring(p.url from '/p26c/.*$') as path, h.source, count(*)::int as n
      from hreflang h join pages p on p.id = h.page_id
      where h.crawl_id = ${summary.crawlId} and p.url like '%/p26c/%'
      group by 1, 2 order by 1, 2`);
    expect(p26cSources.rows).toEqual([
      { path: "/p26c/header-de", source: "html", n: 3 },
      { path: "/p26c/header-de", source: "sitemap", n: 3 },
      { path: "/p26c/header-en", source: "header", n: 3 },
      { path: "/p26c/header-en", source: "html", n: 3 },
      { path: "/p26c/header-en", source: "sitemap", n: 3 },
    ]);

    // The x-default finding belongs to the two-alternate cluster, not to the
    // single bad-code declaration: a page naming one URL is not a cluster and
    // has nothing to fall back from. It lands on the lexically first member of
    // the set, which here is the fixture's own URL — the German alternate is on
    // another host the crawl never fetched, and is named in the evidence all
    // the same.
    const declared = pageByPath.get("/authored/hreflang-no-xdefault");
    if (declared === undefined) throw new Error("the no-xdefault fixture was never crawled");
    expect(
      detailsByPath.get("/authored/hreflang-no-xdefault\nhreflang.missing-x-default"),
    ).toEqual({
      pageUrl: declared.url,
      targets: [declared.url, "https://de.example/willkommen"],
      setSize: 2,
    });

    // And the bad-code page, whose one declaration is not a set, carries no
    // x-default finding at all.
    expect([
      ...(issuesByPath.get("/authored/hreflang-bad-code") ?? new Set<string>()),
    ]).not.toContain("hreflang.missing-x-default");

    // P19-T3. The self-reference rule fires on exactly one page of this site:
    // the bad-code fixture, whose single alternate names a page on another host
    // and therefore publishes a set this page is not a member of. Every other
    // hreflang fixture names itself, which is why they are silent here and why
    // this list is one entry rather than six.
    expect(await findingSet("hreflang.missing-self-reference")).toEqual([
      {
        pageUrl: `${app.base}/authored/hreflang-bad-code`,
        codes: ["english-uk"],
        targets: ["https://en-gb.example/opening-hours"],
        sources: ["html"],
      },
    ]);

    // And the marker for the other side of the same gap: the two alternates on
    // hosts this crawl never fetched, grouped by host. `alternates` counts the
    // distinct URLs, `pages` the pages of this crawl that name them — one each
    // here, from two different fixtures — and `total` sums the hosts. No
    // `hostsTruncated`, because two hosts is nowhere near the fifty the list
    // stops at.
    expect(await findingSet("hreflang.alternates-not-crawled")).toEqual([
      {
        pageUrl: null,
        total: 2,
        hosts: [
          { host: "de.example", alternates: 1, pages: 1 },
          { host: "en-gb.example", alternates: 1, pages: 1 },
        ],
      },
    ]);

    // The two join rules write one finding per CLUSTER MEMBER, so a page can
    // carry several and `detailsByPath` would keep only the last of them (see
    // its declaration). Both are read as whole sets out of `issues` instead.
    expect(await findingSet("hreflang.missing-return-link")).toEqual([
      {
        pageUrl: `${app.base}/authored3/hreflang-noindex`,
        target: `${app.base}/index/noindex-meta`,
        targetHasHreflang: false,
        sources: ["html"],
      },
      {
        pageUrl: `${app.base}/authored3/hreflang-one-way`,
        target: `${app.base}/authored3/hreflang-mute`,
        targetHasHreflang: false,
        sources: ["html"],
      },
    ]);
    // The reciprocated pair is absent from that list, which is the whole point
    // of having it: `/authored3/hreflang-a` and `-b` name each other and fire
    // nothing.
    expect(await findingSet("hreflang.non-indexable-target")).toEqual([
      {
        pageUrl: `${app.base}/authored3/hreflang-noindex`,
        target: `${app.base}/index/noindex-meta`,
        targetFetchClass: "ok",
        targetIndexable: false,
        sources: ["html"],
      },
    ]);

    // Task 6, the four integrity rules, each on exactly the cluster built for it
    // and on none of the other thirteen pages that declare hreflang. The healthy pairs
    // (`/authored3/hreflang-a`/`-b`, `/authored26/hreflang-code-b`,
    // `/authored26/hreflang-link-a`) appear in none of the four lists.
    //
    // The wrong return code is filed on the page whose own code is contradicted:
    // code-b returns code-a as `en-gb`, and code-a calls itself `en`.
    expect(await findingSet("hreflang.inconsistent-return-code")).toEqual([
      {
        pageUrl: `${app.base}/authored26/hreflang-code-a`,
        hreflang: ["fr"],
        target: `${app.base}/authored26/hreflang-code-b`,
        returnCode: ["en-gb"],
        selfCode: ["en"],
        sources: ["html"],
      },
    ]);
    // Both duplicate pages share one template, so each lists the same two URLs.
    const dupTargets = [
      `${app.base}/authored26/hreflang-dup-a`,
      `${app.base}/authored26/hreflang-dup-b`,
    ];
    expect(await findingSet("hreflang.multiple-entries")).toEqual([
      { pageUrl: dupTargets[0], hreflang: "en", targets: dupTargets, sources: ["html"] },
      { pageUrl: dupTargets[1], hreflang: "en", targets: dupTargets, sources: ["html"] },
    ]);
    expect(await findingSet("hreflang.self-only")).toEqual([
      {
        pageUrl: `${app.base}/authored26/hreflang-self-only`,
        hreflang: ["en", "x-default"],
        sources: ["html"],
      },
    ]);
    // Filed on the alternate nothing links to, with the one page that names it
    // (its own self-reference is not a source).
    expect(await findingSet("hreflang.unlinked-target")).toEqual([
      {
        pageUrl: `${app.base}/authored26/hreflang-link-b`,
        sources: [`${app.base}/authored26/hreflang-link-a`],
        sourceCount: 1,
      },
    ]);
  });

  it("the soft 404 fires on wording alone, because the site has no 404 template", async () => {
    // The rule has two signal paths and this site can only offer one. The
    // crawl's own probe asks for a URL that cannot exist and the fixture app
    // answers a real 404, so there is no 200 body to fingerprint and the
    // template path is unavailable — asserted from the stored probe rather than
    // inferred from the finding, because "no template" and "a template that
    // happened not to match" are different crawls with the same silence.
    const [crawlRow] = await db
      .select({ probe: crawls.notfoundProbe })
      .from(crawls)
      .where(eq(crawls.id, summary.crawlId));
    expect(crawlRow?.probe).toMatchObject({ statusCode: 404, simhash: null });

    // So the only signal left is the wording, and the page's length is what
    // makes that wording mean something: over `THIN_WORDS` (or it would be a
    // thin page as well) and under `SOFT_404_WORDS` (or an article about broken
    // links would qualify). The bounds are read from the rules rather than
    // restated, so a threshold that moves fails here instead of drifting.
    const details = detailsByPath.get("/authored3/soft-404\ncontent.soft-404") as {
      signals: string[];
      wordCount: number;
      renderableWordCount: number;
    };
    expect(details.signals).toEqual(["phrases"]);
    // The bounds are applied to the RENDERABLE count, which is the column the
    // ceiling reads since Phase 7. This fixture hides nothing, so the two are
    // the same number and the bounds hold on both — asserted on both, so a
    // fixture that later grew a hidden block would fail here rather than
    // quietly changing which number the assertion was about.
    expect(details.renderableWordCount).toBeGreaterThanOrEqual(THIN_WORDS);
    expect(details.renderableWordCount).toBeLessThan(SOFT_404_WORDS);
    expect(details.renderableWordCount).toBe(details.wordCount);
    // `hammingToTemplate` appears only when a distance was computed; there was
    // no template, so the blob carries the three fields above and nothing else.
    expect(details).toEqual({
      pageUrl: `${app.base}/authored3/soft-404`,
      signals: ["phrases"],
      wordCount: details.wordCount,
      renderableWordCount: details.renderableWordCount,
    });
  });

  it("the URL-hygiene fixtures name the right URLs", () => {
    // Two spellings of one path, both answering 200. The finding lands on the
    // group's first URL under the DATABASE's collation — the lowercase one on
    // the documented postgres:16 container; see the fixture's own paragraph —
    // and the other member is in the evidence beside it, in the same order.
    expect(detailsByPath.get("/authored3/case\nurl.normalisation-variants")).toEqual({
      pageUrl: `${app.base}/authored3/case`,
      urlNormalised: `${app.base}/authored3/case`.toLowerCase(),
      variants: [`${app.base}/authored3/case`, `${app.base}/authored3/Case`],
      count: 2,
    });

    // One page, two findings, about two different things: the LINK that carries
    // a campaign tag, and the PAGE that declares the tagged address canonical.
    const tracked = `${app.base}/authored3/tracked?utm_source=newsletter`;
    expect(
      detailsByPath.get(
        "/authored3/tracked?utm_source=newsletter\nurl.tracking-params-internal",
      ),
    ).toEqual({
      pageUrl: tracked,
      targetUrl: tracked,
      params: ["utm_source"],
      // The hub's link, and only that one. The sitemap lists the same URL and is
      // not a link, which is what this count would notice if the rule ever
      // started reading `sitemap_urls`.
      inlinkCount: 1,
    });
    expect(
      detailsByPath.get(
        "/authored3/tracked?utm_source=newsletter\nurl.parameter-pages-indexable",
      ),
    ).toEqual({ pageUrl: tracked, url: tracked, params: ["utm_source"] });
  });

  it("the structured-data fixture names the rating that is self-serving", () => {
    expect(detailsByPath.get("/authored3/reviews\nschema.self-serving-reviews")).toEqual({
      pageUrl: `${app.base}/authored3/reviews`,
      schemaType: "Organization",
      fields: ["aggregateRating"],
    });
  });

  it("the Phase 29a fixtures carry the evidence the validator produces", () => {
    const d = (path: string, rule: string) => detailsByPath.get(`${path}\n${rule}`);
    const url = (path: string) => `${app.base}${path}`;

    // Each page's one finding names the node's path, its type and the format
    // it was written in, which is what lets an agent point at the markup.
    expect(d("/authored29a/parse-error", "schema.parse-error")).toEqual({
      pageUrl: url("/authored29a/parse-error"),
      jsonLdParseErrors: 1,
      microdataErrors: 0,
    });
    expect(d("/authored29a/unknown-type", "schema.unknown-type")).toEqual({
      pageUrl: url("/authored29a/unknown-type"),
      problems: [{ path: "$", type: "Prodcut", format: "jsonld" }],
      problemCount: 1, problemsCapped: false,
    });
    // The microdata Product is complete, so the one made-up property is the
    // only thing the page is judged on: it is read from attributes and named.
    expect(d("/authored29a/unknown-property", "schema.unknown-property")).toEqual({
      pageUrl: url("/authored29a/unknown-property"),
      problems: [{ path: "$", type: "Product", format: "microdata", property: "colour" }],
      problemCount: 1, problemsCapped: false,
    });
    expect(d("/authored29a/pending-property", "schema.property-pending-or-superseded")).toEqual({
      pageUrl: url("/authored29a/pending-property"),
      problems: [
        {
          path: "$",
          format: "jsonld",
          status: "pending",
          property: "authorizedRepresentative",
          supersededBy: null,
        },
      ],
      problemCount: 1, problemsCapped: false,
    });
    expect(d("/authored29a/type-mismatch", "schema.embedded-type-mismatch")).toEqual({
      pageUrl: url("/authored29a/type-mismatch"),
      problems: [
        {
          path: "$.author",
          type: "Offer",
          format: "jsonld",
          property: "author",
          expected: ["Organization", "Person"],
        },
      ],
      problemCount: 1, problemsCapped: false,
    });
    // Five empties: `brand` is a typed-only node, `offers.price` the nested path.
    // The list order is the validator's walk, so the paths are compared sorted.
    const empty = d("/authored29a/empty-value", "schema.empty-value") as {
      problems: { path: string }[];
    };
    expect([...empty.problems].sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { format: "jsonld", path: "$.brand", property: "brand", type: "Product" },
      { format: "jsonld", path: "$.description", property: "description", type: "Product" },
      { format: "jsonld", path: "$.offers.price", property: "price", type: "Offer" },
      { format: "jsonld", path: "$.review", property: "review", type: "Product" },
      { format: "jsonld", path: "$.sku", property: "sku", type: "Product" },
    ]);
    expect(d("/authored29a/empty-value", "schema.empty-value")).toMatchObject({
      pageUrl: url("/authored29a/empty-value"),
      problemCount: 5, problemsCapped: false,
    });
    // Three bare references: `#author` is defined by the page's second block and
    // is no problem; the relative `#series` and the absolute publisher id are.
    expect(d("/authored29a/unresolved-reference", "schema.unresolved-reference")).toEqual({
      pageUrl: url("/authored29a/unresolved-reference"),
      blocksAtCap: false, pageHasParseErrors: false,
      problems: [
        {
          format: "jsonld",
          path: "$.isPartOf",
          id: `${url("/authored29a/unresolved-reference")}#series`,
          written: "#series",
        },
        {
          format: "jsonld",
          path: "$.publisher",
          id: "https://estuary-supplies.example/#org",
          written: "https://estuary-supplies.example/#org",
        },
      ],
      unresolved: [`${url("/authored29a/unresolved-reference")}#series`, "https://estuary-supplies.example/#org"], unresolvedCount: 2, unresolvedAtLeast: false, problemCount: 2, problemsCapped: false,
    });
    // Nine of the ten pages of `/authored29a/tpl/:id` carry a Product: the page
    // that does not is the finding, and the evidence is the census.
    expect(d("/authored29a/tpl/10", "schema.template-inconsistent")).toEqual({
      pageUrl: url("/authored29a/tpl/10"),
      pageType: "/authored29a/tpl/:id",
      schemaType: "Product",
      pagesWith: 9,
      pagesInType: 10,
    });
  });

  it("each schema.* rule wrote exactly the findings the fixtures call for (Gate 29a clause 1)", async () => {
    // `exact` pins each fixture page's own set; this pins the crawl-wide count
    // per rule, so a finding on a page no fixture names cannot hide. The only
    // pages carrying markup are the two `/authored3/` structured-data pages and
    // the nineteen `/authored29a/` pages, every one of them `exact`:
    //  - one each from the single-rule `/authored29a/` pages (parse-error,
    //    unknown-type, unknown-property, pending-property, type-mismatch,
    //    empty-value, unresolved-reference) and tpl/10 for template-inconsistent;
    //  - self-serving-reviews: `/authored3/reviews`;
    //  - breadcrumb-absent: the one site-scoped finding (no BreadcrumbList);
    //  - none-on-site: absent, since the site carries markup.
    // The clean microdata and RDFa pages, tpl/1–9 and `/authored3/product-partial`
    // add nothing.
    const counts = await db.execute<{ rule_id: string; n: number }>(sql`
      select rule_id, count(*)::int as n from issues
      where crawl_id = ${summary.crawlId} and rule_id like 'schema.%'
      group by rule_id order by rule_id`);
    expect(Object.fromEntries(counts.rows.map((r) => [r.rule_id, Number(r.n)]))).toEqual({
      "schema.breadcrumb-absent": 1,
      "schema.embedded-type-mismatch": 1,
      "schema.empty-value": 1,
      "schema.parse-error": 1,
      "schema.property-pending-or-superseded": 1,
      "schema.self-serving-reviews": 1,
      "schema.template-inconsistent": 1,
      "schema.unknown-property": 1,
      "schema.unknown-type": 1,
      "schema.unresolved-reference": 1,
    });
  });

  it("the duplicate rules see the site's real duplicates, end to end", async () => {
    // The simhash round trip, through the real crawler for once: an unsigned
    // 64-bit value from the analyzer, stored as a signed bigint by the writer,
    // compared by four band equalities and a `bit_count` XOR inside Postgres.
    // The unit tests hand-build those rows; only this one proves the value that
    // reaches the column is the value the SQL reads.
    expect(detailsByPath.get("/content/duplicate-a\ncontent.exact-duplicate")).toEqual({
      pageUrl: `${app.base}/content/duplicate-a`,
      // The two absorbed copies are byte-identical by construction.
      contentHash: expect.any(String),
      urls: [`${app.base}/content/duplicate-a`, `${app.base}/content/duplicate-b`],
      count: 2,
      // ONE type, not two, since P8-T5. Both pages used to be their own page
      // type — `duplicate-a` is two hyphen-parts, so the slug rule left it
      // literal — and the crawl-end template inference now reads the eight
      // pages under `/content/` as one family and types them all
      // `/content/:slug`. The distinct-array is what the rule reports, so a
      // duplicate pair that spans one template says so in one entry.
      pageTypes: ["/content/:slug"],
    });

    // The click-chain's rungs are one template with a number substituted, so
    // several of them land inside the three-bit band.
    //
    // **THE SAME RELATIONSHIPS AFTER P19-T2 MOVED THE FINGERPRINT** from the
    // whole visible text to the main content, and the reason is a property of
    // this fixture site rather than a coincidence: `renderDocument` wraps every
    // page's whole body in `<main>` and the site has no shared navigation,
    // header or footer at all, so the main-content text IS the visible text and
    // the two fingerprints are the same number. The distances below are
    // therefore unchanged, and they would not have been on a real templated
    // site — which is exactly the divergence the change was made for. The other
    // filters do not bite either: each rung clears
    // `NEAR_DUPLICATE_MIN_MAIN_WORDS` comfortably while still sitting under
    // `content.thin`'s floor — the two thresholds are 50 and 150, and a page
    // between them is both thin AND comparable, which is what these rungs are —
    // and every fixture page declares a self-referential canonical, so none is
    // canonicalised elsewhere.
    //
    // **WHAT THE §11 AMENDMENT CHANGED HERE IS THE SHAPE, NOT THE SIMILARITY.**
    // The rule reported PAIRS and now reports PAGES, so the three pairs
    // `/deep/2 ~1~ /deep/6`, `/deep/2 ~3~ /deep/4` and `/deep/2 ~3~ /deep/5` are
    // four findings: `/deep/2`, which has three near-duplicates, and one each on
    // `/deep/4`, `/deep/5` and `/deep/6`, which have only `/deep/2`. Each row
    // names its own partners with their distances, so the relationships below
    // are the same three facts read from four directions — and the assertion is
    // still about the fingerprints rather than about two pages happening to be
    // similar.
    //
    // Read from the `issues` rows rather than from `detailsByPath`, which is
    // keyed by path and rule and would keep only one row per page anyway.
    const near = (
      await db
        .select()
        .from(issues)
        .where(
          and(eq(issues.crawlId, summary.crawlId), eq(issues.ruleId, "content.near-duplicate")),
        )
    )
      .map((row) => {
        const d = row.details as {
          pageUrl: string;
          nearDuplicates: number;
          closest: { url: string; hamming: number; mainWords: number }[];
        };
        const partners = d.closest
          .map((c) => `${c.url.replace(app.base, "")}~${String(c.hamming)}`)
          .join(" ");
        return `${d.pageUrl.replace(app.base, "")} (${String(d.nearDuplicates)}): ${partners}`;
      })
      .sort();
    expect(near).toEqual([
      // Nearest first, ties broken by URL: /deep/6 is one bit away, the other
      // two are three.
      "/deep/2 (3): /deep/6~1 /deep/4~3 /deep/5~3",
      "/deep/4 (1): /deep/2~3",
      "/deep/5 (1): /deep/2~3",
      "/deep/6 (1): /deep/2~1",
    ]);
    // Every page's own main-content length travels with it, and it is the same
    // number on both sides of a relationship — the rungs are one template.
    const words = (
      await db
        .select()
        .from(issues)
        .where(
          and(eq(issues.crawlId, summary.crawlId), eq(issues.ruleId, "content.near-duplicate")),
        )
    ).map((row) => (row.details as { mainWords: number }).mainWords);
    for (const w of words) {
      expect(w).toBeGreaterThanOrEqual(NEAR_DUPLICATE_MIN_MAIN_WORDS);
      expect(w).toBeLessThan(THIN_WORDS);
    }

    // And nowhere else. A GROUP is reported once, on its first member; a page
    // with a near-duplicate is reported on itself and once — so a fifth
    // near-duplicate row, or a second exact-duplicate one, would mean a rule had
    // changed shape.
    const duplicated = [...issuesByPath]
      .filter(([, ids]) => ids.has("content.exact-duplicate") || ids.has("content.near-duplicate"))
      .map(([path]) => path)
      .sort();
    expect(duplicated).toEqual([
      "/content/duplicate-a",
      "/deep/2",
      "/deep/4",
      "/deep/5",
      "/deep/6",
    ]);
  });

  it("the Phase 26b social fixtures carry the evidence their tags produce", () => {
    // The share title the two duplicate pages carry, grouped on the first of
    // them; their page titles differ, so no title rule speaks.
    expect(detailsByPath.get("/p26b/og-duplicate-a\nsocial.og-duplicate")).toEqual({
      pageUrl: `${app.base}/p26b/og-duplicate-a`,
      field: "og:title",
      value: "One share headline used by two different pages",
      count: 2,
      pages: [`${app.base}/p26b/og-duplicate-a`, `${app.base}/p26b/og-duplicate-b`],
      alternatesCollapsed: 0,
      // Site-wide: the five judged rel=prev pages `site.health`'s
      // `urlsPaginated` counts, the same on every duplicate group.
      paginationExcluded: 5,
    });
    // The raw relative value survives storage: the analyzer resolved it for the
    // resource row, and the rule judges what the page wrote.
    expect(detailsByPath.get("/p26b/og-image-relative\nsocial.image-broken")).toEqual({
      pageUrl: `${app.base}/p26b/og-image-relative`,
      images: [{ tag: "og:image", url: "/img/placeholder.svg", problem: "relative" }],
    });
    expect(detailsByPath.get("/p26b/og-incomplete\nsocial.og-incomplete")).toEqual({
      pageUrl: `${app.base}/p26b/og-incomplete`,
      missing: ["og:image"],
      none: false,
    });
    expect(detailsByPath.get("/p26b/og-multiple\nsocial.og-multiple")).toEqual({
      pageUrl: `${app.base}/p26b/og-multiple`,
      tags: ["og:title"],
    });
    expect(detailsByPath.get("/p26b/og-url-mismatch\nsocial.og-url-mismatch")).toEqual({
      pageUrl: `${app.base}/p26b/og-url-mismatch`,
      ogUrl: `${app.base}/p26b/og-url-elsewhere`,
      canonical: `${app.base}/p26b/og-url-mismatch`,
    });
    expect(detailsByPath.get("/p26b/x-incomplete\nsocial.x-incomplete")).toEqual({
      pageUrl: `${app.base}/p26b/x-incomplete`,
      missing: [],
      viaProperty: true,
    });
  });

  it("the owner-call fixtures carry the evidence their markup produces (O1, O3)", () => {
    // O1: an icon link named only by its aria-label, with the label it carries
    // and its source (Phase 26c: `labels` became `names`).
    expect(detailsByPath.get("/p26b/aria-label-link\nlinks.aria-label-only")).toEqual({
      pageUrl: `${app.base}/p26b/aria-label-link`,
      count: 1,
      targets: [`${app.base}/p26b/empty-href`],
      names: [{ source: "aria-label", value: "The empty address example" }],
    });
    // O3: the noscript iframe is the last thing in the head, so nothing is lost;
    // the banner div is followed by a favicon link, which is.
    expect(detailsByPath.get("/p26b/head-closed-noscript-iframe\nhtml.head-closed-early-harmless")).toMatchObject({
      tag: "iframe",
      inNoscript: true,
    });
    expect(detailsByPath.get("/p26b/head-closed-div\nhtml.head-closed-early")).toMatchObject({
      tag: "div",
      inNoscript: false,
      lost: ["link rel=icon"],
    });
  });

  it("the Phase 26c fixtures carry the evidence their markup and sitemaps produce", async () => {
    // `url.reference-too-long`: one link and one image over the index limit,
    // counted on the page row. Neither reached a table: no `links` row from the
    // page (it stores no link at all, which is why it is a render suspect), and
    // no `resources` row for the image (the weight test's one-gap assertion
    // would move if it had one).
    expect(detailsByPath.get("/p26c/reference-too-long\nurl.reference-too-long")).toEqual({
      pageUrl: `${app.base}/p26c/reference-too-long`,
      links: 1,
      resources: 1,
      hreflang: 0,
      max: INDEXED_URL_MAX,
    });
    const overlongRows = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from links l join pages p on p.id = l.source_page_id
      where l.crawl_id = ${summary.crawlId} and p.url = ${`${app.base}/p26c/reference-too-long`}`);
    expect(overlongRows.rows).toEqual([{ n: 0 }]);
    const longestUrls = await db.execute<{ longest: number }>(sql`
      select greatest(
        (select coalesce(max(length(target_url)), 0) from links where crawl_id = ${summary.crawlId}),
        (select coalesce(max(length(url)), 0) from resources where crawl_id = ${summary.crawlId}),
        (select coalesce(max(length(url)), 0) from pages where crawl_id = ${summary.crawlId})
      )::int as longest`);
    expect(longestUrls.rows[0]!.longest).toBeLessThanOrEqual(INDEXED_URL_MAX);

    // `links.aria-label-only` from the two wider-name sources an `aria-label`
    // is not: a `title` attribute and an `<svg><title>`. One finding for the
    // page, two links, and each name with the source it was read from.
    expect(detailsByPath.get("/p26c/hint-only-links\nlinks.aria-label-only")).toEqual({
      pageUrl: `${app.base}/p26c/hint-only-links`,
      count: 2,
      targets: [`${app.base}/p26c/reference-too-long`, `${app.base}/p26c/sitemap-twice`],
      names: [
        { source: "svg-title", value: "Listed twice example" },
        { source: "title", value: "Session addresses example" },
      ],
    });

    // `sitemap.url-in-multiple`: listed in `/sitemap.xml` once and in
    // `/sitemap-extra.xml` twice, so two documents and one finding, filed on the
    // page. Nothing else on the site is listed twice, so this is the whole set.
    expect(await findingSet("sitemap.url-in-multiple")).toEqual([
      {
        pageUrl: `${app.base}/p26c/sitemap-twice`,
        url: `${app.base}/p26c/sitemap-twice`,
        sitemaps: [`${app.base}/sitemap-extra.xml`, `${app.base}/sitemap.xml`],
        count: 2,
      },
    ]);
  });

  it("the field-level duplicates find the site's repeated titles, descriptions and headings", async () => {
    // P7-T2, end to end: three rules, each grouping ONE column of `pages` over
    // the indexable 200s, on a site that carries a deliberately different pair
    // for each of them. Every group below is hand-derived from the fixture
    // collection — the values come from the fixture modules themselves rather
    // than being restated here, so a page that changed its title fails as a
    // mismatch instead of quietly leaving the assertion describing nothing.
    //
    // THE SITE'S GROUPS, in full:
    //
    //   title          `/content/duplicate-a` + `-b`        (identical pages)
    //                  `/content/duplicate-title-a` + `-b`  (one catalogue title)
    //   description    `/content/duplicate-a` + `-b`
    //                  `/content/duplicate-meta-a` + `-b`   (one shared sentence)
    //   h1 text        `/content/duplicate-a` + `-b`
    //                  `/authored7/shared-h1-a` + `-b`      (heading and nothing else)
    //
    // Nothing else on this site repeats any of the three, which is what makes
    // these exact sets rather than containment checks: a rule grouping on
    // whitespace, on nulls, or on the wrong column would show up here as an
    // extra group rather than as a silence nobody notices.
    //
    // ONE PAIR SHARES A TITLE AND IS DELIBERATELY ABSENT (Phase 22 §2):
    // `/authored3/hreflang-a` and `/authored3/hreflang-b` both serve "Opening
    // hours" and declare each other reciprocally as `en` and `fr`, which makes
    // them one member of any duplicate group and therefore no group. The
    // assertion below is what states that — an exact set with no third title
    // group in it — and both fixtures carry `exact: true` with no expected
    // issues, so the same fact is asserted from the page's side as well.
    const at = (path: string): string => `${app.base}${path}`;
    let paginatedJudged = 0;
    for (const page of pageByPath.values()) {
      if (isJudged(page) && page.relPrev !== null) paginatedJudged += 1;
    }
    expect(paginatedJudged).toBeGreaterThan(0);
    const group = (value: Record<string, unknown>, paths: string[]): Record<string, unknown> => ({
      pageUrl: at(paths[0]!),
      ...value,
      count: paths.length,
      pages: paths.map(at),
      // ZERO ON EVERY GROUP HERE, and the one group that WOULD have carried a
      // number is the one that no longer exists: `/authored3/hreflang-a` and
      // `-b` now publish the same `<title>` and declare each other as `en`/`fr`
      // alternates, so they are one cluster, one member, and no group at all
      // (Phase 22 §2). Every group below is a pair with no hreflang between
      // them, so nothing was folded into anything.
      alternatesCollapsed: 0,
      // ONE JUDGED PAGE DECLARES rel=prev on this site (page 2 of a paginated
      // fixture series) and so sits outside all three rules (Phase 23 T7). The
      // number is crawl-wide, so it is the same on every group; it is derived
      // below from the stored rows, not restated, so a fixture that gains or
      // loses a prev page moves both sides.
      paginationExcluded: paginatedJudged,
    });

    expect(await findingSet("title.duplicate")).toEqual([
      group({ title: DUP_TITLE }, ["/content/duplicate-a", "/content/duplicate-b"]),
      group({ title: SHARED_TITLE }, [
        "/content/duplicate-title-a",
        "/content/duplicate-title-b",
      ]),
    ]);

    // `findingSet` sorts by the SERIALISED evidence with its keys in
    // alphabetical order, so the first field that differs decides the order —
    // `pageUrl` for the titles above, and the description itself here, which is
    // why the bakery's sentence sorts before the latte recipe's.
    expect(await findingSet("meta-description.duplicate")).toEqual([
      group({ metaDescription: SHARED_META }, [
        "/content/duplicate-meta-a",
        "/content/duplicate-meta-b",
      ]),
      group({ metaDescription: DUP_META }, ["/content/duplicate-a", "/content/duplicate-b"]),
    ]);

    // The heading rule's second group is the one that proves the column: those
    // two pages have different titles, different descriptions and different
    // prose, so a rule that had grouped on any other column would report one
    // group here instead of two.
    expect(await findingSet("h1.duplicate-text")).toEqual([
      group({ h1Text: P7_SHARED_H1 }, [...P7_SHARED_H1_PATHS]),
      group({ h1Text: DUP_H1 }, ["/content/duplicate-a", "/content/duplicate-b"]),
    ]);

    // The h1 text reached the column from the real crawler, on both pages of
    // the authored pair. Read from the `pages` rows rather than inferred from
    // the finding: "the rule grouped them" and "the analyzer captured the same
    // string twice" are different claims, and the second is what the first
    // rests on.
    for (const path of P7_SHARED_H1_PATHS) {
      expect(pageByPath.get(path)?.h1Text, path).toBe(P7_SHARED_H1);
    }
    // And the two pages differ in every other column the duplicate rules read,
    // which is the arrangement the pair exists to provide.
    const [a, b] = P7_SHARED_H1_PATHS.map((path) => pageByPath.get(path));
    expect(a?.title).not.toBe(b?.title);
    expect(a?.metaDescription).not.toBe(b?.metaDescription);
    expect(a?.contentHash).not.toBe(b?.contentHash);

    // Every finding lands on its group's first member and nowhere else: three
    // rules over six groups, and only three pages carry any of them.
    const carriers = [...issuesByPath]
      .filter(([, ids]) =>
        ["title.duplicate", "meta-description.duplicate", "h1.duplicate-text"].some((id) =>
          ids.has(id),
        ),
      )
      .map(([path]) => path)
      .sort();
    expect(carriers).toEqual([
      P7_SHARED_H1_PATHS[0],
      "/content/duplicate-a",
      "/content/duplicate-meta-a",
      "/content/duplicate-title-a",
    ].sort());
  });

  it("the redirect volume counts the URLs and the links into them", () => {
    // `redirect.volume`'s site row, hand-derived like the three metrics above.
    //
    // redirectPages = 4. Every `/redirect/*` fixture that answers a 3xx:
    // `/redirect/chain-1`, `/redirect/chain-2`, `/redirect/loop` and
    // `/redirect/trailing-slash`. The slash form `/redirect/trailing-slash/` is
    // the 200 at the end of that hop and is not one of them.
    //
    // totalPages = 144, the whole crawl — the same count `render.coverage` below
    // starts from, and deliberately not the 99-page cohort: a redirect is a
    // share of what was fetched. (84 until Phase 23 added the three
    // fetch-outcome fixtures, which are pages rows like any other; 87 until
    // Phase 25's plain-text `/authored25/long-csp.txt`, which is one too; 88
    // and then 89 for Phase 26a's wrong-content-type page and, in Task 4, the
    // three robots-directive pages: 92; in Task 5 the two canonical pages and the
    // three chain pages: 97; in Task 6 the seven hreflang-integrity pages: 104; in
    // Task 7 the six pagination pages: 110; in Task 8 the six link-hygiene pages:
    // 116; in Task 9 the seven URL-shape pages: 123; in Task 10 the three
    // sitemap-entry pages: 126; in Task 12 the four pixel-width pages: 130;
    // Phase 26b Task 6's seven social pages: 137; Task 7's seven headings pages: 144;
    // Task 9's four link pages and Task 8's pages: 152; Task 10's four: 156;
    // Task 11's four structure pages: 160; owner call O1's
    // `/p26b/aria-label-link`: 161; Phase 26c's five `/p26c/` pages: 166.)
    //
    // ratioPct = 100 × 4 / 156 = 2.564… -> 2.6 at one decimal place.
    //
    // redirectInlinks = 4, and the number being equal to `redirectPages` here is
    // a property of this site rather than of the metric: the hub links each of
    // the four exactly once, and nothing else on the site links a redirect at
    // all (`/links/broken-internal-link` links a 404, the deep chain links the
    // rung below, the paginated series links itself, `/render/healthy` links
    // itself). On a real site the second number is the larger one — see the
    // unit test in test/rules/crawl-metrics.test.ts, where one redirecting URL
    // in a footer is 1 page and 5 inlinks.
    //
    // chains = 1 and loops = 1: `/redirect/chain-1` heads the one chain and
    // `/redirect/loop` is the one cycle, which is what those two fixtures are
    // for and what the `expectedIssues` on them already assert from the other
    // side.
    expect(siteMetric("redirect.volume")).toEqual({
      redirectPages: 4,
      redirectInlinks: 4,
      // 4 / 160: Phase 26b Task 11's four structure pages join the crawl (156
      // before, 2.6; 100 x 4 / 160 = 2.5 exactly). Owner call O1's
      // `/p26b/aria-label-link` makes 161: 100 x 4 / 161 = 2.48 -> 2.5.
      // Phase 26c's five `/p26c/` pages make 166: 100 x 4 / 166 = 2.41 -> 2.4.
      // Phase 29a's nineteen `/authored29a/` pages make 185: 100 x 4 / 185 = 2.16 -> 2.2.
      // Phase 29b's thirty-two `/p29b/` pages make 217: 100 x 4 / 217 = 1.84 -> 1.8.
      // Phase 29c's four `/p29c/` pages make 221: 100 x 4 / 221 = 1.81 -> 1.8.
      totalPages: 221,
      ratioPct: 1.8,
      chains: 1,
      loops: 1,
    });
  });

  it("every metric rule wrote its table for this crawl", () => {
    // The metric layer's coverage assertion, and the reason the rule sweep
    // below can stop skipping the kind. A metric writes no `issues` row, so
    // "did it fire" is a question only the `metrics` table can answer — and
    // every one of the twelve CAN answer it here: ten always emit a site row,
    // `inlinks.sources-by-type` emits one per target cohort type and this site
    // has 16 of them, and `content.template-similarity` emits one per type with
    // two fingerprinted pages, which the `/deep/:id`, `/head/:slug`,
    // `/content/:slug`, `/authored/:slug`, `/authored3/:slug`, `/authored7/:slug`,
    // `/index/:slug` and `/render/:slug` templates give it. There is no
    // exemption paragraph to write.
    //
    // BOTH COUNTS MOVED IN P8-T5, and the second test below pins the first of
    // them. The crawl-end template inference (`inferPageTemplates`) reads this
    // site's 61 parse-time page types as 17 templates: `detectUrlTemplate`'s
    // slug rule leaves a two-part segment literal ("my-account" is more often a
    // route than a slug), so `/head/empty-h1`, `/content/duplicate-a` and
    // `/authored7/hidden-chrome` each used to be a page type of one page. They
    // are now members of the family they were always part of. What does NOT
    // collapse is as deliberate: `/`, `/control` and `/kitchen-sink` sit at the
    // root, where there is no family name to collapse under; `/perf/slow-response`
    // is the only page under `/perf/`; and `/structure/` has exactly two pages
    // (`no-outgoing-links` and `orphan`), which is under MIN_COHORT — two pages
    // are two pages, so they keep the names `/structure/:slug` and
    // `/structure/orphan`.
    //
    // `render.coverage` is among the nine, and since P5-T6 its row is no longer
    // all selection and no evidence: this harness runs the render pass over the
    // crawl, so `pagesRendered` and `renderFailures` describe a selection that
    // was computed AND spent. The whole row is pinned two tests below.
    //
    // P7-T4 makes it twelve — ten that always emit a site row, since
    // `structure.click-depth-distribution` reads a column the derivation phase
    // fills on every run and answers over the same cohort as the rest.
    //
    // P10-T2 makes it thirteen. `site.health` always emits its site row: it
    // counts the crawl's own findings over the auditable pages, and a crawl
    // with neither still has a census to state.
    //
    // P11-T3 makes it fourteen. `page.weight` always emits its site row too —
    // it aggregates over the shared cohort, so an empty cohort is a row of
    // zeroes and null statistics rather than a missing table, and a crawl that
    // recorded no resources at all still has each page's HTML to weigh.
    expect([...metricsById.keys()].sort()).toEqual([
      "content.metrics-by-type",
      "content.template-similarity",
      "hreflang.coverage",
      "inlinks.distribution",
      "inlinks.extremes",
      "inlinks.sources-by-type",
      "links.score-distribution",
      "page.weight",
      "redirect.volume",
      "render.coverage",
      "render.image-measurement",
      "schema.property-coverage",
      "site.health",
      "sitemap.structure",
      "structure.click-depth-distribution",
      "structure.depth-distribution",
      "url.param-volumes",
    ]);
    // And that set is the registry's, not a list that happens to agree with it:
    // a metric added without a fixture that provokes it fails here.
    expect([...metricsById.keys()].sort()).toEqual(
      registry
        .byKind("metric")
        .map((rule) => rule.id)
        .sort(),
    );
  });

  /**
   * EVERY METRIC'S TABLE RENDERS, AND EVERY KEY IS ON IT — the metric twin of
   * the column guard above, and the same argument in both directions.
   *
   * `MetricRule.table` is a claim about what a metric writes, and `defineRule`
   * cannot check it: a declaration is metadata, and the values only exist once a
   * rule has run over a real crawl. So both directions are checked here, because
   * both are a real failure:
   *
   *  - a declared column whose key is NULL ON EVERY ROW is a heading with
   *    nothing under it — usually a misspelled key, which no type catches
   *    because a metric's value is jsonb;
   *  - a value key NO COLUMN OR SUMMARY READS is a number the metric measured
   *    and nobody sees. The table is the report now: what is not on it does not
   *    exist for a client.
   *
   * The nesting is checked at the level the shaper reads: the top-level keys of
   * a stored value against the declaration's own top level, and — for the two
   * shapers that reach inside — the keys of a measure's object or of a list
   * element against the columns that read them. `expandMap`'s entries are the
   * site's own template names and are data rather than keys, so only the field
   * holding the map is checked.
   */
  it("renders every metric's table, with no empty column and no unmapped key", () => {
    const emptyColumns: string[] = [];
    const unmapped: string[] = [];

    for (const rule of registry.byKind("metric")) {
      const byScope = metricsById.get(rule.id);
      if (byScope === undefined) throw new Error(`no metrics rows for '${rule.id}'`);
      const stored: StoredMetricRow[] = [...byScope].map(([key, value]) => {
        const [scope, ...rest] = key.split("|");
        return { scope: scope ?? "", scopeValue: rest.join("|"), value };
      });

      // (0) It renders at all. A shaper that throws over a real crawl's rows is
      // a declaration that has never met the values it describes.
      const table = shapeMetricTable(rule.id, rule.table, stored);
      expect(table.rows.length, `${rule.id} shaped no rows from ${stored.length}`)
        .toBeGreaterThan(0);

      // (1) Every declared column is filled at least once, summary included.
      for (const column of [...table.columns, ...table.summary]) {
        if (column.key === "scope" || column.key === "measure") continue;
        const filled =
          table.rows.some((row) => row[column.key] !== null && row[column.key] !== undefined) ||
          table.summary.some((entry) => entry.key === column.key && entry.value !== null);
        // A column that is null by design on every healthy crawl and filled only
        // on a failure path this crawl does not take: `render.coverage`'s
        // `renderLaunchError` is set when a render pass could not launch, and
        // test/crawl/renderer.test.ts proves the filled case against a real
        // database. The column stays declared so the guard below still demands
        // every stored key be shown.
        if (!filled && `${rule.id}.${column.key}` !== "render.coverage.renderLaunchError") {
          emptyColumns.push(`${rule.id}.${column.key}`);
        }
      }

      // (2) Every key the stored values carry is read by some column.
      const declaration = rule.table;
      const paths = (column: { key: string; from?: readonly string[] }): string[] =>
        [...(column.from ?? [column.key])].map((path) => path.split(".")[0] ?? path);
      const top = new Set<string>();
      const nested = new Set<string>();
      if (declaration.shape === "perScope") {
        for (const column of declaration.columns) for (const key of paths(column)) top.add(key);
      } else if (declaration.shape === "perScopeMeasure") {
        for (const measure of declaration.measures) top.add(measure.key);
        for (const column of declaration.scopeColumns) for (const key of paths(column)) top.add(key);
        for (const column of declaration.columns) for (const key of paths(column)) nested.add(key);
      } else if (declaration.shape === "expandList") {
        for (const source of declaration.lists) top.add(source.field);
        for (const column of declaration.summary) for (const key of paths(column)) top.add(key);
        for (const column of declaration.columns) for (const key of paths(column)) nested.add(key);
      } else {
        top.add(declaration.field);
        for (const column of declaration.scopeColumns ?? []) for (const key of paths(column)) top.add(key);
      }

      const inner = (value: unknown, where: string): void => {
        if (value === null || typeof value !== "object" || Array.isArray(value)) return;
        for (const key of Object.keys(value as Record<string, unknown>)) {
          if (!nested.has(key)) unmapped.push(`${rule.id}.${where}.${key}`);
        }
      };
      for (const row of stored) {
        const value = row.value as Record<string, unknown>;
        for (const [key, held] of Object.entries(value)) {
          if (!top.has(key)) {
            unmapped.push(`${rule.id}.${key}`);
            continue;
          }
          if (declaration.shape === "perScopeMeasure" && declaration.measures.some((m) => m.key === key)) {
            inner(held, key);
          }
          if (declaration.shape === "expandList" && Array.isArray(held)) {
            for (const element of held) inner(element, key);
          }
        }
      }
    }

    expect(
      emptyColumns.sort(),
      "these metric columns are null on every row of a real crawl — a heading with " +
        "nothing under it, which is almost always a key the metric does not write",
    ).toEqual([]);
    expect(
      unmapped.sort(),
      "these metric value keys are on no column and in no summary — numbers the " +
        "metric measured and no reader can see. Declare a column for each, or stop " +
        "writing it",
    ).toEqual([]);
  });

  it("schema.property-coverage counts the markup's nodes and the properties that hold a value", () => {
    // Hand-derived from the fixture markup. Twenty top-level nodes: thirteen
    // Products (tpl/1-9, the two microdata pages `unknown-property` and
    // `clean-microdata-product`, `empty-value`, `/authored3/product-partial`),
    // an Article and a Person on `unresolved-reference`, and one each of
    // Prodcut (`unknown-type`), Organization x3 (`pending-property`,
    // `clean-rdfa-organization`, `/authored3/reviews`) and Book. That is
    // 13 + 2 + 1 + 3 + 1 = 20.
    expect(siteMetric("schema.property-coverage")).toEqual({
      nodes: 20,
      propertyListsCapped: 0,
      typesNotListed: 0, otherVocabularyNodes: 0, typesCappedNodes: 0,
    });
    const product = metricsById.get("schema.property-coverage")?.get("schema_type|Product") as {
      nodes: number;
      properties: Record<string, number>;
    };
    expect(product.nodes).toBe(13);
    // `empty-value` lists all five of these and gives `description`, `sku`,
    // `review` and `brand` nothing, so each is carried by 13 - 1 = 12 nodes
    // where every other Product has it; `review` and `brand` are absent from
    // `product-partial` as well (13 - 2 = 11), and `description` and `sku` are on it.
    expect(product.properties).toMatchObject({
      name: 13,
      description: 12,
      sku: 12,
      review: 11,
      brand: 11,
    });
  });

  it("the metric cohorts are this site's templates, not its URLs (P8-T5)", () => {
    // The claim the paragraph above makes, made mechanical. `inlinks.sources-by-type`
    // writes one row per target cohort type, so its key set IS the set of
    // templates the metric layer groups this site by — and before the
    // crawl-end template inference it was fifty of them, most holding one page.
    //
    // Hand-derived from the fixture collection: the seventeen below are the
    // nineteen types the crawl ends with, minus two that keep no page in the
    // cohort every metric shares:
    //   `/status/:slug`  all three `/status/*` fixtures answer 403, 404 or 500;
    //   `/index/:slug`   all four are outside the JUDGED cohort since Phase 22
    //                    §1 — `/index/noindex-meta` and `/index/noindex-header`
    //                    carry a noindex, and `/index/canonicalized` and
    //                    `/index/canonical-conflict` both declare a canonical
    //                    naming another URL. A whole template can leave the
    //                    metric tables that way, and that is the cohort doing
    //                    its job: nothing in `/index/` is a page this site is
    //                    asking anyone to rank.
    // Phase 26a Task 9 adds two entries, both judged: `/authored26/shop/shop/x` is
    // the only page four segments deep under `/authored26/`, so it is no member of
    // the `/authored26/:slug` family and stays literal, and `/search` is a single
    // page under its own first segment, which is under MIN_COHORT. The other five
    // URL-shape pages are one segment under `/authored26/` and join the family.
    // Phase 26b Task 6 adds `/p26b/:slug`: seven social pages, all judged, one
    // segment under `/p26b/`. Phase 26c adds `/p26c/:slug`: five pages, all
    // judged, one segment under `/p26c/`.
    // Each `:slug` entry is a family the inference collapsed; each literal entry
    // is a page with no family, and there is no `(untyped)` row because this
    // site's every URL has a path the detector can read.
    //
    // P11-T3's two pages are LITERAL entries rather than an `/authored11/:slug`
    // family, and that is the inference behaving as designed rather than an
    // oversight: `/authored11/` holds exactly two pages, which is under
    // MIN_COHORT, and two pages are two pages — the `/structure/` precedent two
    // rows below, which has the same shape for the same reason.
    //
    // Phase 29b adds two families, all judged: `/p29b/:slug`, the eight console
    // and image pages one segment under `/p29b/`, and `/p29b/a11y/:slug`, the
    // twenty-four accessibility pages one segment under `/p29b/a11y/`. Phase 29c
    // adds `/p29c/:slug`, the four generic-anchor pages one segment under `/p29c/`.
    expect([...(metricsById.get("inlinks.sources-by-type") ?? new Map()).keys()].sort()).toEqual(
      [
        "page_type|/",
        "page_type|/authored/:slug",
        "page_type|/authored11/broken-resource",
        "page_type|/authored11/heavy-image",
        "page_type|/authored26/:slug",
        "page_type|/authored26/shop/shop/x",
        "page_type|/authored29a/:slug",
        "page_type|/authored29a/tpl/:id",
        "page_type|/authored3/:slug",
        "page_type|/authored7/:slug",
        "page_type|/content/:slug",
        "page_type|/control",
        "page_type|/deep/:id",
        "page_type|/head/:slug",
        "page_type|/kitchen-sink",
        "page_type|/links/:slug",
        "page_type|/p26b/:slug",
        "page_type|/p26c/:slug",
        "page_type|/p29b/:slug",
        "page_type|/p29b/a11y/:slug",
        "page_type|/p29c/:slug",
        "page_type|/perf/slow-response",
        "page_type|/redirect/:slug",
        "page_type|/render/:slug",
        "page_type|/search",
        "page_type|/structure/:slug",
        "page_type|/structure/orphan",
      ].sort(),
    );

    // And what the crawl itself said it did, on its way out: 63 parse-time
    // types over 84 pages became 19, and 48 pages were retyped (before Phase 23). P11-T3's two
    // pages arrive as two parse-time types and stay two: `/authored11/` is a
    // two-page directory, under MIN_COHORT, so there is nothing to collapse
    // them into and neither is counted as retyped — which is why this commit
    // moved the first two numbers by two and the third not at all. The summary
    // carries it because "the types were collapsed" and "there was nothing to
    // collapse" are different facts about a crawl and a null field is neither.
    //
    // Phase 23's three `/authored23/*` fixtures arrive as three parse-time
    // types and leave as one `/authored23/:slug` family — three pages is
    // MIN_COHORT exactly: typesBefore 63 -> 66, typesAfter 19 -> 20, and
    // pagesRetyped 48 -> 51. None of the three is in the judged cohort, so the
    // key set above does not move.
    //
    // Phase 23 T3's `/private/linked` is a robots-blocked row — never requested,
    // but a page row, and a page type is a fact about the URL, typed like any
    // 404 row is. One page under `/private/` is under MIN_COHORT, so it is one
    // more parse-time type that stays its own: typesBefore 66 -> 67, typesAfter
    // 20 -> 21, pagesRetyped unchanged. Not judged, so no cohort moves.
    //
    // Phase 25's `/authored25/long-csp.txt` is the same shape again: one page
    // under `/authored25/`, under MIN_COHORT, so one more parse-time type that
    // stays its own — typesBefore 67 -> 68, typesAfter 21 -> 22, pagesRetyped
    // unchanged. A `non_html` row is not judged, so the key set does not move.
    //
    // Phase 26a's `/authored26/wrong-content-type` is one more: a page alone under
    // `/authored26/`, so typesBefore 68 -> 69, typesAfter 22 -> 23, pagesRetyped
    // unchanged. It IS judged, so it adds the `/authored26/:slug` key above.
    //
    // Phase 26a's three directive pages (`/authored26/nofollow`, `/nosnippet` and
    // `/unavailable-after`) make four paths under `/authored26/`, past
    // MIN_COHORT. Parse time types the wrong-content-type page `/authored26/:slug`
    // (three hyphenated words), and each of these three, with fewer, stays a
    // literal type of its own, so typesBefore 69 -> 72. Together the four form one
    // family named `/authored26/:slug`, which the wrong-content-type page already
    // carried, so typesAfter stays 23 and the three literals are retyped into it:
    // pagesRetyped 51 -> 54.
    //
    // Task 5's five canonical pages (`/authored26/canonical-relative`,
    // `/canonical-fragment`, `/chain-a`, `/chain-b` and `/chain-c`) are nine
    // paths under `/authored26/` now. Every one has two hyphenated words or
    // fewer, so each parses to a literal type of its own: typesBefore 72 -> 77.
    // All five fold into the `/authored26/:slug` family the page above named, so
    // typesAfter stays 23 and pagesRetyped is 54 -> 59.
    //
    // Task 7's six pagination pages (`/authored26/loop-1`, `/loop-2`, `/loop-3`,
    // `/next-gone`, `/sequence-a` and `/sequence-b`) are the same shape again:
    // two hyphenated words or fewer, so six more literal types of their own and
    // typesBefore 77 -> 83, all six folded into the `/authored26/:slug` family,
    // so typesAfter stays 23 and pagesRetyped is 59 -> 65.
    //
    // Task 8's six link-hygiene pages split the way the wrong-content-type page
    // did. `/authored26/private-host-link` and `/authored26/only-from-noindex`
    // have three hyphenated words, which parse time already types
    // `/authored26/:slug`, so they add no literal type. `/internal-nofollow`,
    // `/generic-anchor`, `/noindex-hub` and `/high-outlinks` have two, so four
    // more literal types: typesBefore 83 -> 87, folded into the same family
    // (typesAfter stays 23) and pagesRetyped 65 -> 69.
    //
    // Task 9's seven URL-shape pages are seven more parse-time types, each a
    // literal path (`/authored26/Upper-Case`, `/under_score`, `/caf%C3%A9`,
    // `/with%20space` and `/authored26//double`, which the segment filter reads
    // as `/authored26/double`, are one segment under `/authored26/`; the other two
    // are `/authored26/shop/shop/x` and `/search`): typesBefore 87 -> 94. The
    // five one-segment pages fold into the `/authored26/:slug` family, which is
    // 5 more pagesRetyped (69 -> 74). The two others have no family to join (one
    // page each under their own prefix), so they stay literal: typesAfter 23 -> 25.
    //
    // Task 10's three sitemap-entry pages: `/authored26/cross-host-loc` has three
    // hyphenated words, which parse time already types `/authored26/:slug`, so it
    // adds no literal type. `/bad-lastmod` and `/long-loc` have two, so two more
    // literal types: typesBefore 94 -> 96, folded into the same family
    // (typesAfter stays 25) and pagesRetyped 74 -> 76.
    //
    // Phase 26b Task 6's seven `/p26b/` social pages: the four with three
    // hyphenated words (`og-url-mismatch`, `og-duplicate-a`, `og-duplicate-b`,
    // `og-image-relative`) parse to one `/p26b/:slug` type, and the three with
    // two (`og-incomplete`, `og-multiple`, `x-incomplete`) stay literal, so
    // typesBefore 96 -> 100. Seven pages under `/p26b/` are a family, so the
    // three literals fold into `/p26b/:slug`: typesAfter 25 -> 26 and
    // pagesRetyped 76 -> 79.
    //
    // Phase 26b Task 7 adds seven more `/p26b/` pages: the two with two
    // hyphenated words (`h2-missing`, `title-multiple`) stay literal and the
    // five with three or more fold into the existing `/p26b/:slug` family, so
    // typesBefore 100 -> 102, typesAfter stays 26 and pagesRetyped 79 -> 81.
    expect(summary.pageTemplates).toEqual({
      // Phase 26b Task 9 adds four `/p26b/` pages: `empty-href` and
      // `target-blank` have two hyphenated words or fewer (literal), and the
      // `uncrawlable-links` and `image-link-no-alt` pair with three or more fold
      // into `/p26b/:slug`, so typesBefore 104 -> 107, typesAfter stays 26 and
      // pagesRetyped 83 -> 86.
      //
      // Phase 26b Task 10 adds four more, `http-form`, `empty-alt`, `long-alt` and
      // `pagination-multiple`: each has two hyphenated words, so all four stay
      // literal and typesBefore 107 -> 111, typesAfter stays 26 and pagesRetyped
      // 86 -> 90.
      //
      // Phase 26b Task 11 adds four more: `two-bodies` has two hyphenated words
      // and stays literal, the other three (`head-closed-div`, `no-head-tag` and
      // `head-closed-noscript-iframe`) have three or more and fold into
      // `/p26b/:slug`, so typesBefore 111 -> 112, typesAfter stays 26 and
      // pagesRetyped 90 -> 91.
      //
      // Phase 26c adds five `/p26c/` pages: `reference-too-long` and
      // `hint-only-links` have three hyphenated words and parse to one
      // `/p26c/:slug` type, and `sitemap-twice`, `header-en` and `header-de`
      // have two and stay literal, so typesBefore 112 -> 116. Five pages under
      // `/p26c/` are a family, so the three literals fold into `/p26c/:slug`:
      // typesAfter 26 -> 27 and pagesRetyped 91 -> 94.
      // Phase 29a adds nineteen `/authored29a/` pages: seven two-word names
      // (`parse-error`, `unknown-type`, `unknown-property`, `pending-property`,
      // `type-mismatch`, `empty-value`, `unresolved-reference`) stay literal, the
      // two three-word `clean-` pages fold into one `/authored29a/:slug`, and the
      // ten `/tpl/N` are already one type, `/authored29a/tpl/:id`. typesBefore
      // 116 -> 125, typesAfter 27 -> 29 and pagesRetyped 94 -> 101 (the seven
      // literals fold into the family; nine pages is under the template minimum).
      // Phase 29b adds thirty-two `/p29b/` pages. The eight one segment under
      // `/p29b/` (`js-exception`, `console-error`, `failing-script`,
      // `image-4x`, `image-1x`, `srcset`, `cdn-image`, `lazy`) each have two
      // hyphenated words or fewer, so eight literal parse-time types, folded
      // into one `/p29b/:slug` family: all eight retyped. Of the twenty-four
      // under `/p29b/a11y/`, the nine with three words or more (`input-image-alt`,
      // `role-img-alt`, `input-button-name`, `html-has-lang`, `html-lang-valid`,
      // `aria-hidden-focus`, `aria-required-attr`, `aria-valid-attr`,
      // `aria-valid-attr-value`) parse to one `/p29b/a11y/:slug` type and the
      // fifteen others stay literal, then fold into it: retyped. typesBefore
      // 125 -> 125 + 8 + (1 + 15) = 149, typesAfter 29 -> 31 and pagesRetyped
      // 101 -> 101 + 8 + 15 = 124. (Task 8's fix round took the three-word
      // `duplicate-id-aria` page out, which moved none of the three: it only
      // ever joined the `:slug` type it parsed to.)
      // Phase 29c adds four `/p29c/` pages: `generic-target` has two hyphenated
      // words and stays literal, the three hubs (`generic-hub-click-here`,
      // `generic-hub-read-more`, `generic-hub-here`) have three or more and parse
      // to one `/p29c/:slug` type, and the literal folds into it: typesBefore
      // 149 -> 151, typesAfter 31 -> 32 and pagesRetyped 124 -> 125.
      typesBefore: 151,
      typesAfter: 32,
      pagesRetyped: 125,
    });
  });

  it("the three quotable site metrics carry the numbers this site actually has", () => {
    // The quotability gate made mechanical. Every number below is hand-derived
    // from the fixture collection — the pages it serves, the anchors it renders
    // and the sitemap it publishes — rather than copied from what the SQL
    // produced, which would assert only that the query is deterministic.
    //
    // THE COHORT, which two of the three are computed over. The crawl requests
    // 144 URLs: the 143 requested fixtures plus the hub at `/` (the robots-blocked
    // `/private/linked` is a row nobody requested, and is in no count here).
    // Twenty-four of them are not a JUDGED page and are therefore outside the cohort every metric
    // shares (fetched OK, 200, indexable, NOT canonicalised elsewhere —
    // `JUDGED`, src/rules/helpers.ts):
    //
    //   noindex (5): /index/noindex-meta, /index/noindex-header,
    //                /authored/noindex-conflict, /authored/canonical-noindex
    //                (which also canonicalises elsewhere — counted once, here,
    //                because NOINDEX takes precedence: the page's own explicit
    //                directive over a hint about which URL to prefer, which is
    //                `indexabilityOf`'s order and the order the recount below
    //                and `site.health` use), and Phase 26a's
    //                /authored26/noindex-hub
    //   errors  (3): /status/not-found 404, /status/server-error 503,
    //                /status/blocked 403
    //   fetch outcomes (3), Phase 23: /authored23/no-response,
    //                /authored23/too-large, /authored23/brotli — none
    //                fetched OK
    //   non-HTML (1), Phase 25: /authored25/long-csp.txt, a 200 that is
    //                plain text (`non_html`)
    //   redirects(4): /redirect/chain-1, /redirect/chain-2, /redirect/loop,
    //                /redirect/trailing-slash
    //   canonicalised elsewhere (8), PHASE 22 §1's exclusion:
    //                /index/canonicalized, /index/canonical-conflict,
    //                /authored/canonical-crossdomain,
    //                /authored3/canonical-to-404,
    //                /authored3/canonical-to-noindex, /authored3/paged-2,
    //                and Phase 26a's /authored26/chain-a and /chain-b
    //
    // 144 - 24 = 120 cohort pages (Phase 26b Task 7's seven headings pages and
    // Task 6's seven social pages, all
    // judged and hub-linked, joined it; before them Phase 26a's thirty-nine judged pages
    // joined it: wrong-content-type, the three directive pages, the relative and
    // fragment canonicals, the chain's self-canonical end `/chain-c`, Task 6's
    // seven hreflang pages, Task 7's six pagination pages, Task 8's five
    // judged link-hygiene pages, Task 9's seven URL-shape pages and Task 10's three
    // sitemap-entry pages and Task 12's four pixel-width pages, every one of
    // them an indexable 200 that canonicalises to itself), where before Phase 22 it
    // was 73: the six pages in the
    // canonicalised list are what moved, all of them indexable.
    // `/authored/canonical-noindex` was outside the cohort before Phase 22 and
    // is outside it now, under the same word both times. The seven `/render/*`
    // fixtures P5-T6 added are all judged pages and all inside it; so are
    // P7-T1's `/authored7/hidden-chrome`, P7-T2's
    // `/authored7/shared-h1-a` and `-b`, and P11-T3's
    // `/authored11/broken-resource` and `/authored11/heavy-image` — healthy
    // indexable 200s whose defect is a FILE rather than a tag. The
    // `schema.breadcrumb-absent` assertion above counts the same set out of
    // `pageByPath` and is asserted against the same rows, which is a second
    // reading of this number from a different direction.
    // 128 with Phase 26b Task 9's four link pages (124 before): all four are
    // hub-linked indexable 200s. 132 with Task 10's four (insecure form, empty
    // alt, long alt, repeated rel=next), which are the same.
    // 136 with Task 11's four structure pages: each is a hub-linked, listed,
    // indexable 200 whose canonical is itself. 137 with owner call O1's
    // `/p26b/aria-label-link`, the same kind of page. 142 with Phase 26c's
    // five `/p26c/` pages, each a hub-linked, listed, indexable 200 whose
    // canonical is itself. 161 with Phase 29a's nineteen `/authored29a/` pages
    // (nine single pages and the ten of `/tpl/`), all of the same kind. 193
    // with Phase 29b's thirty-two `/p29b/` pages: hub-linked, listed,
    // indexable 200s whose canonical is itself (`/p29b/a11y/document-title` has
    // no `<title>`, which is a finding, not a reason to leave the cohort).
    // 197 with Phase 29c's four `/p29c/` pages (193 before), all judged.
    const COHORT = 197;

    // THE LINK GRAPH. Every anchor the site renders, and there are only five
    // kinds: the hub at `/` links the 121 fixtures whose `linkedFromHub` is not
    // false: 97 cohort pages and 24 outside it, the 24 being the 23 non-cohort
    // fixtures the crawl fetched plus the robots-blocked `/private/linked`
    // (Phase 23's four and Phase 25's one among them); `/links/broken-internal-link` links `/status/not-found`;
    // `/deep/N` links `/deep/N+1` for N = 1…6 (the seventh rung ends the chain);
    // the paginated series links `paged-1 -> paged-2`, `paged-2 -> paged-1`,
    // `paged-3 -> paged-2` and `paged-3 -> paged-3`; and `/render/healthy`
    // links itself; and Task 8's six link-hygiene pages each carry anchors:
    // `/authored26/internal-nofollow` and `/authored26/generic-anchor` link the
    // hub, `/authored26/noindex-hub` links `/authored26/only-from-noindex` and
    // that page links it back, and `/authored26/private-host-link` links an
    // external address, which is no page of this site, and
    // `/authored26/high-outlinks` links `HIGH_EXTERNAL_OUTLINKS + 1` (11)
    // distinct external addresses, none of them a page of this site either. Nothing else on the site renders an `<a>` — the render
    // fixtures' menus and facets are built by JavaScript, which the crawl pass
    // never runs, and that is the whole point of them.
    //
    // Inlinks per cohort page — DISTINCT source pages, a page's link to itself
    // never counted (the `links.orphan` lesson, and the reason `/render/healthy`
    // appears in the "hub alone" row below rather than in one of its own):
    //
    // THE SOURCE SIDE IS NOT THE COHORT, deliberately (`cohortFilter`): a page
    // that is noindexed or canonicalised elsewhere still LINKS, and the link it
    // makes is still a link. Only the page being MEASURED has to be judged —
    // which is why `/authored3/paged-1` below still counts the inlink from
    // `paged-2`, a page Phase 22 took out of the cohort.
    //
    //   2  `/`                       the two Task 8 pages that link home.
    //                                `/redirect/chain-2` REDIRECTS to it, and a
    //                                redirect is not a link.
    //   0  /structure/orphan         not hub-linked, and nothing else names it
    //   0  /authored3/paged-3        not hub-linked; only paged-3 links paged-3
    //   0  /authored26/chain-c       not hub-linked; only a canonical names it
    //   0  /authored26/hreflang-link-b  not hub-linked; only hreflang names it
    //   2  /authored3/paged-1        the hub, paged-2
    //   1  /deep/2 … /deep/7         the rung above (6 pages)
    //   1  /authored26/only-from-noindex  `/authored26/noindex-hub` alone: a
    //                                source need not be in the cohort to link
    //   1  every other cohort page   the hub alone —
    //                                113 - 4 - 2 - 6 - 1 = 100 pages (the four
    //                                zeros, `/` and `/authored3/paged-1`, the six
    //                                rungs and `/authored26/only-from-noindex`
    //                                come out)
    //
    // `/authored3/paged-2` — the hub, paged-1 and paged-3, three inlinks and the
    // old maximum — is gone from the measured side: it canonicalises to page
    // one, so Phase 22 §1 stopped judging it.
    //
    // Sorted, that is 0,0,0,0 then 107 1s (the 100 above plus the 6 deep
    // rungs plus `/authored26/only-from-noindex`) then 2, 2. Sum = 107 + 4 = 111,
    // so mean = 111/113 = 0.9823… -> 0.98 at the two decimal places the SQL rounds to.
    //
    // n = 113, so `percentile_cont` interpolates at pos = q * 112 over v0…v112,
    // where v0…v3 = 0, v4…v110 = 1, v111 = v112 = 2:
    //   p25    pos 28    -> v28 = 1
    //   median pos 56    -> v56 = 1
    //   p75    pos 84    -> v84 = 1
    //   p95    pos 106.4 -> v106 = v107 = 1
    // Every one lands inside the run of 1s, so each interpolates between two
    // equal values and the interpolation changes nothing.
    expect(siteMetric("inlinks.distribution")).toEqual({
      count: COHORT,
      min: 0,
      p25: 1,
      median: 1,
      p75: 1,
      p95: 1,
      // Task 9's four link pages are hub-linked (1 inlink each) and two of them
      // link to `/p26b/og-incomplete`, which goes from 1 inlink to 3: the
      // sorted values are 4 zeros, 121 ones, 2, 2, 3 over 128 pages, so
      // mean = (121 + 4 + 3) / 128 = 1.00 and max = 3 (0.98 and 2 over 124).
      // Task 10's four pages are hub-linked too and link nothing the table
      // stores (the form action is no anchor): 4 zeros, 125 ones, 2, 2, 3 over
      // 132 pages, so mean = (125 + 4 + 3) / 132 = 1.00 and max = 3. Task 11's
      // four pages are hub-linked and link nothing else: 4 zeros, 129 ones, 2,
      // 2, 3 over 136 pages, mean = (129 + 4 + 3) / 136 = 1.00, max = 3.
      // Owner call O1's `/p26b/aria-label-link` is hub-linked (1 inlink) and
      // links `/p26b/empty-href`, which goes from 1 inlink to 2: 4 zeros, 129
      // ones, 2, 2, 2, 3 over 137 pages, mean = (129 + 6 + 3) / 137 = 1.0073
      // -> 1.01, max = 3.
      // Phase 26c's five pages are hub-linked (1 inlink each), and
      // `/p26c/hint-only-links` links `/p26c/reference-too-long` and
      // `/p26c/sitemap-twice`, which go to 2 each (the over-long link on the
      // first is counted, not stored, so it is no inlink of anything): 4 zeros,
      // 132 ones, 2 x 5, 3 over 142 pages, mean = (132 + 10 + 3) / 142 =
      // 1.0211 -> 1.02, max = 3; p95 at pos 133.95 is still inside the 1s.
      // Phase 29b's thirty-two pages are hub-linked and store no link (the
      // one anchor among them is a `mailto:`, and an image map's `<area>` is no
      // stored link): one inlink each, so the 1s grow by 32 and the mean and
      // max stand.
      // Phase 29c's three hub pages are hub-linked (1 inlink each) and link
      // `/p29c/generic-target`, which the hub does not link and which therefore
      // has exactly those 3 inlinks: the sum grows by 3 + 3 over 197 pages, the
      // max stands at 3 and the mean moves 1.02 -> 1.03.
      max: 3,
      mean: 1.03,
    });

    // HREFLANG COVERAGE. Thirteen pages publish a declaration — exactly the
    // thirteen the `hreflang` table assertion above pins (the six older ones and
    // Task 6's seven), and all are indexable 200s inside the cohort (the
    // "noindex" in `/authored3/hreflang-noindex` is about the page its alternate
    // points AT, not about itself). The unit is the page, not the declaration:
    // `/authored3/hreflang-a` names three alternates and is one covered page.
    //
    // 100 * 13 / 113 = 11.5044… -> 11.5 at the one decimal place the SQL rounds to.
    // (It read 8.2 over the 73-page cohort before Phase 22 §1 narrowed it, and 8.1
    // over 74 pages with six declaring pages: that numerator moved only when
    // Task 6 added seven declaring pages, each also a cohort page; Task 7's six
    // pagination pages are cohort pages that declare none, so only the
    // denominator moved: 16 over 81 became 14.9 over 87, and Task 8's five judged
    // link-hygiene pages declare none either: 14.1 over 92; Task 9's seven
    // URL-shape pages declare none: 13.1 over 99; Task 10's three sitemap-entry
    // pages declare none: 12.7 over 102; Task 12's four pixel-width pages declare
    // none: 12.3 over 106; Phase 26b Task 6's seven social pages declare none:
    // 11.5 over 113.)
    expect(siteMetric("hreflang.coverage")).toEqual({
      pagesWithHreflang: 17,
      indexablePages: COHORT,
      // 100 × 15 / 128 = 11.71875 -> 11.7 with Phase 26b Task 9's four link pages
      // (none declares) in the cohort; 12.1 over 124 before them, with Task 8's four pages in
      // the cohort (the two hreflang pair pages declare, the other two do not);
      // 10.8 with 13 over 120 before them, 11.5 over 113 before Task 7's seven
      // headings pages.
      // 100 × 15 / 132 = 11.36 -> 11.4 with Task 10's four pages (none declares).
      // 100 x 15 / 136 = 11.03 -> 11.0 with Task 11's four pages (none declares).
      // 100 x 15 / 137 = 10.95 -> 10.9 with owner call O1's
      // `/p26b/aria-label-link` (declares none).
      // 100 x 17 / 142 = 11.97 -> 12.0 with Phase 26c's five pages: the
      // `/p26c/header-en` / `-de` pair declares, the other three do not.
      // 100 x 17 / 161 = 10.56 -> 10.6 with Phase 29a's nineteen pages (none declares).
      // 100 x 17 / 193 = 8.81 -> 8.8 with Phase 29b's thirty-two (none declares).
      // 100 x 17 / 197 = 8.63 -> 8.6 with Phase 29c's four (none declares).
      coveragePct: 8.6,
    });
    // The two counts are read from the tables the harness already holds, so a
    // fixture that stopped declaring hreflang, or a page that stopped being
    // indexable, fails as a disagreement between two readings rather than as
    // an unexplained number.
    expect(hreflangByPath.size).toBe(17);
    // Counted through the rule layer's own predicate rather than a copy of it:
    // `isJudged` is what the metric queries' `JUDGED` is the SQL twin of, so
    // this reading and the metric's agree by construction or not at all.
    expect([...pageByPath.values()].filter((p) => isJudged(p)).length).toBe(COHORT);

    // SITEMAP STRUCTURE. robots.txt declares three documents and two of them
    // contribute an entry: `/sitemap-broken.xml` answers 200 with an HTML
    // error page and is refused before the XML parser sees it (the
    // `sitemap.invalid` finding above is the other half of that fact), so
    // `docs` counts two — this column counts documents that contributed a
    // membership, not documents fetched. The second is Phase 26c's
    // `/sitemap-extra.xml`, which lists `/p26c/sitemap-twice` twice.
    //
    // `/sitemap.xml` publishes the hub, every fixture whose `inSitemap` is not
    // false, and the one URL robots.txt blocks:
    //   1 (the hub, `/`)
    // + 137 (fixtures listed, of the 160 — 23 opt out: the sixteen of the early
    //   phases, Phase 23's three fetch outcomes and the robots-blocked
    //   `/private/linked`, Phase 25's plain-text document, and Phase 26a's
    //   `/authored26/chain-a`, a canonicalised page the sitemap must not carry,
    //   and Task 8's `/authored26/noindex-hub`, a noindexed page a listing
    //   would turn into `sitemap.non-indexable`; the other thirty-nine
    //   `/authored26/` pages, and `/search?q=x`, are listed, `/chain-b`, `/hreflang-link-b`,
    //   Task 7's six pagination pages, Task 8's five judged link pages and Task
    //   9's seven URL-shape pages, Task 10's three sitemap-entry pages and Task
    //   12's four pixel-width pages among
    //   them, which is how the crawl reaches the first two; the cross-host
    //   page's entry is on the legacy host, a distinct URL, so it counts; and
    //   Phase 26b's thirty listed `/p26b/` pages: Task 6's seven social
    //   pages, Task 7's seven headings pages, Task 8's four, Task 9's four link
    //   pages Task 10's four and Task 11's four structure pages; owner call
    //   O1's `/p26b/aria-label-link` makes thirty-one; and Phase 26c's five
    //   `/p26c/` pages, all listed)
    // + 1 (/private/hidden)
    // = 164 with Phase 29a's nineteen listed `/authored29a/` pages (145 before),
    // all distinct, so the walk's first-source-wins dedupe drops none of them.
    // (Counted from the fixture collection: 185 fixtures, 23 of them opted out,
    // 162 listed; 166 and 143 before Phase 29a.) = 196 with Phase 29b's
    // thirty-two `/p29b/` pages, all listed (217 fixtures, 194 listed) = 200 with
    // Phase 29c's four `/p29c/` pages, all listed (221 fixtures, 198 listed).
    //
    // `/sitemap-extra.xml` lists one of those URLs, `/p26c/sitemap-twice`,
    // twice. It is a URL already listed, so `totalUrls` stays 200 (distinct
    // URLs); it is one more MEMBERSHIP, so `totalMemberships` is 201; and the
    // repeat inside the extra document is not a second membership of it, so it
    // is 201 and not 202 (review focus 2, end to end).
    //
    // 164 is nowhere near `SITEMAP_URL_CAP` (50,000), so no document breaches
    // it; no document was dropped for exceeding the read cap; and the walk
    // stopped at no entry cap — which is what makes every count above exact
    // rather than a floor.
    expect(siteMetric("sitemap.structure")).toEqual({
      docs: 2,
      totalUrls: 200,
      totalMemberships: 201,
      oversizedDocsSkipped: 0,
      urlCapBreaches: 0,
      entryCapReached: false,
      // Phase 26c: the counts come from the membership table, and the walk hit
      // none of its own caps and refused no address: one `<loc>` over 2,500
      // characters would have been counted here.
      docCountsExact: true,
      membershipLimited: false,
      hreflangLimited: false,
      overlongLocsSkipped: 0, alternatesCapped: 0,
    });
    // The per-document rows beneath it, which is where `docs: 2` is spent: the
    // main document with its 200 entries, and the extra one with its single
    // URL, listed twice and counted once. Asserted as the exact key set, so the
    // broken document appearing here — or a good one vanishing — is a failure
    // rather than a number nobody reads.
    expect([...(metricsById.get("sitemap.structure") ?? new Map()).keys()].sort()).toEqual([
      `sitemap_doc|${app.base}/sitemap-extra.xml`,
      `sitemap_doc|${app.base}/sitemap.xml`,
      "site|",
    ]);
    expect(metricsById.get("sitemap.structure")?.get(`sitemap_doc|${app.base}/sitemap.xml`)).toEqual(
      { urls: 200, breaches50k: false },
    );
    expect(
      metricsById.get("sitemap.structure")?.get(`sitemap_doc|${app.base}/sitemap-extra.xml`),
    ).toEqual({ urls: 1, breaches50k: false });
  });

  it("click depth is the walk the site publishes, and the sitemap-only pages have none", () => {
    // THE CLICK-DEPTH DISTRIBUTION, hand-derived from the same link inventory
    // the inlink assertion above uses — the hub's anchors, the deep chain,
    // the paginated series, the one broken link and `/render/healthy`'s
    // self-link. Nothing else on this site renders an `<a>`.
    //
    // The cohort is the same 113 JUDGED pages. Breadth-first from the hub at
    // `/`, which is the crawl's seed:
    //
    //   0    `/`                     1 page, the entry point
    //   1    every cohort page the hub links   101 pages —
    //        the hub links 125 fixtures, TWENTY-FOUR of which are outside the
    //        cohort (5 noindex, 3 errors, 3 fetch outcomes, 1 non-HTML,
    //        4 redirects, 7 canonicalised elsewhere that the hub links — the
    //        list at `COHORT` above without `/authored26/chain-b`, which the hub
    //        does not link — and `/private/linked`, the robots-blocked row the
    //        crawl never requested), so 125 - 24 = 101
    //   2    /authored26/only-from-noindex   1 page: the hub links
    //        `/authored26/noindex-hub` (depth 1, outside the cohort), which
    //        links it. The walk passes through a page the cohort does not count,
    //        as a visitor would.
    //   2-7  /deep/2 … /deep/7       6 pages, one per rung: the hub links
    //        /deep/1 (depth 1) and each rung links only the next
    //   null /structure/orphan, /authored3/paged-3, /authored26/chain-c,
    //        /authored26/hreflang-link-b   4 pages
    //
    // 1 + 101 + 1 + 6 + 4 = 113, which is the cohort back again. The pages that
    // left it in Phase 22 §1 were all one click from the hub, so every one of
    // them came out of the depth-1 run.
    //
    // The four nulls are EXACTLY the four pages `links.orphan` names, and that
    // is this metric's whole reason for existing: all four reached the crawl
    // through the sitemap, all are recorded at DISCOVERY depth 0, and none is
    // one click from anywhere. `paged-3` is the load-bearing one — it renders its
    // own URL as a link, so a search that followed a page's self-link would
    // have reached it and reported three nulls instead of four.
    //
    // The 109 pages that HAVE a depth, sorted: v0 = 0, v1…v101 = 1, then
    // v102…v108 = 2,2,3,4,5,6,7. n = 109, so `percentile_cont` interpolates at
    // pos = q * 108:
    //   mean   = (0 + 101 + (2 + 2+3+4+5+6+7)) / 109 = 130/109 = 1.1926… -> 1.19
    //   p25    pos 27    -> v27 = 1
    //   median pos 54    -> v54 = 1
    //   p75    pos 81    -> v81 = 1
    //   p95    pos 102.6 -> v102 = v103 = 2 -> 2
    // (Task 9's seven URL-shape pages, Task 10's three sitemap-entry pages,
    // Task 12's four pixel-width pages and Phase 26b Task 6's seven social pages
    // are hub-linked cohort pages: depth 1.)
    expect(siteMetric("structure.click-depth-distribution")).toEqual({
      // 197 judged pages since Phase 29c's four (193 before; 161 before Phase 29b).
      count: 197,
      nullCount: 4,
      min: 0,
      p25: 1,
      median: 1,
      // Task 9's four link pages are hub-linked at depth 1: 124 pages with a
      // depth, v0 = 0, v1…v116 = 1, then 2,2,3,4,5,6,7. mean = 145/124 = 1.17;
      // p95 at pos 116.85 interpolates v116 = 1 and v117 = 2 -> 1.85.
      // Task 10's four pages are at depth 1 as well: 128 pages with a depth,
      // v0 = 0, v1…v120 = 1, then 2,2,3,4,5,6,7. mean = 149/128 = 1.16;
      // p95 at pos 120.65 interpolates v120 = 1 and v121 = 2 -> 1.65.
      // Task 11's four pages are at depth 1: 132 pages with a depth, v0 = 0,
      // v1…v124 = 1, then 2,2,3,4,5,6,7. mean = 153/132 = 1.16; p95 at pos
      // 124.45 interpolates v124 = 1 and v125 = 2 -> 1.45.
      // Owner call O1's `/p26b/aria-label-link` is at depth 1: 133 pages with a
      // depth, v0 = 0, v1…v125 = 1, then 2,2,3,4,5,6,7. mean = 154/133 = 1.16;
      // p95 at pos 125.4 interpolates v125 = 1 and v126 = 2 -> 1.4.
      // Phase 26c's five pages are hub-linked at depth 1 (the two that
      // `/p26c/hint-only-links` also links are still one click from the hub):
      // 138 pages with a depth, v0 = 0, v1…v130 = 1, then 2,2,3,4,5,6,7.
      // mean = 159/138 = 1.152 -> 1.15; p95 at pos 130.15 interpolates
      // v130 = 1 and v131 = 2 -> 1.15.
      // Phase 29a's nineteen pages are hub-linked at depth 1 too: 157 pages with a
      // depth, v0 = 0, v1…v149 = 1, then 2,2,3,4,5,6,7. mean = 178/157 = 1.134 ->
      // 1.13; p95 at pos 148.2 sits inside the run of 1s -> 1.
      // Phase 29b's thirty-two pages are hub-linked at depth 1 as well: 189
      // pages with a depth, v0 = 0, v1…v181 = 1, then 2,2,3,4,5,6,7.
      // mean = (181 + 29)/189 = 210/189 = 1.111 -> 1.11; p95 at pos 0.95 x 188
      // = 178.6 is inside the 1s -> 1.
      p75: 1,
      p95: 1,
      max: 7,
      mean: 1.11,
    });

    // The same two facts read off the pages table rather than out of the metric,
    // so the number above is corroborated by the column it was computed from.
    const cohort = [...pageByPath].filter(
      ([, p]) => p.fetchClass === "ok" && p.statusCode === 200 && p.isIndexable,
    );
    // This list reads the pages table, not the metric, so it is wider than the
    // metric's nulls: `/authored26/chain-b` is an indexable 200 that is linked
    // from nowhere too, and the metric leaves it out only because the judged
    // cohort sets a canonicalised page aside. 121 = the 113 judged pages plus the
    // 8 indexable pages canonicalised elsewhere.
    // (136 before Task 10's four pages, which are indexable 200s like the rest; 140 before Task 11's four;
    // 145 with owner call O1's `/p26b/aria-label-link`; 150 with Phase 26c's
    // five `/p26c/` pages.)
    // 169 with Phase 29a's nineteen `/authored29a/` pages; 201 with Phase 29b's
    // thirty-two `/p29b/` pages; 205 with Phase 29c's four.
    expect(cohort).toHaveLength(205);
    expect(
      cohort.filter(([, p]) => p.clickDepth === null).map(([path]) => path).sort(),
    ).toEqual([
      "/authored26/chain-b",
      "/authored26/chain-c",
      "/authored26/hreflang-link-b",
      "/authored3/paged-3",
      "/structure/orphan",
    ]);
    expect(pageByPath.get("/deep/7")?.clickDepth).toBe(7);

    // AND THE WHOLE POINT, in one comparison. One hundred and eighteen of these pages are at
    // DISCOVERY depth 0 — the hub, plus every cohort page the sitemap lists,
    // since a sitemap entry is enqueued as a seed. Exactly ONE of them is a zero
    // click from the home page, because there is only one home page. An audit
    // reading the discovery column would have reported this site as almost
    // entirely one click deep; it is the Phase 6 gate's 437-of-443 in miniature.
    //
    // 130 = 140 cohort pages (Phase 26b Task 10's four pages, all listed, and
    // Task 9's four link pages, Task 8's four pages and Task 7's seven headings
    // pages, 111 before them) - 10 that the sitemap does not list (`/deep/1`…`/7`
    // and `/authored3/unlisted`, the set the `pages.not-in-sitemap` assertion
    // above pins, plus Phase 26a's `/authored26/chain-a`, a canonicalised page
    // the sitemap must not carry, and Task 10's `/authored26/cross-host-loc`,
    // whose entry is on another host), and those 10 carry the depth the frontier
    // reached them at. (104 before Phase 26b Task 6's seven listed social pages;
    // 135 with owner call O1's listed `/p26b/aria-label-link`; 140 with Phase
    // 26c's five listed `/p26c/` pages; 159 with Phase 29a's nineteen; 191 with
    // Phase 29b's thirty-two, every one listed; 195 with Phase 29c's four.)
    expect(cohort.filter(([, p]) => p.depth === 0)).toHaveLength(195);
    expect(cohort.filter(([, p]) => p.clickDepth === 0).map(([path]) => path)).toEqual(["/"]);
  });

  it("the render pass spent the budget the fixture site's own arithmetic predicts", async () => {
    // `render.coverage`'s site row, hand-derived end to end. Every number below
    // comes from the fixture collection and the selection rules
    // (src/crawl/render/select.ts), not from what the SQL produced.
    //
    // pagesCrawled = 144. The 143 requested fixtures plus the hub — the same count
    // the cohort derivation two tests above starts from. (84 until Phase 23's
    // three fetch-outcome fixtures, 87 until Phase 25's plain-text document;
    // none of the four is in the selection cohort below; 88 until
    // Phase 26a's wrong-content-type page, 89 until its three directive
    // pages, 97 after Task 5's five canonical pages and 104 after Task 6's seven
    // hreflang pages, all sixteen of which ARE in it, 110 after Task 7's six
    // pagination pages, which are too, 116 after Task 8's six link-hygiene
    // pages, which are as well, 123 after Task 9's seven URL-shape pages, and
    // 126 after Task 10's three sitemap-entry pages, 130 after Task 12's four
    // pixel-width pages, 137 after Phase 26b Task 6's seven social pages, and 144 after Task 7's seven
    // headings pages.)
    //
    // selectionBudget = min(ceil(144 × 100/100), renderMaxPages 500) = 144.
    // The percentage is taken over EVERY crawled URL, not over the renderable
    // ones, so the denominator is 144 and not the 126-page cohort below.
    //
    // THE SELECTION COHORT is `fetch_class = 'ok'` AND `status_code = 200`, and
    // deliberately NOT `is_indexable` — a noindex page built by JavaScript is
    // exactly the evidence this pass collects. So it is 137 minus the eleven
    // pages that are neither: /status/not-found, /status/server-error,
    // /status/blocked, the four `/redirect/*` hops, Phase 23's three
    // `/authored23/*` fetch outcomes (a no-response row, a `too_large` and an
    // `unsupported_encoding` — the last two 200s, but not `ok`), and Phase 25's
    // `/authored25/long-csp.txt` (a 200, but `non_html`). 137 - 11 = 126.
    //
    // selectionSuspects = 115. Only ONE of the four suspicion triggers can fire
    // on this site: no fixture is a 50KB document with under 50 words, and no
    // titleless fixture is over 25KB (/head/missing-title is 1.3KB). The thin
    // trigger reads `renderable_word_count` since Phase 7 and STILL fires on
    // nothing here, which is arithmetic rather than luck: its byte half is what
    // excludes every fixture, and the fixture that hides the most is
    // `/authored7/hidden-chrome` at 2.3KB with 187 renderable words — two
    // orders of magnitude inside the byte threshold and three times over the
    // word one. The trigger that does fire is "this page links nowhere", and
    // the pages that DO link somewhere are exactly eighteen:
    //
    //   /                            the hub, 125 links
    //   /links/broken-internal-link  1 link, to /status/not-found
    //   /deep/1 … /deep/6            1 link each, to the rung below (6 pages)
    //   /authored3/paged-1, -2, -3   the paginated series (3 pages)
    //   /render/healthy              1 link, to itself — which is a `links` row
    //                                and therefore not "links nowhere", while
    //                                being invisible to every inbound count
    //   /authored26/internal-nofollow, /generic-anchor, /private-host-link,
    //   /noindex-hub, /only-from-noindex, /high-outlinks   anchors (Task 8) — the
    //                                private-host and high-outlinks pages' are
    //                                external, and an external link is still a
    //                                `links` row
    //
    // 126 - 18 = 108. `/render/csr-content` carries a `__NEXT_DATA__` marker as
    // well, which is a second trigger on a page the first had already caught:
    // `min(tier)` means it is counted once. P7-T1's `/authored7/hidden-chrome`
    // renders no anchor of its own — its one hidden drawer holds none — so it
    // joins the suspects rather than the linking pages, and P7-T2's two shared-heading
    // pages render none either (the `article` helper emits an image and no
    // anchor), so all three are suspects. That is why this number has moved by
    // three across the phase while `selectionSampled` has not moved at all.
    // P11-T3's two pages are the same shape again — prose, one image, no anchor
    // — so both are suspects, which is this commit's +2. Phase 26a's four
    // `/authored26/` pages are prose with no anchor as well, so all four are
    // suspects too: +1 for the wrong-content-type page and +3 for the directive
    // pages. Task 5's five canonical pages are prose with no anchor too, so +5
    // more, Task 6's seven hreflang pages (prose, no anchor) +7, and Task 7's six
    // pagination pages (prose, no anchor, so `<link rel>` in the head is not a
    // link) +6. Task 8's six link-hygiene pages are the first `/authored26/`
    // pages to carry an anchor, so they are not suspects and this number does
    // not move: 99 became 105 and twelve became eighteen. Task 9's seven URL-shape
    // pages are prose with no anchor, so all seven are suspects: +7, 87 -> 94. Task 10's
    // three sitemap-entry pages are prose with no anchor too: +3, 94 -> 97. Task 12's
    // four pixel-width pages are prose with no anchor as well: +4, 97 -> 101.
    // Phase 26b Task 6's seven `/p26b/` social pages are prose with no anchor
    // too: +7, 101 -> 108. Task 7's seven headings pages are prose with no
    // anchor as well: +7, 108 -> 115, with no new seat. They form one `/p26b/:slug` type whose first three
    // rows in `url asc` order (`/p26b/og-duplicate-a`, `-b` and
    // `/p26b/og-image-relative`) are suspects already, so they add no seat.
    // None of the seven URL-shape pages is a seat either: the other six `/authored26/` pages
    // are past the third row of their family, and `/authored26/shop/shop/x` and
    // `/search` are each a type of one page that is already a suspect, which is
    // the side a page on both lists is counted on. None is a seat
    // in any sample, since all forty one-segment `/authored26/` pages (the
    // thirty-nine fixtures with a one-segment path, plus `/authored26//double`, which the
    // segment filter reads as `/authored26/double`) share one type whose
    // first three rows in the database's `url asc` order (`/authored26/bad-lastmod`,
    // `/caf%C3%A9` and `/canonical-fragment`) are suspects already, which keeps
    // `selectionSampled` at 6.
    //
    // Phase 26b Task 9's four link pages: the `uncrawlable-links` page renders
    // no stored link (onclick, javascript: and # carry no URL) and the
    // `empty-href` page's empty href resolves to nothing the table stores, so
    // both are suspects (+2, 119 -> 121); `target-blank` and `image-link-no-alt`
    // link to `/p26b/og-incomplete`, so they are not. Pages crawled 148 -> 152,
    // selected 125 -> 127, rendered 124 -> 126.
    //
    // Phase 26b Task 10's four pages (`http-form`, `empty-alt`, `long-alt`,
    // `pagination-multiple`) render no stored link at all (the form action is no
    // anchor, and the others carry only an image or a head tag), so all four are
    // suspects (+4, 121 -> 125). Pages crawled 152 -> 156, selected 127 -> 131,
    // rendered 126 -> 130.
    //
    // Phase 26b Task 11's four structure pages (`head-closed-noscript-iframe`,
    // `head-closed-div`, `no-head-tag`, `two-bodies`) render an article with no
    // anchor at all, so all four are suspects (+4, 125 -> 129). Pages crawled
    // 156 -> 160, selected 131 -> 135, rendered 130 -> 134.
    //
    // Owner call O1's `/p26b/aria-label-link` stores a link (to
    // `/p26b/empty-href`), so it is no suspect; it is the FIRST `/p26b/:slug`
    // row in `url asc` order, so it takes a sample seat the type's suspects did
    // not already hold: sampled 6 -> 7. Pages crawled 160 -> 161, selected
    // 135 -> 136, rendered 134 -> 135.
    //
    // Phase 26c's five `/p26c/` pages: `reference-too-long` stores no link (its
    // one anchor is over the index limit, counted and not stored), and
    // `sitemap-twice`, `header-en` and `header-de` render no anchor at all, so
    // those four are suspects (+4, 129 -> 133). `hint-only-links` stores two
    // links, so it is no suspect; the first three `/p26c/:slug` rows in `url
    // asc` order are `header-de`, `header-en` and `hint-only-links`, and the
    // third takes a sample seat the type's suspects did not already hold:
    // sampled 7 -> 8. Pages crawled 161 -> 166, selected 136 -> 141, rendered
    // 135 -> 140.
    //
    // Phase 29a's nineteen `/authored29a/` pages (Task 10) render no anchor, so
    // every one is a suspect, bar the page that takes a sample seat instead (the
    // sample counts a page on the suspect side when it is on both): pages crawled
    // 166 -> 185, suspects 133 -> 151, sampled 8 -> 9, selected 141 -> 160,
    // rendered 140 -> 159. The numbers are what the crawl recorded.
    //
    // Phase 29b's thirty-two `/p29b/` pages (Task 8) store no link — the one
    // anchor among them is a `mailto:`, which is no `links` row, and the image
    // map's `<area>` is not one either — so every one is a suspect, which is
    // what puts each of them in front of the browser whatever its place in its
    // template (the console, image and accessibility rules can only speak about
    // a page that was rendered; a test below asserts every one was). Pages
    // crawled 185 -> 217, budget 185 -> 217, suspects 151 -> 183, sampled stays
    // 9, selected 160 -> 192 (183 + 9), rendered 159 -> 191 (192 less the one
    // failure, `/render/js-redirect-offsite`).
    //
    // selectionSampled = 6, and it MOVED FROM 9 IN P8-T5 — the one number in
    // this file that the template inference changes, and the change is the
    // point of it. The sample takes `renderSamplePerType` (3) pages of every
    // page type in URL order, and a page that is both a suspect and a sample
    // member counts on the SUSPECT side — so this number counts only the eighteen
    // above, and only where they fall inside their type's first three rows.
    // The crawl now types this site with 19 templates instead of 63, so:
    //
    //   /                            1 — the only page of its type
    //   /links/broken-internal-link  1 — `/links/:slug` has one member
    //   /deep/1, /deep/2, /deep/3    3 — the first three of `/deep/:id`'s seven
    //   /render/healthy              1 — second of `/render/:slug`'s seven, in
    //                                    URL order after `/render/csr-content`
    //
    // 1 + 1 + 3 + 1 = 6, and P11-T3's two pages add none: each is a page type of
    // one and therefore has a seat, and each is also a SUSPECT, which is the
    // side a page on both lists is counted on. The three seats lost are
    // `/authored3/paged-1`, `-2`
    // and `-3`, which used to be three page types of one page each and are now
    // the twelfth, thirteenth and fourteenth rows of `/authored3/:slug` — past
    // the three the sample takes. That is the collapse working: the seats it
    // freed were being spent on pages that exist once, and on a real site they
    // go to templates instead (the Phase 7 gate crawl spent roughly half its
    // sample that way).
    //
    // selectionSelected = min(144, 115 + 6) = 121, selectionTruncated = false:
    // the budget is twenty-three seats larger than the need, so nothing was cut.
    // (Task 8's six link-hygiene pages link somewhere, so they are no suspects
    // and, being past the third row of `/authored26/:slug`, no seats either.)
    //
    // pagesRendered = 120 and renderFailures = 1, and the two are disjoint and
    // sum to the 121 selected — the single-pass invariant this crawl happens to
    // satisfy, because it was selected once. The one failure is
    // `/render/js-redirect-offsite`, whose row shape the next test pins.
    expect(siteMetric("render.coverage")).toEqual({
      // Phase 29c's four `/p29c/` pages: crawled 217 -> 221, budget 217 -> 221,
      // suspects 183 -> 184 (the target links nowhere), sampled 9 -> 12 (the
      // three the `/p29c/:slug` type's sample takes), selected 192 -> 196,
      // rendered 191 -> 195.
      pagesCrawled: 221,
      // P12-T4. The end-to-end crawl really did render, so this is the `ran`
      // side of the field — the whole-site case the unit tests bound from the
      // other end. `pagesRendered: 120` below is evidence enough on its own
      // here; the field matters on the crawls where there is none.
      renderPassEvidence: RENDER_PASS_EVIDENCE.ran,
      renderLaunchError: null,
      // P8-T2. The harness renders the AUTOMATIC selection — it names no URLs —
      // and this is the field that says so. The five numbers under it describe
      // that decision and are present only because it was taken.
      selectionMode: "auto",
      selectionBudget: 221,
      selectionSuspects: 184,
      selectionSampled: 12,
      selectionSelected: 196,
      selectionTruncated: false,
      pagesRendered: 195,
      renderFailures: 1,
      relaunches: 0,
    });

    // The metric recomputes the selection from SQL; the pass returned it from
    // the statement that actually promoted the frontier rows. Asserting both
    // is what proves `renderSelectionStats` describes the selection that
    // happened rather than one it would make today.
    expect(render.selection.budget).toBe(221);
    expect(render.selection.suspects).toBe(184);
    expect(render.selection.sampled).toBe(12);
    expect(render.selection.truncated).toBe(false);
    expect(render.selection.selected).toHaveLength(196);
    expect(render.rendered).toBe(195);
    expect(render.failures).toBe(1);
    // No URL left behind: the pass was not aborted, so every leased render was
    // recorded and completed.
    expect(render.unrendered).toBe(0);

    // The three `/deep/` pages the selection deliberately does not name — 4, 5
    // and 6, the members of `/deep/:id` past the sample's third seat. Asserted
    // by absence rather than left as arithmetic, because it is the one part of
    // the derivation above that a change to `renderSamplePerType` would silently
    // undo — and the sample size is read from the constant, not restated. (The
    // `/authored3/paged-*` pages are now unnamed for the same reason, on a type
    // eighteen pages long; this one stays the assertion because seven pages and
    // three seats is arithmetic a reader can check by eye.)
    expect(RENDER_DEFAULTS.renderSamplePerType).toBe(3);
    const selectedPaths = new Set(render.selection.selected.map((url) => new URL(url).pathname));
    expect([...selectedPaths].filter((p) => p.startsWith("/deep/")).sort()).toEqual([
      "/deep/1",
      "/deep/2",
      "/deep/3",
      "/deep/7",
    ]);

    // And the one column the pass persists, which nothing else writes.
    const [crawlRow] = await db
      .select({ count: crawls.renderPassCount })
      .from(crawls)
      .where(eq(crawls.id, summary.crawlId));
    expect(crawlRow?.count).toBe(195);
  });

  it("the health rollup agrees with a page-by-page recount (P10-T2)", () => {
    // P10-T2's rollup, over the same crawl and derived a DIFFERENT WAY: the
    // metric answers in one grouped SQL statement, and this recomputes it by
    // walking the harness's own maps in JavaScript — page by page, rule by
    // rule, severity from the registry. Two independent derivations of one set
    // of numbers is the point: a copy of the SQL would agree with the SQL
    // whatever either of them said.
    //
    // The rules the harness's fixture site provokes are many and the numbers
    // move with the fixtures, so what is pinned here is the AGREEMENT plus the
    // properties that must hold on any crawl — the buckets partition the
    // census, and the census plus the pages left out is the whole crawl.
    const severityOf = new Map(registry.all().map((rule) => [rule.id, rule.severity]));
    const RANK = { critical: 1, warning: 2, info: 3 } as const;
    let critical = 0;
    let warningOnly = 0;
    let infoOnly = 0;
    let clean = 0;
    let judged = 0;
    // PHASE 22 §3's two set-aside columns, recounted the same way: a fetched
    // 200 that is not judged is either noindexed or canonicalised elsewhere,
    // and the NOINDEX takes precedence when it is both — the page's own
    // explicit directive over a hint about which URL to prefer. That is
    // `indexabilityOf`'s order, so the recount asks `indexabilityOf` itself
    // rather than restating it: the column a reader sees on the finding row is
    // the column this test counts the page under.
    let canonicalised = 0;
    let noindex = 0;
    let paginatedJudged = 0;
    for (const [path, page] of pageByPath) {
      if (page.fetchClass !== "ok" || page.statusCode !== 200) continue;
      if (!isJudged(page)) {
        if (indexabilityOf(page).status === "Noindex") noindex += 1;
        else canonicalised += 1;
        continue;
      }
      judged += 1;
      if (page.relPrev !== null) paginatedJudged += 1;
      let worst = 4;
      for (const ruleId of issuesByPath.get(path) ?? []) {
        const severity = severityOf.get(ruleId);
        if (severity === undefined) throw new Error(`no registry rule '${ruleId}'`);
        worst = Math.min(worst, RANK[severity]);
      }
      if (worst === 1) critical += 1;
      else if (worst === 2) warningOnly += 1;
      else if (worst === 3) infoOnly += 1;
      else clean += 1;
    }
    expect(judged).toBeGreaterThan(0);
    expect(critical + warningOnly + infoOnly + clean).toBe(judged);
    // Both exclusions really happen on this site, so the two columns below are
    // asserted against something rather than against zero.
    expect(canonicalised).toBeGreaterThan(0);
    expect(noindex).toBeGreaterThan(0);
    // The ratio, rounded THE WAY POSTGRES ROUNDS IT. `round(numeric, 4)` is
    // half-away-from-zero on the exact decimal; `toFixed(4)` rounds a binary
    // float, so at an exact .00005 boundary the two can disagree and a future
    // fixture change would surface as a mystery flake rather than as a fault.
    // Integer arithmetic reaches the boundary exactly:
    // `floor(clean·10^4/auditable + 1/2)` written with no division at all, as
    // `floor((2·clean·10^4 + auditable) / (2·auditable))`.
    const cleanRatio =
      Math.floor((2 * clean * 10_000 + judged) / (2 * judged)) / 10_000;
    expect(siteMetric("site.health")).toEqual({
      urlsTotal: judged,
      urlsWithCritical: critical,
      urlsWithWarningOnly: warningOnly,
      urlsWithInfoOnly: infoOnly,
      urlsClean: clean,
      cleanRatio,
      // 145 rows on record — 144 pages crawled (Phase 25 added the plain-text
      // `/authored25/long-csp.txt`, Phase 26a forty-one `/authored26/` pages
      // and `/search`, Phase 26b seven `/p26b/` pages) plus (Phase 23 T3) the one
      // robots-blocked `/private/linked`, recorded and never requested — and the
      // census is the judged ones: the rest are this fixture site's redirects,
      // its 404s, its 5xx, its non-HTML, its three unread fetch outcomes and the
      // robots-blocked row (counted here DELIBERATELY: "URLs Not Judged" is over
      // every URL on record), plus the two set-aside columns beside them.
      // (153 with Phase 26b Task 9's four link pages, all judged; 157 with
      // Task 10's four pages, also judged; 161 with Task 11's four; 162 with
      // owner call O1's `/p26b/aria-label-link`, judged; 167 with Phase 26c's
      // five `/p26c/` pages, all judged.)
      // 186 with Phase 29a's nineteen `/authored29a/` pages, all judged; 218
      // with Phase 29b's thirty-two `/p29b/` pages, all judged; 222 with Phase
      // 29c's four `/p29c/` pages, all judged.
      pagesNotAuditable: 222 - judged - canonicalised - noindex,
      urlsCanonicalised: canonicalised,
      urlsNoindex: noindex,
      // Inside `urlsTotal`, not a partition member: judged pages declaring
      // rel=prev, left out of the three field-duplicate rules only (P23 T7).
      urlsPaginated: paginatedJudged,
      // Judged PDFs (P29d): this fixture site serves none, so zero is measured.
      urlsPdf: 0,
    });
    // THE PARTITION, end to end (Phase 22 §3): every URL this crawl has a row
    // for is in exactly one of the four columns. The rule asserts it over its
    // own SQL; this adds the four numbers the METRIC published — not the four
    // this test counted — and checks them against the crawl's page count read
    // from a third place again.
    const health = siteMetric("site.health") as Record<string, number>;
    expect(
      health["urlsTotal"]! +
        health["urlsCanonicalised"]! +
        health["urlsNoindex"]! +
        health["pagesNotAuditable"]!,
    ).toBe(222);
    expect(pageByPath.size).toBe(222);
  });

  it("the resource findings carry what the asset server actually answered (P11-T3)", () => {
    // THE END-TO-END CLAIM OF THE WHOLE PHASE, in one test: a number the fixture
    // server declared in a response header travels through the resource fetch
    // pass, the `resources` row and the rule into a finding a client reads.
    // Nothing between those two ends is stubbed — the pass sends a real request
    // (a Range GET for an image, a HEAD for css/js) to a real server for every
    // file these pages reference.
    //
    // The heavy image first. `HEAVY_IMAGE_BYTES` is the length
    // test/fixtures/assets.ts declares for `/img/p11-heavy-hero.png`, so
    // asserting the finding's `bytes` against the CONSTANT rather than against a
    // literal is what makes this a claim about the pipeline instead of a
    // snapshot of it. `bytesSource: "counted"` is the second half: the image is
    // asked with a Range GET (29b) and this server ignores Range and answers
    // 200, so the pass streamed the body into its counter and the number is a
    // measurement. (Before 29b it was a HEAD's `content-length`, `"header"`.)
    expect(detailsByPath.get(`${P11_HEAVY_PATH}\nimages.oversized`)).toEqual({
      pageUrl: `${app.base}${P11_HEAVY_PATH}`,
      resourceUrl: `${app.base}${P11_HEAVY_IMAGE}`,
      bytes: HEAVY_IMAGE_BYTES,
      // 29b: an image is asked with a Range GET and this server ignores Range,
      // so the 120,000 bytes were COUNTED off a 200 rather than read from a
      // content-length (they used to be a HEAD's claim). Same number, a
      // measurement now.
      bytesSource: "counted",
      contentType: "image/png",
      threshold: IMAGE_WEIGHT_WARN,
      // One page carries it, and that page is the one the finding hangs on.
      referencingPages: 1,
      samplePages: [`${app.base}${P11_HEAVY_PATH}`],
    });
    // The same file, judged a second time on the type the server sent. The two
    // rules are deliberately not exclusive — the format finding is a subset of
    // the weight one — and this is where that overlap is visible end to end.
    expect(detailsByPath.get(`${P11_HEAVY_PATH}\nimages.legacy-format`)).toMatchObject({
      resourceUrl: `${app.base}${P11_HEAVY_IMAGE}`,
      contentType: "image/png",
      bytes: HEAVY_IMAGE_BYTES,
    });

    // The broken one. The app serves no asset at this path, so the pass got a
    // real 404 and the row says `client_error` — and `fetchReason` is null
    // because a plain 404 needs no explanation beyond its status. The
    // CF-MITIGATED shape, where the reason is the only thing that stops the
    // status reading as an absurdity, is pinned in the rule's own suite; no
    // fixture server here impersonates a WAF.
    expect(detailsByPath.get(`${P11_BROKEN_PATH}\nresources.broken`)).toEqual({
      pageUrl: `${app.base}${P11_BROKEN_PATH}`,
      brokenCount: 1,
      // Nothing on this page went unasked: the crawl finished, no cap bit, and
      // the site's robots.txt allows `/img/`. A zero here is therefore a
      // measurement rather than a default, and it is the number that says the
      // "1 broken" beside it is the whole story for this page.
      unknownResources: 0,
      resources: [
        {
          url: `${app.base}${P11_MISSING_IMAGE}`,
          kind: "image",
          statusCode: 404,
          fetchClass: "client_error",
          fetchReason: null,
        },
      ],
    });

    // The site-scoped caching finding, provoked by the ONE asset the fixture
    // site deliberately serves with no `cache-control` — an image on the
    // control page, which is why this finding is site-scoped and the control's
    // own silence is intact. The count is exact and the sample names it.
    const uncached = siteFindings.get("resources.uncached") ?? [];
    expect(uncached).toHaveLength(1);
    expect(uncached[0]).toMatchObject({
      pageUrl: null,
      uncachedResources: 1,
      sampleResources: [`${app.base}/img/control-outline.svg`],
      // Every other file this crawl asked for answered with a header, and none
      // of them went unasked.
      unknownResources: 0,
    });

    // And the table beside them. The page-weight row is a FLOOR on this crawl —
    // one referenced file (the 404) could not be weighed — and the row says so
    // rather than quietly reporting the pages as lighter than they are.
    const weight = siteMetric("page.weight") as {
      resourcesReferenced: number;
      resourcesWeighed: number;
      pagesWithUnmeasuredResources: number;
      atLeast: boolean;
      pageWeight: { count: number; max: number };
    };
    // Exactly two references on this whole site could not be weighed: the 404
    // above, and since Phase 29b `/p29b/missing.js`, the script
    // `/p29b/failing-script` asks for and the server does not have (that page
    // carries `resources.broken` for it). The difference is asserted rather
    // than the two totals, because the totals move with every fixture that
    // carries an image while the GAP is the property this row exists to state.
    expect(weight.resourcesReferenced - weight.resourcesWeighed).toBe(2);
    expect(weight.pagesWithUnmeasuredResources).toBe(2);
    expect(weight.atLeast).toBe(true);
    // And the distribution is over the same cohort every other metric uses, so
    // its count is the constant the three quotable metrics are pinned against.
    // 197 since Phase 29c's four judged pages (193 before; 161 before Phase 29b).
    expect(weight.pageWeight.count).toBe(197);
    // The heavy page is the heaviest thing on this site by a wide margin, so
    // the maximum is at least the image the assertion above pinned. Stated as a
    // floor rather than a sum: the page's own HTML is in there too.
    expect(weight.pageWeight.max).toBeGreaterThan(HEAVY_IMAGE_BYTES);
  });

  it("each render rule fires on exactly the fixture built for it", () => {
    // The four rules the render pass exists to feed, each asserted as the exact
    // SET of paths it fired on. A containment check would be satisfied by a
    // rule that had grown eager enough to fire on half the site, which for a
    // diff rule is the likeliest way to be wrong: every one of them compares
    // two counts, and a threshold that slipped would land on the sixty-four
    // other pages this crawl rendered.
    const firedOn = (ruleId: string): string[] =>
      [...issuesByPath]
        .filter(([, ids]) => ids.has(ruleId))
        .map(([path]) => path)
        .sort();

    expect(firedOn("content.csr-dependent")).toEqual(["/render/csr-content"]);
    expect(firedOn("nav.js-only")).toEqual(["/render/js-nav"]);
    expect(firedOn("filters.js-only")).toEqual(["/render/js-filters"]);
    // Both redirect pages, and the second of them is the one whose render
    // FAILED — see the next test.
    expect(firedOn("redirect.js")).toEqual([
      "/render/js-redirect",
      "/render/js-redirect-offsite",
    ]);

    // /render/healthy is the control for all four: rendered by the same
    // browser, in the same pass, and silent. Checked against its page row
    // first, because "fired nothing" proves nothing about a page nobody
    // rendered (the /control assertion's lesson, one pass further on).
    const healthy = pageByPath.get("/render/healthy");
    if (healthy === undefined) throw new Error("/render/healthy has no pages row");
    expect(healthy.rendered).toBe(true);
    expect(healthy.renderError).toBeNull();
    expect([...(issuesByPath.get("/render/healthy") ?? new Set<string>())]).toEqual([]);

    // THE EVIDENCE, page by page, against the markup that produced it.
    //
    // CSR, AND SINCE PHASE 8 THIS IS THE CANCELLATION ASSERTION. The fixture
    // carries chrome in BOTH documents — a 100-word region popover hidden by a
    // CSS class (invisible to the analyzer, which does not cascade) and a
    // 40-word account drawer hidden by the `hidden` attribute (which the
    // analyzer does see) — plus the 200 `lorem` words the script writes into
    // `#app`. Its whole arithmetic is derived in test/fixtures/pages/render-p5.ts
    // and imported here rather than retyped, so the fixture and the assertion
    // cannot drift into agreeing about different numbers.
    //
    // What makes it a proof: `addedWords` is 200 EXACTLY. The hundred words of
    // class-hidden chrome are counted on both sides of the subtraction by the
    // same instrument and cancel to nothing — which is the whole claim of
    // P8-T1, and which the retired `innerText` comparison could not make (on
    // this same page it is silent on both arms; see the fixture's docblock).
    expect(detailsByPath.get("/render/csr-content\ncontent.csr-dependent")).toEqual({
      pageUrl: `${app.base}/render/csr-content`,
      rawWordCount: CSR_EXPECTED.wordCount,
      renderableWordCount: CSR_EXPECTED.renderableWordCount,
      renderedAnalyzerWordCount: CSR_EXPECTED.renderedAnalyzerWordCount,
      renderedRenderableWordCount: CSR_EXPECTED.renderedRenderableWordCount,
      addedWords: CSR_EXPECTED.addedWords,
    });

    // NAV: the raw document contains no `<nav>`, no `<footer>` and no anchor at
    // all; the script builds a twelve-link menu and a four-link footer. 0 < 5
    // and 16 ≥ 10, with six links of margin over the tokenizer's known
    // one-directional undercount of anchors unclosed across a container.
    expect(detailsByPath.get("/render/js-nav\nnav.js-only")).toEqual({
      pageUrl: `${app.base}/render/js-nav`,
      rawNavLinks: 0,
      rawFooterLinks: 0,
      rawLinks: 0,
      renderedNavLinks: 12,
      renderedFooterLinks: 4,
      renderedLinks: 16,
    });

    // FILTERS: the product grid is `<div>`s, so the page contributes no `links`
    // row at all and the raw side is categorically zero — which is what the
    // rule's NOT EXISTS asks, over the deduplicated, protocol-filtered
    // `target_url` the analyzer stored. The script adds eight `?filter=`
    // anchors, three over `FILTER_RENDERED_MIN`.
    expect(detailsByPath.get("/render/js-filters\nfilters.js-only")).toEqual({
      pageUrl: `${app.base}/render/js-filters`,
      rawFilterLinks: 0,
      renderedFilterLinks: 8,
    });

    // REDIRECT, same origin: the browser followed the page's own `location.href`
    // to `/render/target`, so the render SUCCEEDED — what it measured is the
    // destination's DOM, not this page's — and the redirect is recorded beside
    // it. `rendered: true` with a null `renderError` is the shape that says so.
    expect(detailsByPath.get("/render/js-redirect\nredirect.js")).toEqual({
      pageUrl: `${app.base}/render/js-redirect`,
      fromUrl: `${app.base}/render/js-redirect`,
      toUrl: `${app.base}/render/target`,
      statusCode: 200,
      rendered: true,
      renderError: null,
    });
  });

  it("the off-site redirect is a failed render that still carries its evidence", () => {
    // THE ROW SHAPE THE RULE'S NO-`rendered`-GATE EXISTS FOR, proved end to end
    // for the first time here — P5-T5 could only build it by hand.
    //
    // The page answers a plain 200 and then asks the browser for an address on
    // ANOTHER ORIGIN. The render pass aborts that navigation (we record where
    // the page wanted to go and refuse to follow it), which leaves Chromium on
    // its own error surface with no DOM of this site's to measure. So the row
    // is `rendered = false` with all five count columns null and a classified
    // `render_error` — and `rendered_redirect_url` set anyway, because a page
    // that sent itself off-site is a fact worth keeping even when the render
    // that discovered it could not finish.
    const offsiteTarget = `${offsite.base}/promotions`;
    const page = pageByPath.get("/render/js-redirect-offsite");
    if (page === undefined) throw new Error("/render/js-redirect-offsite has no pages row");

    // The fetch layer saw a perfectly healthy page, which is the whole problem.
    expect(page.fetchClass).toBe("ok");
    expect(page.statusCode).toBe(200);

    expect(page.rendered).toBe(false);
    expect(page.renderError).toBe(`off-site navigation: ${offsiteTarget}`);
    expect(page.renderedRedirectUrl).toBe(offsiteTarget);
    // BOTH MEASUREMENT FAMILIES, every column of each and not a sample:
    // "rendered and empty" and "never rendered" are different facts, and a
    // failed render must not leave one count behind that a diff rule could read
    // as a zero. The six analyzer-side columns joined this assertion in P8-T1;
    // `renderedHtmlPath` is in it for a second reason as well — there is no
    // document on disk for a render that never had one, and a path pointing at
    // a file that does not exist would be worse than no path.
    expect(page.renderedWordCount).toBeNull();
    expect(page.renderedLinkCount).toBeNull();
    expect(page.renderedNavLinkCount).toBeNull();
    expect(page.renderedFooterLinkCount).toBeNull();
    expect(page.renderedFilterLinkCount).toBeNull();
    expect(page.renderedAnalyzerWordCount).toBeNull();
    expect(page.renderedRenderableWordCount).toBeNull();
    expect(page.renderedTitle).toBeNull();
    expect(page.renderedH1Count).toBeNull();
    expect(page.renderedCanonical).toBeNull();
    // …and the P23-T6 three, with the flag that would say they were read.
    expect(page.renderedRobotsMeta).toBeNull();
    expect(page.renderedMetaDescription).toBeNull();
    expect(page.renderedH1Text).toBeNull();
    expect(page.renderedTagsRead).toBeNull();
    expect(page.renderedHtmlPath).toBeNull();

    // And the finding, which a `rendered = true` gate would have lost outright.
    // It is the ONLY finding on the page: the eight diff rules all gate on
    // `p.rendered = true`, so they correctly say nothing about a page nobody
    // could measure, and the exact-set assertion is what proves they stayed
    // silent for that reason rather than by luck.
    expect([...(issuesByPath.get("/render/js-redirect-offsite") ?? new Set<string>())]).toEqual([
      "redirect.js",
    ]);
    expect(detailsByPath.get("/render/js-redirect-offsite\nredirect.js")).toEqual({
      pageUrl: `${app.base}/render/js-redirect-offsite`,
      fromUrl: `${app.base}/render/js-redirect-offsite`,
      toUrl: offsiteTarget,
      statusCode: 200,
      rendered: false,
      renderError: `off-site navigation: ${offsiteTarget}`,
    });
  });

  it("the render pass measures the post-JavaScript DOM with the crawl's own analyzer", async () => {
    // P8-T1 end to end: the SECOND measurement family, written by a real
    // Chromium's serialised DOM through the same `analyzeHtml` the crawl ran
    // over the bytes the server sent (src/db/schema.ts, the family blocks).
    //
    // Three pages, chosen because between them they are the whole argument:
    // one where JavaScript adds text, and two where it adds none.
    const csr = pageByPath.get("/render/csr-content");
    const healthy = pageByPath.get("/render/healthy");
    const chromeOnly = pageByPath.get(P7_HIDDEN_CHROME_PATH);
    if (csr === undefined || healthy === undefined || chromeOnly === undefined) {
      throw new Error("one of the three P8 render fixtures has no pages row");
    }

    // 1. THE CSR PAGE — every number the fixture derives, in the row a real
    // crawl and a real render wrote. The `innerText` column is asserted BESIDE
    // the analyzer's, unchanged in meaning and no longer read by any rule: it
    // is 232, a hundred words under the 332 the analyzer counts, and that
    // hundred is exactly the class-hidden popover. Two instruments disagreeing
    // by precisely the chrome is what the whole task is about.
    expect(csr.wordCount).toBe(CSR_EXPECTED.wordCount);
    expect(csr.renderableWordCount).toBe(CSR_EXPECTED.renderableWordCount);
    expect(csr.renderedAnalyzerWordCount).toBe(CSR_EXPECTED.renderedAnalyzerWordCount);
    expect(csr.renderedRenderableWordCount).toBe(CSR_EXPECTED.renderedRenderableWordCount);
    expect(csr.renderedWordCount).toBe(CSR_EXPECTED.renderedWordCount);
    expect(
      csr.renderedRenderableWordCount! - csr.renderedWordCount!,
      "the class-hidden popover, seen by the analyzer and not by the browser",
    ).toBe(CSR_CHROME_WORDS);
    // The three head columns the same analysis produced. Nothing on this page
    // rewrites its own head, so each is the raw column back again — the
    // baseline the P23-T6 divergence rules measure a departure from.
    expect(csr.renderedTitle).toBe(csr.title);
    expect(csr.renderedH1Count).toBe(1);
    expect(csr.renderedCanonical).toBe(`${app.base}/render/csr-content`);

    // 2. AND 3. THE TWO SILENT CONTROLS, which are where the cancellation is
    // visible as an IDENTITY rather than as arithmetic.
    //
    // `/render/healthy` runs no script at all, so the DOM the browser built is
    // the document the server sent and both analyzer counts come back equal to
    // their raw twins. `/authored7/hidden-chrome` is the chrome-only page: a
    // template, a `hidden` drawer, an inline-`display:none` picker and a closed
    // `<details>`, 82 words of markup-hidden text and no JavaScript anywhere.
    // The analyzer suppresses exactly the same 82 words on the rendered side as
    // on the raw one — the markup that hides them survives serialisation — so
    // BOTH pairs match and `content.csr-dependent` has nothing to report.
    for (const [label, page] of [
      ["/render/healthy", healthy],
      [P7_HIDDEN_CHROME_PATH, chromeOnly],
    ] as const) {
      expect(page.rendered, label).toBe(true);
      expect(page.renderedAnalyzerWordCount, label).toBe(page.wordCount);
      expect(page.renderedRenderableWordCount, label).toBe(page.renderableWordCount);
      expect(page.renderedTitle, label).toBe(page.title);
      expect(page.renderedH1Count, label).toBe(page.h1Count);
      expect([...(issuesByPath.get(label) ?? new Set<string>())], label).not.toContain(
        "content.csr-dependent",
      );
    }

    // THE DOCUMENT ON DISK. Every rendered page has one, it is named by the
    // sha256 of the URL asked for, and it is the very string the numbers above
    // were computed from — so an auditor who disbelieves the finding can re-run
    // the analyzer over the evidence itself. Asserted by reading the CSR page's
    // file back and finding in it the paragraph the SCRIPT wrote, which is in
    // no byte the server ever sent.
    expect(csr.renderedHtmlPath).toBe(
      join(renderHtmlRoot, summary.crawlId, renderedHtmlFilename(csr.url)),
    );
    const saved = await readFile(csr.renderedHtmlPath!, "utf8");
    expect(saved).toContain('<div id="app"><p>the quick brown fox');
    expect(saved).toContain('class="chrome-popover"');

    // …and every OTHER rendered page has one too, while no failed render does.
    // Stated as a partition rather than as a spot check: a pass that wrote 70
    // of 71 documents would satisfy any single assertion above.
    const rows = [...pageByPath.values()];
    expect(rows.filter((p) => p.rendered && p.renderedHtmlPath !== null)).toHaveLength(
      render.rendered,
    );
    expect(rows.filter((p) => !p.rendered && p.renderedHtmlPath !== null)).toHaveLength(0);
  });

  it("the render pass reads robots, description and H1 from the DOM, and the divergence rules compare them", () => {
    // P23-T6 end to end, on the two render fixtures whose scripts rewrite
    // their own head and heading (test/fixtures/pages/render-p5.ts).
    const nav = pageByPath.get("/render/js-nav");
    const filters = pageByPath.get("/render/js-filters");
    const healthy = pageByPath.get("/render/healthy");
    if (nav === undefined || filters === undefined || healthy === undefined) {
      throw new Error("one of the three P23-T6 render fixtures has no pages row");
    }

    // The columns, as a real Chromium and the crawl's own analyzer wrote them.
    expect(nav.renderedTagsRead).toBe(true);
    expect(nav.renderedTitle).toBe(JS_NAV_RENDERED_TITLE);
    expect(nav.renderedMetaDescription).toBe(JS_NAV_RENDERED_DESCRIPTION);
    expect(nav.renderedH1Text).toBe(JS_NAV_RENDERED_H1);
    expect(nav.renderedRobotsMeta).toBeNull();
    expect(filters.renderedTagsRead).toBe(true);
    expect(filters.robotsMeta).toBeNull();
    expect(filters.renderedRobotsMeta).toBe(JS_FILTERS_RENDERED_ROBOTS);
    expect(filters.renderedCanonical).toBe(JS_FILTERS_RENDERED_CANONICAL);

    // The control renders exactly what it served, so every pair is equal and
    // no divergence rule speaks about it.
    expect(healthy.renderedTagsRead).toBe(true);
    expect(healthy.renderedTitle).toBe(healthy.title);
    expect(healthy.renderedMetaDescription).toBe(healthy.metaDescription);
    expect(healthy.renderedRobotsMeta).toBe(healthy.robotsMeta);
    expect(healthy.renderedH1Text).toBe(healthy.h1Text);
    expect(healthy.renderedCanonical).toBe(healthy.canonicalHtml);

    // The findings: both values verbatim, and `sampled` on every one.
    expect(detailsByPath.get("/render/js-nav\nrender.title-changed")).toEqual({
      pageUrl: `${app.base}/render/js-nav`,
      raw: nav.title,
      rendered: JS_NAV_RENDERED_TITLE,
      sampled: true,
    });
    expect(detailsByPath.get("/render/js-nav\nrender.meta-description-changed")).toEqual({
      pageUrl: `${app.base}/render/js-nav`,
      raw: nav.metaDescription,
      rendered: JS_NAV_RENDERED_DESCRIPTION,
      sampled: true,
    });
    expect(detailsByPath.get("/render/js-nav\nrender.h1-changed")).toEqual({
      pageUrl: `${app.base}/render/js-nav`,
      raw: nav.h1Text,
      rendered: JS_NAV_RENDERED_H1,
      sampled: true,
    });
    expect(detailsByPath.get("/render/js-filters\nrender.noindex-changed")).toEqual({
      pageUrl: `${app.base}/render/js-filters`,
      raw: null,
      rendered: JS_FILTERS_RENDERED_ROBOTS,
      sampled: true,
    });
    expect(detailsByPath.get("/render/js-filters\nrender.canonical-changed")).toEqual({
      pageUrl: `${app.base}/render/js-filters`,
      raw: `${app.base}/render/js-filters`,
      rendered: JS_FILTERS_RENDERED_CANONICAL,
      sampled: true,
    });

    // And nowhere else: every divergence on the fixture site is one of these
    // five, so no page whose script changes nothing is reported as changed.
    // The divergence rules are the `render.*-changed` family; Phase 29b's
    // console rules share the `render.` prefix and are pinned where they fire.
    const divergences = [...issuesByPath.entries()]
      .flatMap(([path, ids]) =>
        [...ids]
          .filter((id) => /^render\.[a-z0-9-]+-changed$/.test(id))
          .map((id) => `${path} ${id}`),
      )
      .sort();
    expect(divergences).toEqual([
      "/render/js-filters render.canonical-changed",
      "/render/js-filters render.noindex-changed",
      "/render/js-nav render.h1-changed",
      "/render/js-nav render.meta-description-changed",
      "/render/js-nav render.title-changed",
    ]);
  });

  it("every registered rule fires on at least one fixture", () => {
    // Fixture paths only. The hub is crawled and judged like any other page,
    // but it proves nothing: a rule "covered" only by the hub would be a rule
    // no fixture was ever written for.
    //
    // `siteFindings` seeds the set. A site-scoped rule has no page to land on —
    // it is provoked by the site as a whole rather than by one fixture's markup
    // — so counting it towards coverage regardless of which page produced it is
    // correct. The assertion above is what holds the contents of that map
    // honest.
    //
    // `metricsById` seeds it for the same reason and with the same warrant. A
    // metric rule writes rows to the `metrics` table and never writes an issue,
    // so "fires" means "wrote its table" for this kind — and the metric
    // assertions above are what hold THAT map honest: the exact id set, and
    // three site rows pinned to hand-derived fixture-site values. The kind used
    // to be filtered out of this sweep on the promise of exactly those
    // assertions; they exist now, so it is not.
    const fired = new Set([...siteFindings.keys(), ...metricsById.keys()]);
    for (const fixture of allFixtures()) {
      for (const ruleId of issuesByPath.get(fixture.path) ?? []) fired.add(ruleId);
    }

    const exempt = new Set(SKIP_HARNESS_CLAIMS);
    const unfired = registry
      .all()
      .map((rule) => rule.id)
      .filter((id) => !fired.has(id) && !exempt.has(id))
      .sort();
    // The strict form, over every kind at last: every registered rule speaks on
    // this one crawl, save the twenty-six `SKIP_HARNESS_CLAIMS` names and
    // explains (the count was written as nine when the list held nine and has
    // been carried stale through four phases of markers; P17 corrected it,
    // P19-T2's near-duplicate marker made fifteen and Phase 23's
    // `http.no-response-transient` made sixteen, Phase 26a's four HTTPS
    // rules and headers marker made twenty-one, and its
    // `sitemap.over-50k-urls` twenty-two; Phase 26b's `extraction.not-recorded`
    // made twenty-three, and Phase 26c's `sitemap.oversized` and
    // `social.image-insecure` make twenty-five, and Phase 27c's `crawl.list-mode`
    // twenty-six; Phase 29a's seven schema rules waited here for their fixtures and left again in T10, which is the number it stands at now — asserted below, so it cannot go stale again). A
    // new rule arrives here with no fixture and fails immediately, which is the
    // point — the alternative is a rule nobody has ever seen speak.
    // Phase 29b T7 adds 22 TEMPORARY accessibility entries and the
    // `render.not-recorded` marker: 30 + 23 = 53. Task 8's pages make the
    // three console rules, the image rule and twenty-one of the twenty-two
    // accessibility rules fire, so twenty-five leave; the twenty-second,
    // `a11y.duplicate-id-aria`, left the registry in Task 8's fix round (axe
    // reports it only as needing review, so it could never fire), and its
    // entry with it: 53 - 25 - 1 = 27.
    expect(SKIP_HARNESS_CLAIMS).toHaveLength(27);
    expect(
      unfired,
      "a rule that fires nowhere is a rule no fixture proves — author a fixture " +
        "that makes it speak, or add it to SKIP_HARNESS_CLAIMS with a paragraph " +
        "saying why no page could",
    ).toEqual([]);

    // The exemption is asserted, not assumed. An id listed as unfireable that
    // then fires is a rule whose condition is not what the list claims, and it
    // must leave the list rather than sit there as a stale excuse. That
    // discipline is what emptied the pending list P5-T5 left here: the four
    // render finding rules were exempted only until a fixture and a pass could
    // provoke them, and this commit's fixtures do, so the list is gone rather
    // than grown.
    for (const id of SKIP_HARNESS_CLAIMS) {
      expect(fired.has(id), `${id} fired — it is not unfireable, drop the exemption`).toBe(
        false,
      );
      expect(
        registry.all().map((rule) => rule.id),
        `${id} is exempted from coverage but is not a registered rule`,
      ).toContain(id);
    }
  });
});

/**
 * PHASE 29b, END TO END: what a real browser saw go wrong on the fixture site
 * (Gate 29b clauses 1 and 3).
 *
 * The pages are test/fixtures/pages/authored-p29b.ts: three console pages, five
 * image pages and one page per rule of the accessibility subset. Their
 * `expectedIssues` (asserted exactly in the first describe) say each fires its
 * rule; this block says the rule fired NOWHERE ELSE, that the evidence is the
 * markup's, that each accessibility page carries exactly one violation, and
 * that the images were measured without the renderer asking any server for
 * them.
 */
describe("the Phase 29b render checks on the fixture crawl", () => {
  /** `pngBytes(1600, 1200).length`: the 1600×1200 assets' whole body, as served. */
  const P29B_LARGE_PNG_BYTES = 1941;
  const p29bPaths = (): string[] =>
    allFixtures()
      .map((f) => f.path)
      .filter((path) => path.startsWith("/p29b/"));
  const firedOn = (ruleId: string): string[] =>
    [...issuesByPath]
      .filter(([, ids]) => ids.has(ruleId))
      .map(([path]) => path)
      .sort();
  const pageAt = (path: string): PageRecord => {
    const page = pageByPath.get(path);
    if (page === undefined) throw new Error(`${path} has no pages row`);
    return page;
  };

  it("rendered every /p29b/ page at capture 3, with its accessibility run finished", () => {
    // A rule that reads the render can only be silent about a page that was
    // rendered, so "the 1x and lazy pages fire nothing" means something only
    // once this holds. Every page is a suspect (none stores a link), which is
    // what seats it whatever its place in its template.
    const paths = p29bPaths();
    // 3 console + 5 image + 24 accessibility pages.
    expect(paths).toHaveLength(32);
    const selected = new Set(render.selection.selected.map((url) => new URL(url).pathname));
    for (const path of paths) {
      const page = pageAt(path);
      expect(selected.has(path), `${path} was not selected for rendering`).toBe(true);
      expect(page.rendered, `${path} rendered`).toBe(true);
      expect(page.renderError, `${path} renderError`).toBeNull();
      expect(page.renderVersion, `${path} renderVersion`).toBe(RENDER_CAPTURE_VERSION);
      expect(page.renderA11yStatus, `${path} accessibility run`).toBe("ran");
      expect(page.renderConsole, `${path} console capture`).not.toBeNull();
      expect(page.renderImages, `${path} image measurement`).not.toBeNull();
    }
  });

  it("each console rule fires on exactly the page built for it, in the browser's own words", () => {
    expect(firedOn("render.js-exception")).toEqual(["/p29b/js-exception"]);
    expect(firedOn("render.console-error")).toEqual(["/p29b/console-error"]);
    expect(firedOn("render.failed-request")).toEqual(["/p29b/failing-script"]);

    // The exception, as Chromium's runtime worded it: the page's own message
    // behind the runtime's "Uncaught Error:" prefix, then the page's own stack
    // frame (the inline script's line and column in the served document). The
    // page's one image is the shared SVG, which has no stored size and is
    // aborted as paint-only: that abort is the one the renderer counts.
    const thrown =
      "Uncaught Error: fixture: the delivery estimate has no postcode to read\n" +
      `    at ${app.base}/p29b/js-exception:27:61`;
    expect(detailsByPath.get("/p29b/js-exception\nrender.js-exception")).toEqual({
      pageUrl: `${app.base}/p29b/js-exception`,
      template: "/p29b/:slug",
      rendered: true,
      exceptionsTotal: 1,
      exceptions: [{ text: thrown, cut: false }],
      firstException: thrown,
      blockedByRenderer: { thirdParty: 0, sameOriginAssets: 1 },
    });
    expect(detailsByPath.get("/p29b/console-error\nrender.console-error")).toEqual({
      pageUrl: `${app.base}/p29b/console-error`,
      template: "/p29b/:slug",
      rendered: true,
      consoleTotal: 1,
      console: [{ level: "error", text: "fixture: the stock feed answered with no rows", cut: false }],
      firstError: "fixture: the stock feed answered with no rows",
      blockedByRenderer: { thirdParty: 0, sameOriginAssets: 1 },
    });
    // The script the server does not have, failed at the HTTP level, and the
    // resource pass's 404 for the same file beside it.
    expect(detailsByPath.get("/p29b/failing-script\nrender.failed-request")).toEqual({
      pageUrl: `${app.base}/p29b/failing-script`,
      template: "/p29b/:slug",
      rendered: true,
      failedRequestsTotal: 1,
      failedRequests: [
        { url: `${app.base}${P29B_MISSING_SCRIPT}`, status: 404, reason: "http 404", cut: false },
      ],
      firstFailedUrl: `${app.base}${P29B_MISSING_SCRIPT}`,
      firstFailedReason: "http 404",
    });
    expect(detailsByPath.get("/p29b/failing-script\nresources.broken")).toMatchObject({
      brokenCount: 1,
      resources: [
        {
          url: `${app.base}${P29B_MISSING_SCRIPT}`,
          kind: "js",
          statusCode: 404,
          fetchClass: "client_error",
        },
      ],
    });
  });

  it("measures each image page's one image as its markup says, and fires on the three oversized ones", () => {
    // Clause 1's image half: the 4x, srcset and CDN pages fire; the 1x and the
    // lazy page do not, and both were rendered (the test above), so their
    // silence is a measurement.
    expect(firedOn("images.larger-than-displayed")).toEqual([
      "/p29b/cdn-image",
      "/p29b/image-4x",
      "/p29b/srcset",
    ]);

    const base = {
      total: 1,
      examined: 1,
      measured: 0,
      hidden: 0,
      lazyUnloaded: 0,
      notRequested: 0,
      noDimensions: 0,
      broken: 0,
      widerThanDisplayed: 0,
      standIns: 0,
      kept: [],
    };
    const wide = (
      url: string,
      displayedWidth: number,
      displayedHeight: number,
      widthFrom: "stored" | "srcset-w",
    ) => ({
      url,
      cut: false,
      intrinsicWidth: P29B_LARGE.width,
      intrinsicHeight: P29B_LARGE.height,
      displayedWidth,
      displayedHeight,
      wastedPixels: P29B_LARGE.width * P29B_LARGE.height - displayedWidth * displayedHeight,
      // A stored file's bytes are the Content-Range total of its one Range GET:
      // the whole PNG, 1,941 bytes for the 1600x1200 the fixtures serve
      // (`pngBytes`). A srcset stand-in's file was never fetched.
      bytes: widthFrom === "stored" ? P29B_LARGE_PNG_BYTES : null,
      widthFrom,
    });
    // A 1600x1200 file in a 400x300 box, stood in from its stored size.
    expect(pageAt("/p29b/image-4x").renderImages).toEqual({
      ...base,
      measured: 1,
      widerThanDisplayed: 1,
      standIns: 1,
      kept: [wide(`${app.base}${P29B_IMAGE_PATHS.fourX}`, 400, 300, "stored")],
    });
    // The control: 400 wide in a 400 box is measured and is not wider.
    expect(pageAt("/p29b/image-1x").renderImages).toEqual({
      ...base,
      measured: 1,
      standIns: 1,
    });
    // The browser chose the 1600w candidate at the 1280-wide viewport; nobody
    // stored it, so its stand-in took its width from the `w` descriptor and its
    // height from the stored 400w sibling's 4:3 shape. Its bytes are unknown.
    expect(pageAt("/p29b/srcset").renderImages).toEqual({
      ...base,
      measured: 1,
      widerThanDisplayed: 1,
      standIns: 1,
      kept: [wide(`${app.base}${P29B_IMAGE_PATHS.srcset1600}`, 300, 225, "srcset-w")],
    });
    // A third-party file, stood in all the same.
    expect(pageAt("/p29b/cdn-image").renderImages).toEqual({
      ...base,
      measured: 1,
      widerThanDisplayed: 1,
      standIns: 1,
      kept: [wide(`${assetHost.base}${P29B_CDN_IMAGE_PATH}`, 400, 300, "stored")],
    });
    // Lazy, 5000px down, never requested: counted, not measured, not judged.
    expect(pageAt("/p29b/lazy").renderImages).toEqual({ ...base, lazyUnloaded: 1 });

    // The finding on the 4x page, end to end: 400% against the 200% default.
    expect(detailsByPath.get("/p29b/image-4x\nimages.larger-than-displayed")).toEqual({
      pageUrl: `${app.base}/p29b/image-4x`,
      template: "/p29b/:slug",
      oversizedCount: 1,
      atLeast: false,
      images: [wide(`${app.base}${P29B_IMAGE_PATHS.fourX}`, 400, 300, "stored")],
      measured: 1,
      measuredShare: 1,
    });
  });

  it("records the measured-image share across the /p29b/ image pages (Gate 29b clause 1)", () => {
    // The number the gate document quotes. Summed over the five image pages'
    // own captures: four images measured (4x, 1x, srcset, CDN), none requested
    // and left unmeasured (`noDimensions`) or broken, and the lazy one outside
    // the denominator, because nothing says it was meant to be measured. So the
    // share is 4 / (4 + 0 + 0) = 1.
    const sums = { measured: 0, noDimensions: 0, broken: 0, lazyUnloaded: 0 };
    for (const path of P29B_IMAGE_PAGE_PATHS) {
      const images = pageAt(path).renderImages;
      if (images === null) throw new Error(`${path} has no image measurement`);
      sums.measured += images.measured;
      sums.noDimensions += images.noDimensions;
      sums.broken += images.broken;
      sums.lazyUnloaded += images.lazyUnloaded;
    }
    expect(sums).toEqual({ measured: 4, noDimensions: 0, broken: 0, lazyUnloaded: 1 });
    expect(measuredShare(sums)).toBe(1);

    // And the metric's own row for the `/p29b/:slug` template, which also holds
    // the three console pages: each carries the shared SVG, which has no stored
    // pixel size and is therefore requested-and-unmeasured. 4 / (4 + 3) = 0.571.
    expect(metricsById.get("render.image-measurement")?.get("page_type|/p29b/:slug")).toEqual({
      pages: 8,
      keptTruncatedPages: 0,
      total: 8,
      measured: 4,
      hidden: 0,
      lazyUnloaded: 1,
      notRequested: 0,
      noDimensions: 3,
      broken: 0,
      standIns: 4,
      measuredShare: 0.571,
    });
  });

  it("asks each image once in the resource pass and never in the render (Gate 29b clause 3)", async () => {
    // From the servers' own request logs, split where `runCrawl` returned: the
    // resource pass sent ONE Range GET per image file, the renderer sent NONE
    // (each measured image was answered with a stand-in from its stored size,
    // and the lazy one was never requested at all). The 1600w srcset rendition
    // was asked by nobody: the resource pass stores the first candidate only,
    // and the renderer stood the chosen one in from its `w` descriptor.
    const onSite = (log: string[], path: string): string[] =>
      log.filter((hit) => hit.endsWith(` ${path}`));
    for (const path of [
      P29B_IMAGE_PATHS.fourX,
      P29B_IMAGE_PATHS.oneX,
      P29B_IMAGE_PATHS.srcset400,
      P29B_IMAGE_PATHS.lazy,
    ]) {
      expect(onSite(crawlAssetRequests, path), `${path}, resource pass`).toEqual([`GET ${path}`]);
      expect(onSite(renderAssetRequests, path), `${path}, render pass`).toEqual([]);
    }
    expect(onSite(crawlAssetRequests, P29B_IMAGE_PATHS.srcset1600)).toEqual([]);
    expect(onSite(renderAssetRequests, P29B_IMAGE_PATHS.srcset1600)).toEqual([]);
    expect(onSite(crawlCdnHits, P29B_CDN_IMAGE_PATH)).toEqual([`GET ${P29B_CDN_IMAGE_PATH}`]);
    expect(onSite(renderCdnHits, P29B_CDN_IMAGE_PATH)).toEqual([]);
    // The CDN as a whole heard nothing from the renderer: its badge on the hub
    // is an SVG, aborted, and every other request to that origin is refused.
    expect(renderCdnHits).toEqual([]);

    // What that one request bought: a 206 and the size from the PNG header,
    // which is the size every stand-in above was made at.
    const rows = await db
      .select()
      .from(resources)
      .where(eq(resources.crawlId, summary.crawlId));
    const row = (url: string) => {
      const found = rows.find((r) => r.url === url);
      if (found === undefined) throw new Error(`${url} has no resources row`);
      return { statusCode: found.statusCode, width: found.width, height: found.height };
    };
    expect(row(`${app.base}${P29B_IMAGE_PATHS.fourX}`)).toEqual({ statusCode: 206, ...P29B_LARGE });
    expect(row(`${app.base}${P29B_IMAGE_PATHS.oneX}`)).toEqual({ statusCode: 206, ...P29B_SMALL });
    expect(row(`${app.base}${P29B_IMAGE_PATHS.srcset400}`)).toEqual({ statusCode: 206, ...P29B_SMALL });
    expect(row(`${app.base}${P29B_IMAGE_PATHS.lazy}`)).toEqual({ statusCode: 206, ...P29B_LARGE });
    expect(row(`${assetHost.base}${P29B_CDN_IMAGE_PATH}`)).toEqual({ statusCode: 206, ...P29B_LARGE });
    expect(rows.some((r) => r.url === `${app.base}${P29B_IMAGE_PATHS.srcset1600}`)).toBe(false);
  });

  it("each accessibility page carries exactly one violation, of its own rule", async () => {
    // Read from `render_a11y` itself, so "exactly one" is the axe run's count
    // and not the findings': one row per page, its own rule, one element.
    const rows = await db
      .select()
      .from(renderA11y)
      .where(eq(renderA11y.crawlId, summary.crawlId));
    const byPage = new Map<string, Array<{ rule: string; nodes: number }>>();
    const pathOf = new Map([...pageByPath].map(([path, page]) => [page.id, path]));
    for (const row of rows) {
      const path = pathOf.get(row.pageId);
      if (path === undefined) {
        throw new Error(`render_a11y names page ${row.pageId}, which has no pages row`);
      }
      byPage.set(path, [...(byPage.get(path) ?? []), { rule: row.axeRule, nodes: row.nodeCount }]);
    }
    for (const { axeId } of A11Y_RULES) {
      const path = `/p29b/a11y/${axeId}`;
      expect(byPage.get(path) ?? [], `${path} violations`).toEqual([{ rule: axeId, nodes: 1 }]);
    }
    // The console and image pages carry none: they are the control recipe.
    for (const path of p29bPaths().filter((p) => !p.startsWith("/p29b/a11y/"))) {
      expect(byPage.get(path) ?? [], `${path} violations`).toEqual([]);
    }

    // And each rule's findings land on its page and, for all but three rules
    // (four pages), on no other. The four are the existing fixtures whose own
    // defect is the same violation: the three Task 7 reconciled, and
    // `/kitchen-sink`, the absorbed floor page whose image has no alt.
    const elsewhere: Record<string, string[]> = {
      "document-title": ["/head/missing-title"],
      "image-alt": ["/content/images-missing-alt", "/kitchen-sink"],
      "meta-refresh": ["/p26b/meta-refresh"],
    };
    for (const { axeId } of A11Y_RULES) {
      expect(firedOn(`a11y.${axeId}`), `a11y.${axeId}`).toEqual(
        [`/p29b/a11y/${axeId}`, ...(elsewhere[axeId] ?? [])].sort(),
      );
    }
  });
});

/**
 * The resource fetch pass, end to end (P11-T2).
 *
 * Its own suite (test/crawl/fetch-resources.test.ts) drives every branch against
 * servers built to provoke them; what belongs HERE is the claim that the pass is
 * wired into a real crawl of a real site, and that the two origins of the
 * fixture world are asked about their files the way their pages were asked about
 * themselves.
 */
describe("the resource fetch pass ran on the fixture crawl", () => {
  it("asked about every file the pages point at, on both origins", async () => {
    const pass = summary.resources;
    if (pass === null) throw new Error("the crawl reported no resource pass");

    expect(pass.seen).toBeGreaterThan(0);
    expect(pass.cappedByResources).toBe(false);
    expect(pass.cappedByHosts).toBe(false);
    // Nothing left unasked: a cap or an abort would show here, and the null
    // fetch_class of an unasked row is exactly what the rules must not read as
    // a verdict.
    expect(pass.skipped).toBe(0);
    // The site's own origin and the CDN the hub's badge lives on. The legacy
    // spelling (`localhost:port`) is never a resource host: no markup points at
    // it, and the host probe is not this pass's business.
    expect(pass.hosts).toBe(2);

    const rows = await db
      .select()
      .from(resources)
      .where(eq(resources.crawlId, summary.crawlId));
    expect(rows.length).toBe(pass.seen);
    expect(rows.every((row) => row.fetchClass !== null)).toBe(true);
  });

  it("recorded the third-party badge, its host's robots.txt read exactly once", async () => {
    const badge = (
      await db
        .select()
        .from(resources)
        .where(
          and(
            eq(resources.crawlId, summary.crawlId),
            eq(resources.url, `${assetHost.base}/cdn/hub-badge.svg`),
          ),
        )
    )[0];
    if (badge === undefined) throw new Error("the hub's third-party badge has no resources row");

    expect(badge.fetchClass).toBe("ok");
    expect(badge.statusCode).toBe(200);
    expect(badge.kind).toBe("image");
    expect(badge.contentType).toContain("image/svg+xml");
    // 29b: an image is one Range GET, and this host ignores Range, so the
    // body was counted (it was a HEAD's content-length claim before). An SVG
    // has no intrinsic pixel size and the row says so.
    expect(badge.bytesSource).toBe("counted");
    expect(badge.bytes).toBeGreaterThan(0);
    expect(badge.width).toBeNull();
    expect(badge.dimensionsReason).toBe("svg");
    expect(badge.cacheControl).toBe("public, max-age=31536000, immutable");

    // One robots.txt for the host, one request for the file (the Range GET,
    // which was a HEAD before 29b) — a third-party host is a guest's host, and
    // the pass spends exactly what it must there.
    expect(assetHost.hits.filter((hit) => hit.endsWith("/robots.txt")).length).toBe(1);
    expect(assetHost.hits.filter((hit) => hit.endsWith("/cdn/hub-badge.svg"))).toEqual([
      "GET /cdn/hub-badge.svg",
    ]);
  });

  it("records the absence of a cache header as an absence, not as a zero", async () => {
    const uncached = (
      await db
        .select()
        .from(resources)
        .where(
          and(
            eq(resources.crawlId, summary.crawlId),
            eq(resources.url, `${app.base}/img/control-outline.svg`),
          ),
        )
    )[0];
    if (uncached === undefined) throw new Error("/img/control-outline.svg has no resources row");

    expect(uncached.fetchClass).toBe("ok");
    // The server sent none. After a successful fetch that null is the finding
    // P11-T3 reports, and it is a different null from the one an unfetched row
    // carries — which is why `fetch_class` is what a rule gates on.
    expect(uncached.cacheControl).toBeNull();
    expect(uncached.expires).toBeNull();
  });
});

/**
 * The 5xx re-verification pass, on the one fixture that answers one (P17-T5,
 * §5.6 of docs/superpowers/specs/2026-09-08-5xx-recheck-design.md).
 *
 * DELIBERATELY MINIMAL, and the design says why: no flapping route was added to
 * this app. `/status/server-error` is a STATELESS 503 — it answers the recheck
 * exactly as it answered the crawl — so what this site can prove is the
 * CONFIRMED half of the split, end to end through the real loop, and the
 * negative that goes with it. The transient half needs a route whose answer
 * changes between two requests, which is a route whose answer depends on how
 * many times the suite happened to ask; that lives on its own servers, in
 * test/crawl/recheck.test.ts and test/db/migration-0016.test.ts (see this file's
 * `SKIP_HARNESS_CLAIMS` entry).
 *
 * What is under test here is therefore the SEAM: that a crawl of a real site
 * runs the pass, that the pass finds the site's one server error, that the
 * second observation lands on the row without disturbing the first, and that the
 * rule pair reads it the way the rest of the engine reports it.
 */
describe("the 5xx re-verification pass ran on the fixture crawl", () => {
  it("re-asked the site's one server error and confirmed it", () => {
    const pass = summary.recheck;
    if (pass === null) throw new Error("the crawl reported no recheck pass");

    // One 5xx on the whole site (`/status/server-error`), asked exactly once
    // more — and since Phase 23 one no-response page (`/authored23/no-response`,
    // a stateless reset), asked once more too and still not answering: two
    // rows, both confirmed, each by its own first class's partition. The
    // partition is asserted as arithmetic rather than spot-checked:
    // `confirmed + cleared + inconclusive == rechecked` is the claim
    // `RecheckPassSummary` makes, and a pass that lost a row would satisfy any
    // single equality above it.
    expect(pass).toEqual({
      rechecked: 2,
      confirmed: 2,
      cleared: 0,
      inconclusive: 0,
      capped: false,
      // One no-response row on one host: a streak of one, under the breaker's
      // threshold of three.
      hostsUnresponsive: 0,
      aborted: false,
    });
    expect(pass.confirmed + pass.cleared + pass.inconclusive).toBe(pass.rechecked);
  });

  it("wrote the second observation beside the first without touching it", () => {
    const page = pageByPath.get("/status/server-error");
    if (page === undefined) throw new Error("/status/server-error has no pages row");

    // THE FIRST OBSERVATION, unchanged. This is the assertion that would catch
    // the whole design going wrong at once: a pass that wrote `fetch_class`
    // would move this page into the `ok` cohort every other rule is cut from,
    // as an `ok` page with no title, no words and no links (§2.2, hard rule 1).
    expect(page.fetchClass).toBe("server_error");
    expect(page.statusCode).toBe(503);
    // …and it carries the timestamp the gap is computed from.
    expect(page.fetchedAt).not.toBeNull();

    // THE SECOND, on its own columns. A stateless 503 answers the recheck the
    // way it answered the crawl, so this is CONFIRMED and nothing is cleared.
    expect(page.recheckFetchClass).toBe("server_error");
    expect(page.recheckStatusCode).toBe(503);
    expect(page.recheckAt).not.toBeNull();
    // Null because the recheck simply worked: `recheck_reason` is
    // `fetch_reason`'s twin and says why, when there is a why. A `recheck-cap`
    // here would mean the cap fired on a site with one server error.
    expect(page.recheckReason).toBeNull();
    // The invariant migration-0016 pins over its whole table, on the one row in
    // this crawl that is on the non-null side of it.
    expect(page.recheckAt === null).toBe(page.recheckFetchClass === null);
  });

  it("still reports the confirmed error as critical, and says it was re-verified", () => {
    const fired = issuesByPath.get("/status/server-error") ?? new Set<string>();
    expect([...fired]).toContain("http.server-error");

    // The severity from the REGISTRY rather than from a literal here: the split
    // moved a verdict, and the claim is that the confirmed half kept the one it
    // had (27 critical at ruleset 0.13.0).
    const rule = registry.all().find((r) => r.id === "http.server-error");
    if (rule === undefined) throw new Error("http.server-error is not registered");
    expect(rule.severity).toBe("critical");

    // The evidence, which is where the four-value recheck state lives. A report
    // writer must be able to tell "still broken a minute later" from "nobody
    // asked", and on this crawl it is the former.
    expect(detailsByPath.get("/status/server-error\nhttp.server-error")).toMatchObject({
      statusCode: 503,
      recheck: "confirmed",
      recheckStatusCode: 503,
      recheckFetchClass: "server_error",
    });
  });

  it("fired the transient rule on nothing at all", () => {
    // THE NEGATIVE THAT PROVES THE SPLIT DOES NOT LEAK. `http.server-error` and
    // `http.server-error-transient` are mutually exclusive and jointly
    // exhaustive over `fetch_class = 'server_error'` (§3.1), so on a site whose
    // only 5xx is confirmed the transient rule must be silent — on every
    // fixture, on the hub, and site-wide. If it ever speaks here it is because
    // the predicate reads a confirmed outage as a cleared one, and the finding
    // would be a `warning` where a `critical` belongs.
    //
    // The `SKIP_HARNESS_CLAIMS` sweep above asserts the same silence from the
    // other direction (an exempted rule that fires must leave the list); this
    // one says WHICH SITE it is silent on and why that is the right answer
    // rather than a missing fixture.
    for (const [path, ids] of issuesByPath) {
      expect([...ids], path).not.toContain("http.server-error-transient");
    }
    expect([...siteFindings.keys()]).not.toContain("http.server-error-transient");
  });
});

/**
 * Phase 25 gate clauses 1 and 2, over the whole fixture crawl rather than over
 * rows a unit test built: every row the real crawler wrote carries the
 * evidence-layer columns their contracts promise.
 *
 *  - `pages.response_headers` is null EXACTLY when no response headers arrived.
 *    A row with a status code saw a response, so its headers are never null; a
 *    `disallowed` row (robots-blocked, or refused by url-policy) was never
 *    requested, so its headers are never set.
 *  - `pages.extraction_version` is stamped on every row the page writer wrote,
 *    robots-blocked rows included.
 *  - A value over `RESPONSE_HEADER_VALUE_CAP` is stored cut, and its header is
 *    named in `truncated` (`/authored25/long-csp.txt`).
 */
describe("the evidence layer on the fixture crawl (Phase 25)", () => {
  it("stores response headers on every row that has a status code", async () => {
    const res = await db.execute<{ url: string; fetch_class: string }>(sql`
      select url, fetch_class from pages
      where crawl_id = ${summary.crawlId}
        and status_code is not null and response_headers is null`);
    expect(res.rows).toEqual([]);
    // Non-vacuous: the site answered, and its answers were kept.
    const withHeaders = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from pages
      where crawl_id = ${summary.crawlId} and response_headers is not null`);
    expect(withHeaders.rows[0]!.n).toBeGreaterThan(80);
  });

  it("stamps the current extraction version on every row", async () => {
    expect(EXTRACTION_VERSION).toBe(5);
    const res = await db.execute<{ url: string; extraction_version: number | null }>(sql`
      select url, extraction_version from pages
      where crawl_id = ${summary.crawlId}
        and extraction_version is distinct from ${EXTRACTION_VERSION}`);
    expect(res.rows).toEqual([]);
  });

  it("never stores response headers on a disallowed row, robots-blocked or refused", async () => {
    const res = await db.execute<{ url: string }>(sql`
      select url from pages
      where crawl_id = ${summary.crawlId}
        and fetch_class = 'disallowed' and response_headers is not null`);
    expect(res.rows).toEqual([]);
    // Non-vacuous: the site has a robots-blocked row (`/private/linked`).
    const blocked = await db.execute<{ url: string }>(sql`
      select url from pages p
      where p.crawl_id = ${summary.crawlId} and ${ROBOTS_BLOCKED("p")}`);
    expect(blocked.rows.map((row) => new URL(row.url).pathname)).toEqual(["/private/linked"]);
  });

  it("cuts a header value over the cap and names the header in truncated", () => {
    const page = pageByPath.get(P25_LONG_HEADER_PATH);
    if (page === undefined) throw new Error(`${P25_LONG_HEADER_PATH} was never crawled`);
    expect(page.fetchClass).toBe("non_html");
    expect(page.statusCode).toBe(200);
    // The fixture's policy really is over the cap, or this proves nothing.
    expect(RESPONSE_HEADER_VALUE_CAP).toBe(2_048);
    expect(LONG_CSP.length).toBeGreaterThan(RESPONSE_HEADER_VALUE_CAP);

    const stored = page.responseHeaders;
    if (stored === null) throw new Error(`${P25_LONG_HEADER_PATH} stored no response headers`);
    // Cut to exactly the first 2,048 characters the server sent…
    expect(stored.values["content-security-policy"]).toEqual([
      LONG_CSP.slice(0, RESPONSE_HEADER_VALUE_CAP),
    ]);
    // …and named, so the cut value is never read as the whole policy. Only
    // that header: the content type beside it is whole.
    expect(stored.truncated).toEqual(["content-security-policy"]);
    expect(stored.values["content-type"]).toEqual(["text/plain; charset=utf-8"]);
  });
});
