# Phase 29f — hardening before many clients share one server

Date: 2026-12-01. Owner: "Let's do the hardening", then "skip the questions". Every decision
below that the owner did not make is marked **(my call)** and listed under "Calls I made".

Base: `main` at `4d8b0da` (Phase 29e merged). Branch `worktree-phase-29f`.

## Intent

Phases 28 and 29e made Ariadne run many crawls for many clients:
- a tenant key on every row;
- a job queue claimed with `SKIP LOCKED`;
- one crawl per site at a time;
- a per-client cap on running crawls;
- link work running beside the rules.

The gates measured all of this one crawl at a time, on a database holding one crawl. This
phase closes the gaps that only show up when several clients share one server and one
database. In each of them something fails silently, slowly, or in a way nobody can read:

1. **Silent:** VACUUM and ANALYZE skip, with only a discarded WARNING, any table the
   connecting role does not own. Since 29e the closing vacuum is the only statistics refresh
   after the link work rewrites `pages`, so a deploy under the wrong role makes every
   judgement slower with no error anywhere.
2. **Starved:** a judgement requested through the API (`crawl_rules`) runs inside the API
   process and holds up to 2 of that process's 10 database connections. Nothing limits how
   many run at once. The process's heartbeat writes through the same pool, so five
   concurrent judgements can starve the heartbeat until the process is declared dead (60 s)
   and its live jobs are reaped.
3. **Unmeasured:** each judgement ends with `VACUUM (ANALYZE, PARALLEL 0) pages`. Its index
   pass reads all 20 indexes of `pages` in full, whatever the crawl's size. On a table holding
   many crawls, a small crawl's judgement may wait on it, and concurrent judgements queue
   behind each other's vacuum. 29e accepted this cost on single-crawl evidence only.
4. **Unreadable:** job rows keep the first line of an error, and the API log keeps
   `error.stack`. Neither keeps `cause` or `AggregateError.errors`, so a wrapped failure
   reaches the operator as "derivation 'X' threw" with the reason dropped.

Three robustness items from the 29d gate join them. Each is a way one bad page or one stuck
browser hurts a shared server:

5. A browser context whose `close()` never returns hangs the render pass forever: no timeout,
   no relaunch.
6. `schema.unresolved-reference` loads every selected page's full id lists in one result, up to
   50 blocks × 256 KiB each per page, inside the 384 MB heap.
7. The test suite's stray-serve guard fails a green run when the shell that started it
   mentions `src/worker/serve.ts`.

## Goals

**G1. Refuse to start under a role that cannot maintain the tables.**
- **Where:** API (`src/api/serve.ts`), worker (`src/worker/serve.ts`) and MCP server
  (`src/api/mcp-serve.ts`) each check, at boot, before a socket opens or a row is written.
- **What:** that the connecting role may VACUUM and ANALYZE every table `runRules` maintains.
  - Those tables are `pages`, `links`, `sitemap_urls`, `url_params`, `hreflang`, `issues`,
    `structured_data`, `sitemap_hreflang` and `render_a11y` (run.ts:408–411, :648, :195).
  - The list is one exported constant. `run.ts` builds its statements from it, and a test
    fails if a statement names a table outside it.
- **The rule (PG16):** the role is a superuser, or it has inherited membership in the table's
  owner role (`pg_has_role(current_user, relowner, 'USAGE')`), or it has that membership in the
  database owner. PG16 lets a database owner vacuum every non-shared table. PG17's `MAINTAIN`
  privilege does not exist on 16.
- **On failure:** the process exits non-zero with one line naming the role and each table it
  cannot maintain: `ariadne api: cannot start — role 'x' cannot VACUUM/ANALYZE: pages (owner y), …`.
- **The API gets the worker's wrapper.** Today a boot throw in `api/serve.ts` is an uncaught
  exception. It gets the worker's `cannot start — <message>` + `exit(1)` wrapper
  (worker/serve.ts:108–113), so every boot refusal reads the same.
- **Re-checked at run time:** `vacuumPages` makes the same check before it vacuums and throws
  if it fails. An ownership change after boot then fails the run loudly instead of silently
  skipping the vacuum. It costs one catalog query per run.

