import { metricTableColumns, metricTableSummary, RESERVED_TABLE_KEYS } from "./metric-table.js";
import { triageRow, type TriageLookup } from "./triage.js";
import type { AnyRule, IssueType, Priority } from "./types.js";
export * from "./metric-table.js";
export * from "./types.js";
export type { Triage, TriageLookup } from "./triage.js";

export class RuleDefinitionError extends Error {
  // Explicit so the name survives transpilation and minification: callers that
  // cannot `instanceof` across module boundaries match on `error.name`.
  override name = "RuleDefinitionError";
}

const RULE_ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const CHECK_ID = /^CHECK-\d{2}[a-z]?$/;
/**
 * The rule kinds `defineRule` accepts. `satisfies` ties the list to the type:
 * a misspelled or retired kind here stops compiling rather than becoming a
 * value no rule can ever have. The `.includes` call below widens it back to
 * `string`, because the value being validated arrives from JavaScript that the
 * type system did not check.
 */
const KINDS = ["page", "query", "metric"] as const satisfies readonly AnyRule["kind"][];

/**
 * The version stamped on every rule and on the `crawls` row. Bump it whenever a
 * rule's verdict or copy changes, so a finding can be traced to the ruleset
 * that produced it. One constant — `loop.ts` imports it rather than restating.
 */
