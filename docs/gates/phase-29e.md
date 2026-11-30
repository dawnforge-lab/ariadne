# Phase 29e gate: the link derivations run alongside the rules

Date: 2026-11-29. Spec: `docs/superpowers/specs/2026-11-27-phase-29e-link-derive-alongside-design.md`
("Gate", five clauses, and "Owner rulings at the gate"). Plan:
`docs/superpowers/plans/2026-11-28-phase-29e-link-derive-alongside.md` (Tasks 1–6). Branch
`worktree-phase-29e`, built on `b27996d` (main after PR #36).

Code under test: `b91c796`. All gate runs below used it, except Task 2's A/A baseline (§4.1)
and the first comparison (§4.2), which ran before Task 6 existed. CI then found a re-run
difference in `link_score_raw`, fixed in `9d7bb15`. Clauses 1, 3, 4 and 5 were re-run on that
commit (§1, §3.1, §4.4).

**Verdict: all five clauses pass, on `b91c796` and again on `9d7bb15`.** Clause 4 passes against
the 40 s bar the owner set at the gate (§6). The re-run saved 58.5 s (53.0 s on `b91c796`),
which also clears the original 50 s.

All gate runs used databases made for them on the dev container, each migrated with
`npm run db:migrate` (62 migrations, 0000–0061; this phase adds none):
- `ariadne_gate29e_base` holds the unjudged template crawl;
- `ariadne_gate29e` holds the 50k gate;
- `ariadne_gate29e_smoke` holds Task 4's 2,000-page smoke run.

The comparison script made and dropped its own copies (`ariadne_gate29e_copy_*`), and so did
the investigation (`ariadne_gate29e_inv*`). The gate never connected to the dev database
`ariadne`.

## 1. Clause 1: suite and types

- On `b91c796`, `npm test` passes all 216 files and 5,538 tests with exit 0. `npx tsc --noEmit` is clean.
- On `9d7bb15`, `npm test` passes all 216 files and 5,540 tests with exit 0, and `npx tsc --noEmit` is clean. CI passes too (test and docker).
- After the run, `ps` finds no node process running `src/worker/serve.ts` or `src/api/serve.ts`.

## 2. Clause 2: the design's tests

| Design test | Test |
|---|---|
| Background judgement equals foreground judgement (findings, metrics, derived columns) | `test/rules/run-chain.test.ts` "the judgement with the chain held until the wait equals the judgement on current derived values". It nulls the six columns and holds the chain until the wait, so any undeclared reader would change the result. It first guards that the three deferred rules fire and the link metrics write rows. |
| A chain derivation that throws aborts the run, naming it | "a chain derivation that throws aborts the run, naming it"; "a chain failure surfaces at the wait, after the independent rules' findings are flushed" |
| A foreground throw while the chain runs: no settling before the chain; both errors reported | "a foreground rule that throws while the chain runs does not settle until the chain does"; "a foreground throw and a chain throw are both named in the first message line" |
| Every reader of the six columns declares it; no page rule reads them | `test/rules/link-derivations.test.ts` "exactly the three link rules declare readsLinkDerivations", "no page-rule source and no shared helper reads a link-derived column", "only link-graph.ts and link-hygiene.ts among the query sources read a link-derived column", "defineRule refuses readsLinkDerivations on a page rule and on a metric rule, and any value but true" |
| `derivedWaitMs` present, 0 when the chain finished first | "derivedWaitMs is 0 when the chain finished before the wait"; "derivedMs names all six derivations and the chain's vacuum" |
| The chain's closing vacuum (owner ruling, §6) | "the chain ends with VACUUM (ANALYZE, PARALLEL 0) pages, after the last derivation"; `test/rules/run.test.ts` "analyzes every table the rules read, and vacuums pages once, at the end of the chain" |
| Review Focus | "waits for the chain on a list crawl where no deferred rule runs"; "two concurrent runs over two crawls each equal their solo judgement"; "a crawl with no links judges the same with the chain in the background" |
| Gate tooling | `test/scripts/gate-derive-checks.test.ts`, `test/scripts/gate-first-judgement.test.ts`, `test/scripts/gate-judgement.test.ts` |

## 3. Clause 3: the 50k gate

Run with `ARIADNE_HEAP_MB=384 node --max-old-space-size=384 --import tsx scripts/gate-rules.ts`
on `ariadne_gate29e` (crawl `crawl_a97cd607-56f4-4a08-90db-c08b10458743`): **GATE PASSED**.

| Measure | 29e | Bound | 29d (run 5 / run 6) |
|---|---|---|---|
| Peak RSS, crawl / render / rules | 281.1 / 289.5 / 289.9 MiB | ≤ 306.4 local, ≤ 512 | 292.9 MiB overall |
| `derivedWaitMs` | 0 ms | ≤ 5,000 ms | — |
| Rules wall time | 396.5 s | — | 505.8 / 508.2 s |
| `deriveClickDepth` | 20.2 s (warns above 30 s) | — | 18.4 / 18.8 s |
| `deriveLinkCounts` + `deriveLinkScore` | 66.8 s, a **warning** above 60 s | — | 58.0 / 54.9 s |
| `vacuumPages` | 8.8 s | — | — |

The phase split of the rules run:
- page rules 34.6 s;
- foreground derivations 6.1 s;
- query rules 324.8 s, which include the wait of 0.0 s;
- metric rules 23.2 s.

The chain's own times are longer than 29d's because it now shares Postgres with the page and
query rules. That is why its budgets became warnings (design, call 4). It costs the run
nothing, because the wait is 0.

The rules wall time here is not comparable to §4: this crawl is judged in the same process
that crawled and rendered it.

### 3.1 Re-run on `9d7bb15` (fixed summation order): GATE PASSED

Same command, same database, a new crawl.

| Measure | Result |
|---|---|
| Peak RSS, crawl / render / rules | 277.9 / 277.9 / 273.9 MiB (≤ 306.4 local, ≤ 512) |
| `derivedWaitMs` | 0 ms (≤ 5,000 ms) |
| Rules wall time | 396.0 s |
| `deriveClickDepth` | 18.4 s |
| `deriveLinkCounts` + `deriveLinkScore` | 27.0 + 42.5 = 69.5 s, a **warning** above 60 s (66.8 s on `b91c796`) |
| `vacuumPages` | 10.3 s |

Phase split: page rules 35.0 s, foreground derivations 7.1 s, query rules 315.9 s (the wait
0.0 s), metric rules 29.9 s.

## 4. Clauses 4 and 5: faster and identical, on first judgements

The procedure is `scripts/gate-first-judgement.ts`:
1. `ariadne_gate29e_base` holds one unjudged 50k crawl (`crawl_e12ff01a-d450-4d02-b13b-e7a9ec43344c`), made by `gate-rules.ts --stop-before-rules`.
2. Each timed run judges a fresh `create database … template ariadne_gate29e_base` copy. Runs alternate main and the branch: main, branch, main, branch. Each runs under `--max-old-space-size=384` from its own checkout: main is a detached worktree at `b27996d`.
3. After every run, `gate-derived.ts` exports the six derived columns, and `gate-judgement.ts` exports the findings (as a multiset) and the metric rows. Both are compared against run 1.

### 4.1 A/A baseline (plan Task 2): main re-measured

Here the branch side was a checkout at `0854c38`, which had the tooling only and no runner change.

| | main run 1 | main run 3 | tooling run 2 | tooling run 4 |
|---|---|---|---|---|
| Rules wall | 438.9 s | 434.3 s | 442.3 s | 435.6 s |
| page / derivations / query / metric | 32.1 / 80.9 / 295.5 / 22.5 | 30.4 / 79.2 / 294.1 / 22.7 | 30.4 / 80.1 / 301.2 / 22.7 | 30.3 / 79.2 / 295.3 / 22.9 |
| click depth / link counts / link score | 14.1 / 27.1 / 29.5 | 13.4 / 24.6 / 31.1 | 13.4 / 26.3 / 30.3 | 13.5 / 24.9 / 30.8 |

- **The procedure is sound.** Exports were identical in all four runs, and the two sides differed by 2.3 s (0.5 %), within noise.
- **Main's first-judgement phase split has moved since 29d.** The query rules now take about 295 s, against 344–348 s in the 29d logs. Main's whole run is about 436 s, against 506–508 s.

### 4.2 First comparison, before Task 6 (did not pass)

| | main 1 | branch 2 | main 3 | branch 4 |
|---|---|---|---|---|
| Rules wall | 435.7 s | 391.0 s | 434.9 s | 391.3 s |

- The saving was **44.2 s**, against the 50 s bar then in force. The results were identical and the wait was 0. The owner chose to investigate (§6).

### 4.3 Final comparison, on `b91c796`: passes

| | main 1 | branch 2 | main 3 | branch 4 |
|---|---|---|---|---|
| Rules wall | 439.0 s | 384.4 s | 435.2 s | 383.7 s |
| `derivedWaitMs` | — | 0 | — | 0 |
| derived values / findings and metrics | ref | same / same | same / same | same / same |

- **Clause 4 passes.** Main's mean is 437.1 s and the branch's 384.1 s, so the branch saves **53.0 s**, against a 40 s bar.
- **Clause 5 passes.** Every branch run's derived columns match main's exactly: depths and counts exact, scores within 1e-9. The findings multiset and the metric rows match too.
- **Where the branch spends its time:**
  - page rules 34.1–34.8 s;
  - foreground derivations 5.3–5.8 s;
  - query rules 313.2–313.4 s;
  - `vacuumPages` 8.9–9.5 s, inside the chain;
  - `content.near-duplicate` 90.9–91.0 s.

### 4.4 Re-run on `9d7bb15` (fixed summation order): passes

Same template, crawl and main checkout (`b27996d`; `origin/main` had not moved).

| | main 1 | branch 2 | main 3 | branch 4 |
|---|---|---|---|---|
| Rules wall | 436.6 s | 377.7 s | 436.3 s | 378.4 s |
| `derivedWaitMs` | — | 0 | — | 0 |
| `deriveLinkScore` | 30.9 s | 40.2 s | 30.5 s | 39.8 s |
| derived values / findings and metrics | ref | same / same | same / same | same / same |

- **Clause 4 passes.** Main's mean is 436.5 s and the branch's 378.0 s, so the branch saves **58.5 s** against the 40 s bar.
- **Clause 5 passes.**
  - The tool's verdict: derived columns, the findings multiset and the metric rows all match main.
  - The two branch exports are byte-identical, as are the two main exports.
  - Main and the branch differ only in `link_score_raw`, on all 50,000 rows, by at most 1.3e-14 relative. Main sums in plan order and the branch in key order, so this is expected.
  - Every `link_score` (0–100), depth and count is identical.
- **`deriveLinkScore` is about 9 s slower than main's**, while it overlaps the foreground. The ordered sums cannot use hash aggregation, so each iteration sorts the edges. The wait is still 0.
- The script dropped all four of its copies.

## 5. What changed from the plan

- **The A/A branch side was a detached checkout at `0854c38`**, not the working tree. That let Task 3 proceed while the base crawl was made, and kept the A/A run comparing like with like.
- **Task 4's smoke run used its own `ariadne_gate29e_smoke`.** The plan named `ariadne_gate29e_base`, but that is the template for the timed copies and must not gain a crawl.
- **The plan's Review Focus 1 was wrong.** `links.high-outlinks` is not `needsSpider`, so it runs on a list crawl. The list-crawl test leaves it out of its registry, so that "no deferred rule runs" holds.
- **`skills/ariadne-crawl/SKILL.md` changed.** An identifier guard ties its summary block to `RunSummary`, so it had to.
- **Task 6 was added at the gate** by the owner's rulings (§6).

## 6. Owner rulings this phase

- **2026-11-28, design and plan.** "Yes go ahead", and execution "Go ahead with sub agent".
- **2026-11-29, clause 4 missed (44.2 s against 50 s).** The owner chose "Investigate first".
- **The investigation** used per-rule timelines on fresh copies:
  - **The overlap costs time.** `hreflang.non-indexable-target` and `hreflang.missing-return-link` are the first query rules, so they run while the chain rewrites `pages`. They are about 16 s slower than on main.
  - **It isn't CPU.** Running the chain with parallel query off changed nothing, so the cost doesn't come from parallel workers competing for the 4 cores.
  - **Near-duplicate had a timing risk.** In 1 of 3 branch runs, `content.near-duplicate` took 255 s instead of 91 s. Autovacuum had not yet removed the dead row versions `deriveLinkScore` left in `pages`.
  - **A parallel `VACUUM` fails in the dev container** ("could not resize shared memory segment", because `/dev/shm` is 64 MB). That run failed loudly, naming the step.
- **The owner's ruling: "44 s + vacuum".**
  - The bar is 40 s.
  - The chain ends with `VACUUM (ANALYZE, PARALLEL 0) pages`, which replaces the post-wait `ANALYZE pages`.
  - The cost was accepted as "one vacuum of the whole `pages` table per rules run, which scans only the blocks that changed". **Corrected after the final review (2026-11-29); the owner re-confirmed the vacuum on this corrected cost on 2026-11-30 ("Keep it"):** the heap pass is bounded by the visibility map, but the index pass scans every index of `pages` in full (20 indexes, including the primary key, on the dev database; in production they cover every crawl). The derived columns are not indexed, yet most of the chain's updates cannot be HOT, so index entries are created; Postgres skips the index pass only when fewer than about 2% of heap pages have dead items. Concurrent rules runs serialize on the lock (a second run's top-of-run `ANALYZE pages, ...` and its own vacuum wait for the first run's vacuum). On a small crawl in a large shared `pages` table the foreground may be too short to hide the vacuum, so the wait shows in `derivedWaitMs` and that crawl's first judgement can be slower than on main. The gate measured only single-crawl databases (template copies), which cannot show any of this.

- **2026-11-30, CI failed on PR #37.**
  - **The failure:** `run-chain.test.ts`'s "two concurrent runs" test saw `link_score_raw` differ in its last bits between two runs on a fresh database.
  - **The cause:**
    - It dates from 29c and is not concurrency; it reproduced with the runs sequential.
    - `deriveLinkScore`'s double sums took rows in plan order.
    - A fresh database plans the first run without statistics and the next with them.
  - **Owner's choice:** "Deterministic SQL". Each sum now orders its input by a unique key (`9d7bb15`).
  - **New test:** it derives one graph under five planner settings and requires bit-identical values. It failed before the fix.
  - **Review:** a review of the commit found no issues.
  - **Re-gate:** §1, §3.1, §4.4.

## 7. Ordering audit (design: moving three rules must change no output)

Every read of `issues` in `src/api` that returns rows orders them on stable keys, in SQL or in
code. The one exception predates this phase: `truncationNote` (`src/api/service.ts`, around line
2405) uses `limit 1` with no `order by`. That is harmless while each rule writes at most one
truncation note (§8).

## 8. Open items

- **Errors that carry a `cause`** are summarised only by their first line in the job row (`src/worker/jobs.ts`) and in the API log (`error.stack`). A combined foreground-and-chain failure names both in its first line, as the design requires. Walking `cause` is not done, and the same gap applies to today's `derivation 'X' threw` (design, Failures).
- **The link-derive warning:** 66.8 s at 50k when run alongside. It is a warning by design, and its cost is hidden (the wait is 0).
- **`truncationNote` reads one row with `limit 1` and no `order by`** (§7).
- **Each rules run vacuums `pages`, and the index pass reads all 20 of its indexes in full** (§6). The heap pass is bounded by the visibility map; the index pass is not. Concurrent runs serialize on the vacuum's lock, and a small crawl in a large shared table may not hide it (the wait shows in `derivedWaitMs`). Before multi-tenant use, measure `vacuumPages` on a `pages` table holding several crawls; watch `derivedMs.vacuumPages` and `derivedWaitMs`.
- **M-5, the role must own `pages`.** VACUUM and ANALYZE silently skip a table the connecting role does not own (PG16 issues a WARNING, which node-postgres discards). The vacuum is now the only statistics refresh after the derived-column writes. A startup check is the follow-up.
- **M-6, pool clients.** A rules run now holds up to 2 pool clients (of `max: 10`), so 5 concurrent `crawl_rules` saturate the API pool. Heartbeats share that pool with `deadAfter` 60 s, so a long-starved heartbeat could get a live rules job reaped. A pre-existing risk, made likelier; follow-up.
- **Recommendation, not implemented:** a dead-tuple signal after the vacuum, so its effect is visible.
- **The link score's ordered sums sort the edges on every iteration** (`9d7bb15`). With the default `work_mem` the sort likely spills to disk at 50k. It cost about 9 s here, hidden by the wait of 0. If it ever shows in `derivedWaitMs`, a configurable `work_mem` for that transaction is the lever (reviewer's estimate; not measured with EXPLAIN).
- **Bit-identical within one database, not across collations.** Node numbers follow `order by p.url`, so two servers whose collations sort URLs differently could still differ in the last bits. Same-database re-runs and template copies are unaffected, and the gate compares main and the branch within 1e-9.
- **Gate databases and checkouts to be removed once the PR merges** (owner, 2026-11-30: "Merge and clean"):
  - databases `ariadne_gate29e`, `ariadne_gate29e_base` and `ariadne_gate29e_smoke`;
  - worktrees `<scratchpad>/main-b27996d` and `<scratchpad>/tools-0854c38`.
- **Carried from 29d §8, unchanged:**
  - click-depth time depends on table state;
  - `schema.unresolved-reference` keyset paging;
  - the bound on the render discard path's `context.close()`;
  - no fixture PDF;
  - the stray-serve guard's false positive;
  - `gate-worker.ts`'s own 290.2 MB bound;
  - 29a's greenpeople.co.uk re-crawl and validator.schema.org checks.
