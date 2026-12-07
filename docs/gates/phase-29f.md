# Phase 29f gate: hardening before multi-tenant use

Date: 2026-12-07. Spec: `docs/superpowers/specs/2026-12-01-phase-29f-multi-tenant-hardening-design.md`
("Gate", four clauses). Plan: `docs/superpowers/plans/2026-12-01-phase-29f-multi-tenant-hardening.md`
(Tasks 1–10, and the 2026-12-07 addendum, Tasks 11–12). Branch `worktree-phase-29f`, built on
`4d8b0da` (main after PR #37).

Code under test: `26d71f0`. Every run in §1–§4 used it. The final review's fixes came after
the gate and were not re-gated (controller ruling); §10 lists them and what was run on them.

**Verdict: all four clauses pass, on the second attempt.** The first attempt (2026-12-02, on
`b92a5f1`) failed clause 3's pool-peak check (§5). The owner chose to bound each run's pool use in
code (Tasks 11 and 12), and the gate was then run again in full.

All gate runs used databases made for them on the dev container, each migrated with
`npm run db:migrate` (63 migrations, 0000–0062; this phase adds `0062_render_relaunches`):
- `ariadne_gate29f_run2` holds the 50k gate (§3);
- `ariadne_gate29f_multi` holds the G3 measurement's four crawls (§4);
- `ariadne_gate29f_base` holds the first attempt's 50k gate (§5);
- `ariadne_gate29f_smoke` holds the 1,000-page smoke runs of the first attempt and of Tasks 11–12.

The multi-crawl script made and dropped its own copies (`ariadne_gate29f_copy_*`); none is left.
The gate never connected to the dev database `ariadne`; the suite uses it as it always does.

## 1. Clause 1: suite and types — PASS

- `npm test`: **233 files, 5,709 tests passed, exit 0, 883 s**.
- `npx tsc --noEmit`: clean.
- After the run, `ps` finds no node process running `src/worker/serve.ts` or `src/api/serve.ts`.

## 2. Clause 2: the design's tests — present, and green in the §1 run

| Goal | Test |
|---|---|
| G1 | `test/api/serve-boot.test.ts` "%s refuses to start, exit 1, naming the role and the tables" (api, worker, mcp); `test/db/maintenance.test.ts` (5 tests, including "a role that owns nothing is refused, naming each table and its owner"); `test/rules/maintained-tables.test.ts` "refuses when the role lost ownership" |
| G2, run caps | `test/api/run-caps.test.ts` "with the cap at 1, a second crawl_rules gets 503 SERVER_BUSY with Retry-After"; "two runs from one tenant on two crawls give 429 TENANT_BUSY" |
| G2, heartbeat | `test/worker/heartbeat-pool.test.ts` "the heartbeat advances while the main pool is saturated" |
| G2, pool budget | `test/api/serve-boot.test.ts` "api: ARIADNE_API_MAX_RUNS=50 exits 1 naming the variable and the pool", "worker: ARIADNE_WORKER_CONCURRENCY=50 exits 1 naming the variable and the pool" |
| G2, peaks (Task 12) | `test/db/pool-peak.test.ts` "a crawl whose window grows past its lanes never holds more than CRAWL_DB_LANES clients", "a rules run never holds more than RULES_RUN_PEAK_CLIENTS clients", "a render pass never holds more than RENDER_RUN_PEAK_CLIENTS", "a worker job (crawl, then its chained render and rules) never holds more than WORKER_JOB_PEAK_CLIENTS" |
| G2, lanes (Task 12) | `test/db/lanes.test.ts` (15 tests), including "five concurrent queries on two lanes never hold more than two main-pool clients, and all finish", "a query on the outer laned Db inside its own transaction's callback throws the double-hold sentence", "a BEGIN that fails does not keep its lane: the client is destroyed, the lane given back, the error loud" |
| G2, render pool (Task 11) | `test/crawl/render-pool.test.ts` (7 tests), including "never checks out more than renderConcurrency (2) clients over pages of 8 sized images", "a hanging lookup query is cancelled by its statement timeout: the render fails loudly and the client is freed" |
| G4 | `test/errors.test.ts` "walks a three-deep cause chain, outermost first", "lists an aggregate's members in brackets"; `test/worker/job-error-causes.test.ts` "a pinned job that fails with a three-deep cause chain stores the whole chain", "a runner job that fails with an AggregateError stores its members"; `test/api/http.test.ts` "prints the cause chain in the 500 log, and keeps it off the wire"; `test/api/mcp.test.ts` "prints the cause chain in the internal-error log, and keeps it out of the tool result" |
| G5 | `test/crawl/render-close-timeout.test.ts` "a hanging context close yields a close timeout render error, one relaunch, and a finished pass", "a fourth hang fails the pass loudly", and 15 more |
| G6 | `test/rules/schema-per-page-paging.test.ts` "findings are byte-identical whatever the read budget (%s)", "a page larger than the budget on its own is still judged" |
| G7 | `test/setup/child-reaper.test.ts` "assertNoStrayServe ignores a shell whose -c string merely mentions src/worker/serve.ts", and "assertNoStrayServe throws, naming the pid, while a src/worker/serve.ts process of this checkout is alive" |

## 3. Clause 3: the 50k gate — PASS

Run with `GATE_PAGES=50000 ARIADNE_HEAP_MB=384 node --max-old-space-size=384 --import tsx
scripts/gate-rules.ts --pool-peaks` on a fresh `ariadne_gate29f_run2` (crawl
`crawl_0e489758-7a68-44cd-985b-b77a92247764`): **GATE PASSED**, exit 0.

| Measure | 29f | Bound | First attempt (§5) | 29e §3.1 |
|---|---|---|---|---|
| Peak RSS, crawl / render / rules | 278.6 / 278.6 / 274.1 MiB | ≤ 306.4 local, ≤ 512 | 276.3 / 287.8 / 295.7 | 277.9 / 277.9 / 273.9 |
| Peak RSS overall | **278.6 MiB** | ≤ 306.4 local, ≤ 512 | 295.7 | — |
| `derivedWaitMs` | **0 ms** | ≤ 5,000 ms | 0 | 0 |
| Crawl wall | **636.9 s** (78.5 pages/s) | recorded | 600.6 s (83.2 pages/s) | 590.6 s (84.7 pages/s) |
| Render | 9.4 s, 7 rendered, 0 failures | — | 9.8 s | — |
| Rules wall | 387.8 s | recorded | 384.5 s | 396.0 s |
| `deriveClickDepth` | 19.4 s | warns above 30 s | 17.7 s | 18.4 s |
| `deriveLinkCounts` + `deriveLinkScore` | 30.5 + 40.1 = 70.6 s, a **warning** above 60 s | — | 82.6 s | 69.5 s |
| `vacuumPages` | 9.2 s | — | 13.4 s | 10.3 s |
| Findings | 155,249 | — | 155,249 | — |

Phase split of the rules run: page rules 35.2 s, foreground derivations 5.9 s, query rules 315.7 s
(the wait 0.0 s), metric rules 22.9 s.

**Main-pool peaks per phase** (sampled every 5 ms as `totalCount - idleCount`; exact from the
pool's acquire/release events, which cannot miss a peak). Since `fd3439c` (§10) the gate fails
when **either** peak of a phase is over its lane. This run was read under the earlier rule,
which failed on the sampled peak only and warned on the exact one; every reading below is within
its lane, so it passes the stricter rule as well.

| Phase | Sampled | Exact | Waiting | Lane | Verdict |
|---|---|---|---|---|---|
| crawl | 4 | 4 | 0 | `CRAWL_DB_LANES` 4 | ≤ lane |
| render | 4 | 3 | 0 | `RENDER_RUN_PEAK_CLIENTS` 4 (`renderConcurrency`) | ≤ lane |
| rules | 2 | 2 | 0 | `RULES_DB_LANES` 2 | ≤ lane |

The render's sampled 4 against an exact 3 is a client counted while it was still connecting
(`totalCount` includes a client being opened before it is handed out). Both are within the lane.

### 3.1 The crawl's wall time against 29e

The plan asks for this so that any slowdown from the 4 crawl lanes is visible.

- `docs/gates/phase-29e.md` does not record the crawl's wall time; its §3 and §3.1 tables give
  only RSS, wait and rules times. The 29e figures below come from those runs' own gate-rules
  logs, which the 29e gate session wrote to its scratchpad (`29e-gate.log`, `29e-gate2.log`,
  `29e-base.log` and their `.json`, 2026-11-29/30 and 2026-11-28). They are copied unchanged to
  this gate's evidence (`task-10-rerun-evidence/29e-reference/`). They are the recorded runs:
  their RSS, vacuum and rules lines match 29e §3 and §3.1, and the base log's crawl id is the one
  29e §4 names.
  - 29e §3 (`crawl_a97cd607-…`): crawl **591.2 s**, 84.6 pages/s;
  - 29e §3.1 (`crawl_a16884bc-…`): crawl **590.6 s**, 84.7 pages/s;
  - 29e's template base crawl (`--stop-before-rules`, `crawl_e12ff01a-…`): 646.9 s, 77.3 pages/s.
- 29f with lanes: the gate **636.9 s**; the three 50k crawls of §4: 606.6, 638.4 and 644.9 s (into
  a `pages` table already holding 2k, 52k and 102k rows).
- 29f without lanes (first attempt, §5): 600.6 s.

**The measured cost of the crawl lanes: about 6 % slower, consistently.**
- The four 50k crawls with lanes average **631.7 s** (636.9, 606.6, 638.4, 644.9).
- The three gate crawls without lanes average **594.1 s** (600.6, 591.2, 590.6).
- That is **37.6 s, 6.3 % slower**. Every lane run is slower than every one of those three.
- Gate against gate, the crawl is 46 s (7.8 %) slower than 29e's two gate runs, and 36 s (6.0 %)
  slower than this phase's own run without lanes.

The cause is the cap itself: the crawl's window of 16 handlers now queues for 4 main-pool
clients.

One run without lanes was slower than these: 29e's base crawl took 646.9 s. It was a
`--stop-before-rules` crawl, the only one of its kind among the no-lane runs. Counting it, the
no-lane mean is 607.3 s and the cost reads 4.0 %.

At 1k pages Task 12 measured 14.5 s without lanes and 14.7 / 15.0 s with them.

## 4. Clause 4: the G3 multi-crawl measurement — DECISION RULE MET

Run with `DATABASE_URL=…/postgres npx tsx scripts/gate-29f-multi.ts --db ariadne_gate29f_multi`
(defaults: `--max-big 3`, `--big-pages 50000`, so not a smoke run). It took 52 min. Every child
is `gate-rules.ts` under the 384 MB heap cap, with `GATE_PAGES` set explicitly.

Crawls in `ariadne_gate29f_multi`, all made with `--stop-before-rules` and kept unjudged:
- probe, 2,000 pages: `crawl_68c93f00-8fb0-4ac0-a56e-4aaf900b2931` (crawl 28.4 s);
- big 1: `crawl_921841b1-4fd3-4ad4-9e83-d6f41057d662` (crawl 606.6 s);
- big 2: `crawl_93cb5749-c779-4ee3-9448-e7bfc1130db4` (crawl 638.4 s);
- big 3: `crawl_e552ec8f-d2c7-4117-a5f2-401131f5471e` (crawl 644.9 s).

**The probe judged on a template copy after each big crawl:**

| Table holds | `pages` rows | `pages` total size | index size (20 indexes) | `vacuumPages` | probe `derivedWaitMs` | probe rules wall |
|---|---|---|---|---|---|---|
| 2k + 50k | 52,000 | 353.8 MiB | 141.6 MiB | 7.4 s | 0 ms | 22.0 s |
| 2k + 100k | 102,000 | 610.8 MiB | 269.9 MiB | 7.4 s | 0 ms | 21.9 s |
| 2k + 150k | 152,000 | 868.7 MiB | 399.0 MiB | 7.7 s | 0 ms | 21.6 s |

**A big crawl judged on the full table** (152,000 rows; big 3): exit 0, rules wall **502.6 s**,
`derivedWaitMs` 0, `vacuumPagesMs` 8.4 s, 155,249 findings (the same count as the single-crawl
gate), peak RSS 257.8 MiB.

**Two judgements at once on the full table** (the probe and big 3, two processes):

| Judgement | Exit | Wall | Rules | `derivedWaitMs` | `vacuumPages` | Peak RSS |
|---|---|---|---|---|---|---|
| probe (2k) | 0 | 46.0 s | 42.2 s | 0 ms | 11.3 s | 240.7 MiB |
| big 3 (50k) | 0 | 472.7 s | 468.6 s | 0 ms | 11.2 s | 254.3 MiB |

**The decision rule** (spec G3, set before the numbers): the probe's `derivedWaitMs` at 150k rows
is 0 ms (≤ 5,000 ms) and both concurrent judgements exit 0. **The vacuum stays as it is.** The
script's verdict line: "DECISION RULE MET — the vacuum stays as it is".

**What the numbers show:**
- `vacuumPages` barely moves with table size (7.4 → 7.7 s from 52k to 152k rows, 141.6 → 399.0 MiB
  of indexes). The probe's foreground still hides it, so the wait is 0 at every size.
- Run concurrently, each vacuum takes about 11 s (the lock and I/O are shared). The probe's own
  judgement doubles to 42.2 s, still with no wait.
- **Recorded, not gated:** a 50k judgement on the 152k-row table takes 502.6 s against 387.8 s on
  a single-crawl table (§3). Most of it is `content.near-duplicate`, 161.4 s against 84.2 s, and
  query rules overall, 421.0 s against 315.7 s. The findings are unchanged. 29e §6 saw the same
  rule swing from 91 s to 255 s with table state, so this is a known sensitivity, now measured on
  a shared table.

## 5. The first attempt (2026-12-02): BLOCKED on clause 3

Code under test `b92a5f1`, database `ariadne_gate29f_base`, crawl
`crawl_340aa3f4-8ff9-45a9-a5f5-f9abba783d33`. The 50k gate with `--pool-peaks` **exited 1**:

- **The crawl phase held 14 main-pool clients** (the whole default pool, with 2 queries waiting)
  against the pinned `WORKER_JOB_PEAK_CLIENTS` 4. The crawl loop keeps up to `maxConcurrency` (16)
  handlers in flight, each writing through the main pool. The pinned 4 had been measured on an
  8-page crawl whose window never grows.
- **1k smoke render passes read 8, 6 and 4** against the pinned `RENDER_RUN_PEAK_CLIENTS` 4. The
  extra holders could not be attributed then.
- Peak RSS 295.7 MiB and `derivedWaitMs` 0 passed; rules 384.5 s, `vacuumPages` 13.4 s.
- Clause 1 was green (230 files, 5,663 tests). The G3 measurement was not started.

So the boot budget the phase promises (`runs × peak + POOL_RESERVE ≤ ARIADNE_DB_POOL_MAX`) did not
hold for a worker crawl job or for API render runs. pg-pool queues rather than fails, so the
effect was waiting inside a process, not errors.

**What was done (plan addendum, Tasks 11–12):**
- **Task 11** (`97f4505`, `78a03b8`, `d16d73c`). The render's extra clients were its image-size
  lookups: up to 4 per render at once, and a lookup could outlive its render. Now each render runs
  one batched lookup at a time (`= any(...)`, at most 500 URLs), in a transaction with a 5 s
  statement timeout; queued lookups are cancelled at shut, a lookup failing after the shut is
  thrown by the render, and a render looks up at most 2,000 distinct image URLs. 1k render peak:
  exact 4 in three runs.
- **Task 12** (`ae5b3ed`, `26d71f0`). `withLanes(db, lanes, label)` (`src/db/lanes.ts`) caps each
  run's main-pool checkouts, first come first served: crawl `CRAWL_DB_LANES` 4, render
  `renderConcurrency` (refused above `RENDER_RUN_PEAK_CLIENTS` 4), rules `RULES_DB_LANES` 2. A query
  that asks for a second client while its own task holds one throws
  "<label>: a query asked for a second database connection while this run's same task already
  holds one". A failed `BEGIN` gives its lane back loudly. The suite surfaced no double hold. 1k
  smoke crawl peak: 14/14/2 → 4/4/0.

## 6. Owner decisions this phase

- **2026-12-01, design.** "Let's do the hardening"; design approved ("Go ahead").
- **2026-12-02, plan** approved; executed subagent-driven.
- **2026-12-02, `ARIADNE_DB_POOL_MAX` default 14, not 10**, from the measured peaks: rules 2,
  render 4, worker job 4, and 3 API runs × 4 + 2 = 14. The plan and the spec still showed 10;
  both are now annotated "superseded: 14 (owner, 2026-12-02)".
- **2026-12-07, "Bound it in code (Recommended)"**, after the first gate's pool-peak failure (§5):
  find the render's extra connections, then cap each run's pool use so the boot check is true by
  design, and re-run the gate. That led to Tasks 11 and 12.

## 7. Rulings

**The plan's rulings against the spec:**
- One migration, `0062_render_relaunches` (`crawls.render_relaunches`), where the spec expected none.
- `Retry-After` is sent on 429 `TENANT_BUSY` as well as on 503 `SERVER_BUSY`.
- `page.close()` is bounded too, not only the context and browser closes.
- A relaunch whose close of the old browser times out fails the pass; the final close that times out throws after the pass's rows are written.
- The stdio MCP server gets G1's boot check but not the pool budget check.

**The ledger's rulings that change behaviour or numbers** (`progress.md`):
- Every log line for a thrown failure prints `detailOf` (the plan's Interfaces clause wins over its Files list).
- `detailOf` returns a visible marker, never a throw, for a value whose inspect throws.
- Cannot-start lines use `describeError` (one line, cause kept) instead of `messageOf`.
- Each process opens a heartbeat connection beside its main pool (Task 5's ruling: `ARIADNE_DB_POOL_MAX` + 1); `closeDb` raises an `AggregateError` when both pools fail; heartbeat options are required.
- The docs count +2 connections for an API or worker process, not +1: the heartbeat's pool and the scheduler's session. A stdio MCP process opens +1 (final review ruling).
- Pass-running test files set `SUITE_TENANT_API_RUNS=1000`, and a guard test fails a file that runs passes without it.
- A browser whose close times out is killed by PID, read at launch over CDP (`SystemInfo.getProcessInfo`); failing to read the PID is a launch error.
- `render_relaunches` is written with `render_launch_error`; the `crawl_render` answer carries no relaunch count (`render.coverage` does); a launch that fails at relaunch k reports k − 1.
- A render lease-release failure joins the pass and close errors in one aggregate.
- Peak tests assert a lower bound above 0, and the stale "10" pool defaults in source and `.env.compose.example` became 14.
- `perPageFindings` refuses a read budget that is not an integer ≥ 1.
- Final review fix wave: MCP's internal-error, `/metrics`, `/readyz` and shutdown logs use `detailOf`; MCP registers no pool gauges; `describeError` clips each link to 160 characters so a job row keeps the root cause (boot refusals unclipped); no relaunch once a pass has stopped; distinct worker errors become an `AggregateError`; the launch's PID read is bounded at 10 s.
- Pre-gate follow-ups: the API and worker shutdown logs use `detailOf`; the pass's aggregate message is "runRenderPass: <n> render workers failed"; no relaunch on an aborted pass; `renderRelaunches` is reset to 0 at pass start.
- Tasks 11–12 (addendum): each run is laned — crawl 4, render `renderConcurrency`, rules 2 — so the existing pins hold and the defaults still add up.
- Task 11 fix rounds: queued image lookups are cancelled at shut and the running one is bounded by a 5 s statement timeout; queued URLs are coalesced into one lookup; the lookup listener runs in its worker's async context; a render looks up at most 2,000 image URLs, past which an image counts as `noDimensions`.
- Task 12 fix round: a failed `BEGIN` destroys its client and gives its lane back with a loud error; `runRenderPass` refuses a `renderConcurrency` above 4.

## 8. Upgrade note

- **The default pool went from 10 to 14** (`ARIADNE_DB_POOL_MAX`). An API or worker process now
  opens up to `ARIADNE_DB_POOL_MAX` + 2 connections: the main pool, the heartbeat's own connection
  (new in 29f) and the scheduler's session (`docs/deploy.md`). At the defaults that is 16 where it
  was 11, so expect **+5 connections per API or worker process**. A stdio MCP process opens
  `ARIADNE_DB_POOL_MAX` + 1, which is 15 where it was 10. Size Postgres `max_connections` for the sum.
- **The boot budget is now enforced.** An API or worker refuses to start when
  `setting × 4 + 2 > ARIADNE_DB_POOL_MAX`. A worker at `ARIADNE_WORKER_CONCURRENCY` 4 or more, or an
  API at `ARIADNE_API_MAX_RUNS` 4 or more, no longer boots under the default pool: set
  `ARIADNE_DB_POOL_MAX` to at least that setting × 4 + 2 first (concurrency 4 needs 18). The 4 is a
  cap by construction since Task 12 (each run holds at most its lanes), not an estimate.
- **New refusals clients may see:** 503 `SERVER_BUSY` (`ARIADNE_API_MAX_RUNS`, default 3) and 429
  `TENANT_BUSY` (`ARIADNE_TENANT_MAX_API_RUNS`, default 1), each with `Retry-After: 30`.
- **The role must own the maintained tables** (or be a member of their owner's role). The API,
  worker and MCP refuse to start otherwise, naming each table and its owner.
- **Migration `0062`** adds `crawls.render_relaunches`; apply it with `npm run db:migrate`.
- **Crawl throughput** may drop by up to about 8 % at 50k with 4 crawl lanes (§3.1).

The deploy-facing text is in `docs/deploy.md` ("Upgrading to 29f").

## 9. Open items

- **Crawl lanes cost:** §3.1 measures 50k crawls about 6 % slower with the lanes (6.3 % on the
  lane runs' mean, 7.8 % gate against 29e's gate runs), consistently. If it matters, raising
  `CRAWL_DB_LANES` raises the worker budget's per-job figure with it.
- **Shared-table judgement:** a 50k judgement on a 152k-row table took 502.6 s against 387.8 s, mostly
  `content.near-duplicate` (§4). Recorded, not gated.
- **Link derivations** read 70.6 s at 50k, over the 60 s warning (as in 29e).
- Deferred from the ledger:
  - five long cause links can still overflow `jobError`'s 500-character cap (`detailOf` in logs keeps all);
  - a PID that arrives after the read timeout is discarded (documented as "cannot be killed");
  - per-schedule descriptions in `fire.ts` are clipped;
  - image lookups past the 2,000-URL cap are stored as `noDimensions`, the same as "no stored size". Since `8b9bf54` (§10) the render's log says once that the cap was reached, but there is no stored count yet; one could be added at the next schema change;
  - `RenderTraffic.requested`/`served` (29b) hold every requested image URL, uncapped (rule 6 follow-up);
  - code inside a run that reaches the process Db by another handle would take a client outside the lanes (none does today);
  - `LanedPool` relies on drizzle 0.45's `constructor.name.includes("Pool")` test; an upgrade that drops it fails loudly.
- **Gate databases** are kept until the owner says otherwise: `ariadne_gate29f_base`,
  `ariadne_gate29f_smoke`, `ariadne_gate29f_run2`, `ariadne_gate29f_multi`.

## 10. Final-review fixes (after the gate)

The final review of `2992174..b3ae74b` judged the branch "With fixes". The fixes are below. The
controller ruled not to re-run the 50k gate or the multi-crawl script for them: the pass rule only
got stricter, and the re-run's exact peaks (4 / 3 / 2) already sit within the lanes. `npx tsc
--noEmit` and the full `npm test` ran once on `c514d46` plus this record: clean, and 234 files, 5,719 tests passed, exit 0, 873 s.

- `fd3439c`, gate tooling:
  - `gate-rules --pool-peaks` fails when either the sampled or the exact peak is over the lane;
    the exact peak only warned before;
  - with `--stop-before-rules`, the crawl and render peaks are checked before the run returns
    (checked rather than refused);
  - `gate-29f-multi` refuses an `--out` that already holds files.
  - A 1,000-page `--pool-peaks --stop-before-rules` smoke on a scratch database read crawl 4/4/0
    and render 4/4/0 and exited 0. The scratch database was dropped.
- `2530b1d`: a render pass that relaunched and then failed for another reason writes its
  `render_relaunches`. A failure of that write joins the pass's `AggregateError`.
- `8b9bf54`: a render whose image lookups reach the 2,000-URL cap logs one warning. The warning
  names the cap and carries no URL, host or tenant.
- `c514d46`: `WORKER_JOB_PEAK_CLIENTS` is now `Math.max(CRAWL_DB_LANES, RENDER_RUN_PEAK_CLIENTS,
  RULES_DB_LANES)`, so the worker's boot budget follows the lanes. The value is unchanged (4).
- This record: the crawl-lane cost (§3.1), the pool-peak rule (§3), the connection count in the
  upgrade note (§8) and the +2 ruling (§7).

**At the finish** (before the PR), two full-suite runs each failed one test; both were test bugs:
- `4ed9b3e` (owner: "fix the test here"): `loop-resume-staging` looked its crawl up by site URL
  across the shared dev database, and a leftover crawl of 2026-11-24 sat on the same recycled
  port. The site now records the crawls already on its address and the lookup excludes them. The
  same lookup shape remains in `list-mode.test.ts` and `scope-admission.test.ts` (not changed).
- `f5f734f`: the test-only `RenderTestFaults.closeTimeoutMs` (200 ms) shortened real closes too,
  so under a loaded suite a relaunch's real `browser.close()` (202–353 ms) timed out and failed
  the relaunch before the cap. It now bounds only a close `hangClose` hung; production is
  unchanged. Reproduced under CPU load 3/3 before, 3/3 green after; a new test pins it.
- `npx tsc --noEmit` clean; full `npm test` on `f5f734f`: 234 files, 5,720 tests passed, exit 0.
  §9's crawl-lane line was aligned with §3.1 (it still said "within noise").