// 0.15.0: Phase 20, the reports-and-copy pass
// (docs/superpowers/specs/2026-09-10-reports-and-copy-design.md), on THREE
// grounds. (1) COPY: every rule's title, explanation and howToFix rewritten by
// hand in the register of an SEO tool ("Area: Condition", one to three
// sentences, an imperative fix) and every marker reason as one sentence; the
// rubric in test/rules/copy.test.ts pins the shape and the accuracy claims.
// (2) REPORT COLUMNS: every rule that finds declares `columns` — the evidence
// fields a reader sees and the heading each is printed under — served by
// rules_catalog and by every listing beside the four standard columns
// (Address, Status Code, Indexability, Indexability Status) derived from the
// page row. (3) EVIDENCE: crawl.blocked gains fetchReason. No verdict,
// severity or finding moves; an older crawl re-judged at 0.15.0 reports the
// same rows under the new headings. The T1 note that follows records the
// mechanics.
//
// Phase 20 T1, the mechanics behind ground (2) and (3):
//
//  1. EVERY RULE THAT FINDS NOW DECLARES ITS REPORT. `RuleMeta.columns`
//     (`ReadonlyArray<{key, label, optional?}>`) names the evidence fields a
//     reader sees and the heading each is printed under — Screaming Frog's
//     vocabulary where one exists (`Status Code`, `Inlinks`, `Title 1`,
//     `Title 1 Length`, `Word Count`, `No. Near Duplicates`, `Closest Near
//     Duplicate Match`, `Canonical Link Element`, `Meta Robots`, `hreflang`,
//     `Expected Link`, `URL Not Returning Link`, `Source`, `Anchor`). All 86
//     non-metric rules carry one; `defineRule` requires the field and refuses it
//     on a metric rule. THIS IS COPY A CLIENT READS, which is why it is a
//     ground: `rules_catalog` serves the column labels the same way it serves a
//     title, so what the ruleset SAYS about a site changed even where no verdict
//     did. Three rules declare an EMPTY list — `canonical.missing`,
//     `mobile.viewport-missing`, `pages.not-in-sitemap` — because their report
//     is the four standard columns and nothing else, and inventing a fifth would
//     put a heading over a column the rule cannot honestly fill.
//
//  2. ONE RULE'S EVIDENCE SHAPE CHANGED. `crawl.blocked` gains `fetchReason`,
//     the sentence `pages.fetch_reason` holds: the standard columns already say
//     the URL, the status and "Non-Indexable / Blocked by bot protection", and what they
//     cannot say is WHICH wall this was — a `cf-mitigated` header, a 401/403/429,
//     a challenge body on a 503. That is the difference between "allowlist our
//     user agent" and "this URL is behind a login". No other rule's evidence
//     moved: the §2.3 gaps the design named (`sitemap.non-indexable`'s reason,
//     the title/meta/H1 text and lengths, `links.orphan`'s `discoveredVia`,
//     `structure.deep-page`'s `clickDepth`, the images' resource and bytes) were
//     already carried, and the sitemap one is given for free by the standard
//     columns.
//
//  3. NOTHING ELSE. No verdict moves, no severity moves, no finding appears or
//     disappears, and no other evidence key is added or removed. A crawl
//     re-judged at the bumped version produces the same findings with the same
//     evidence, plus `fetchReason` on any `crawl.blocked` row.
//
// (`saysNoindex` / `hasNoindex` moved from src/rules/page/indexability.ts to
// src/rules/helpers.ts, which re-exports nothing to the wire and changes no
// verdict — noted only so a reader of the diff is not looking for a fourth
// ground.)
//
// 0.14.0: Phase 19, the audit accuracy pass
// (docs/superpowers/specs/2026-09-09-audit-accuracy-pass-design.md), on FOUR
// grounds. (1) Verdicts MOVED: `content.exact-duplicate` and
// `content.near-duplicate` no longer count a page canonicalised elsewhere, and
// every hreflang rule ignores such a page as declarer and as target — two
// parameter variants on a real crawl were reported critical for the state the
// fix text prescribes. (2) A measurement CHANGED: `content.near-duplicate`
// pairs on `main_simhash` (the fingerprint of the main content, migration
// 0018) with both pages at least 50 words of their own, instead of the
// whole-text `simhash` that ~900 words of chrome dominated; on a crawl with no
// main-content fingerprint the rule is silent and `content.near-duplicate-
// skipped` says why. (3) Rules ADDED: `links.to-server-error` (critical),
// `hreflang.missing-self-reference` (warning), and two NOT MEASURED markers,
// `hreflang.alternates-not-crawled` and `content.near-duplicate-skipped`
// (info). 100 rules: 28 critical / 25 warning / 47 info. (4) COPY changed on
// 26 rules and every marker reason, under the rubric test in
// test/rules/copy.test.ts; `content.placeholder`'s evidence gains the snippet.
// Nothing is backfilled: an older crawl re-judged at 0.14.0 loses the
// canonical-variant duplicates (they were never duplicates), gains the two
// markers where they apply, and keeps every other finding.
//
// AMENDED AT GATE TIME (spec §11), after a re-crawl at 0018 showed the theme
// putting its footer INSIDE `<main>`. Two more facts about what 0.14.0 says,
// both inside the same version because none of it has shipped:
//  (5) `content.near-duplicate` reports one finding per PAGE, not per pair:
//      `{mainWords, nearDuplicates, closest: [{url, hamming, mainWords}]}`, up
//      to five closest, capped by pages with an exact total. The 500-pair
//      budget and the 100,000-pair scan ceiling are gone with the unit — the
//      partners are now counted inside Postgres — so `findingCap` governs one
//      listing budget instead of three, and a cluster of 79 empty templates is
//      79 rows rather than 500 arbitrary pairs out of 3,081. `nearDuplicates`
//      is exact up to 200 and a stated floor above it (`nearDuplicatesAtLeast:
//      true`): counting past 200 partners per page is what made the wall clock
//      quadratic on a degenerate cohort, and no reader needs the difference
//      between 200 and 3,000 to reach the same verdict about the template.
//  (6) `content.thin` fires on `main_word_count < 150` — the words a page has
//      of its OWN — instead of `renderable_word_count`, and is a QUERY rule
//      where it was a page rule (with its marker `content.thin-skipped`, now
//      site-scoped too): the column's null means "no main content at all" on a
//      0018 crawl and "never measured" on an older one, and only the crawl's
//      census tells those apart. A page with no content of its own is reported
//      as zero words rather than passed over. The kind change moves the
//      ruleset split to 25 page / 61 query / 14 metric over the same 100 rules,
//      and no severity, category or check claim moves with it. On the crawl
//      behind the phase this rule fired on nothing while 35 pages had under
//      150 words of their own; that is the always-passes shape hard rule 1
//      forbids, and the column was what was wrong with it.
//
// 0.13.0: Phase 17, on THREE grounds — one rule added, one verdict MOVED, and
// copy changed. The 5xx re-verification pass
// (docs/superpowers/specs/2026-09-08-5xx-recheck-design.md) fetches every
// `server_error` page exactly once more at crawl end and writes the second
// observation beside the first, and the ruleset now reads it:
//
//  1. `http.server-error-transient` (warning), a verdict no page could receive
//     before: a 5xx whose second look got a non-5xx answer FROM THE SITE.
//  2. `http.server-error` no longer fires on those pages. That is the verdict
//     MOVE, and the only one: a page that was `critical` at 0.12.0 is a
//     `warning` at 0.13.0 when — and only when — a recheck cleared it. The two
//     rules are mutually exclusive and jointly exhaustive over
//     `fetch_class = 'server_error'`, so no 5xx page goes silent.
//  3. `http.server-error`'s explanation and howToFix, reworded to name the
//     second observation and to say plainly that a finding whose `recheck` is
//     "not run" has not been re-verified. Both rules' evidence carries the
//     recheck columns.
//
// Totals move to 27 critical / 24 warning / 45 info over 96 rules.
//
// THE MIGRATION STORY, because this is the first bump that could have lost an
// Error and does not: NOTHING IS BACKFILLED. The recheck columns are null on
// every row written before migration 0016, and `recheckCleared` is false on a
// null class, so an older crawl re-judged at 0.13.0 reports exactly what it
// reported at 0.12.0 — every Error still an Error — with `recheck: "not run"`
// added to the evidence saying why it was never re-verified. A finding moves
// band only on a crawl that actually took a second look and got an answer.
//
// 0.12.0: Phase 16, on ONE ground — a severity recalibration, and nothing else.
// 29 of the 95 rules move band: 23 from `warning` to `critical`, 5 from
// `info` to `warning`, and `crawl.blocked` from `warning` to `info` as the tenth
// NOT MEASURED marker (owner-ruled: a crawl refusal is a fact about our crawl,
// not a site issue), leaving 27 critical / 23 warning / 45 info. The rules,
// the rubric they were classified against and the per-rule rationale are
// docs/superpowers/specs/2026-09-08-severity-recalibration-design.md §1-3;
// that document's §3 is the authority for which ids moved.
//
// This is the cleanest bump the file has had, and the property worth stating is
// what it does NOT change: no finding's existence and no finding's evidence. The
// same crawl re-judged at 0.12.0 produces the identical set of findings, with the
// `severity` column of those 29 rules' rows moved and every other column — id,
// scope, url, evidence, copy — byte-identical. No rule was added, retired,
// rewritten or rescoped; the one copy edit is `crawl.blocked`'s title and
// explanation, reworded to say it is a crawl outcome rather than a defect.
//
// It is still a bump, because the version stamps what the ruleset SAYS about a
// site and this changes that: a crawl judged at 0.11.0 and one judged at 0.12.0
// are not row-comparable on severity, and anything rolled up FROM severity moves
// with them. `site.health`'s `urlsCritical` is the one to watch — it meant
// "pages that are mechanically broken" at 0.11.0 and means "pages carrying a
// first-fix SEO defect" at 0.12.0, so a gauge drawn from it needs the ruleset
// version beside the number. Stored findings keep the severity their ruleset
// gave them; nothing is backfilled, which is what `test/api/query.test.ts`'s
// cross-ruleset machinery exists to report.
//
// 0.11.0: Phase 14 Task 1, on ONE ground. `resources.partial-unknown` (T1), the
// fourth and last resource marker. A crawl whose census is a MIX — some rows
// `null` (never asked about), the rest a decided unknown class (`refused`,
// `robots_denied`, `robots_unreachable`, `fetch_error`), and not one `ok` or
// broken row — met NO finding at all: the four judging rules gate on an `ok`
// class and go quiet, `resources.broken` has no broken row, and the three
// existing markers exclude it by construction (`seen == 0`, every row null,
// every row a decided unknown — this is the mix none of them match). It closes
// the window phase-13.md §8 pointer 1 named, one layer in from the §10.1 window
// `resources.all-unknown` closed. ADDITIVE by the same argument all three
// siblings are — a crawl gains a finding it could not receive before, no existing
// verdict moves — which is why the bump belongs here. No copy of any existing
// rule changed.
//
// 0.10.0: Phase 13 Task 2, on ONE ground. `resources.all-unknown` (T2), the
// third and last resource marker. A crawl whose every resource row landed in an
// unknown class — `refused`, `robots_denied`, `robots_unreachable`,
// `fetch_error`, and not one `ok` or broken or unasked row — met NO finding at
// all: the four judging rules gate on an `ok` class and go quiet, the two
// existing markers exclude it by construction (their conditions are `seen == 0`
// and `null == seen`), and a re-judge at 0.10.0 gives that crawl a marker. It is
// ADDITIVE by the same argument its two siblings are — a crawl gains a finding
// it could not receive before, no existing verdict moves — which is why the bump
// belongs here rather than being a change a stored finding already carries. It
// closes the window Phase 12 stated and left open (docs/gates/phase-12.md
// §10.1): the closure named "another marker, another rule, another bump", and
// this is that bump. No copy of any existing rule changed.
//
// 0.9.0: Phase 12, on three grounds — and ALL are named because this constant
// stamps more than a verdict. The paragraph above is the contract: a finding is
// traced to the ruleset that produced it, and `rules_catalog` serves the COPY
// stamped with this same constant, so text a client reads is part of what a
// version identifies.
//
//  1. `resources.not-fetched` (T2). A marker a crawl could not receive before: a
//     crawl that recorded every file its pages point at and asked about none of
//     them — `fetchResources: false`, a pass interrupted before its first
//     request, or a `maxResources` budget that claimed every row before anything
//     was asked — met no finding at all, and a re-judge at 0.9.0 gives it one. It
//     is ADDITIVE by construction: the sibling the Phase 11 gate ruled on
//     (docs/gates/phase-11.md §10.3), never a widened `resources.not-recorded`,
//     whose condition moving would have been a verdict change on a rule that
//     already exists.
//  2. `resources.broken` and `resources.uncached`'s explanations (T1). Both now
//     name the `robots_unreachable` class the fetch pass writes, in the
//     unknown-bucket sentence a client reads. The verdicts did not move; what
//     the ruleset SAYS did.
//  3. `render.coverage` gained a column and its explanation gained the sentence
//     that reads it (T4): `renderPassEvidence`, which says whether the four
//     recomputed selection numbers describe a decision that was taken or one
//     that would be. A metric's SHAPE changed and so did the copy served with
//     it — the same ground as (2), on the row an auditor reads before quoting
//     any JavaScript finding (docs/gates/phase-11.md §6.3).
//
// ONE BUMP FOR THE PHASE, not one per task: 0.9.0 is stamped by T2 and covers
// every ground above. A crawl re-judged at it gets the marker, the two reworded
// resource explanations and the new coverage column together.
//
// 0.8.0: Phase 11. Five verdicts a page or a site could not receive before —
// `resources.broken`, `images.oversized`, `images.legacy-format`,
// `resources.uncached` and the `resources.not-recorded` marker — plus the
// `page.weight` table. They read `resources` and `page_resources`, which
// migration 0013 created and the resource fetch pass fills, so a crawl re-judged
// at 0.8.0 can gain findings it did not have and a crawl from before 0013 gains
// the marker saying why it cannot.
//
// 0.7.0: `structure.deep-page` moved to `click_depth` — a rule silent on real
// sites became reachable, so a re-judged crawl can change verdict.
//
// ---------------------------------------------------------------------------
// 0.16.0: Phase 21, on ONE ground. The metric tables pass
// (docs/superpowers/specs/2026-09-11-metric-tables-design.md) gives every metric
// rule a `table` declaration — the shaper that turns its stored rows into rows,
// and a LABEL over every column and every summary scalar. No metric's stored
// value, predicate or copy moves: a crawl re-judged under the bumped version
// writes byte-identical `metrics` rows. The ground is the labels themselves.
// They are client-facing text — `rules_catalog` serves them beside a title, the
// `metric_table` route and the `metric_table` CSV print them as headings — so
// what the ruleset SAYS about a site changed exactly as ground (2) of 0.15.0
// changed it for the finding rules' column headings. One ground, stated here so
// the version can be traced to it. The declaration also carries `table.order` —
// where the metric sits in the metric section — which is a presentation
// decision rather than a sentence, and rides on the same bump rather than
// earning one of its own.
// ---------------------------------------------------------------------------
// 0.17.0: Phase 22, the judged cohort. Grounds as T1 recorded them:
// the judged cohort (docs/superpowers/specs/2026-09-23-judged-cohort-design.md).
// Three grounds, all of ground (2)'s family — what the ruleset SAYS about a site
// changes on a re-judge, with no migration and nothing backfilled:
//
//  1. 26 rules narrowed their cohort to the JUDGED page (fetched OK, 200,
//     indexable, NOT canonicalised elsewhere — `isJudged`/`JUDGED`,
//     src/rules/helpers.ts). Every on-page, technical, content, structured-data,
//     link-graph and sitemap-coverage rule listed in §1 of the spec now says
//     nothing about a page that has handed its signals to another URL or been
//     kept out of the index, so a re-judged crawl LOSES findings — 79 duplicate
//     title groups to 5 on the reference bilingual crawl. `site.health` gains
//     `urlsCanonicalised` and `urlsNoindex` so the loss is a number rather than
//     a silence, and the metrics' shared cohort narrowed with the rules.
//  2. the four duplicate rules collapse reciprocal hreflang alternates into one
//     member (§2): a group's `count` is its distinct clusters, `pages` lists one
//     URL per cluster, and `alternatesCollapsed` is the new evidence key beside
//     them. `content.exact-duplicate` is deliberately NOT collapsed.
//  3. `sitemap.non-indexable` gained a case rather than losing one — a listed
//     URL that canonicalises elsewhere — with a `reason` evidence key and a
//     Reason column, so a re-judged crawl can gain findings there.
//
// Two widenings ride along: `content.soft-404` dropped `is_indexable` (a 200
// that is really a not-found is a fault whatever its directives say), and the
// two page-scoped structured-data rules acquired a page cohort where they had
// none at all.
// ---------------------------------------------------------------------------
// 0.18.0: Phase 23, proven behaviour (docs/research/2026-10-21-screaming-frog-
// study.md; plan docs/superpowers/plans/2026-10-21-phase-23-proven-behaviour.md).
// ONE BUMP FOR THE PHASE, stamped by T2; later tasks append their grounds here.
//
//  1. (T2, study D2) Four fetch outcomes that were classified rows and judged by
//     NO rule now are findings — the silence hard rule 7 forbids. A crawl
//     re-judged at 0.18.0 can GAIN findings, and no existing verdict moves:
//     `http.no-response` (critical) / `http.no-response-transient` (warning)
//     over `timeout` and `network_error` rows, split on the recheck exactly as
//     the 5xx pair is; `page.html-too-large` (critical) over a 200 `too_large`
//     row; and the `crawl.unreadable-encoding` marker over
//     `unsupported_encoding`. The recheck pass now also re-asks the two
//     no-response classes after every 5xx, under their own 100-row cap and a
//     per-host breaker (`host-unresponsive` after 3 consecutive), and
//     `crawl_status.recheck` gained a `noResponse` block. A pre-Phase-23 crawl
//     re-judged here has no recheck on those rows, so its no-response findings
//     say `recheck: not run` and stay critical — the honest reading.
//     The HTML body cap rose from 1 MiB to 2 MiB (`MAX_BODY`), which changes
//     what a NEW crawl reads but no stored verdict.
//  2. (T3, study D1) Internal URLs robots.txt disallows were dropped at enqueue
//     — no row, no finding. The crawl now records each as a `disallowed` page
//     row (never requested; `fetch_reason` = `robots.txt: <matching line>`)
//     under its own budget (`maxBlockedUrls`, default `maxPages`; overflow in
//     `crawls.robots_blocked_dropped`, migration 0020), and
//     `robots.blocks-internal-urls` (warning, CHECK-03) reports each with its
//     inlinks, served by the inlinks report beside the two link rules'. Only a
//     NEW crawl has the rows: a pre-0020 crawl re-judged here has none, so the
//     rule is silent on it and its null overflow count is read as unmeasured.
//     The fetched-page censuses (`redirect.volume`'s denominator,
//     `render.coverage`'s `pagesCrawled`, the render budget) exclude the rows;
//     `site.health` counts them under URLs Not Judged; `sitemap.uncrawled`
//     says `attempted: false` for one; the pagination and hreflang target
//     lookups read one as "never fetched", as the absence of a row was read.
//  3. (T4, study §2) Two thresholds moved to the proven defaults: the title
//     floor 10 -> 30 characters and the meta description ceiling 160 -> 155, so
//     a crawl re-judged at 0.18.0 can GAIN `title.too-short` and
//     `meta-description.too-long` findings. Two info page rules were added,
//     both judged-only: `headings.h1-too-long` (first H1 over 70 characters,
//     CHECK-37) and `url.too-long` (stored URL over 115 characters, CHECK-28).
//  4. (T5, study §4.1) The analyzer now runs the tree builder's head rules
//     over the token stream: the head ends at `</head>`, at `<body>`, at the
//     first element a head does not allow (an `<img>`, a `<div>`, an `<svg>`)
//     or at the first non-whitespace text, and five fields record which head
//     elements came after that point (migration 0021, with `head_closed_by`
//     naming an implicit closer): four first-occurrence flags (the first
//     title, description, robots meta, canonical — the one the value is read
//     from — sits outside) and a count of hreflang alternates outside. Two page rules read them:
//     `head.directives-outside-head` (critical, fetched-OK cohort, CHECK-18 /
//     -04 / -24: canonical, robots or hreflang outside the head) and
//     `head.tags-outside-head` (warning, judged, CHECK-35 / -36: title or meta
//     description outside it). No extracted value moved — the canonical, the
//     robots meta, the title and the hreflang pairs are still the first
//     occurrence anywhere, and whether a canonical outside the head should stop
//     counting is left to an owner ruling. A pre-0021 crawl re-judged here has
//     null flags and both rules are silent on it; a new crawl can GAIN them.
//  5. (T6, study §4.2) The render pass persists three more values from its
//     analysis of the post-JS DOM — `rendered_robots_meta`,
//     `rendered_meta_description`, `rendered_h1_text` — and
//     `rendered_tags_read`, which says this pass read them (migration 0022).
//     Five query rules compare raw with rendered on rendered, fetched-OK pages
//     with no render error and no JavaScript redirect:
//     `render.noindex-changed` and `render.canonical-changed` (critical) and
//     `render.title-changed`, `render.meta-description-changed`,
//     `render.h1-changed` (warning), each claiming CHECK-01 and its element's
//     check. Every finding carries `sampled: true`. A crawl rendered before
//     0022 re-judged here keeps silence on robots, description and H1 (nothing
//     read them) and CAN GAIN title and canonical findings, whose rendered
//     columns Phase 8 already stored.
//  6. (T7, study §4.5) `title.duplicate`, `meta-description.duplicate` and
//     `h1.duplicate-text` leave out judged pages that declare rel=prev (pages
//     2+ of a paginated series), so a crawl re-judged at 0.18.0 can LOSE
//     findings there; no migration. The exclusion is counted:
//     `paginationExcluded` on every finding (a new "Paginated Pages Set Aside"
//     column) and `urlsPaginated` on `site.health`. The content duplicate rules
//     are unchanged.
//  7. (Frontier-stall follow-up) `links.orphan` / `links.orphan-skipped` treat
//     a crawl whose frontier cap turned a new URL away
//     (`crawls.frontier_capped = true`, migration 0023) as capped, whatever its
//     page count: such a crawl can end below `maxPages` with nothing pending
//     and a partial link graph. A NEW crawl re-judged here can therefore LOSE
//     `links.orphan` findings and GAIN the skip (and `structure.deep-page`
//     gains the matching `incompleteCrawl` caveat). A pre-0023 crawl has null
//     in the column, and the page-count test is all it is judged on, as before.
//
// 0.19.0: Phase 25, evidence layer (docs/superpowers/specs/2026-11-04-phase-25-
// evidence-layer-design.md §5). ONE BUMP FOR THE PHASE; later tasks append here.
//
//  8. (T4, closes the Phase 24a "T4" debt) `render.coverage` reads a third
//     `renderPassEvidence` value, `failed`, and a new `renderLaunchError` key,
//     when a render pass could not launch its browser. Before, the selection a
//     failed launch left `render_pending` made the metric read `ran`. A launch
//     failure now writes a classified, tenant-safe sentence to
//     `crawls.render_launch_error` (migration 0025) and the rows stay
//     `render_pending` for a later pass, which clears it on a successful
//     launch. A crawl re-judged at 0.19.0 can therefore CHANGE `ran` to
//     `failed` on a crawl whose last pass could not launch, and a pre-0025
//     crawl, or one whose pass launched, reads exactly as before. The metric
//     table gains a Render Launch Error column. No finding rule moves.
// 0.20.0: Phase 26a, rules over existing data (docs/superpowers/specs/2026-11-05-
// phase-26-checks-wave-1-design.md). ONE BUMP FOR THE PHASE; later tasks append
// here. The version moves for the new 26a rules, which read columns the crawl
// already stores; the rules are listed by family as the tasks that register them
// add them.
//
//  1. (T2) `resources.not-recorded` gains CHECK-85: mixed content reads
//     `page_resources`, so a crawl that recorded none is silent on it, and the
//     marker now says so. CHECK-84..86 are new checklist ids.
//  2. (T3) Security and served-type rules: `security.hsts-missing`,
//     `security.headers-missing`, the marker `security.headers-not-recorded`
//     (CHECK-84), `security.http-url` (CHECK-14), `security.mixed-content`
//     (CHECK-85) and `resources.bad-content-type` (CHECK-51). The header rules
//     read `pages.response_headers` and refuse a crawl any of whose pages
//     predates Phase 25, so a pre-25 crawl gets the marker, never a clean list.
//  3. (T4) Robots directives, page rules, all warning on CHECK-04:
//     `indexability.nofollow`, `directives.restrictive` and
//     `directives.unavailable-after`. They compare whole tokens
//     (`robotsTokens`), and judge a date against the page's own `fetched_at`.
//  4. (T5) Canonical rules: `canonical.relative` (info, CHECK-16) and
//     `canonical.fragment` (warning, CHECK-16) are page rules;
//     `canonical.chain` (warning, CHECK-17/19) and `canonical.unlinked` (info,
//     CHECK-17) are query rules over the resolved canonical pairs. The chain walk
//     stops at `CANONICAL_MAX_HOPS` and reports a revisit as `loop`; both
//     are filed on the page that declares the canonical.
//  5. (T6) Hreflang integrity, query rules on CHECK-24 over HTML declarations of
//     fetched, non-canonicalised pages: `hreflang.inconsistent-return-code`
//     (warning) and `hreflang.multiple-entries` (warning), `hreflang.self-only`
//     (info) and `hreflang.unlinked-target` (info). Codes compare as
//     `lower(btrim(code))` and targets on `URL_MATCH_KEY`; `x-default` is not
//     read as a language by the return-code rule.
//  6. (T7) Pagination, query rules: `pagination.non-indexable-target` (warning,
//     CHECK-22/23: a `rel=next` or `rel=prev` target the crawl fetched that is not
//     a 200 or says noindex), `pagination.loop` (warning, CHECK-22: a `rel=next`
//     cycle, reported once per member, found by a walk of at most
//     `PAGINATION_WALK_MAX` steps over the crawl's edges held in a temporary
//     table) and `pagination.sequence-error` (info, CHECK-22: the next page's
//     `rel=prev` is absent or names another page). The first two read targets
//     the earlier pagination rules already looked up; no column is new.
//  7. (T8) Link hygiene, query rules over the `links` table (no column is new):
//     `links.internal-nofollow` (warning, CHECK-33: an internal link with
//     `is_nofollow`), `links.only-from-non-indexable` (warning, CHECK-32: a
//     JUDGED page whose internal inlinks all come from pages that are
//     definitely not JUDGED), `links.localhost` (warning, CHECK-86: an EXTERNAL
//     link whose host `blockedHostReason` blocks, found through a SQL prefilter
//     built from `BLOCKED_HOSTS` and `BLOCKED_HOST_SUFFIXES`, which url-policy
//     now exports), `links.non-descriptive-anchor` (info, CHECK-86: an INTERNAL
//     link whose whole normalised anchor is on `NON_DESCRIPTIVE_ANCHORS`) and
//     `links.high-outlinks` (info, CHECK-33: distinct internal targets over
//     `HIGH_INTERNAL_OUTLINKS` or distinct external targets over
//     `HIGH_EXTERNAL_OUTLINKS`, calibrated against Screaming Frog in T13).
//  8. (T9) URL shape, seven page rules in `page/url-shape.ts`, all on the path of
//     the stored URL and gated by `isJudged` like `url.too-long`: `url.uppercase`
//     (info; the hex of a percent-escape is not a letter), `url.underscores`
//     (info), `url.non-ascii` (info), `url.spaces` (warning; `%20` or a
//     space), `url.multiple-slashes` (warning), `url.repetitive-path` (warning; a
//     run of segments immediately repeated) — all CHECK-30 — and
//     `url.internal-search` (warning, CHECK-67: a path segment `search`, or a
//     query key in `INTERNAL_SEARCH_PARAMS`, compared whole and case-sensitively).
//     `normalizeUrl` keeps case, underscores and `//` and percent-encodes a space
//     and non-ASCII, so every shape reaches the rules as stored. A URL that does
//     not parse throws.
//  9. (T10) Sitemap entries, four query rules in `query/sitemap-entries.ts`, SQL
//     over `sitemap_urls`: `sitemap.over-50k-urls` (warning, CHECK-08: a document
//     with more than `SITEMAP_URL_CAP` DEDUPLICATED entries, so the count is a
//     lower bound until 26c), `sitemap.url-too-long` (info, CHECK-07: a `<loc>`
//     over `SITEMAP_LOC_MAX` characters), `sitemap.cross-host-loc` (warning,
//     CHECK-07: scheme or host differs from the document's) and
//     `sitemap.lastmod-invalid` (info, CHECK-07: not `W3C_DATETIME`, or after
//     `crawls.finished_at`, which every sitemap read precedes; zone-less forms
//     are UTC at the period's start, so a date-only value on the crawl's own day
//     is not future). T14's re-judge moved the reference off `started_at`: a
//     sitemap stamped "now" when served read as future there.
// 10. (T12) Pixel width, four page rules in `page/pixel-width.ts`, gated by
//     `isJudged`, a present value and a measurable one: `title.pixel-too-long`
//     (warning, CHECK-35, wider than `TITLE_PX_MAX`), `title.pixel-too-short`
//     (info, CHECK-35, narrower than `TITLE_PX_MIN`),
//     `meta-description.pixel-too-long` (warning, CHECK-36, over `META_PX_MAX`)
//     and `meta-description.pixel-too-short` (info, CHECK-36, under
//     `META_PX_MIN`). Width is `serpWidth` (measured Chromium advances at
//     20px / 14px Arial); a value with a character outside the measured table
//     is NOT pixel-judged (the character-count rules still apply), and the
//     copy says so. T13's Screaming Frog 25.1 calibration CONFIRMED all four
//     bounds (561 / 200 / 985 / 400, strict) and moved one other threshold:
//     `HIGH_EXTERNAL_OUTLINKS` 100 -> 10 (SF flags 11 distinct external
//     targets and not 10); `HIGH_INTERNAL_OUTLINKS` 1000 was confirmed. See
//     docs/gates/phase-26a-calibration.md. This is the last rule task: 154 rules.
// 11. (T13 follow-up) `DEEP_DEPTH` stays 5. Screaming Frog, run with its
//     post-crawl analysis on, flags the click-depth ladder from depth 4 (its
//     depths equal ours); the owner kept 5 as a product choice (2026-11-06).
//     Same calibration doc, where the difference is recorded as owner-decided.
// 12. (PR #22 review) `security.http-url` reads `links`, not `pages`: an
//     `https:` crawl never fetches an `http:` URL, so the page-row rule could
//     not fire. It now files an HTTPS page fetched OK that links to an `http:`
//     URL on the site's own host (modulo `www.`; `is_internal` is false for
//     such a link and is not read), with `httpTargetCount` and a sorted
//     `sample` of `BROKEN_SAMPLE_RESOURCES`. `robotsTokens` splits on
//     whitespace as well as commas (closing up `name: value` first), so
//     `noindex nofollow` is two tokens for `indexability.nofollow` and
//     `directives.restrictive`, as it already was for `saysNoindex`.
//     `directives.unavailable-after` reads its date with `parseRobotsDate`
//     (ISO 8601, RFC 822 / 850 / 1123), not `Date.parse`: a zone-less form is
//     UTC with `assumedUtc: true`, and loose text is `dateParsed: false`.
//     The date ends at its longest prefix `parseRobotsDate` accepts, so a
//     directive after it with only a space between is still a token. The
//     parser also reads asctime (UTC, `assumedUtc`), full month and day names,
//     an ISO zone name or hours-only offset, and BST, CET, CEST, EET, EEST.
//     The pagination target lookup drops every `disallowed` row (url-policy
//     as well as robots.txt): never requested, so
//     `pagination.non-indexable-target` no longer reports a url-policy
//     refusal as a fetched non-200; `next-target-uncrawled` reports it.
//     `pagination.loop` gives the same findings for less work: series that
//     end are peeled off first, and each loop is walked once, from its
//     member with the smallest `md5(url)`, then fanned out to its members.
// 0.21.0: Phase 26b, one parser wave (extraction version 2). ONE BUMP FOR THE
// PHASE; later tasks append here. The version moves for the 26 new rules, which
// read page facts the crawler did not extract before.
//
//  1. (T1) Migration 0026 adds fifteen nullable `pages` columns, none with a
//     default (null means "not measured"): `html_lang`, `social`, `h2_text`,
//     `title_count`, `meta_description_count`, `robots_metas`, `meta_refresh`,
//     `anchor_counts`, `insecure_refs`, `images_empty_alt`,
//     `images_alt_too_long`, `images_missing_alt_sample`, `rel_next_count`,
//     `rel_prev_count` and `html_structure`, plus three duplicate-group indexes
//     (`pages_dupe_h2_text`, `pages_dupe_og_title`, `pages_dupe_og_description`).
//     `EXTRACTION_VERSION` moves 1 to 2 and the `refresh` response header joins
//     the allowlist. CHECK-87 (social sharing tags) and CHECK-88 (HTML document
//     structure) are new checklist ids; CHECK-85 widens to "Mixed content and
//     insecure forms". No rule is registered yet.
//  2. (T2) The analyzer fills `html_lang`, `social`, `h2_text`, `title_count`,
//     `meta_description_count`, `robots_metas` and `meta_refresh`. Two existing
//     behaviours move. `robots_meta` now holds EVERY `<meta name=robots>`
//     content joined with ", " (deviation 4), so `is_indexable` and every rule
//     reading the column see a `noindex` in a second robots meta.
//     `og:image` / `twitter:image` URLs become `resources` rows (kind `image`)
//     with no `page_resources` edge (deviation 3). Every resource rule and
//     marker that read `resources` without the edge table
//     (`resources.bad-content-type`, `images.oversized`,
//     `images.legacy-format`, `resources.uncached` and the four census markers)
//     now counts only rows a page loads; `resources.broken`, `page.weight` and
//     `security.mixed-content` already joined through `page_resources`.
//  3. (T3) The analyzer fills `anchor_counts`, `insecure_refs`,
//     `images_empty_alt`, `images_alt_too_long`, `images_missing_alt_sample`,
//     `rel_next_count` and `rel_prev_count`. `links.anchor` now includes the
//     trimmed alt of an image inside the link. Ruling R6: identical robots
//     contents collapse before the `robots_meta` join, and one meta naming a
//     twitter and an og tag counts as both. Migration 0027 (Ruling R7) widens
//     `title_count`, `meta_description_count`, `rel_next_count` and
//     `rel_prev_count` from smallint to integer, unclamped.
//  4. (T4) The analyzer fills `html_structure` (`htmlTags`, `headTags`,
//     `bodyTags`, `headBeforeBody`, `closedEarly`) in the streaming tokenizer.
//     `closedEarly` is the first element or text that ends the head while the
//     parser is still in it, kept only when the document later shows the head
//     was meant to continue (deviation 6, narrowed by ruling R8): an explicit
//     `</head>` or `<body>`, a `<base>`, a `<title>` outside `<svg>`, a `<meta>`
//     without `itemprop`, or a `<link>` with a rel that is not body-ok. An
//     explicit `<body>` is never a candidate, and inside a head `<noscript>`
//     only a start tag outside `HEAD_ALLOWED` is one (R12, R12b). Every
//     page-derived string is made storable at the writer boundary
//     (`src/crawl/storable-text.ts`: no U+0000 or lone surrogate reaches
//     Postgres, caps cut on code points; rulings R9, R10), and so is crawl-level
//     site text such as robots.txt in `crawls.discovery` (R11). A JSON-LD block
//     nested deeper than `MAX_LD_JSON_NESTING` (64) is a parse error, not a
//     stored block, and `storableDeep` throws past `STORABLE_MAX_DEPTH` (R11).
//  5. (T5) The v2 gate and its marker, `src/rules/query/page-facts.ts`:
//     `v2Gate` (a thin wrapper over `extractionCoverage(db, crawlId, 2)`) opens
//     every later query rule on a v2 fact, and `extraction.not-recorded` (info,
//     `marker`, category `crawl`) is the one NOT MEASURED marker for them all. It
//     fires once (`dedupeKey` "site") when any page is below version 2 and the
//     crawl has a FETCHED_OK page, and claims CHECK-04, 10, 18, 22, 24, 25, 34,
//     35, 36, 37, 49, 85, 86, 87 and 88. 155 rules.
//  6. (T6) The six social rules, all CHECK-87, category `on-page`, judged
//     pages only. Page rules (`src/rules/page/social.ts`, info):
//     `social.og-incomplete` and `social.x-incomplete` fire on a v2 row whose
//     `social` is null or incomplete (ruling R2); `social.og-multiple` and
//     `social.og-url-mismatch` need a non-null `social`. Query rules
//     (`src/rules/query/social.ts`): `social.og-duplicate` (info) groups
//     `og_title` then `og_description` through field-duplicates.ts'
//     `duplicateGroups` under one cap and one note, judging every crawl
//     (deviation 1); `social.image-broken` (warning) opens with `v2Gate` and
//     reports each og/X image that is relative, invalid, non-200, over
//     `SOCIAL_IMAGE_MAX_BYTES`, or `not-fetched` (no status recorded on a
//     crawl whose file check ran; ruling R13: when the check asked about
//     nothing, no image is listed for that and the marker speaks once).
//     `head.tags-outside-head` names `social` and claims CHECK-87;
//     `resources.not-recorded` and `resources.not-fetched` claim CHECK-87, and
//     `resources.not-fetched` also fires on a crawl whose only rows are
//     unasked share images and whose pages count no image (R13). 161 rules.
//  7. (T7) Heading and title rules, category `on-page`: `h2.missing`,
//     `h2.too-long`, `h2.duplicate`, `title.multiple`,
//     `meta-description.multiple` and `title.same-as-h1` (commit 06cf98e).
//     `title.same-as-h1`, `h2.missing` and `social.og-duplicate` judge every
//     crawl (deviation 1).
//  8. (T8) `directives.bot-conflict` (page, warning, CHECK-04: a bot-specific
//     robots meta whose noindex/nofollow state differs from the combined
//     `robots` meta; `none` counts as both), `redirect.meta-refresh` (page,
//     warning, CHECK-10: a meta refresh or `Refresh` header naming a URL, in
//     `src/rules/page/refresh.ts`) and `hreflang.html-lang-mismatch` (query,
//     info, CHECK-25: `v2Gate`, primary language subtag of `html_lang` against
//     the page's self hreflang codes). `parseRefresh` follows the HTML refresh
//     algorithm strictly (ruling R5). 170 rules.
//  9. (T9) Link rules. Page rules in `src/rules/page/anchors.ts` over
//     `pages.anchorCounts` (null on a v1 row, so silent): `links.uncrawlable`
//     (warning, CHECK-34: `<a>` with no href but onclick/role, a `javascript:`
//     href, or a `#` / `#!` href), `links.empty-href` and
//     `links.unsafe-target-blank` (info, CHECK-86). Query rule
//     `links.no-anchor-text` (info, CHECK-86) opens with `v2Gate` and counts
//     internal links whose stored anchor, image alt included, is empty. 174 rules.
// 10. (T10) Four page rules: `security.form-insecure` (warning, CHECK-85,
//     `isAuditable`: an `http:` page with a form, or an `https:` page with a form
//     whose action is `http:`), `images.empty-alt` and `images.alt-too-long`
//     (info, CHECK-49, `isJudged`; the 100-character limit is `IMAGE_ALT_MAX`,
//     applied at extraction) in `src/rules/page/technical.ts`, and
//     `pagination.multiple` (info, CHECK-22, `isAuditable`: more than one
//     rel=next or rel=prev) in the new `src/rules/page/pagination.ts`. Two
//     revisions: `security.mixed-content` also counts `http:` iframes and media
//     from `pages.insecure_refs` (one statement; a v1 page's finding is the
//     0.20.0 one, and a v2 page's gains the optional `byKind` evidence), and
//     `images.missing-alt` gains an optional `sample` of image addresses on a
//     v2 row. 178 rules.
// 11. (T11) Two page rules in the new `src/rules/page/html-structure.ts`, both
//     `isAuditable` and silent on a v1 row: `html.head-closed-early` (warning,
//     CHECK-18 / CHECK-04 / CHECK-24: the analyzer's `closedEarly`, which needs a
//     later head-only element or `</head>` as evidence the head was meant to
//     continue) and `html.structure-invalid` (info, CHECK-88: not exactly one
//     head or one body, or a head after the body). `head.directives-outside-head`
//     and `head.tags-outside-head` gain the optional `headClosedEarly` evidence
//     naming the closing element on a v2 row. 180 rules.
// 12. (T12) Ruling R14: `html.structure-invalid` still reports a page that
//     leaves out the optional `<head>` / `<body>` start tags (info), and its copy
//     now says those tags are optional in HTML, that without them nothing marks
//     where the head ends, and to write them explicitly. Title: "HTML: Head or
//     body tag missing, repeated or out of order". No verdict moved.
// 13. Final review, before release (no bump; 0.21.0 never shipped without it):
//     the analyzer resolves only the two judged share images (first og:image,
//     first twitter:image; `MAX_SOCIAL_IMAGE_REFS` 2) and stores each WHOLE
//     resolved URL as `social.imageRefs`, which `social.image-broken` reads
//     instead of re-resolving the 1024-capped value (I1); an image alt in anchor
//     text is spaced off as a word ("Home Logo", I2); `social.og-multiple`
//     never lists `og:image`, an Open Graph array (R15); `metaRefresh.target`
//     is cut at `REFRESH_TARGET_MAX` (R16); CHECK-87's Evaluate keeps relative
//     and invalid share images FAIL when the file-check markers fire (I3).
// 14. PR #23 review (no bump; 0.21.0 is still unreleased):
//     PR #23 review: `directives.bot-conflict` reports only a real
//     contradiction (ruling R17). Engines combine a bot meta with the generic
//     one, so a bot meta is `stricter` (it restricts what the generic one does
//     not) or `overridden` (it permits what the generic one restricts, to no
//     effect); one that is silent on or repeats a generic directive is not
//     reported. `differs` entries become `{directive, direction}`.
//     PR #23 review: `RENDER_CAPTURE_VERSION` moves 1 to 2, because
//     `rendered_robots_meta` now joins every robots meta, and
//     `render.noindex-changed` compares a row only when its extraction and
//     render stamps are both at least 2 or both below (nulls as 0), so a
//     re-rendered version-1 crawl no longer reports a second robots meta as a
//     JavaScript noindex (ruling R18).
//     PR #23 review: `insecure_refs.sample` keeps `INSECURE_SAMPLE_MAX` per
//     kind (iframe, media, form; at most 30 in all), so ten `http:` iframes
//     no longer leave a counted `http:` form action with no sample.
//     PR #23 review: `hreflang.html-lang-mismatch` takes the primary subtag
//     before the first `-` OR `_` on both sides, so `lang="en_US"` agrees
//     with a self hreflang `en-us`.
//     PR #23 review: `parseRefresh` follows the HTML Standard's shared
//     declarative refresh steps exactly (ruling R19, replacing R5's URL rule):
//     the delay is the integer part (`1.5.3` is 1, `.5` is 0), `5abc` is no
//     refresh at all, and a `url` prefix without `=` is part of the URL
//     (`0; urlredirect.html` names `urlredirect.html`). Only ASCII whitespace
//     is skipped.
//     PR #23 review: `storableDeep` is copy-on-write: a clean string, array or
//     plain object comes back as the same reference, and a dirty leaf rebuilds
//     only its path. No stored value changes.
//     PR #23 review: `shareImageRef` gives a ref only to a value starting
//     `http:` or `https:` (any case), so a relative or non-http(s) share image
//     is no longer written as a `resources` row and fetched for nothing;
//     `social.image-broken` still reports it `relative` / `invalid` from the
//     stored value.
//     PR #23 review: `security.mixed-content` groups only the HTTPS cohort's
//     `http:` edges (the 0.20.0 join, inside the CTE), not every `http:`
//     edge of the crawl; findings are identical.
//     PR #23 review: on an extraction-2 row `og_title`, `og_description` and
//     `og_image` hold the first `meta` whose `property` OR `name` is the tag,
//     as the `social` set reads it, so `social.og-duplicate` groups
//     `<meta name="og:title">` pages and a `name=description
//     property=og:description` element fills both columns.
// 15. Owner calls 2026-11-07 (no bump; 0.21.0 is still unreleased, ruling R20):
//     `anchorCounts.unsafeBlank`, and so
//     `links.unsafe-target-blank`, counts only a link whose href resolves to an
//     origin other than the page's (exact `URL.origin`, so a subdomain or a
//     `www.` variant counts); a same-origin new-tab link, and an href that does
//     not resolve, is not counted (O2).
//     Each link's trimmed `aria-label` is recorded in
//     `links.aria_label` (migration 0028; `ARIA_LABEL_MAX` 200, null when absent
//     or blank), off the element that supplies the anchor. `links.no-anchor-text`
//     moves info to WARNING and fires only when the anchor is empty and the
//     aria-label absent or blank: a link nothing names. New query rule
//     `links.aria-label-only` (info, CHECK-86, `v2Gate`): an internal link with
//     an empty anchor and a non-blank aria-label, with `labels` in its evidence.
//     Search engines document visible text and image alt as anchor text, not
//     aria-label (O1).
//     `htmlStructure.closedEarly` gains `lost`, the
//     head-only tags (`base`, a non-svg `title`, `meta` without `itemprop`,
//     `link rel=<first head-only token>`) after the closer and before the first
//     explicit `<body>`, deduped, capped at `HEAD_LOST_MAX` (10); `<body>` and
//     `</head>` still confirm the close and are never lost.
//     `html.head-closed-early` (warning) fires only when `lost` is non-empty
//     and carries it; new page rule `html.head-closed-early-harmless` (info,
//     CHECK-18 / CHECK-04 / CHECK-24, category `technical`) fires when nothing
//     is lost, such as a tracking pixel's `<noscript><img>` last in the head;
//     tags inside a `<template>` are neither evidence nor lost.
//     `head.directives-outside-head` and `head.tags-outside-head` carry
//     `headClosedEarly` only when `lost` is non-empty. A version-2 row with an
//     early close and no `lost` key makes all four throw "re-crawl" (O3).
//     182 rules.
//     `html.structure-invalid` is kept as it is, and
//     an `http:` share image on an `https:` page waits for Phase 26c, which
//     must record `og:image:secure_url` first.
// 0.22.0: Phase 26c, multi-source hreflang, streamed sitemaps and the parked 26b
//     items. Items are added task by task.
//  1. (T1) `EXTRACTION_VERSION` moves 2 to 3 and migration 0029 lands every
//     column and table the phase writes (`links.name_hint*`,
//     `resources.share_image`, `pages.overlong_urls`, `sitemap_memberships`,
//     `sitemap_hreflang`). `v3Gate` sits beside `v2Gate`. The marker
//     `extraction.not-recorded` now demands version 3: it fires on any page
//     below it, carries `requiredVersion: 3`, and claims CHECK-08 and CHECK-28
//     as well. `INDEXED_URL_MAX` (2,500) and `fitsIndex` are the one URL length
//     limit for every indexed column. 182 rules.
//  2. (T2) A URL over `INDEXED_URL_MAX` never reaches an insert. `url-policy`
//     refuses one with the reason `too_long`; the analyzer drops an over-long
//     link, resource or hreflang target (measured after resolving, as the row
//     would hold it) and counts it in `pages.overlong_urls`, a refusal taking
//     a slot under its kind's per-page cap; an over-long share image gets a
//     null ref and `social.imageRefTooLong`. New page rule
//     `url.reference-too-long` (warning, CHECK-28, category `url`) reports the
//     counts with `{links, resources, hreflang, max}`; it is silent on a v2
//     row and, alone in on-page.ts, not gated on the judged cohort.
//     `social.image-broken` gains the problem `too-long` on extraction-3 rows
//     only, and a v3 social set without `imageRefTooLong` throws "re-crawl";
//     a v2 row is judged as in 26b (ruling R3). 183 rules.
//  3. (T3) A share image is named at the source: `resources.share_image` is
//     set when an `og:image` / `twitter:image` URL is written, and set on
//     conflict when a page also loads it. The census behind
//     `resources.not-fetched` counts share-only rows as `share_image and not
//     loaded by a page`. `crawl_status.resources` still counts every row, share
//     images included, because the resource pass fetches them; the `resources`
//     CSV view gains the column `shareImage` after `kind`. Migration 0030
//     backfills the flag on every edge-less row (26b's own definition of a
//     share image), so older crawls are judged as before. No rule change.
//  4. (T4) `og:image:secure_url` is recorded as a social tag (`og["image:secure_url"]`,
//     first value, count, conflict, capped at `SOCIAL_URL_MAX`) and is an
//     array tag for `social.og-multiple` beside `og:image`, so repeating it
//     beside a gallery stays silent as before. New page rule
//     `social.image-insecure` (info, CHECK-87, category `on-page`): a judged
//     https page whose `og:image` is `http:` and whose secure_url is absent or
//     not `https:`, on extraction 3 only; evidence `{ogImage, secureUrl?}`.
//     No browser loads an og:image, so it is a share-preview finding, not mixed
//     content (owner decision: info). 184 rules.
//  5. (T5) A link's wider name. A link with no anchor text and no aria-label
//     of its own records `links.name_hint` / `name_hint_source`: the first of
//     its `aria-labelledby` (the id list, unresolved: deviation 8), the first
//     non-blank `aria-label` inside it, an icon's `<svg><title>`, and its
//     `title`, capped at `ARIA_LABEL_MAX`. `links.no-anchor-text` now also needs
//     the hint absent (`NAME_HINT_ABSENT`); `links.aria-label-only` fires on an
//     aria-label OR a hint, is titled "Links: Named Only by Attributes" (id
//     unchanged), and its evidence `labels` becomes `names: {source, value}[]`.
//     Both open with `v3Gate` instead of `v2Gate`. 184 rules.
//  6. (T6) Hreflang from the HTTP `Link` header. An RFC 8288 tokenizer
//     (src/crawl/link-header.ts: commas inside `<…>` and quoted values,
//     escaped quotes, malformed entries skipped and counted) reads the FULL
//     header at fetch, not the stored copy cut at 2,048 characters (deviation
//     2); `parseCanonicalLinkHeader` runs on it, `rel` now read as tokens.
//     `alternate` entries with a non-empty `hreflang`, at most
//     `MAX_HREFLANG_PAIRS`, become `hreflang` rows with `source = 'header'` on
//     every classified page row, a PDF and a redirect included, resolved by
//     `hreflangTarget` against the page URL. An over-long target is counted in
//     `pages.overlong_urls.hreflang`; a classified row with no analysis now
//     carries `{links: 0, resources: 0, hreflang: n}` (null only where no
//     response was classified), so `url.reference-too-long` reports a PDF's
//     header too. No rule change. 184 rules.
//  7. (T7) A streaming sitemap parser (src/crawl/sitemap-stream.ts), not yet
//     wired into discovery: gunzip by magic bytes (two rounds), a streaming
//     `TextDecoder`, htmlparser2 in XML mode, each `<url>` / `<sitemap>`
//     emitted as it closes, memory O(chunk + one entry). The cap is the
//     protocol's 50 MB uncompressed (`SITEMAP_MAX_BYTES`); at the cap the
//     stream stops `oversized` and keeps the entries read (deviation 3). Up to
//     `MAX_HREFLANG_PAIRS` `xhtml:link` alternates per `<url>`. DOCTYPE and
//     wrong-root refusals keep discovery's reason text; an unknown charset is
//     refused. No rule change. 184 rules.
//  8. (T8) Discovery reads every sitemap through that stream; fast-xml-parser
//     is gone. A 10–50 MB sitemap is read whole; one over the cap (decompressed,
//     or on the wire) keeps the URLs read before it and is named in
//     `sitemapFacts.oversizedDocs` (at most 50) instead of
//     `truncation.failures`, so `sitemap.invalid` no longer reports it;
//     `oversizedDocsSkipped` still counts it. Each `<loc>` a urlset lists is a
//     `sitemap_memberships` row (one per URL and document) and each alternate
//     a `sitemap_hreflang` row (href resolved against the document), written
//     through a sink the stream flushes after every chunk, capped at 800,000 and
//     1,000,000 rows and 256 MB of stored strings each per crawl. A `<loc>` or
//     alternate target over `INDEXED_URL_MAX`, or a membership whose URL and
//     document URL together are over it (one primary-key entry), is counted in
//     `sitemapFacts.overlongLocsSkipped` and stored nowhere; an `hreflang` code
//     over 35 characters is a malformed entry (ruling R10).
//     `discovery_jsonb.sitemapFacts` is written on every crawl. The marker
//     `extraction.not-recorded` also fires when it is absent, with the new
//     evidence key `sitemapFactsRecorded` (ruling R1). 184 rules.
//  9. (T9) Sitemap rules on the recorded facts. Two query rules in
//     `query/sitemap-entries.ts`, both CHECK-08: `sitemap.oversized` (warning,
//     one finding per `sitemapFacts.oversizedDocs` entry, evidence
//     `{sitemapUrl, bytesRead, urlsKept, max}`) and `sitemap.url-in-multiple`
//     (info, a listing of URLs in more than one `sitemap_memberships` source,
//     `{url, sitemaps (10), count}`). `sitemap.over-50k-urls` is now exact (it
//     counts memberships per document, a URL in two documents counts in each)
//     and, with the two new rules, refuses a crawl without `sitemapFacts` (it
//     returns nothing; the marker speaks). `sitemap.url-too-long` adds one site
//     finding `{skipped, max: INDEXED_URL_MAX}` for the over-long locs never
//     stored. The `sitemap.structure` site row gains `docCountsExact`,
//     `membershipLimited`, `hreflangLimited` and `overlongLocsSkipped`; its
//     `sitemap_doc` rows count memberships when the crawl recorded them and
//     `sitemap_urls` otherwise (Deviation 7; the three cap fields are null on
//     an older crawl). 186 rules.
// 10. (T10) Every hreflang rule reads all three sources. A fourth derivation,
//     `deriveSitemapHreflang`, replaces a crawl's `source = 'sitemap'`
//     `hreflang` rows from `sitemap_hreflang` (distinct, joined on
//     `url_normalised = pages.url`; uncrawled locs stay staged). The integrity
//     cohort (`DECLARATIONS`) drops its `source = 'html'` filter and groups on
//     (page, `replace(lower(btrim(code)), '_', '-')`, target) with
//     `sources`, so `en_GB` and `en-gb` are one code there.
//     `hreflang.multiple-entries` counts targets within one source (deviation
//     5); `self-only`, `inconsistent-return-code` and `html-lang-mismatch`
//     read the union. Evidence gains `sources` on every rule that lists a
//     declaration: those four, `missing-return-link`,
//     `non-indexable-target`, `missing-self-reference`, and `invalid-code`
//     (now always, not only when two sources). New query rule
//     `hreflang.source-conflict` (warning, CHECK-24): one code, different
//     target sets in two sources (deviation 4), evidence `{code, bySource,
//     conflictingCodes, onlyIn, onlyInTruncated?}`, gated on `v3Gate` and
//     `sitemapFactsRecorded`. 187 rules.
// 11. (T11) No rule change. The surface docs, both skills and the checklist
//     name the five new ids; the fixture site gains five `/p26c/` pages, a
//     third declared sitemap (`/sitemap-extra.xml`) and `xhtml:link`
//     alternates, so every new rule but `sitemap.oversized` (a 50 MB fixture)
//     and `social.image-insecure` (an https page) fires end to end in the
//     harness. `rules_catalog` re-measured at 191,474 bytes. 187 rules.
// 12. (final review) No new rule, migration or version bump. Link name hints
//     skip `aria-hidden="true"` subtrees and `<template>` content (an
//     aria-hidden `<a>` keeps its own `aria-labelledby` / `title`).
//     `hreflang.invalid-code` reads the table in page-id batches and judges
//     only declaring pages fetched OK with a 200 (ruling R14). The sitemap
//     stream caps a `<loc>`'s text at `INDEXED_URL_MAX` + 1 (past it, reported
//     over-long, never cut) and a `<lastmod>`'s at 64 (kept with `…`), and
//     counts alternates past `MAX_HREFLANG_PAIRS` per `<url>`:
//     `sitemapFacts.alternatesCapped`, required by `readSitemapFacts`, and a
//     new `sitemap.structure` site column (null before 26c). The
//     `oversizedDocsSkipped` column reads "Documents Over 50 MB"; the
//     `sitemap.url-too-long` summary row's column reads "Addresses Not Stored"
//     and its copy names every address it counts; `hreflang.multiple-entries`'
//     copy is split. A v3 social set with a partial `imageRefTooLong` throws
//     "re-crawl". `rules_catalog` re-measured at 191,749 bytes. 187 rules.
// 13. (T12) No new rule, migration or version bump. A sitemap index's child
//     `<loc>` past the stream's read cap is a named `truncation.failures` entry
//     again (ruling R18), `{url: <first 2,501 characters>…, reason: "refused by
//     URL policy: too_long (2502+ characters; the limit is 2500)"}`, so
//     `sitemap.invalid` reports it as it does a 2,501-character child refused
//     at request time; it no longer counts in `malformedEntriesSkipped`. The
//     `sitemap.structure` copy names `alternatesCapped`, and its
//     `overlongLocsSkipped` column reads "Addresses Too Long To Store".
//     `rules_catalog` re-measured at 191,912 bytes. 187 rules.
// 14. (PR #24 review) No migration or version bump. Hreflang declarations the
//     crawl did not read in full are no longer read as "not declared"
//     (rulings R20 and R21; src/rules/query/hreflang-completeness.ts). When
//     the sitemap walk was cut short (`sitemapFacts.hreflangLimited`,
//     `truncation.entryLimited`, `docLimited` or `depthLimited`, or an
//     oversized document), `hreflang.missing-return-link`,
//     `missing-self-reference`, `missing-x-default` and `self-only` refuse
//     (one shared condition, `sitemapHreflangCutShort`); a sitemap document
//     that failed does not silence them. A declaration set with
//     `MAX_HREFLANG_PAIRS` or more rows from one source, on any crawl, is never
//     a declarer for the self-reference, x-default and self-only rules and
//     never a target that "does not return the link". New query marker
//     `hreflang.declarations-incomplete` (info, CHECK-24, category `hreflang`):
//     one site finding when the walk was cut short, a sitemap document failed,
//     a sitemap `<url>` lost alternates past the per-URL cap (ruling R22; like
//     a failed document, marker only), or a judged page reached the pair cap,
//     evidence `{hreflangLimited, entryLimited, docLimited, depthLimited,
//     sitemapDocsFailed, sitemapDocsOversized, alternatesCapped,
//     possiblyCappedPages}`, the first seven null on a crawl before the sitemap
//     facts (judged on the pair cap alone).
//     `rules_catalog` re-measured at 194,112 bytes. 188 rules.
// 15. (PR #24 review, ruling R23) No new rule, migration or version bump.
//     "Possibly capped" (`POSSIBLY_CAPPED_PAGES`, the one definition) counts
//     the pair slots a source took, not only the rows it stored: HTML and
//     header rows plus `pages.overlong_urls.hreflang` (per page, applied to
//     each of the two), and a page's staged `sitemap_hreflang` rows before the
//     derivation's DISTINCT. The marker's `possiblyCappedPages` counts every
//     crawled page not canonicalised elsewhere, any status, so a 404 target
//     skipped at the cap is counted. Its evidence gains `reason` (column
//     "Reason", first): one sentence per trigger that fired; the static marker
//     sentence and the fix copy no longer tell every crawl to fix failing
//     sitemaps. `rules_catalog` re-measured at 194,186 bytes. 188 rules.
// 0.23.0: Phase 27a — (T1) type and priority on every finding rule (triage.ts).
//  1. (T1) Every page and query rule carries `type` (issue | warning |
//     opportunity) and `priority` (high | medium | low) beside its severity,
//     attached by `defineRule` from the one table in
//     src/rules/registry/triage.ts, referenced against Screaming Frog's Issue
//     Type and Issue Priority where a rule maps to an SF issue. A rule that
//     finds with no row, a metric rule with one, and a NOT MEASURED marker
//     filed as anything but warning / low fail registry load. No verdict,
//     severity, finding or copy moves; this is client-facing judgement, which
//     is why the version moves. 188 rules.
//  2. (T2) The per-crawl judgement block (src/rules/judgement.ts): rule
//     overrides (disable / retype / reprioritise; never severity, never a
//     metric rule) and overrides of 20 allowlisted thresholds, stored in
//     `crawls.judgement_jsonb` (0031). `runRules` validates the stored block
//     up front and stamps what it judged with (disabled set, threshold
//     overrides, cap) in `crawls.rules_judged_with_jsonb` beside
//     `rules_run_at`, backfilled for older judged crawls (0032). No verdict,
//     finding or copy moves.
//  3. (T3) The block reaches the rules. `runRules` builds one `JudgementContext`
//     per run (effective thresholds + disabled set) and passes it to every
//     page, query and metric rule, so the 20 thresholds are read per run rather
//     than imported: a threshold override takes effect at the crawl's next
//     rules run, and evidence that quotes a threshold quotes the effective
//     value. `site.health` skips findings of disabled rules; disabled rules
//     still run and their findings are still stored. With no overrides every
//     verdict is unchanged.
//  4. (T4) Issue copy is a template. Titles, explanations and fixes quote the
//     thresholds as `{NAME}` / `{NAME:n}` placeholders (src/rules/registry/copy)
//     rendered by `renderCopy` from the thresholds a crawl was judged with, so
//     an override shows up in the text. At the defaults every entry renders
//     byte for byte as 0.22.0 wrote it; an unknown or leftover placeholder
//     throws, naming the rule.
//  5. (T5) The read surfaces apply a crawl's judgement, through one loader
//     (src/api/judgement-view.ts): `issues_list`, the issues CSV and the
//     JSONL issues export leave out a disabled rule's stored findings IN SQL
//     and name the disabled set; `issue_urls` / `issue_inlinks` (and the
//     `issue_urls` CSV) refuse a disabled rule with a 409; groups, CSV rows
//     and catalog rows carry type and priority after overrides; copy renders
//     from the thresholds the findings were judged with (the stamp; the
//     current block on an unjudged crawl); `judgementStale` rides the
//     listing and the catalog. All additive; no finding moves.
//     `rules_catalog` re-measured at 200,260 bytes (no crawl). 188 rules.
//  6. (T6) The judgement is settable. `crawl_start` takes a `judgement` block
//     (its `findingCap` written to `config_jsonb.findingCap`, refused if it
//     disagrees with the top-level one); `crawl_config_get` /
//     `GET /crawls/:id/config` reads it with every overridable threshold and
//     the last run's stamp; `crawl_config_set` / `PATCH /crawls/:id/config`
//     applies an RFC 7396 merge-patch (null removes a key, except findingCap,
//     where null is uncapped), refused while the rules run. `judgementStale`
//     rides `crawl_status`, `metrics_get` and `metric_table`; `crawl_compare`
//     gains a `judgement-overrides` caveat. No finding moves. 188 rules.
//  7. (T8) The Issues Overview: `issues_overview` / `GET /crawls/:id/overview/issues`
//     and the `issues_overview` CSV view serve one row per rule (type,
//     priority, severity, urls, percent of the pages judged) with the crawl's
//     judgement applied, from one `GROUP BY rule_id` and the stored
//     `site.health` Pages Judged. A new read surface; no finding moves.
//     188 rules.
//  8. (T9) The Crawl Overview: `crawl_overview` / `GET /crawls/:id/overview/crawl`
//     and the `crawl_overview` CSV view serve sectioned counts that describe
//     the crawl (urls from `crawl_status`'s fields; fetch class, status class,
//     content, indexability, click depth, discovery, response time, render, and
//     the type x priority issues grid after overrides), each one bounded
//     aggregate. What a crawl could not measure is named in `notMeasured`,
//     never zero. A new read surface; no finding moves. 188 rules.
//  9. (T10) Surface docs, skills and the gate (docs/gates/phase-27a.md). No
//     rule, verdict or copy moves; `crawl_status`'s description now says that
//     `findingsCount` counts a disabled rule's stored rows, which `issues_list`
//     leaves out. `rules_catalog` re-measured at 200,260 bytes with no crawl
//     id (16 markers at 2,487 bytes, the 14 metric tables at 5,620), by
//     serialising what `rulesCatalog` answers as 26c did; the same measurement
//     over the 0.22.0 code (cb63104) reproduces its 194,186 to the byte. The
//     6,074 bytes between them are `type` and `priority` on the 174 finding
//     rules (T1). T6–T9 add none: their fields ride only a catalog read WITH a
//     crawl id. 188 rules: 72 page / 102 query / 14 metric.
// 10. (final review) Three threshold ranges narrow so an override cannot sit
//     at the extraction cap of what it measures, where the rule could never
//     fire (hard rule 1): `H1_MAX` 1–299 (cap `MAX_H1_TEXT_CHARS` 300),
//     `H2_MAX` 1–299 (`H2_TEXT_MAX` 300), `URL_MAX` 20–2499
//     (`INDEXED_URL_MAX` 2500). Defaults unchanged; no verdict moves.
// 11. (final review) The run stamp holds the EFFECTIVE thresholds, as the spec
//     says: `rules_judged_with_jsonb.thresholds` is all 20 at the values the
//     run used, not its overrides alone. `readStamp` refuses a stamp missing a
//     name or holding an out-of-range value; copy renders from the stamp as
//     stored; staleness compares effective values on both sides, so a later
//     default change reads stale. Migration 0033 rewrote the existing stamps
//     (the 0.22.0 / 0.23.0 defaults under their overrides). No finding moves.
// 0.24.0: Phase 27c — list mode. `RuleMeta.needsSpider` and `needsSitemaps`
//     mark the rules whose answer needs the whole site (its link graph) or a
//     sitemap read; `runRules` does not run them on a list crawl (and
//     `needsSitemaps` only when no sitemap was read), and the new marker
//     `crawl.list-mode` (CHECK-83, one finding per list crawl) names what was
//     not measured. `listPartial` marks the rules that judge the response of
//     a target a list crawl fetches only when listed or a redirect target; they
//     run, and the marker names them under `partiallyMeasured`. A spider
//     crawl's findings do not move. 189 rules:
//     72 page / 103 query / 14 metric.
// 0.25.0: Phase 27d — the sitemap walk has a time budget; a walk that ran out
//     of it records `truncation.timeLimited`, which the hreflang rules read as
//     a cut-short sitemap (`sitemapHreflangCutShort`), and the marker
//     `hreflang.declarations-incomplete` names it (evidence `timeLimited`, a
//     column and a sentence in its `reason`). A crawl without the key reads as
//     false. The sitemap documents' own failure reasons changed wording
//     ("no headers within 60 s", ...), which `sitemap.invalid` quotes. A
//     resumed crawl stopped during its re-walk records
//     `truncation.interrupted` on the evidence it keeps, read the same way
//     (evidence `interrupted`, a column and a sentence); the next complete
//     walk clears it, and a crawl without the key reads as false.
// 0.26.0: Phase 29a — structured data validated, not only counted. Nine new
//     rules read the verdict `deriveSchemaValidation` stores per block:
//     `schema.parse-error`, `schema.unknown-type`, `schema.unknown-property`,
//     `schema.property-pending-or-superseded`, `schema.embedded-type-mismatch`,
//     `schema.google-required-missing`, `schema.google-recommended-missing`,
//     `schema.deprecated-feature` and `schema.template-inconsistent` (a page
//     lacking a type that at least `SCHEMA_TEMPLATE_SHARE`% of its page type's
//     pages, at least `SCHEMA_TEMPLATE_MIN_PAGES` of them, carry).
//     `schema.product-incomplete` is retired into the `schema.google-*` rules.
//     Microdata and RDFa Lite are read since extraction 4, so the rules count
//     blocks of all three formats. `schema.self-serving-reviews` now walks the
//     hierarchy: Organization and every subtype (Restaurant, Dentist, ...), not
//     the two exact names. `schema.none-on-site`, `schema.breadcrumb-absent` and
//     `schema.template-inconsistent` are silent on a crawl not wholly at
//     extraction 4 (the marker `extraction.not-recorded` names it). Two
//     thresholds are overridable: `SCHEMA_TEMPLATE_SHARE` (50-100, default 70)
//     and `SCHEMA_TEMPLATE_MIN_PAGES` (2-100000, default 10), 22 in all;
//     migration 0054 adds both to every stored run stamp at their defaults.
//     197 rules: 72 page / 111 query / 14 metric.
// 0.26.0, 2026-11-16 rework (unshipped, so the version stands): structured
//     data is judged by web standards — the schema.org vocabulary and the
//     JSON-LD, Microdata and RDFa specs — not by one search engine. The Google
//     profiles go with `schema.google-required-missing`,
//     `schema.google-recommended-missing` and `schema.deprecated-feature`; the
//     validation blob loses `googleFeatures` and `deprecatedFeatures` and
//     records `emptyValues`, `definedIds`, `references` and `nodes`. New:
//     `schema.empty-value` (warning), `schema.unresolved-reference` (info,
//     resolved per page across its blocks) and the metric
//     `schema.property-coverage` (CHECK-44, per schema type, scope
//     `schema_type`). `schema.self-serving-reviews` copy states the fact, not
//     a policy. A blob in the old shape is refused (re-run the rules); no
//     migration. 197 rules: 72 page / 110 query / 15 metric.
// 0.27.0: Phase 29b, render-pass checks. ONE BUMP FOR THE PHASE; later tasks append here.
//     Tasks 1-4 changed the crawl's capture earlier in the phase WITHOUT a version
//     bump: the Range GET, the image stand-ins, `render_images`, the axe run and
//     `render_a11y`, and render capture 3. Their rules arrive in tasks 6-7.
//     1. Task 5: three query rules read the render pass's console capture
//        (`pages.render_console`), each claiming CHECK-51, on every page with a
//        capture, a failed render included: `render.js-exception` (warning;
//        uncaught exceptions and unhandled rejections), `render.console-error`
//        (info; an error among the first 20 console messages kept, so errors
//        logged after twenty warnings are not seen) and `render.failed-request`
//        (warning; the page's own failed requests, third-party ones not
//        measured). A `render_console` that is not a RenderConsole throws.
//        200 rules: 72 page / 113 query / 15 metric.
//     2. Task 6: `images.larger-than-displayed` (warning; CHECK-49) reads the
//        render pass's image measurement (`pages.render_images`, capture 3) and
//        fires on a page where some kept image is wider than
//        `IMAGE_OVERSIZE_PERCENT` percent of its displayed box (default 200,
//        overridable 101-1000, so 23 thresholds in all; migration 0058 adds it
//        to every stored run stamp). Judged from the rendered sample at a fixed
//        1280x900 viewport, device-pixel ratio 1; `atLeast` when the capture's
//        kept list was truncated. The metric `render.image-measurement` (crawl
//        and per template) counts measured, hidden, lazy, never-requested,
//        size-unknown and broken images and a `measuredShare`. A
//        `render_images` that is not a RenderImages throws.
//        202 rules: 72 page / 114 query / 16 metric.
//     3. Task 7: 24 query rules `a11y.<axe-id>`, one per row of `A11Y_RULES`
//        (generated from that table), read the render pass's accessibility run
//        (`render_a11y`, capture 3) on pages whose run finished
//        (`render_a11y_status = 'ran'`): one finding per page that violates the
//        rule, with its impact, element count, up to five selectors and WCAG
//        level. Severity from the table (23 warning, `a11y.meta-viewport`
//        info); category `accessibility` (new); triage issue / low. All claim
//        CHECK-89, "Accessibility — WCAG A/AA subset (rendered sample)", new in
//        the checklist and in `CRAWL_CHECK_IDS` (48 checks now). The NOT
//        MEASURED marker `render.not-recorded` (info; CHECK-49, CHECK-51,
//        CHECK-89) fires once on a crawl whose rendered pages include one with
//        no console capture, one captured before capture 3, or one whose
//        accessibility run was disabled, timed out, interrupted or errored;
//        silent on a crawl with no rendered page. A `render_a11y` row of an
//        unknown axe rule, a node count below one or bad targets throws.
//        The subset was 25 until Task 8 dropped `duplicate-id-aria`: axe-core
//        4.14.0 marks it `reviewOnFail`, so it reports "needs review" and never
//        a violation, and WCAG 2.2 removed the criterion it tested (4.1.1).
//        227 rules: 72 page / 139 query / 16 metric.
// 0.28.0: Phase 29c, crawl analysis. ONE BUMP FOR THE PHASE; later tasks append here.
//        `links.high-outlinks` reads `pages.outlinks_internal` / `outlinks_external`
//        (filled by the derive step, `deriveLinkCounts`) instead of grouping the
//        `links` table; same counts, same findings; a null count throws. New metric
//        `links.score-distribution` (info; CHECK-33): the eight distribution
//        numbers of `pages.link_score` (`deriveLinkScore`) for the site and each
//        template. 228 rules: 72 page / 139 query / 17 metric.
//        New query rule `links.anchors-generic-only` (info; CHECK-86): an
//        indexable page with `GENERIC_ANCHOR_MIN_INLINKS` (new overridable
//        threshold, default 3, 1-1000; the 24th) or more internal inlinks
//        (`pages.inlinks_internal`) whose every inlink anchor is empty or on
//        `NON_DESCRIPTIVE_ANCHORS`. Migration 0060 names the threshold in every
//        stored stamp. 229 rules: 72 page / 140 query / 17 metric.
//        `links.anchors-generic-only` is `needsSpider`: a list crawl knows only
//        the links among the listed pages, so it is not run in list mode and
//        `crawl.list-mode` names it (as `links.only-from-non-indexable`).
//        Link score, owner rulings: a page whose robots meta / `X-Robots-Tag` says
//        `nofollow` or `none` (whole token, `SAYS_NOFOLLOW`) contributes no edges to
//        the graph (link counts unchanged); every page scores 100 when `max - min <=
//        LINK_SCORE_EQUAL_TOLERANCE (1e-9) * max`, not only when max = min exactly.
// 0.28.1: a fix, not a phase. `none` in a robots value is the directive only as a
//        whole token: a value directive keeps its value, so `max-image-preview: none`
//        (with the space; the unspaced form was already right) no longer reads as
//        `none` = noindex, and a bot-prefixed `googlebot:none` now does, as
//        `robotsTokens` and `SAYS_NOFOLLOW` already read both. One definition,
//        src/crawl/robots-directives.ts, read by `saysNoindex`, by the crawl
//        writer's `is_indexable` stamp, and spelled in SQL as `SAYS_NOINDEX`.
//        Verdicts change on such pages: `indexability.noindex` and every
//        finding's indexability label. Rule count unchanged.
// 0.29.0: Phase 29d, Phase 29 backlog.
//        Page types: a numeric last segment keeps `:id` beside a slug type. A
//        pagination page (`/blog/10/`) is its own page type and is no longer absorbed
//        into `/blog/:slug` at crawl end, so `schema.template-inconsistent` no longer
//        files listing pages against a post template. Page types are assigned at
//        crawl end: a 0.29.0 rules re-run of an older crawl keeps its stored types.
//        Structured data: `schema.unresolved-reference` finds a reference wherever it
//        sits, past the 50th too. The block verdict gains `unresolved` (every id
//        no node of the block defines, uncapped like `definedIds`) and `unresolvedCount`
//        (its length, or at least it when `idsTruncated`); a verdict without them is
//        stale (re-run the rules). The rule
//        subtracts ids the page's other blocks define, so the evidence is exact:
//        {unresolved (up to 50), unresolvedCount, problemsCapped (count > 50)}, and the
//        listing's infoCount, its problemsCapped and the CSV rows read the same count.
//        Stored resolved ids are bounded (an id over 2 KiB, and 256 KiB of ids per
//        block, `definedIds` and `unresolved` together); a block that left ids out
//        sets `idsTruncated`, and the page's answer is then a lower bound, said as
//        `unresolvedAtLeast` (rule), `infoCountAtLeast` (listing) and a note on each
//        CSV row. A verdict whose count and list disagree is stale.
//        PDFs are indexable unless X-Robots-Tag says noindex (owner ruling, R1): the
//        crawl stamps a 200 PDF `is_indexable` true unless its header says noindex or
//        none (`isDocumentOk`, src/crawl/robots-directives.ts), migration 0061 rewrites
//        stored crawls, and `indexabilityOf` / `INDEXABILITY_STATUS_SQL` read a PDF as
//        an `ok` row. Document readers take it: `sitemap.non-indexable` (`DOCUMENT_OK`)
//        and `canonical.non-indexable-target` report a noindexed PDF, and
//        `pages.not-in-sitemap` (`JUDGED_DOCUMENT`) an indexable PDF the sitemap does
//        not list (its copy says "pages and PDFs"). HTML-page readers
//        (on-page, content, duplicates, page canonical/indexability rules, render
//        selection) were already gated on `FETCHED_OK` / `isAuditable` / `JUDGED` and
//        are unchanged. Other non-HTML types stay non-indexable.
//        Hreflang: a 200 non-HTML response (a PDF) whose `Link` header carries
//        alternates is a declarer (`HREFLANG_DECLARER`, R1): its own set is judged by
//        `missing-return-link`, `non-indexable-target`, `missing-x-default`,
//        `invalid-code`, `alternates-not-crawled` and the integrity rules, not only
//        counted as a return link. `hreflang.non-indexable-target` reads a PDF target
//        by its `is_indexable` (a plain 200 PDF is indexable, a noindexed one is not).
//        A redirect's, 404's or blocked row's declarations are still not judged.
//        User-agent presets: a crawl stores `robotsUserAgent` (the one token its
//        robots.txt groups and Crawl-delay are matched against) and `userAgentPreset`
//        beside `userAgent` (the header). `robots.blocks-sitemap-urls` matches the
//        stored token and its evidence carries `robotsUserAgent`; a crawl stored
//        before 29d has none and is read with its full `userAgent`, as it was crawled.
//        PDFs join `site.health`, `links.orphan` and `structure.deep-page` (owner ruling
//        2026-11-25, `JUDGED_DOCUMENT` / `DOCUMENT_OK`): an indexable PDF is judged and
//        counted in `urlsTotal`, can be an orphan or buried past `DEEP_DEPTH`, and
//        `site.health` gains `urlsPdf` ("Of Which PDFs", overlaps the buckets, not a
//        partition member). `links.only-from-non-indexable` and
//        `links.anchors-generic-only` stay HTML-only.
//        Rule count unchanged: 229 (72 page / 140 query / 17 metric).
//        Phase 29e, no version bump: `RuleMeta.readsLinkDerivations` declares the
//        query rules that read the background link chain's columns
//        (`structure.deep-page`, `links.high-outlinks`, `links.anchors-generic-only`),
//        and the runner runs them after the one wait for the chain. Ordering only:
//        no rule's SQL, finding, metric or copy changes, so the version stays 0.29.0.
//        Phase 29f G5, no version bump (phase constraint: the version stays 0.29.0):
//        `render.coverage` gains `relaunches` ("Browser Relaunches", additive) from
//        `crawls.render_relaunches` (migration 0062), and its copy names it and a run
//        that had to stop because its browser could not be relaunched. No finding
//        moves; a stored 0.29.0 `render.coverage` row without the key predates it.
export const RULESET_VERSION = "0.29.0";

