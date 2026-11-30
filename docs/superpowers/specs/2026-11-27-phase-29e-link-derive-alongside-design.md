# Phase 29e — The link derivations run alongside the rules

Date: 2026-11-27. Predecessor gate: Phase 29d (`docs/gates/phase-29d.md`, merged in PR #36,
`b27996d`).

Status: design, awaiting owner review. Owner direction:

- At the 29d gate: "The link calculation speed we can skip what's slow and have a post process
  later?"
- On 2026-11-26: "Yes let's do it", then "Skip the questions".
- Asked to choose between running the link work alongside the rules and a separate step after
  them, the owner chose **"Run alongside (Recommended)"**.

The calls I made are listed at the end for the owner to check.

## Intent

A rules run over the 50k gate crawl takes about 506–508 s. Three derivations in it read the
whole `links` table and rewrite a column of every page:

| Derivation | 29d gate, run 5 | 29d gate, run 6 |
|---|---|---|
| `deriveClickDepth` | 18.4 s | 18.8 s |
| `deriveLinkCounts` + `deriveLinkScore` | 58.0 s | 54.9 s |

They run one after another, and every rule after them waits. Yet almost none of those rules
need them. Only three rules read what they write:

- `structure.deep-page` reads `pages.click_depth`.
- `links.high-outlinks` reads `pages.outlinks_internal` and `pages.outlinks_external`.
- `links.anchors-generic-only` reads `pages.inlinks_internal`.

The metric rules read them too: `structure.click-depth-distribution` and the link-score
metric in `src/rules/metric/link-metrics.ts`. `site.health` counts the findings of all the
rules, and `crawl-metrics.ts` counts the redirect rules' findings, so they read the run's
output indirectly. `deriveLinkScore` also writes `link_score_raw`, which no rule reads (only
`scripts/gate-derived.ts`).

The rest of the run has plenty of room to hide them. In the 29d runs, the page rules took
30.6–32.2 s and the query rules 344.3–347.8 s, almost all of it SQL in Postgres. The
derivations are SQL in Postgres too, on a 4-core machine.

(The phase split and the run totals are from the 29d gate's run logs, `scripts/gate-rules.ts`'s
"wall total" breakdown, which the gate doc does not reproduce; the derivation times are in
`docs/gates/phase-29d.md` §3.1. The dev machine has 4 cores (`nproc`). The plan's first task
re-measures all of them on main before anything changes.)

So the link work starts when the run starts, on its own database connection. It runs while
the page rules, the other derivations and the independent query rules run. Only the rules
that read its columns wait for it. The judgement a run produces is the same, and it arrives
about a minute sooner at 50k.

The owner first framed this as "a post process later". A separate step after the rules would
also have let `crawl_rules` answer sooner. But the link facts, and the `site.health` that
counts their findings, would then arrive later, and every surface that shows them would need
a "links pending" state. Running alongside gets the full judgement sooner with no new state.
The owner chose it on those terms.

## Goals

1. **The rules run is shorter.** On the same 50k crawl, back to back on the same machine, the
   branch's rules run takes at least 40 s less wall time than main's (the owner lowered this from 50 s on 2026-11-29; see "Owner rulings at the gate").
2. **The judgement is identical.** Same findings (rule, page, severity, dedupe key, details),
   same metric rows, and same derived values (click depths exact, counts exact, link scores
   within 1e-9) as main on the same crawl.
3. **Failures stay loud.** A derivation that throws aborts the run naming itself, exactly as
   today. A run never returns or throws while a derivation it started is still running.
4. **The cost stays visible.** The run summary still times each derivation, and it also
   records how long the run actually waited for the background ones.

## Non-goals

- **Making the derivations themselves faster.** 29d measured the alternatives (a persisted
  `links.target_page_id`, a shared temp table of resolved targets) and both were slower. This
  phase hides the cost. It does not cut it.
- **A separate post-process job, a new job kind, or a "links pending" state.** The owner chose
  against it.
- **Changing what any rule, metric or surface reports.** No rule's SQL changes. The ruleset
  version stays at 0.29.0 (my call: nothing a reader sees changes).
- **Running the other derivations in the background.** `deriveUrlParams`,
  `deriveSchemaValidation` and `deriveSitemapHreflang` together take about 7 s, and most query
  rules read what they write.

## Anti-goals

These would make the phase a failure even if the run got faster:

- **A run that returns while one of its derivations is still writing `pages`.** The per-crawl
  `rules` job lock is released when `runRules` returns, so a second run could then start and
  write the same rows.