**G2. A judgement cannot starve the process that runs it.**
- **Liveness gets its own connection.** Each process writes its heartbeat (and the running
  jobs' `heartbeat_at`) through a dedicated pool of size 1, created beside the main pool. No
  amount of work in the main pool can delay a beat.
  - The scheduler already does this for its leader lock (scheduler.ts:269–284), so this follows
    a pattern the codebase already trusts.
  - A beat that takes longer than half of `deadAfter` logs a warning naming the instance and
    the duration.
- **The pool size becomes config.** `ARIADNE_DB_POOL_MAX` (default 10, today's value; superseded: 14 (owner, 2026-12-02)) is
  parsed like `parseTenantMaxRunning` (runner.ts:63–72): a positive integer, or the process
  refuses to start naming the variable.
- **Per-process cap on API runs.** `ARIADNE_API_MAX_RUNS` (default 3) caps the judgements
  (`crawl_rules`) and synchronous render passes (`crawl_render`) one API process runs at once.
  - **(my call)** The cap is counted in process, because it protects this process's pool.
  - When the cap is full, the call is refused at once, before any job row is written:
    **503**, `code: "SERVER_BUSY"`, a `Retry-After` header, and a sentence saying how many runs
    this server is already doing.
- **Per-client cap on API runs.** `ARIADNE_TENANT_MAX_API_RUNS` (default 1) caps the API
  judgements and render passes one client has in flight across every API process.
  - It is counted from the `jobs` table, in the same statement that inserts the pinned job,
    the way the worker counts `ARIADNE_TENANT_MAX_RUNNING`. So one client cannot take every
    slot.
  - When it's full: **429**, `code: "TENANT_BUSY"`, with a sentence naming the crawl the
    client is already judging or rendering.
- **The settings must add up.** Each process checks at boot that its settings fit its pool,
  and refuses to start, naming the three numbers, when they do not:
  - API: `ARIADNE_API_MAX_RUNS` × the peak clients per run + `POOL_RESERVE` ≤ `ARIADNE_DB_POOL_MAX`;
  - worker: `ARIADNE_WORKER_CONCURRENCY` × the peak clients per job + `POOL_RESERVE` ≤ the pool.
  - `POOL_RESERVE` is a named constant, 2: one HTTP read and the reaper.
  - The peak clients per job are measured by the builder (see "What's left to the builder")
    and pinned as named constants, with a test that fails if a run exceeds them.
- **Pool pressure becomes visible.** `/metrics` gains `ariadne_db_pool_total`,
  `ariadne_db_pool_idle` and `ariadne_db_pool_waiting` per process role. As every metric
  today, they carry no tenant, crawl, host or URL label.

**G3. Measure the closing vacuum on a table holding many crawls, then rule.**
- **The measurement** is a gate run, not code. One database (`ariadne_gate29f_multi`) is filled
  with `gate-rules.ts --stop-before-rules` crawls, judged with `GATE_CRAWL_ID`:
  1. one 2,000-page crawl (`GATE_PAGES=2000`), kept unjudged as the probe;
  2. 50k crawls added one at a time, up to three (about 152k `pages` rows).
- **After each 50k crawl:**
  - a template copy of the database judges the 2k probe;
  - it records `vacuumPages`, `derivedWaitMs`, the rules wall time, and the size of `pages`
    and its indexes (`pg_total_relation_size`, `pg_indexes_size`).
  - That gives the vacuum's cost against table size at 50k, 100k and 150k rows.
- **Then:**
  - one 50k crawl judged on the full table;
  - one run of two concurrent judgements on the full table (the 2k probe and a 50k crawl), to
    show how long one waits on the other's vacuum lock.
- **The decision rule, set now so the numbers cannot move it:**
  - **The vacuum stays as it is** if the probe's `derivedWaitMs` stays at or under
    `GATE_DERIVED_WAIT_MS` (5 s) at 150k rows, and the concurrent run finishes without either
    judgement failing.
  - **Otherwise the gate stops for an owner ruling**, with the numbers and these options,
    which I'll cost at that point:
    - skip the closing vacuum when the crawl is a small share of the table, and rely on
      autovacuum;
    - set per-table autovacuum thresholds on `pages` in a migration;
    - partition `pages` by crawl, which is its own phase.
- **(my call)** No vacuum change is designed in advance. Designing one before the numbers
  exist would be guessing.

**G4. Errors keep their causes.**
- **One shared helper**, `describeError(error, { maxDepth: 5 })` in `src/errors.ts`, walks
  `error.cause` and `AggregateError.errors` (cycles cut, depth capped). It returns one line:
  `<headline> ← <cause 1> ← <cause 2>`. An aggregate's members are listed as
  `[<member 1>; <member 2>]`.
- **Job rows:** they store `describeError(...)` passed through the existing `jobError` cap
  (first line, 500 characters). Every place that writes `jobs.error` uses it:
  - `withPinnedJob` (jobs.ts:795);
  - `runner.ts:315–322`;
  - `chain-job.ts:235`;
  - `crawl-job.ts:351` (via `failureReasonOf`).
- **Logs** keep the full detail. The API's 500 log (http.ts:1076–1080, `stackOf`), the API's
  other two `stackOf` sites and the worker ops log (main.ts:248) log
  `util.inspect(error, { depth: 5 })`. Node prints `[cause]` and an `AggregateError`'s
  `[errors]` there, stacks included.
- **What clients see is unchanged.** `tenantReason` (chain-job.ts:257–270) still gives a
  client only a `ServiceError`'s own sentence, or a correlation id. Internal causes never reach
  a client.
- **Duplicates go.** The 13 private `messageOf` copies that feed a job row or a log are
  replaced by imports of `messageOf` / `describeError` from `src/errors.ts`. Copies that only
  build a refusal sentence are left alone **(my call: stay in scope)**.
- **Folding stays.** run.ts:889–894 keeps folding a combined foreground-and-chain failure into
  its first line; it does no harm and keeps the headline readable.

**G5. A stuck browser cannot hang the render pass.**
- **Bounded closes:** every `context.close()` (renderer.ts:2706, :3115, :3160–3162, :3169) and
  the pass's `browser.close()` (:3084–3092) are bounded by a named constant,
  `RENDER_CLOSE_TIMEOUT_MS` (10 s).
- **When a close times out:**
  1. the page being rendered is recorded as failed, the way render failures are recorded
     today: `rendered = false` with a classified `render_error` beginning `close timeout:` (a
     row, not a skipped URL; hard rule 7);
  2. the browser is closed (bounded too) and launched again, once;
  3. the pass carries on.
- **Relaunches are capped:** `RENDER_MAX_RELAUNCHES` (3) per pass. Past that, or if a relaunch
  fails, the pass fails loudly through the existing `render_launch_error` path, naming the
  close timeouts.
- **Evidence:** `render.coverage` gains `relaunches` (additive).

**G6. `schema.unresolved-reference` reads within a budget.**
- **Paging:** `perPageFindings` (schema-validation.ts:289–391) pages through the selected pages
  in keyset order on `(url, page id)`. Each batch is cut by an 8 MiB read budget measured on
  the returned JSON. This is the same character budget 29d gave the schema-validation
  derivation (`SCHEMA_VALIDATION_READ_CHARS`, src/rules/derive/schema-validation.ts:65), shared
  rather than copied.
- **A page bigger than the budget on its own** is read alone and still judged; the budget
  limits batching, it never skips a page.
- **Output is unchanged:** byte-identical findings, proved against a fixture with a page at the
  per-block id limit and one past the budget.

**G7. The stray-serve guard matches only a real server.**
- `assertNoStrayServe` (test/setup/child-reaper.ts:91–123) counts a process only if:
  - its executable (`/proc/<pid>/exe`) is a `node` binary, and
  - one of its own argv entries ends in `src/worker/serve.ts`.
- A shell whose `-c` string merely mentions the path no longer counts.
- The existing test stays (a real `node … src/worker/serve.ts` is caught), and a new one checks
  that `bash -c "… src/worker/serve.ts …"` is not.

## Non-goals

- **Moving `crawl_rules` onto the worker queue** (asynchronous judgement). It is the cleaner
  long-term shape, but it changes the Talos-facing contract from a call that answers into a
  job to poll. G2's caps make the synchronous call safe **(my call)**.
- **Row-level security, per-client tokens, client accounts.** Tenancy stays a key enforced in
  queries (roadmap decision 4, Phase 28).
- **Per-client domain allowlists.** The Phase 28 design lists this as needed before Talos
  onboards many clients. It is a surface and product change, not hardening **(my call; owner
  may want it next)**.
- **Changing the vacuum before G3's numbers exist.**
- **Phase 30 integrations.**
- No rule changes its output. The ruleset stays `0.29.0`.

## Anti-goals: if any of these happen, the phase has failed even if every test passes

- A limit that, when hit, drops work silently instead of refusing it with a code and a sentence.
- A limit hard-coded in source, where it should be read from config with its default named.
- A boot check that warns and carries on.
- A client-facing message that leaks another client's crawl, host or URL, or an internal cause.

## Constraints

- Hard rules 1–10 of CLAUDE.md. Especially:
  - hard rule 6: the 50k gate stays under 512 MB, and the local bound is 306.4 MB;
  - hard rule 7: no silent fallbacks;
  - hard rule 9: one crawl per host stays.
- Migrations only through drizzle-kit and `npm run db:migrate`. **(my call)** I expect none:
  G2's per-client count reads `jobs.tenant_id`, which exists.
- **New env vars:**
  - `ARIADNE_DB_POOL_MAX`;
  - `ARIADNE_API_MAX_RUNS`;
  - `ARIADNE_TENANT_MAX_API_RUNS`.
  - Each has a default, a parse function that refuses bad input by name, and an entry in
    `.env.example` and the deploy docs.
- **Talos surface (additive):**
  - new codes `SERVER_BUSY` (503) and `TENANT_BUSY` (429);
  - the `Retry-After` header;
  - `render.coverage.relaunches`;
  - three metrics;
  - `docs/talos-surface.md` and the MCP descriptions of `crawl_rules` and `crawl_render` say so.
- The gate never connects to the dev database `ariadne`. Gate databases are named
  `ariadne_gate29f*` and kept until the owner says otherwise.

## Gate

1. `npm test` and `npx tsc --noEmit` are clean.
2. Each goal's tests pass, listed by title in the gate record. They include:
   - **G1:** boot refuses under a role made for the test that does not own `pages`.
   - **G2:** with the pool at 4 and the cap at 1, two concurrent `crawl_rules` give one run and
     one `SERVER_BUSY`; two from one client on two crawls give `TENANT_BUSY`.
   - **G2:** with the main pool saturated by held clients, the heartbeat still advances within
     one interval.
   - **G4:** a three-deep cause chain and an aggregate show in the job row and in the log.
   - **G5:** an injected hanging close yields a `close timeout:` render error, one relaunch and a finished pass;
     a fourth hang fails the pass loudly.
   - **G6:** findings are byte-identical across budgets; a page larger than the budget is still
     judged.
   - **G7:** the shell false positive is gone and the real server is still caught.
3. The 50k gate (`gate-rules.ts`, heap 384 MB) passes, with peak RSS ≤ 306.4 MB and
   `derivedWaitMs` ≤ 5 s.
4. The G3 measurement is recorded in `docs/gates/phase-29f.md` with the decision rule's
   verdict. If it misses, the gate stops for an owner ruling.

## What's left to the builder

- **Peak clients:** the peak pool clients per API run (rules: 2, from code reading; render: not
  yet known) and per worker job, measured with the pool's `totalCount` / `waitingCount` under a
  real run. Pin each as a named constant with a test.
- How the injected seams for G2 (held clients) and G5 (a hanging close) are shaped.
- The exact `Retry-After` value (a named constant), and the wording of each refusal and boot
  sentence, within the form above.
- Task order and split.

## Calls I made (owner to check)

1. **Synchronous `crawl_rules` with caps**, not moved onto the worker queue. The queue changes
   the Talos contract.
2. **The status codes:** "server full" is **503 `SERVER_BUSY`** with `Retry-After`, and
   "this client's limit" is **429 `TENANT_BUSY`**. Existing busy refusals are 409, but those
   mean "this crawl is taken", not "come back later".
3. **The defaults:** `ARIADNE_API_MAX_RUNS` 3, `ARIADNE_TENANT_MAX_API_RUNS` 1,
   `ARIADNE_DB_POOL_MAX` 10 (superseded: 14 (owner, 2026-12-02)), `POOL_RESERVE` 2.
4. **The heartbeat** gets a dedicated pool of size 1 per process (one more connection per
   process).
5. **The vacuum:** measured, with a decision rule set now; no change designed in advance.
6. **The MCP server** gets the boot ownership check too, because it runs rules.
7. **Per-client domain allowlists** stay out of this phase.
8. **`messageOf` copies:** only the ones feeding job rows and logs are consolidated.