/**
 * The 48 crawl-derived checks (sf-audit checklist, Pre-Crawl + sections 1–11,
 * and CHECK-89): the universe a crawl can speak to. CI compares this against
 * the registry's claimed checks, so an unclaimed check is visible rather than
 * silently absent.
 *
 * CHECK-89 (Phase 29b, accessibility on the rendered sample) is the one id
 * added since the build plan drew the 47: unlike the section-12 checks, which
 * the engine answers in part beside a browser recipe, it was written for the
 * engine and is answered by its rules alone, so it belongs in the universe the
 * coverage pin guards.
 */
export const CRAWL_CHECK_IDS: readonly string[] = [
  "CHECK-01","CHECK-02","CHECK-03","CHECK-04","CHECK-05","CHECK-06","CHECK-07",
  "CHECK-08","CHECK-09","CHECK-10","CHECK-11","CHECK-12","CHECK-13","CHECK-14",
  "CHECK-15","CHECK-16","CHECK-17","CHECK-18","CHECK-19","CHECK-20","CHECK-21",
  "CHECK-22","CHECK-23","CHECK-24","CHECK-25","CHECK-26","CHECK-27","CHECK-28",
  "CHECK-29","CHECK-30","CHECK-31","CHECK-32","CHECK-33","CHECK-33b","CHECK-34",
  "CHECK-35","CHECK-36","CHECK-37","CHECK-38","CHECK-39","CHECK-40","CHECK-41",
  "CHECK-42","CHECK-43","CHECK-44","CHECK-45","CHECK-46","CHECK-89",
];