- **A rule that reads a derived column before the run has waited for it.** It would read last
  run's value, or null on a first run. Today the "has not run for this crawl" checks catch
  null, but a stale value from the previous run passes silently.
- **An unhandled promise rejection, or a background failure that only appears in a log.**
- **Two derivations updating `pages` at the same time.** Overlapping `UPDATE pages`
  transactions can deadlock, and Postgres would then kill one of them mid-run.
- **The memory contract slipping.** Hard rule 6: the 50k gate stays at or under 512 MB, and
  under the 306.4 MB local bound.

## Constraints

- Hard rules 3, 6 and 7 (`CLAUDE.md`). The derivations stay SQL. Nothing loads `links`.
- `src/db/client.ts` gives each process one `pg.Pool` with `max: 10`. Two kinds of process run
  rules: the API (`crawl_rules`, several crawls at once) and the worker (a schedule's chain,
  `src/worker/chain-job.ts`, up to `ARIADNE_WORKER_CONCURRENCY` jobs sharing the pool with
  crawls). A run now holds at most two clients at once. A chain derivation never asks for a
  second client while holding one, so a short pool makes work queue, never deadlock. My call:
  no pool change and no new setting this phase.
- The heap cap (`ARIADNE_HEAP_MB`, 384) and the gate procedure of record are unchanged:
  `node --max-old-space-size=<cap> --import tsx scripts/gate-rules.ts`.
- `docs/talos-integration.md`: the `crawl_rules` answer (`RunSummary`) gains one field. That
  is additive, and the surface docs (`docs/talos-surface.md`, the MCP tool description) say
  so.

## The design

### What moves

`deriveClickDepth`, `deriveLinkCounts` and `deriveLinkScore` leave the derivation list and
become the **background chain**. They run in that order, one after another, so two of them
never update `pages` at the same time. Click depth goes first because it is the shortest and
`structure.deep-page` only needs it.

The foreground keeps `deriveUrlParams`, `deriveSchemaValidation` and `deriveSitemapHreflang`
in their current order and place. None of them writes `pages`. They write `url_params`,
`structured_data` and `hreflang`, so they cannot block on the chain's row locks.

### When it starts

The chain starts right after the transaction that deletes the crawl's issues and nulls
`rules_run_at`, and before the page-rule pass. The top-of-run `ANALYZE` has already run by
then.

Nothing in the page-rule pass reads a derived column. No page rule reads `click_depth`,
`inlinks_internal`, `outlinks_internal`, `outlinks_external` or `link_score`; the plan pins
this with a test.

### Who waits for it

A rule declares that it reads the chain's output, alongside the existing `needsSpider` and
`needsSitemaps` declarations. Exactly how is left to the builder: a flag, or a list naming
which derived facts it reads.

- **The page rules** never wait.
- **The query rules** run in registry order, but the ones that declare a need run after all
  the others. The run waits for the chain once, just before the first of those.
  - My call: one wait for the whole chain, not one wait per derivation. The deferred rules
    come after about 340 s of other query rules, so the whole chain (about 73 s alone) is
    almost always finished before the first one.
- **The metric phase** starts only after the chain has finished. Several metric rules read
  derived columns, and `site.health` reads every finding.

Findings are recomputed state with no order of their own: the table is deleted and rewritten
each run, and listings sort by their own keys. So moving three query rules to the end of
their phase changes no output. The plan checks that each surface that lists findings orders
them explicitly, and does not rely on insertion order.

### Statistics

The second `ANALYZE` runs after the foreground derivations, as today. It no longer covers
the chain's column writes, because the chain may still be running. Once the run has waited
for the chain, it runs `ANALYZE pages` again before the deferred query rules, so they and
the metric rules plan on current statistics for `click_depth` and the link columns. That is
today's first-run argument, kept: "a plan built on statistics that describe an all-null
column is a slow query and never an error". If `pages` comes out of the foreground list,
that is the builder's call, settled by measurement.

### Failures

- **The chain throws.** Its failure is caught when it happens, so it is never an unhandled
  rejection. It is rethrown at the wait point as `derivation '<name>' threw`, with the cause,
  and buffered findings are flushed first, as today.
  - My call: a chain failure does not interrupt the foreground early. The foreground carries
    on until the wait point, then throws.
  - Interrupting would need cancellation through every rule's SQL. The cost is up to a few
    minutes of wasted work on a run that is failing anyway.