/**
 * Judgement checks — never rules (build plan §6: no rule that always passes).
 *
 * THE ONLY ANNOTATION LEFT, and the only reason a crawl-derived check has no
 * finding rule behind it. Two others stood beside it and both are gone, each
 * deleted by the phase that discharged it: `METRIC_PENDING_CHECKS` (CHECK-08,
 * CHECK-29, CHECK-33, CHECK-33b — site-wide numbers rather than per-page faults)
 * left with Phase 4's metric rules, and `RENDER_CHECKS` (CHECK-01, CHECK-02,
 * CHECK-34 — questions about what a page shows AFTER its JavaScript has run)
 * with Phase 5's render diff rules, which are the pass that made those three
 * answerable at all. An annotation with nothing to annotate is a reason nobody
 * needs; a future check waiting on a future phase arrives with the rule that
 * claims it rather than with a list to join.
 *
 * The coverage pin is now empty in consequence: `unclaimedChecks(…)` returns
 * `[]`, which is what `test/rules/coverage.test.ts` asserts.
 */
export const AGENT_CHECKS: readonly string[] = ["CHECK-38", "CHECK-41", "CHECK-42"];

/**
 * A rule as its module writes it: every field but the triage (`type`,
 * `priority`), which `defineRule` attaches from src/rules/registry/triage.ts.
 * Distributive, so each kind keeps its own shape. A rule that is already
 * defined is also a valid definition, which is how `Registry.register`
 * re-checks one.
 */
export type RuleDefinition<T extends AnyRule = AnyRule> = T extends AnyRule
  ? Omit<T, "type" | "priority"> & Partial<Pick<T, "type" | "priority">>
  : never;

/**
 * Validate a rule's definition and return it with its triage attached: a NEW
 * object for a rule that finds (the definition is not mutated), the definition
 * itself for a metric rule.
 *
 * `triage` is how the table is read; production uses `triageRow`, and a test
 * passes its own to exercise these checks on synthetic rules without editing
 * `TRIAGE`.
 */
export function defineRule<T extends AnyRule>(
  definition: RuleDefinition<T>,
  triage: TriageLookup = triageRow,
): T {
  // The checks below read the definition as a rule; the triage fields are the
  // only ones it may lack, and `attachTriage` is what supplies them.
  const rule = definition as unknown as AnyRule;
  const fail = (msg: string): never => {
    throw new RuleDefinitionError(`rule '${rule.id ?? "<no id>"}': ${msg}`);
  };
  if (!rule.id || !RULE_ID.test(rule.id)) fail("id must be kebab/dot lowercase");
  if (!Array.isArray(rule.checkIds) || rule.checkIds.length === 0)
    fail("checkIds must claim at least one CHECK-NN");
  for (const c of rule.checkIds) if (!CHECK_ID.test(c)) fail(`bad checkId '${c}'`);
  if (!["critical", "warning", "info"].includes(rule.severity)) fail("bad severity");
  if (!(KINDS as readonly string[]).includes(rule.kind)) fail(`bad kind '${rule.kind}'`);
  for (const field of ["category", "title", "explanation", "howToFix", "rulesetVersion"] as const)
    if (!rule[field]) fail(`${field} is required (client-facing copy is not optional)`);
  if (typeof rule.run !== "function") fail("run must be a function");
  // A NOT MEASURED marker declares itself with the `marker` flag, whose value is
  // the reason it exists. The field is optional, but PRESENT-AND-EMPTY is a flag
  // with no reason — the exact drift the guard derives this set to prevent — so
  // it is refused here rather than reaching the registry as a silent marker.
  if (rule.marker !== undefined && (typeof rule.marker !== "string" || rule.marker.trim() === ""))
    fail("marker, when present, must be a non-empty reason string");
  for (const flag of ["needsSpider", "needsSitemaps", "listPartial"] as const) {
    if (rule[flag] !== undefined && rule[flag] !== true) fail(`${flag}, when present, must be true`);
    // Only `crawl.list-mode` is refused: it is the rule that has to RUN on a
    // list crawl to say the flagged ones did not. Another marker may be flagged
    // (`links.orphan-skipped` needs the spider and is a marker).
    if (rule[flag] === true && rule.id === "crawl.list-mode")
      fail(`${flag} is refused on crawl.list-mode — it must run on a list crawl`);
  }
  // A rule that does not run on a list crawl cannot also run on it partially.
  if (rule.listPartial === true && (rule.needsSpider === true || rule.needsSitemaps === true))
    fail("listPartial is refused beside needsSpider / needsSitemaps: a rule either runs on a list crawl or does not");
  // The link chain's readers (29e) are query rules: only that phase is split
  // around the wait.
  if (rule.readsLinkDerivations !== undefined) {
    if (rule.readsLinkDerivations !== true) fail("readsLinkDerivations, when present, must be true");
    if (rule.kind === "page")
      fail("readsLinkDerivations is refused on a page rule: a page rule runs before the chain finishes");
    if (rule.kind === "metric")
      fail("readsLinkDerivations is refused on a metric rule: the metric phase always runs after the chain");
  }
  validateColumns(rule, fail);
  validateTable(rule, fail);
  return attachTriage(rule, triage, fail) as T;
}