- **The foreground throws while the chain is still running.**
  - The run first waits for the chain to settle, then throws the foreground error.
  - If the chain also failed, both failures are reported, and **the thrown error's first message
    line names both**: the foreground rule and the chain derivation, each with its own first
    message line. That line is what a failed job stores (`src/worker/jobs.ts`) and what an
    agent sees; the API's error log prints only `error.stack`, which carries neither a
    `cause` nor an `AggregateError`'s `.errors`. The original errors are still attached
    (`cause`) for a debugger.
  - `runRules` never settles while the chain is running.
  - Teaching the job row and the API log to walk `cause` is not in this phase: today's
    `derivation 'X' threw` has the same blind spot, and it is recorded as an open item.
- **The chain's own transactions are unchanged.** Each derivation still writes in its own
  transaction with its own temp tables (`cd_frontier`, the link-score rank tables, all
  `on commit drop`). A failed derivation therefore leaves its columns as they were, and
  `rules_run_at` stays null because the run threw.

### The run summary

- `derivedMs` keeps one entry per derivation, background ones included. Each is that
  derivation's own wall time, now measured while other work runs.
- New: `derivedWaitMs`, the milliseconds the run spent blocked at the wait point. It is 0
  when the chain had already finished.
- The `derived` counts are unchanged.
- The order of `derivedMs`'s keys may change. Nothing may depend on it.

### The gate script and CI

`scripts/gate-rules.ts` prints and records the **wait** (`derivedWaitMs`). The wait is the
overlap check: a wait near 0 means the chain finished under cover of the other work. No
second summary field is added for the chain's wall time.

Its phase breakdown changes meaning. "derivations" now covers the foreground derivations
only, and a new line names the wait.

My call on the budgets: `GATE_LINK_DERIVE_MS` (60 s) and `GATE_CLICK_DEPTH_MS` (30 s) stop
being failures and become warnings.

- **Why:** the derivations now share Postgres with the query rules, so their own wall times
  may grow while costing the run nothing.
- **What replaces them:** two hard clauses, the wait (at most 5 s at 50k) and the rules wall
  time (Goal 1).

`gate.json` gains `durationsMs.derivedWait`. `gate.yml`
needs no change beyond what the script writes.

## Gate

1. **Suite and typecheck.** `npm test` and `npx tsc --noEmit` are clean.
2. **Tests that pin the design.** Each is named in the gate doc by test title:
   - The judgement with the chain in the background equals the judgement with it run in the
     foreground: findings, metrics and derived columns, on a fixture crawl.
   - A chain derivation that throws aborts the run, naming the derivation.
   - A foreground rule that throws while the chain is still running: `runRules` does not
     settle until the chain does, and it reports both errors when both failed.
   - Every rule that reads `click_depth`, `inlinks_internal`, `outlinks_internal`,
     `outlinks_external`, `link_score` or `link_score_raw` declares that it does, and no page
     rule reads them.
   - `derivedWaitMs` is present, and 0 when the chain had finished first.
3. **The 50k gate.**
   - Memory: the peak is under the 306.4 MB local bound, and at most 512 MB.
   - Wait: `derivedWaitMs` is at most 5 s.
   - The derivations' own times are recorded beside 29d's.
4. **Faster, on the same crawl, on first judgements.**
   - One 50k crawl is made and kept unjudged in a database of its own. Each timed run judges a
     fresh copy of that database (`create database … template …`), so every run is a first
     judgement on a table with no dead rows. A re-judge costs far less (29d: link derive
     27–28 s), and repeated re-judging bloats `pages`, which would bias the order.
   - Main (`b27996d`) and the branch each judge two copies, alternating, on the same machine
     and under the same heap cap (384).
   - The branch's mean rules wall time is at least 40 s below main's (50 s before the owner's 2026-11-29 ruling).
   - `scripts/gate-rules.ts` does not gate timings on a reused crawl (`isGate` is false), so
     this comparison is its own procedure; the plan builds it.
5. **Identical, on the same crawl.**
   - The derived values match main's (`scripts/gate-derived.ts`'s export and compare,
     depths and counts exact, scores within 1e-9).
   - The findings match as a multiset of (rule, page URL, severity, dedupe key, details).
   - The metric rows match.

## Calls I made (for the owner to check)

1. **Click depth moves into the background chain**, not just the two link derivations. It
   writes `pages`, so it cannot run beside the link derivations. Left in the foreground it
   would keep 18–30 s of waiting that the chain hides.