/** The closed type and priority vocabularies; the config schema publishes them too. */
export const ISSUE_TYPES = ["issue", "warning", "opportunity"] as const satisfies readonly IssueType[];
export const PRIORITIES = ["high", "medium", "low"] as const satisfies readonly Priority[];

/**
 * The triage half of `defineRule`. ONE TABLE decides every rule's type and
 * priority, so:
 *  - a metric rule has no row (it produces no findings) and carries neither;
 *  - a rule that finds must have a row, or registry load fails, as missing copy
 *    does;
 *  - a NOT MEASURED marker's row is warning / low;
 *  - a definition that already carries a type or priority (a rule defined
 *    once, registered again) must agree with the row: a value written by hand
 *    against the table is refused, never silently replaced.
 * The row's values are checked too, because the lookup is a parameter and a
 * value from JavaScript the type system did not see is not a judgement.
 */
function attachTriage(rule: AnyRule, lookup: TriageLookup, fail: (msg: string) => never): AnyRule {
  const row = lookup(rule.id);
  if (rule.kind === "metric") {
    if (row !== undefined)
      fail(
        "a metric rule has no type or priority — it produces no findings — so it has no " +
          "row in src/rules/registry/triage.ts",
      );
    if (rule.type !== undefined || rule.priority !== undefined)
      fail("a metric rule carries no type or priority: it produces no findings");
    return rule;
  }
  if (row === undefined)
    return fail("no type or priority: add the rule's row to src/rules/registry/triage.ts");
  const { type, priority } = row;
  if (!(ISSUE_TYPES as readonly string[]).includes(type)) fail(`bad issue type '${type}'`);
  if (!(PRIORITIES as readonly string[]).includes(priority)) fail(`bad priority '${priority}'`);
  if (rule.marker !== undefined && (type !== "warning" || priority !== "low"))
    fail(
      `a NOT MEASURED marker is warning / low, and src/rules/registry/triage.ts files it ` +
        `as ${type} / ${priority}`,
    );
  if (
    (rule.type !== undefined && rule.type !== type) ||
    (rule.priority !== undefined && rule.priority !== priority)
  )
    fail(
      `type and priority come from src/rules/registry/triage.ts (${type} / ${priority}); ` +
        `the definition says ${rule.type} / ${rule.priority}`,
    );
  return { ...rule, type, priority };
}

/**
 * The keys a rule may NOT declare a column for, because the surface already
 * prints them.
 *
 * The first four are the STANDARD COLUMNS: they are derived from the `pages`
 * row a finding names (`indexabilityOf`, src/rules/helpers.ts) and prepended to
 * every rule's column list, so a rule declaring one of them would print two
 * columns under one heading, filled from two different sources. `pageUrl` is
 * the key `runRules` writes the finding's own URL under — `address` under
 * another name — and the harness already forbids a rule's evidence from
 * carrying it at all.
 */
const RESERVED_COLUMN_KEYS: ReadonlySet<string> = new Set([
  "address",
  "statusCode",
  "indexability",
  "indexabilityStatus",
  "pageUrl",
]);

/**
 * The HEADINGS the surface already prints, which is the same reservation read
 * from the other end.
 *
 * A rule cannot declare the standard KEYS, but nothing stopped it declaring a
 * different key under one of their LABELS — and a report with two columns
 * headed `Status Code`, one from the page row and one from the evidence, is a
 * table a reader cannot use. Labels are compared case-insensitively and
 * whitespace-trimmed because a header collision is what the EYE sees, not what
 * `===` sees.
 *
 * `Truncated` is here for the same reason and from the other surface: the
 * `issue_urls` CSV always ends with that column (`TRUNCATED_LABEL`,
 * src/api/csv.ts), so a rule heading a column of its own that way would put two
 * `Truncated` columns on one export.
 *
 * Spelled here rather than imported: `STANDARD_ISSUE_COLUMNS` lives in
 * src/api/service.ts and `TRUNCATED_LABEL` in src/api/csv.ts, both of which
 * depend on this registry and not the other way round. They are pinned to this
 * set by a test (test/rules/registry.test.ts, "the reserved headings are
 * exactly the ones the surface prints itself"), so the copy cannot drift in
 * silence.
 */