2. **One wait for the whole chain, before the first rule that needs it**, not one wait per
   derivation.
3. **A chain failure is reported at the wait point**, not by interrupting the foreground.
4. **The 60 s link-derive and 30 s click-depth budgets become warnings.** The hard clauses
   become the wait (≤ 5 s) and the saving against main (≥ 50 s).
5. **The ruleset version stays 0.29.0.** Nothing a reader sees changes.
6. **Phase name 29e.** It is Phase 29 work, and Phase 30 is integrations.
7. **The speed clause is measured on first judgements**, each on a fresh copy of one unjudged
   crawl, because that is where the minute is.
8. **A combined failure names both errors in its first message line.** Making the job row and
   the API log walk `cause` is left as an open item.
9. **No connection-pool change.** A run holds two clients at most, and a short pool only
   queues.

## Left to the builder

- How a rule declares the need, and how the runner orders the deferred query rules.
- How the run holds and settles the chain's promise, and how both errors are combined.
- Whether `pages` stays in the second `ANALYZE`.
- The test seams: a test needs to hold a derivation open until it says so.
- Whether `crawl_overview`'s and the CLI's printing of the summary shows `derivedWaitMs`.

## Owner rulings at the gate (2026-11-29)

The first-judgement comparison (main `b27996d` against the branch, two fresh template copies
each, alternating) measured main at 435.3 s and the branch at 391.1 s: **44.2 s saved**, against
the 50 s in Goal 1. Everything else passed: identical derived values, findings and metrics in
all four runs, `derivedWaitMs` 0, peak 267 MB.

The owner chose to investigate first. Per-rule timelines found two things:

- **The overlap has a cost.** `hreflang.non-indexable-target` and
  `hreflang.missing-return-link` are the first query rules, so they run while the chain rewrites
  `pages`, and they are about 16 s slower than on main. Running the chain with parallel query
  off changed nothing, so this is not CPU from parallel workers. No results-neutral change
  recovered the 50 s.
- **A timing risk the design did not foresee.** In 1 of 3 branch runs, `content.near-duplicate`
  took 255 s instead of 91 s, although it started after the chain had finished. Autovacuum had not
  yet removed the dead row versions `deriveLinkScore` left in `pages`, so the rule's band-index
  bitmap scans visited them. On main, the derivations finish about 2 minutes before that rule
  runs, and none of 5 main runs showed it.

The owner's rulings ("44 s + vacuum"):

1. **The speed bar is 40 s**, not 50 s. Goal 1 and gate clause 4 now say 40 s.
2. **The chain ends with `VACUUM (ANALYZE, PARALLEL 0) pages`**, so the dead row versions are
   removed and the statistics refreshed as soon as the last derivation commits, instead of
   whenever autovacuum gets to it.
   - `PARALLEL 0` is needed because a parallel vacuum needs more shared memory than the dev
     container's 64 MB `/dev/shm` allows. A parallel vacuum there failed with "could not resize
     shared memory segment".
   - It covers the post-wait `ANALYZE pages`, which is therefore dropped.
   - Tested: the vacuum took about 10 s, fully hidden (`derivedWaitMs` 0), and the run stayed at
     392 s with `content.near-duplicate` at 92 s.
   - The cost, as the owner accepted it: one `VACUUM` of the whole `pages` table per rules run.
     It scans only the blocks that changed, but in production that table holds every crawl.
   - **Corrected after the final review (2026-11-29):** the cost above is understated. The heap
     pass is bounded by the visibility map (only blocks with changes), but the index pass scans
     every index of `pages` in full: 20 indexes, including the primary key, on the dev database,
     and in production they cover every crawl. The derived columns are not indexed, yet most of
     the chain's updates cannot be HOT, so index entries are created; Postgres skips the index
     pass only when fewer than about 2% of heap pages have dead items. Concurrent rules runs
     serialize on the lock: a second run's top-of-run `ANALYZE pages, ...` and its own vacuum wait
     for the first run's vacuum. On a small crawl in a large shared `pages` table the foreground
     may be too short to hide the vacuum; the wait then shows in `derivedWaitMs`, and that crawl's
     first judgement can be slower than on main. The gate measured only single-crawl databases
     (template copies), which cannot show any of this; before multi-tenant use, measure
     `vacuumPages` on a `pages` table holding several crawls. The owner re-confirmed the vacuum on this corrected cost on 2026-11-30 ("Keep it").