const RESERVED_COLUMN_LABELS: ReadonlySet<string> = new Set([
  "address",
  "status code",
  "indexability",
  "indexability status",
  "truncated",
]);

/** A label as a header collision sees it: trimmed, case-folded. */
const headingKey = (label: string): string => label.trim().toLowerCase();

/**
 * `RuleMeta.columns`, checked as far as a definition can be checked here.
 *
 * WHAT IS CHECKED IS THE DECLARATION, NOT THE EVIDENCE. Whether a declared key
 * is a key the rule actually writes is a question about a run, and the answer
 * lives in test/fixtures/harness.test.ts, over a real crawl of the fixture site
 * — both directions: a non-optional column that never appears, and an evidence
 * key no column names. `defineRule` sees a rule's metadata and not one finding,
 * so what it can hold is the shape: present on the kinds that find, absent on
 * the kind that measures, and every entry a usable heading.
 *
 * A HEADING IS AS UNIQUE AS A KEY. Two columns of one rule sharing a label, or
 * a rule borrowing a heading the surface prints itself, is a table whose reader
 * cannot tell which column is which — and unlike a duplicate key it is invisible
 * in the JSON, because only the printed report has headings.
 */
function validateColumns(rule: AnyRule, fail: (msg: string) => never): void {
  const columns = rule.columns;
  if (rule.kind === "metric") {
    if (columns !== undefined) {
      fail(
        "a metric rule declares no columns: it writes a table into `metrics` and " +
          "never an `issues` row, so there is no finding row for a column to describe",
      );
    }
    return;
  }
  if (!Array.isArray(columns)) {
    fail(
      "columns is required on a rule that finds (an EMPTY array is the answer for a " +
        "rule whose report is the four standard columns and nothing else)",
    );
  }
  const seen = new Set<string>();
  const seenLabels = new Set<string>();
  for (const column of columns) {
    if (column === null || typeof column !== "object" || Array.isArray(column))
      fail("every column must be an object {key, label}");
    const { key, label } = column as { key?: unknown; label?: unknown };
    if (typeof key !== "string" || key.trim() === "")
      fail("every column needs a non-empty key naming an evidence field");
    if (typeof label !== "string" || label.trim() === "")
      fail(`column '${key}' needs a non-empty label — the header a client prints`);
    if (RESERVED_COLUMN_KEYS.has(key))
      fail(`column '${key}' is a standard column the surface already prints`);
    if (seen.has(key)) fail(`column '${key}' is declared twice`);
    seen.add(key);
    const heading = headingKey(label);
    if (RESERVED_COLUMN_LABELS.has(heading))
      fail(
        `column '${key}' is headed '${label}', which the surface prints itself — ` +
          "two columns under one heading, filled from two sources",
      );
    if (seenLabels.has(heading))
      fail(`column '${key}' repeats the heading '${label}' of an earlier column`);
    seenLabels.add(heading);
    const optional = (column as { optional?: unknown }).optional;
    if (optional !== undefined && optional !== true)
      fail(`column '${key}': optional, when present, must be exactly true`);
  }
}

/**
 * `MetricRule.table`, checked as far as a definition can be checked here.
 *
 * The mirror of `validateColumns`, and the same split of responsibilities: this
 * function sees a DECLARATION and no stored row, so what it holds is the shape —
 * present on the kind that measures, absent on the kinds that find, and every
 * entry a usable heading. Whether a declared key names something the metric
 * actually writes is a question about a run, and test/fixtures/harness.test.ts
 * answers it over a real crawl, in both directions.
 *
 * A HEADING IS AS UNIQUE AS A KEY, and the uniqueness set here is WIDER than a
 * finding rule's: the summary labels are in it beside the column labels, because
 * the `metric_table` CSV writes the summary as leading columns repeated on every
 * row (src/api/csv.ts), so one header row carries both lists and a label in both
 * would be two columns a reader cannot tell apart.
 */
function validateTable(rule: AnyRule, fail: (msg: string) => never): void {
  const table = rule.table;
  if (rule.kind !== "metric") {
    if (table !== undefined) {
      fail(
        "only a metric rule declares a `table`: a rule that finds writes `issues` rows, " +
          "whose report is `columns`",
      );
    }
    return;
  }
  if (table === undefined) {
    fail(
      "a metric rule must declare its `table` — the shaper that turns its stored rows " +
        "into the rows a client reads, and the label over every column " +
        "(src/rules/registry/metric-table.ts)",
    );
  }
  if (typeof table !== "object" || Array.isArray(table)) fail("table must be a declaration object");

  // WHERE THE TABLE SITS IN THE SECTION, checked for the only property a
  // definition can carry: it is a position in a list, so a fraction, a negative
  // or a NaN is not one. Absent is allowed and means "after every table that
  // declares a position" (`METRIC_TABLE_ORDER_LAST`); what is refused is a value
  // that LOOKS declared and cannot be ordered.
  if (table.order !== undefined) {
    if (typeof table.order !== "number" || !Number.isInteger(table.order) || table.order < 0) {
      fail(
        "table.order, when present, is the metric's position in the metric section and must " +
          "be a non-negative integer — lower first, ties broken by rule id",
      );
    }
  }

  // The shaper's own arguments first, because a heading list built from a
  // malformed declaration would fail on the wrong thing.
  if (table.shape === "perScopeMeasure") {
    if (table.measures.length === 0)
      fail("perScopeMeasure needs at least one measure — it is a column of the table");
    const seen = new Set<string>();
    for (const measure of table.measures) {
      if (typeof measure.key !== "string" || measure.key.trim() === "")
        fail("every measure needs a non-empty key naming an object inside the metric's value");
      if (typeof measure.label !== "string" || measure.label.trim() === "")
        fail(`measure '${measure.key}' needs a non-empty label — the cell a client reads`);
      if (seen.has(headingKey(measure.label)))
        fail(`measure '${measure.key}' repeats the label '${measure.label}' of another measure`);
      seen.add(headingKey(measure.label));
    }
  }
  if (table.shape === "expandList") {
    if (table.lists.length === 0) fail("expandList needs at least one list to expand");
    const keys = new Set(table.columns.map((column) => column.key));
    for (const source of table.lists) {
      if (typeof source.field !== "string" || source.field.trim() === "")
        fail("every expanded list needs a non-empty field naming it on the site row");
      if (source.tag === undefined) {
        // One list needs no tag: every row came from it. Two do, or the rows of
        // the second are indistinguishable from the first's.
        if (table.lists.length > 1)
          fail(
            `list '${source.field}' is merged with another and carries no tag — nothing on ` +
              "its rows would say which list they came from",
          );
        continue;
      }
      if (!keys.has(source.tag.key))
        fail(
          `list '${source.field}' tags its rows under '${source.tag.key}', which is not one of ` +
            "this table's columns — the tag would be written into a cell nobody prints",
        );
      if (typeof source.tag.value !== "string" || source.tag.value.trim() === "")
        fail(`list '${source.field}' needs a non-empty tag value — a client reads it as a cell`);
    }
  }
  if (table.shape === "expandMap" && (typeof table.field !== "string" || table.field.trim() === ""))
    fail("expandMap needs a non-empty field naming the map on each stored row");

  // The reserved keys, checked against the DECLARED columns only: the scope and
  // measure columns are built from those same names by `metricTableColumns`, so
  // reading the whole list would refuse every table there is.
  const declared =
    table.shape === "expandMap"
      ? [...(table.scopeColumns ?? [])]
      : [...table.columns, ...(table.shape === "perScopeMeasure" ? table.scopeColumns : [])];
  for (const column of declared) {
    if (RESERVED_TABLE_KEYS.has(column.key))
      fail(
        `column '${column.key}' is a key this surface writes itself (the row's scope and its ` +
          "measure) — two columns under one key, filled from two sources",
      );
  }

  const columns = [...metricTableColumns(table), ...metricTableSummary(table)];
  const seen = new Set<string>();
  const seenLabels = new Set<string>();
  for (const column of columns) {
    if (column === null || typeof column !== "object" || Array.isArray(column))
      fail("every column must be an object {key, label}");
    const { key, label } = column as { key?: unknown; label?: unknown };
    if (typeof key !== "string" || key.trim() === "")
      fail("every column needs a non-empty key naming a path into the metric's value");
    if (typeof label !== "string" || label.trim() === "")
      fail(`column '${key}' needs a non-empty label — the header a client prints`);
    if (seen.has(key)) fail(`column '${key}' is declared twice`);
    seen.add(key);
    const heading = headingKey(label);
    if (seenLabels.has(heading))
      fail(
        `column '${key}' repeats the heading '${label}' — the scope column, the measure ` +
          "column, the value columns and the summary labels share one header row",
      );
    seenLabels.add(heading);
  }
}

export class Registry {
  private rules = new Map<string, AnyRule>();

  /**
   * `triage` reads the type-and-priority table; a test registering synthetic
   * rules passes its own (see `defineRule`).
   */
  constructor(private readonly triage: TriageLookup = triageRow) {}

  register(rule: RuleDefinition): void {
    const defined = defineRule(rule, this.triage);
    if (this.rules.has(defined.id))
      throw new RuleDefinitionError(`duplicate rule id '${defined.id}'`);
    this.rules.set(defined.id, defined);
  }
  all(): AnyRule[] { return [...this.rules.values()]; }
  byKind<K extends AnyRule["kind"]>(kind: K): Extract<AnyRule, { kind: K }>[] {
    return this.all().filter((r): r is Extract<AnyRule, { kind: K }> => r.kind === kind);
  }
  claimedCheckIds(): Set<string> {
    return new Set(this.all().flatMap((r) => r.checkIds));
  }
  unclaimedChecks(allCheckIds: readonly string[], agentChecks: readonly string[]): string[] {
    const claimed = this.claimedCheckIds();
    const agent = new Set(agentChecks);
    return allCheckIds.filter((c) => !claimed.has(c) && !agent.has(c));
  }
}
