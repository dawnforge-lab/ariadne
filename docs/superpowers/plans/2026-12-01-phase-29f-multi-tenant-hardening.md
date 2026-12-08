# Phase 29f — Multi-tenant Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the seven gaps that only show up when many clients share one Ariadne server and one database: silent maintenance skips, pool starvation, an unmeasured vacuum, unreadable errors, a stuck browser, an unbounded schema read, and a false-positive test guard.

**Architecture:** Boot checks refuse a role that cannot maintain the rules' tables. The heartbeat moves to a size-1 liveness pool beside the main pool. API runs are capped per process (503) and per tenant (429), and every process checks at boot that its caps fit its pool. A shared `describeError` keeps causes in job rows; logs use `util.inspect`. The renderer bounds every close and relaunches its browser on a close timeout, capped. `perPageFindings` pages in keyset order under the existing 8 MiB budget. The vacuum is measured on a multi-crawl table, not changed.

**Tech Stack:** Node 22, TypeScript strict ESM, Postgres 16, drizzle-orm / drizzle-kit, `pg`, Playwright Chromium, prom-client, vitest.

**Spec:** `docs/superpowers/specs/2026-12-01-phase-29f-multi-tenant-hardening-design.md` (owner-approved 2026-12-01, "Go ahead"). Base: `worktree-phase-29f` at `3ccfb7c`.

## Global Constraints

- Hard rules 1–10 of `CLAUDE.md` apply. Rule 6: the 50k gate stays under 512 MB, local bound **306.4 MB**. Rule 7: no silent fallbacks. Rule 9: one crawl per host stays.
- No fallbacks anywhere: a bad env value, a failed check or a timed-out close is an error with a sentence, never a default.
- Migrations only through drizzle-kit (`npx drizzle-kit generate`) and `npm run db:migrate`. Never hand-write SQL into `drizzle/`.
- New env vars, each with a default, a parse function that refuses bad input by name (the `parseTenantMaxRunning` form, src/worker/runner.ts:63–72), an entry in `.env.compose.example` and `docs/deploy.md`:
  - `ARIADNE_DB_POOL_MAX` — default **14** (owner, 2026-12-02: measured render peak 4)
  - `ARIADNE_API_MAX_RUNS` — default **3**
  - `ARIADNE_TENANT_MAX_API_RUNS` — default **1**
- Named constants: `POOL_RESERVE = 2`; `RENDER_CLOSE_TIMEOUT_MS = 10_000`; `RENDER_MAX_RELAUNCHES = 3`; `BUSY_RETRY_AFTER_SECONDS = 30`.
- New codes: `SERVER_BUSY` → HTTP **503**, `TENANT_BUSY` → HTTP **429**. Both carry a `Retry-After` header (HTTP) and `retryAfterSeconds` in the `{error, code}` body (both transports).
- Boot refusals read `ariadne <api|worker|mcp>: cannot start — <message>` and exit 1.
- A client never sees an internal cause, nor another tenant's crawl, host or URL. `tenantReason` (src/worker/chain-job.ts:257–270) is unchanged.
- No rule changes its findings. `RULESET_VERSION` stays `0.29.0`.
- Metrics carry no tenant, crawl, host or URL label.
- Gate databases are named `ariadne_gate29f*`. Never connect a gate to the dev database `ariadne`.
- Tests: `npm test`; types: `npx tsc --noEmit`. Both stay clean after every task.
- Commit trailer, every commit:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01LcXJUXzNFJZmzcTSA6omG2
  ```
- After each commit, update the serena `roadmap` memory's 29f line (owner standing rule).
- Worktree guard: no `cd`, `$PWD` or shell variables mixed with node/git/npx; use plain commands with literal paths.

## Review Focus

1. **A rules run that throws while holding an API slot.** The slot must be released, or the server refuses everything with `SERVER_BUSY` forever. Test in Task 6: a run whose rule throws, then a second call that runs.
2. **A dead process's pinned job and the per-tenant count.** A job whose holder is not live must not count toward `ARIADNE_TENANT_MAX_API_RUNS`, or one crash locks a client out until the reaper runs. Test in Task 6.
3. **A close timeout on two render workers at once.** One relaunch, not two, and the second worker's page is recorded too. Test in Task 8 with `renderConcurrency` 2 and both closes hanging.
4. **An error with a cause that is not an `Error`** (a string, `null`, an object) or a self-referencing cause. `describeError` must produce a line, not throw or loop. Tests in Task 2.
5. **A boot check against a missing table** (migrations not run). It must say the table is missing, not report it as maintainable. Test in Task 4.

## Rulings against the spec (owner to see at handoff)

- **One migration** (spec: "I expect none"): `crawls.render_relaunches`, so `render.coverage.relaunches` reads a stored fact, as `render_pass_count` does. Additive, default 0.
- **`Retry-After` on 429 too**, not only on 503; both busy refusals say when to ask again.
- **`page.close()` is bounded too** (renderer.ts:3166), beside the context and browser closes the spec lists: a page that will not close hangs the pass the same way.
- **A browser close that times out during a relaunch fails the pass** (through `render_launch_error`) rather than leaving the old browser behind and carrying on. The final close of a pass that timed out throws after its rows are written.
- **The MCP server gets the G1 check but not the pool-budget check** (spec lists API and worker for the latter).

---

## File Structure

- Create `src/errors.ts`: `messageOf`, `describeError`. The one shared error-text helper.
- Create `src/db/maintenance.ts`: `MAINTAINED_TABLES`, `maintenanceBlockers`, `assertCanMaintain`.
- Create `src/db/pool-budget.ts`: pool env parsers, `POOL_RESERVE`, the measured peak constants, `assertPoolBudget`.
- Create `src/api/run-slots.ts`: the per-process API run cap (`RunSlots`).
- Modify `src/db/client.ts`: pool size option and the liveness pool.
- Modify `src/worker/instance.ts`: heartbeat through the liveness pool, slow-beat warning.
- Modify `src/ops/metrics.ts`: three pool gauges.
- Modify `src/worker/jobs.ts`: per-tenant API cap in `withPinnedJob`; `describeError` in job rows.
- Modify `src/api/errors.ts`, `src/api/http.ts`, `src/api/mcp.ts`, `src/api/service.ts`: busy codes, slots, logs.
- Modify `src/api/serve.ts`, `src/worker/serve.ts`, `src/api/mcp-serve.ts`: boot checks and env.
- Modify `src/rules/run.ts`: statements from `MAINTAINED_TABLES`; `vacuumPages` re-check.
- Modify `src/crawl/render/renderer.ts`, `src/crawl/render/run-render.ts`, `src/db/schema.ts`, `src/rules/metric/render-metrics.ts`: bounded closes, relaunch, `render_relaunches`.
- Modify `src/rules/query/schema-validation.ts`: keyset paging.
- Modify `test/setup/child-reaper.ts`: the guard.
- Create `scripts/gate-29f-multi.ts`: the G3 measurement driver.
- Create `docs/gates/phase-29f.md`.

---

### Task 1: The stray-serve guard counts only a real server (G7)

**Files:**
- Modify: `test/setup/child-reaper.ts:85-123` (`assertNoStrayServe`)
- Test: `test/setup/child-reaper.test.ts`

**Interfaces:**
- Produces: `assertNoStrayServe(procRoot = "/proc")` unchanged in signature; a pid counts only when `<procRoot>/<pid>/exe` resolves to a file whose basename is `node` (or starts with `node`) AND an entry of `<procRoot>/<pid>/cmdline` (NUL-split) ends with `src/worker/serve.ts`, AND its cwd is this checkout (as today).

- [ ] **Step 1: Write the failing test** in `test/setup/child-reaper.test.ts`:

```ts
it("assertNoStrayServe ignores a shell whose -c string merely mentions src/worker/serve.ts", async () => {
  const shell = spawn("bash", ["-c", "sleep 30 # src/worker/serve.ts"], { cwd: process.cwd(), stdio: "ignore" });
  registerTestChild(shell);
  await waitForPid(shell.pid!); // existing helper pattern in this file, or poll /proc/<pid> until present
  try {
    expect(() => assertNoStrayServe()).not.toThrow();
  } finally {
    shell.kill("SIGKILL");
  }
});
```
The existing test at :76 ("throws, naming the pid, while a src/worker/serve.ts process of this checkout is alive") stays and must still pass.

- [ ] **Step 2: Run it and see it fail**
Run: `npx vitest run test/setup/child-reaper.test.ts`
Expected: the new test FAILS with "src/worker/serve.ts still alive after the suite".

- [ ] **Step 3: Implement** the two extra conditions in the `.filter` of `assertNoStrayServe`. `ENOENT` on `exe` or `cmdline` means the pid exited (as for `cwd` today); `EACCES` on `exe` (another user's process) means not ours → not counted. Any other error throws.

- [ ] **Step 4: Run the file again** — Expected: all tests PASS.

- [ ] **Step 5: Commit** — `fix(test): the stray-serve guard counts only a node process running src/worker/serve.ts (29f G7)`

---

### Task 2: `describeError` and the shared `messageOf` (G4, helper)

**Files:**
- Create: `src/errors.ts`
- Test: `test/errors.test.ts`

**Interfaces:**
- Produces:
  - `export function messageOf(error: unknown): string` — `error.message` for an `Error`, else `String(error)`.
  - `export function describeError(error: unknown, opts?: { maxDepth?: number }): string` — default `maxDepth` **5**.

Format, exactly:
- Each link is the first line of that error's message, trimmed (a non-`Error` value: `String(value)`; an empty message: the constructor name, e.g. `TypeError`).
- Links are joined with ` ← ` from outermost to innermost, following `cause`.
- An `AggregateError` link is `<its message> [<member 1>; <member 2>; …]`, where each member is itself described with the remaining depth.
- Past `maxDepth` links the line ends with ` ← …`.
- A cause already seen in this walk ends the line with ` ← (cycle)`.
- The result never contains a newline.

- [ ] **Step 1: Write the failing tests** in `test/errors.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { describeError, messageOf } from "../src/errors.js";

describe("describeError", () => {
  it("walks a three-deep cause chain, outermost first", () => {
    const e = new Error("derivation 'linkScore' threw", {
      cause: new Error("query failed\nat line 2", { cause: new Error("canceling statement due to statement timeout") }),
    });
    expect(describeError(e)).toBe(
      "derivation 'linkScore' threw ← query failed ← canceling statement due to statement timeout",
    );
  });
  it("lists an aggregate's members in brackets", () => {
    const e = new AggregateError([new Error("a", { cause: new Error("a1") }), "b"], "both failed");
    expect(describeError(e)).toBe("both failed [a ← a1; b]");
  });
  it("cuts a cycle and caps depth", () => {
    const a = new Error("a"); const b = new Error("b", { cause: a }); (a as { cause?: unknown }).cause = b;
    expect(describeError(a)).toBe("a ← b ← (cycle)");
    let deep: Error = new Error("e6");
    for (const m of ["e5", "e4", "e3", "e2", "e1"]) deep = new Error(m, { cause: deep });
    expect(describeError(deep, { maxDepth: 3 })).toBe("e1 ← e2 ← e3 ← …");
  });
  it("handles non-Error values and empty messages", () => {
    expect(describeError(null)).toBe("null");
    expect(describeError(new Error("x", { cause: { code: 7 } }))).toBe("x ← [object Object]");
    expect(describeError(new TypeError(""))).toBe("TypeError");
  });
  it("messageOf is the message or String()", () => {
    expect(messageOf(new Error("m"))).toBe("m");
    expect(messageOf(42)).toBe("42");
  });
});
```

- [ ] **Step 2: Run** `npx vitest run test/errors.test.ts` — Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `src/errors.ts` per the format above.
- [ ] **Step 4: Run** again — Expected: PASS.
- [ ] **Step 5: Commit** — `feat(errors): describeError walks cause and aggregate members into one line (29f G4)`

---

### Task 3: Job rows and logs keep causes (G4, wiring)

**Files:**
- Modify: `src/worker/jobs.ts:795` (`withPinnedJob`), and its private `messageOf` (:858)
- Modify: `src/worker/runner.ts:315-322` (`run`), private `messageOf` (:346)
- Modify: `src/worker/chain-job.ts:235`, private `messageOf` (:279); `tenantReason`'s log line (:265-268)
- Modify: `src/worker/crawl-job.ts:351` (the `finishJob` argument only; `crawls.failure_reason` keeps `failureReasonOf`)
- Modify: `src/api/http.ts:1385` (`stackOf`), `src/worker/main.ts:248`
- Modify: the other private `messageOf` copies that feed a job row or a log line: `src/worker/reaper.ts`, `src/worker/reaper-loop.ts`, `src/worker/main.ts`, `src/worker/crawl-job.ts`, `src/schedule/scheduler.ts`, `src/schedule/fire.ts`, `src/crawl/render/render-link.ts`, `src/api/service.ts`, `src/crawl/loop.ts`, `src/schedule/cron.ts`. For each, read its call sites: replace with `import { messageOf } from "../errors.js"` where it feeds a log or a job row; leave it where it only builds a refusal sentence (spec call 8). List the kept ones in the commit message.
- Test: `test/worker/job-error-causes.test.ts`

**Interfaces:**
- Consumes: `describeError`, `messageOf` from `src/errors.ts` (Task 2).
- Produces: every `jobs.error` write goes through `jobError(describeError(error))`. Log lines that today print `error.stack` or `messageOf(error)` for a thrown failure print `inspect(error, { depth: 5 })` (`node:util`), so `[cause]` and `[errors]` show with stacks.

- [ ] **Step 1: Write the failing tests** in `test/worker/job-error-causes.test.ts` (DB test; use the suite's existing DB setup pattern from `test/worker/*.test.ts`):
  - `"a pinned job that fails with a three-deep cause chain stores the whole chain"`: call `withPinnedJob(db, {tenant, crawlId, kind: "rules", instanceId}, () => { throw new Error("outer", { cause: new Error("middle", { cause: new Error("root") }) }) })`, catch, then `expect(jobRow.error).toBe("outer ← middle ← root")`.
  - `"a runner job that fails with an AggregateError stores its members"`: a `JobRunner` whose `execute` throws `new AggregateError([new Error("a"), new Error("b")], "both")`; after settle, `expect(jobRow.error).toBe("both [a; b]")`, and the runner's `log` captured a line containing `[errors]` and `Error: a`.
  - `"the API's 500 log prints the cause chain"`: in `test/api/http.test.ts`'s style, a route handler seam that throws `new Error("outer", { cause: new Error("root") })`; the captured log line contains `[cause]: Error: root`; the response body is still `{error: "internal error", correlationId}` with no `root`.
- [ ] **Step 2: Run** `npx vitest run test/worker/job-error-causes.test.ts test/api/http.test.ts` — Expected: the new tests FAIL (job rows hold `outer` only).
- [ ] **Step 3: Implement** the wiring listed under Files. `stackOf` becomes `inspect(error, { depth: 5 })` (keep the name or rename to `detailOf`; all three http.ts call sites use it).
- [ ] **Step 4: Run** the two files, then `npm test` — Expected: PASS. Existing tests that asserted a job's `error` equals a first line may change only where a cause now follows ` ← `; update those assertions to the full line, never weaken them to `toContain`.
- [ ] **Step 5: Commit** — `feat(worker): job rows and logs keep the error's causes (29f G4)`

---

### Task 4: Refuse to start under a role that cannot maintain the tables (G1)

**Files:**
- Create: `src/db/maintenance.ts`
- Modify: `src/rules/run.ts:194-196` (`vacuumPages`), `:408-411` and `:648` (the ANALYZE statements)
- Modify: `src/api/serve.ts` (boot wrapper + check), `src/worker/serve.ts` (check after `createDb`), `src/api/mcp-serve.ts` (check)
- Test: `test/db/maintenance.test.ts`, `test/rules/maintained-tables.test.ts`, boot cases in `test/worker/serve.test.ts` and a new `test/api/serve-boot.test.ts`

**Interfaces:**
- Produces:
  - `export const MAINTAINED_TABLES = ["pages", "links", "sitemap_urls", "url_params", "hreflang", "issues", "structured_data", "sitemap_hreflang", "render_a11y"] as const;`
  - `export type MaintainedTable = (typeof MAINTAINED_TABLES)[number];`
  - `export async function maintenanceBlockers(db: Db, tables?: readonly MaintainedTable[]): Promise<{ table: string; owner: string | null }[]>` — every table the current role may not VACUUM/ANALYZE; `owner: null` means the table does not exist in `current_schema()`.
  - `export async function assertCanMaintain(db: Db, tables?: readonly MaintainedTable[]): Promise<void>` — throws `Error("role '<current_user>' cannot VACUUM/ANALYZE: pages (owner y), links (missing — run npm run db:migrate)")`.
- The rule, one SQL statement over `pg_class`/`pg_namespace`/`pg_roles`/`pg_database`: allowed when `rolsuper`, or `pg_has_role(current_user, c.relowner, 'USAGE')`, or `pg_has_role(current_user, <datdba of current_database()>, 'USAGE')`.

- [ ] **Step 1: Write the failing tests.**
  - `test/db/maintenance.test.ts`:
    - `"the suite's own role can maintain every table"`: `expect(await maintenanceBlockers(db)).toEqual([])`.
    - `"a role that owns nothing is refused, naming each table and its owner"`: as the suite's superuser, `create role ariadne_test_nomaint_<random> login password '<random>'`, `grant connect on database`, `grant usage on schema public`; open a second `createDb` with that role's URL; `await expect(assertCanMaintain(other)).rejects.toThrow(/role 'ariadne_test_nomaint_\w+' cannot VACUUM\/ANALYZE: pages \(owner \w+\), links/)`. Close the pool and `drop role` in `afterAll` (also `drop owned by` first). The role is this test's own; nothing else is dropped.
    - `"a member of the owner role may maintain"`: `grant <owner> to <test role>` → `maintenanceBlockers(other)` is `[]`.
    - `"a missing table is named as missing"`: `maintenanceBlockers(db, ["pages"])` against a schema search path where `pages` does not exist (`set search_path` on a dedicated client via `options=-c search_path=ariadne_test_empty_<random>` after `create schema`) → `[{ table: "pages", owner: null }]`; drop the schema afterwards.
  - `test/rules/maintained-tables.test.ts`: `"run.ts names only maintained tables in VACUUM/ANALYZE"` — read `src/rules/run.ts` as text, find every `VACUUM`/`ANALYZE` SQL statement, and assert each named table is in `MAINTAINED_TABLES` and that no statement hard-codes the full nine-table list (it must interpolate the constant).
  - Boot: spawn `src/api/serve.ts`, `src/worker/serve.ts` and `src/api/mcp-serve.ts` (`node --import tsx` as the existing serve tests do) with `DATABASE_URL` set to the no-maintain role; expect exit code 1 and stderr matching `/^ariadne (api|worker|mcp): cannot start — role '.+' cannot VACUUM\/ANALYZE: pages/m`, and no `listening` line.
  - `"vacuumPages refuses when the role lost ownership"`: `vacuumPages(otherDb, crawlId)` rejects with the same sentence.
- [ ] **Step 2: Run** `npx vitest run test/db/maintenance.test.ts test/rules/maintained-tables.test.ts test/api/serve-boot.test.ts test/worker/serve.test.ts` — Expected: FAIL (module missing; processes start).
- [ ] **Step 3: Implement.**
  - `src/db/maintenance.ts` as specified.
  - `run.ts`: the top-of-run ANALYZE interpolates `MAINTAINED_TABLES` with `sql.join(MAINTAINED_TABLES.map(t => sql.identifier(t)), sql`, `)`; the :648 statement takes a `const MID_RUN_ANALYZE: readonly MaintainedTable[] = ["url_params", "structured_data", "hreflang"]`; `vacuumPages` calls `assertCanMaintain(db, ["pages"])` before the VACUUM.
  - `api/serve.ts`: wrap the whole boot (heap cap, config, `createDb`, `assertCanMaintain`, `createApiServer`, `instanceId()`, listen) in the worker's form: `catch (error) { console.error(`ariadne api: cannot start — ${messageOf(error)}`); close the db if opened; process.exit(1); }`.
  - `worker/serve.ts`: `await assertCanMaintain(db)` inside the existing `try` before `startWorker`.
  - `mcp-serve.ts`: same wrapper (`ariadne mcp: cannot start — …`, to stderr) and check before `mcp.connect`.
- [ ] **Step 4: Run** the files from Step 2, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** — `feat(db): refuse to start under a role that cannot VACUUM/ANALYZE the rules' tables (29f G1)`

---

### Task 5: Liveness pool, pool size config, pool metrics (G2, part 1)

**Files:**
- Modify: `src/db/client.ts`
- Create: `src/db/pool-budget.ts` (parsers only in this task)
- Modify: `src/worker/instance.ts` (`heartbeat`), `src/worker/runner.ts` (`beatOnce`), `src/api/service.ts` (`startHeartbeat`), `src/worker/main.ts` (:205-211 shutdown beat)
- Modify: `src/ops/metrics.ts`
- Modify: `src/api/serve.ts`, `src/worker/serve.ts`, `src/api/mcp-serve.ts` (read `ARIADNE_DB_POOL_MAX`)
- Test: `test/db/client.test.ts`, `test/worker/heartbeat-pool.test.ts`, `test/db/pool-budget.test.ts`, `test/ops/metrics.test.ts`

**Interfaces:**
- Produces:
  - `export function createDb(databaseUrl: string, opts?: { poolMax?: number }): Db` — main pool `max: opts.poolMax ?? DEFAULT_DB_POOL_MAX`.
  - `Db` gains `$live: NodePgDatabase<typeof schema> & { $pool: pg.Pool }` — a drizzle instance over its own `pg.Pool({ connectionString, max: 1 })`. Lazily connected (a `pg.Pool` opens nothing until used). `closeDb` ends both pools.
  - In `src/db/pool-budget.ts`: `export const DEFAULT_DB_POOL_MAX = 10;` (superseded: 14 (owner, 2026-12-02)) `export function parseDbPoolMax(raw: string | undefined): number` (refusal names `ARIADNE_DB_POOL_MAX`).
  - `heartbeat(db, instanceId, runningJobIds, opts?: { warnAfterMs: number; log: (line: string) => void })` writes through `db.$live`. When a beat takes longer than `warnAfterMs` it logs `heartbeat: instance <id> beat took <n> ms (over <warnAfterMs> ms, half the liveness window)`. Every caller passes `warnAfterMs: timing.deadAfter / 2`.
  - `export function registerPoolMetrics(db: Db, role: InstanceRole): void` in `src/ops/metrics.ts` — gauges `ariadne_db_pool_total`, `ariadne_db_pool_idle`, `ariadne_db_pool_waiting`, label `role` only, read at scrape time (`collect()`) from the main pool's `totalCount`, `idleCount`, `waitingCount`. Called once per process in the three serve entrypoints; a second call for the same role throws.

- [ ] **Step 1: Write the failing tests.**
  - `test/worker/heartbeat-pool.test.ts` — `"the heartbeat advances while the main pool is saturated"`: `createDb(url, { poolMax: 2 })`; `registerInstance`; hold both main clients (`await db.$pool.connect()` ×2, released in `finally`); `await heartbeat(db, id, [])` resolves within `1_000` ms (`Promise.race` with a timer that rejects), and the instance row's `heartbeat_at` moved forward.
  - `"a slow beat is logged"`: `heartbeat(db, id, [], { warnAfterMs: 0, log })` → `log` called once with a line matching `/beat took \d+ ms/`.
  - `test/db/pool-budget.test.ts`: `parseDbPoolMax(undefined) === 10` (superseded: 14 (owner, 2026-12-02)), `parseDbPoolMax("4") === 4`, and `"0"`, `"04"`, `" 4"`, `"4e0"`, `"x"` each throw `/ARIADNE_DB_POOL_MAX must be a positive whole number/`.
  - `test/db/client.test.ts`: `createDb(url, { poolMax: 3 }).$pool.options.max === 3`; `$live.$pool.options.max === 1`; after `closeDb`, both pools report `ended`.
  - `test/ops/metrics.test.ts`: after `registerPoolMetrics(db, "api")` and holding one client, the registry text contains `ariadne_db_pool_total{role="api"} 1` and `ariadne_db_pool_idle{role="api"} 0`.
- [ ] **Step 2: Run** those files — Expected: FAIL.
- [ ] **Step 3: Implement** as specified. Entry points read `parseDbPoolMax(process.env["ARIADNE_DB_POOL_MAX"])` before `createDb` (inside the boot wrapper from Task 4).
- [ ] **Step 4: Run** those files, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** — `feat(db): heartbeats on a dedicated pool; pool size from ARIADNE_DB_POOL_MAX; pool gauges (29f G2)`

---

### Task 6: Per-process and per-tenant caps on API runs (G2, part 2)

**Files:**
- Create: `src/api/run-slots.ts`
- Modify: `src/db/pool-budget.ts` (two parsers)
- Modify: `src/api/errors.ts` (codes; `retryAfterSeconds`)
- Modify: `src/api/http.ts` (`STATUS_FOR`, `Retry-After`, body field)
- Modify: `src/api/mcp.ts` (refusal body field; `crawl_rules` and `crawl_render` descriptions)
- Modify: `src/worker/jobs.ts` (`withPinnedJob`: tenant cap inside the insert)
- Modify: `src/api/service.ts` (`renderCrawl`, `runRulesForCrawl`; `ServiceConfig.maxApiRuns`, `ServiceConfig.maxApiRunsPerTenant`)
- Modify: `src/api/serve.ts`, `src/api/mcp-serve.ts` (read the two env vars)
- Modify: `docs/talos-surface.md`, `docs/deploy.md`, `.env.compose.example`, `README.md` (env table)
- Test: `test/api/run-caps.test.ts`, `test/api/run-slots.test.ts`, `test/db/pool-budget.test.ts`

**Interfaces:**
- Consumes: `ServiceError` (src/api/errors.ts), `liveHolderSql` (jobs.ts:271).
- Produces:
  - `ServiceErrorCode` gains `"SERVER_BUSY" | "TENANT_BUSY"`. `ServiceError` gains an optional third constructor argument `{ retryAfterSeconds?: number }` exposed as `readonly retryAfterSeconds: number | undefined`.
  - `STATUS_FOR.SERVER_BUSY = 503`, `STATUS_FOR.TENANT_BUSY = 429`. When `retryAfterSeconds` is set, HTTP sends header `Retry-After: <n>` and both transports add `retryAfterSeconds: <n>` to `{error, code}`.
  - `export const BUSY_RETRY_AFTER_SECONDS = 30;` (src/api/run-slots.ts)
  - `export class RunSlots { constructor(max: number); tryTake(): (() => void) | null; get inUse(): number; readonly max: number }` — `tryTake` answers a release function (idempotent) or null when full.
  - `src/db/pool-budget.ts`: `DEFAULT_API_MAX_RUNS = 3`, `DEFAULT_TENANT_MAX_API_RUNS = 1`, `parseApiMaxRuns(raw)`, `parseTenantMaxApiRuns(raw)` (refusals name their variables).
  - `withPinnedJob` input gains `maxPerTenant?: number`. When set, under a transaction-scoped advisory lock keyed on the tenant (`pg_advisory_xact_lock(<TENANT_API_RUN_LOCK constant>, hashtext(<tenant>))`), it counts the tenant's running `render`/`rules` jobs with `pinned_to is not null` whose holder is live (`liveHolderSql(deadAfterMs)`); at or over the cap it throws `ServiceError("TENANT_BUSY", …, { retryAfterSeconds: BUSY_RETRY_AFTER_SECONDS })` and writes nothing. The count, the host check (render) and the insert share one transaction.
  - Sentences (exact form; values filled in):
    - `SERVER_BUSY`: `this server is already running <n> judgement or render passes, its limit (ARIADNE_API_MAX_RUNS); nothing was started — ask again in <s> seconds`
    - `TENANT_BUSY`: `this tenant already has <n> judgement or render pass(es) running (crawl <crawlId>: <kind>), its limit (ARIADNE_TENANT_MAX_API_RUNS); nothing was started — ask again when it ends`. The named crawl is the tenant's own.
  - Service order in `renderCrawl` and `runRulesForCrawl`: `assertCrawl` → `slots.tryTake()` (null → `SERVER_BUSY`) → `withPinnedJob({..., maxPerTenant})` → release the slot in `finally`, whatever happened.
  - Inside `withPinnedJob` the tenant count runs AFTER the crawl's own busy check (`insertLive`'s refusal) and, for a render, after `refuseBusyHost`, all in the one transaction (for a rules job, `insertLive` and the count move into a transaction too). So every existing refusal (`CONFLICT`, `HOST_BUSY`, the status refusals) keeps its code. On `TENANT_BUSY` the transaction rolls back and no row stays.
  - Existing tests that run two passes for one tenant at once to test something else (host exclusivity, busy crawls) set `maxApiRunsPerTenant` high enough explicitly. List each changed test in the commit message.

- [ ] **Step 1: Write the failing tests.**
  - `test/api/run-slots.test.ts`: `new RunSlots(1)`: first `tryTake()` gives a function, second gives `null`; after release (called twice), `tryTake()` gives a function again; `new RunSlots(0)` throws.
  - `test/db/pool-budget.test.ts`: defaults 3 and 1; bad inputs refused by name, as in Task 5.
  - `test/api/run-caps.test.ts` (HTTP server via `createApiServer`, a test registry whose one query rule awaits a promise the test resolves; pool 4):
    - `"with the cap at 1, a second crawl_rules gets 503 SERVER_BUSY with Retry-After"`: `maxApiRuns: 1`; two crawls of two tenants; first POST in flight; second POST → status 503, header `retry-after: 30`, body `{code: "SERVER_BUSY", retryAfterSeconds: 30}` and the sentence; no `jobs` row for the second crawl. Release; first finishes 200.
    - `"two runs from one tenant on two crawls give 429 TENANT_BUSY"`: `maxApiRuns: 3`, `maxApiRunsPerTenant: 1`; second → 429, body names the first crawl id; a third call from ANOTHER tenant runs.
    - `"a run that throws releases its slot"` (Review Focus 1): the rule throws; the next call runs (200).
    - `"a dead holder does not count toward the tenant cap"` (Review Focus 2): insert a running pinned `rules` job for the tenant whose instance's `heartbeat_at` is older than `deadAfter`; a call on another crawl of that tenant runs.
    - `"crawl_render is capped the same way"`: one render with the slot held → `SERVER_BUSY`.
    - MCP parity: the same `SERVER_BUSY` refusal through `crawl_rules` is `isError: true` with `{error, code: "SERVER_BUSY", retryAfterSeconds: 30}`.
    - `test/api/surface-unchanged.test.ts` / `transport-parity.test.ts`: update to include the two codes if they enumerate codes.
- [ ] **Step 2: Run** those files — Expected: FAIL.
- [ ] **Step 3: Implement** as specified. `ServiceConfig.maxApiRuns` (default `DEFAULT_API_MAX_RUNS`) and `ServiceConfig.maxApiRunsPerTenant` (default `DEFAULT_TENANT_MAX_API_RUNS`) are validated as positive whole numbers at construction. `api/serve.ts` and `mcp-serve.ts` parse the env vars and pass them. Docs: add both codes, the header, the body field and the env vars to `docs/talos-surface.md`; the two MCP tool descriptions say "refused with SERVER_BUSY (503) when this server is at its run limit, TENANT_BUSY (429) when this tenant is; retryAfterSeconds says when to ask again".
- [ ] **Step 4: Run** those files, then `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** — `feat(api): cap judgement and render runs per process (503 SERVER_BUSY) and per tenant (429 TENANT_BUSY) (29f G2)`

---

### Task 7: Measure peak clients; boot refuses settings that do not fit the pool (G2, part 3)

**Files:**
- Modify: `src/db/pool-budget.ts`
- Modify: `src/api/serve.ts`, `src/worker/serve.ts`
- Test: `test/db/pool-peak.test.ts`, `test/db/pool-budget.test.ts`, boot cases in `test/api/serve-boot.test.ts` and `test/worker/serve.test.ts`

**Interfaces:**
- Produces, in `src/db/pool-budget.ts`:
  - `export const POOL_RESERVE = 2;` — one HTTP read and the reaper.
  - `export const RULES_RUN_PEAK_CLIENTS: number`, `RENDER_RUN_PEAK_CLIENTS: number`, `WORKER_JOB_PEAK_CLIENTS: number` — values from Step 2's measurement (rules expected 2 from code reading).
  - `export function assertPoolBudget(role: "api" | "worker", input: { runs: number; poolMax: number }): void` — API: `runs × max(RULES_RUN_PEAK_CLIENTS, RENDER_RUN_PEAK_CLIENTS) + POOL_RESERVE ≤ poolMax`; worker: `runs × WORKER_JOB_PEAK_CLIENTS + POOL_RESERVE ≤ poolMax`. Refusal: `ARIADNE_API_MAX_RUNS (3) × <peak> clients per run + <reserve> reserved = <need> exceeds ARIADNE_DB_POOL_MAX (<poolMax>)` (worker: `ARIADNE_WORKER_CONCURRENCY`).

- [ ] **Step 1: Write the measuring test** `test/db/pool-peak.test.ts`: a helper samples `db.$pool.totalCount - db.$pool.idleCount` every 5 ms during a run and records the maximum.
  - `"a rules run never holds more than RULES_RUN_PEAK_CLIENTS clients"` — `runRulesLink` over the fixture site crawl (the harness's crawl, as `test/fixtures/harness.test.ts` builds it), pool 10.
  - `"a render pass never holds more than RENDER_RUN_PEAK_CLIENTS"` — `runRenderLink` over the same crawl with `renderConcurrency` at its default.
  - `"a worker job (crawl, then its chained render and rules) never holds more than WORKER_JOB_PEAK_CLIENTS"` — one worker job end to end on the fixture site.
  Before the constants exist, run with temporary `console.log` of the maxima to read the values; do not commit the logging.
- [ ] **Step 2: Run** `npx vitest run test/db/pool-peak.test.ts` and record the three maxima. Pin each constant at the measured maximum. If a maximum varies between three runs, pin the highest seen and say so in the constant's doc comment with the three readings.
- [ ] **Step 3: Write the failing budget tests**: `assertPoolBudget("api", { runs: 3, poolMax: 10 })` passes when `3 × peak + 2 ≤ 10`; `assertPoolBudget("api", { runs: 5, poolMax: 10 })` throws naming `ARIADNE_API_MAX_RUNS (5)` and `ARIADNE_DB_POOL_MAX (10)`; worker likewise with `ARIADNE_WORKER_CONCURRENCY`. Boot: `ARIADNE_API_MAX_RUNS=50` → api exits 1 with `cannot start — ARIADNE_API_MAX_RUNS (50)`; `ARIADNE_WORKER_CONCURRENCY=50` → worker exits 1.
  - If the measured render peak makes the default `3 × peak + 2 > 10`, the defaults do not add up: stop and report to the controller (this is a spec-level conflict; the ruling goes in the ledger, and the owner hears of it at the gate).
- [ ] **Step 4: Implement** and wire `assertPoolBudget` into both boot paths, after parsing and before `createDb`.
- [ ] **Step 5: Run** the files and `npm test` — Expected: PASS.
- [ ] **Step 6: Commit** — `feat(db): pin peak pool clients per run and refuse settings that do not fit the pool (29f G2)`

---

### Task 8: A stuck browser cannot hang the render pass (G5)

**Files:**
- Modify: `src/crawl/render/renderer.ts` (closes at :2706, :3088, :3115, :3161, :3166, :3169; `RenderTestFaults`; `PageRenderer.relaunch`)
- Modify: `src/crawl/render/run-render.ts` (`runWorker` :1091, the pass body :756-830, `RenderPassSummary`)
- Modify: `src/db/schema.ts` (`crawls.renderRelaunches`), new drizzle migration
- Modify: `src/rules/metric/render-metrics.ts` (`render.coverage` value gains `relaunches`), and the copy/catalog entry that lists coverage keys
- Modify: `docs/talos-surface.md` (`render.coverage.relaunches`, `RenderPassSummary.relaunches`)
- Test: `test/crawl/render-close-timeout.test.ts`

**Interfaces:**
- Produces:
  - `export const RENDER_CLOSE_TIMEOUT_MS = 10_000;` `export const RENDER_MAX_RELAUNCHES = 3;` (renderer.ts)
  - `export class RenderCloseTimeoutError extends Error { readonly what: "page" | "context" | "browser" }` — message `close timeout: the browser <what> did not close within <ms> ms`.
  - `RenderTestFaults` gains `hangClose?: (what: "page" | "context" | "browser") => boolean` (true: that close never settles) and `closeTimeoutMs?: number` (overrides `RENDER_CLOSE_TIMEOUT_MS`; superseded at the finish, f5f734f: for a close `hangClose` hung only, a real close keeps the production bound). Test only, never wired to an API field.
  - Every listed close is raced against the timeout. A page or context close timeout inside `render()` makes that render return `failure(url, "close timeout: …", redirectUrl, evidence)` and marks the renderer as needing a relaunch.
  - `PageRenderer.relaunch(): Promise<void>` — single-flight: concurrent callers share one relaunch. It waits until no other render is in flight on the old browser (each is bounded by its deadline and the close bound), closes the old browser (bounded; a timeout here throws `RenderCloseTimeoutError("browser")`), launches a new one with the same options, and KEEPS the host gate's state (politeness, rule 9) and the network fence. Renders that start meanwhile wait for the new browser. It counts relaunches; the `RENDER_MAX_RELAUNCHES + 1`-th throws `RenderRelaunchLimitError` (`the render browser needed more than 3 relaunches after close timeouts`).
  - `PageRenderer.relaunches: number` (read-only).
  - `runWorker`: after writing a `close timeout:` result, calls `renderer.relaunch()` before leasing the next URL.
  - The pass: a `RenderRelaunchLimitError`, a failed relaunch launch, or a browser close timeout during relaunch writes `crawls.render_launch_error` = `the render browser stopped responding to close and could not be relaunched (<n> relaunches)` and rethrows; `render.coverage` then reads `failed`. The final `renderer.close()` timing out throws `RenderCloseTimeoutError("browser")` after the fence closes (the rows already written stand).
  - `crawls.render_relaunches integer not null default 0`, set with `render_pass_count` at the end of a pass that launched. `RenderPassSummary.relaunches: number`. `render.coverage` value: `relaunches` (additive).

- [ ] **Step 1: Write the failing tests** `test/crawl/render-close-timeout.test.ts` (real Chromium against the fixture server, as `test/crawl/renderer.test.ts` does; `closeTimeoutMs: 200`):
  - `"a hanging context close yields a close timeout render error, one relaunch, and a finished pass"`: `hangClose` true for the first `"context"` close only; the pass finishes; exactly one page has `rendered = false` and `render_error` starting `close timeout:`; `summary.relaunches === 1`; `crawls.render_relaunches === 1`; every other selected page rendered.
  - `"a fourth hang fails the pass loudly"`: `hangClose` true for every `"context"` close; the pass rejects with `RenderRelaunchLimitError`; `crawls.render_launch_error` matches `/could not be relaunched \(3 relaunches\)/`; `render.coverage` reads `renderPassEvidence: failed`.
  - `"two workers hanging at once share one relaunch"` (Review Focus 3): `renderConcurrency` 2; `hangClose` returns true for the first two `"context"` closes, and the first hang waits on a barrier until the second close is hanging, so both land before any relaunch. Assert `summary.relaunches === 1` and both pages carry `close timeout:` rows.
  - `"the host gate's spacing survives a relaunch"`: escalate the gate (an existing seam in renderer tests that makes the fixture answer 429), hang one close, and assert the next request after the relaunch is still spaced at the escalated value.
- [ ] **Step 2: Run** `npx vitest run test/crawl/render-close-timeout.test.ts` — Expected: FAIL (hangs are not bounded; give the test a 60 s timeout so it fails rather than hangs).
- [ ] **Step 3: Generate the migration**: add `renderRelaunches: integer("render_relaunches").notNull().default(0)` to `crawls` in `src/db/schema.ts`, then `npx drizzle-kit generate --name render_relaunches` and `npm run db:migrate`.
- [ ] **Step 4: Implement** as specified.
- [ ] **Step 5: Run** the file, `test/crawl/renderer.test.ts`, `test/fixtures/harness.test.ts`, then `npm test` — Expected: PASS. Golden outputs that print `render.coverage` gain `relaunches: 0`; update them.
- [ ] **Step 6: Commit** — `feat(render): bound every browser close and relaunch a stuck browser, at most 3 times a pass (29f G5)`

---

### Task 9: `perPageFindings` reads within a budget (G6)

**Files:**
- Modify: `src/rules/query/schema-validation.ts:289-398` (`perPageFindings`)
- Test: `test/rules/schema-per-page-paging.test.ts`

**Interfaces:**
- Consumes: `SCHEMA_VALIDATION_READ_CHARS` from `src/rules/derive/schema-validation.ts:65` (imported, not copied).
- Produces: `perPageFindings(db, crawlId, caps, spec, readChars = SCHEMA_VALIDATION_READ_CHARS)`, exported for the test as `perPageFindingsForTest` (or the module's existing test-export convention). It reads the selected pages in keyset order on `(p.url, p.id)`, at most `PER_PAGE_BATCH = 500` pages a select, cut to the prefix whose running `octet_length(blocks::text) + octet_length(p.url)` stays under `readChars` (the first page always), the same windowed-sum form as the derive (src/rules/derive/schema-validation.ts:150-165). Selection, grouping and `having` are unchanged. `total_matches` comes from one separate `count(*)` over the same selection. The listing cap stops reading once `caps.listing` findings exist.

- [ ] **Step 1: Write the failing tests** (DB test with seeded `pages` + `structured_data` rows carrying valid 29a-shape verdicts; reuse the fixture builders in `test/rules/schema-validation*.test.ts`):
  - `"findings are byte-identical whatever the read budget"`: a crawl of 30 pages with unresolved references, one page at the per-block id limit (`MAX_BLOCK_ID_CHARS`) and one page whose blocks together exceed 64 KiB; run with `readChars` 8 MiB, 64 KiB and 1; `JSON.stringify` of the three results are equal, for `schema.unresolved-reference` and one other per-page rule.
  - `"a page larger than the budget on its own is still judged"`: with `readChars` 1, the oversized page's finding is present.
  - `"the listing cap and its truncation note are unchanged"`: `caps.listing` 5 gives the same five findings and the same `noteTruncation` total as before paging (compare with the total computed by a direct `count(*)`).
- [ ] **Step 2: Run** the file — Expected: FAIL (no `readChars` parameter).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the file and `npx vitest run test/rules` — Expected: PASS.
- [ ] **Step 5: Commit** — `perf(rules): schema per-page rules page through selected pages within the 8 MiB read budget (29f G6)`

---

### Addendum (2026-12-07): Tasks 11–12, after the first gate attempt

The first Task 10 run stopped on its pool-peak clause (commits a956c52, b92a5f1). At 50k the crawl phase held 14 main-pool clients (the whole default pool, 2 waiting) against the pinned 4: the crawl loop keeps up to `maxConcurrency` (16) handlers in flight, each writing through the main pool. 1k render passes read 8, 6 and 4 against the pinned 4, from holders not yet attributed. The owner chose to **bound it in code** (2026-12-07): find the render's extra holders, then cap how many main-pool clients one run may hold, so the boot budget is true by construction. The pinned values stay (crawl/worker job 4, render = `renderConcurrency` 4, rules 2), so the defaults (pool 14, 3 API runs, worker concurrency 1) still add up. Task 10 then runs again in full.

### Task 11: Attribute and remove the render pass's extra pool clients

**Files:** found by the investigation (expected: `src/crawl/render/run-render.ts`, `src/crawl/render/renderer.ts`, `scripts/gate-rules.ts`'s phase boundaries); test `test/db/pool-peak.test.ts` and/or `test/crawl/render-pool.test.ts`.

- [ ] **Step 1: Attribute.** Use superpowers:systematic-debugging. Tag each main-pool checkout with the run and code site that asked for it (drizzle's lazy `QueryPromise` loses caller stacks, so capture the label where the query is built, e.g. `AsyncLocalStorage` set by each render worker / the pass / the gate's phase, read in a `pool.on("acquire")` / wrapped `connect` hook). Reproduce the 1k render peak above 4 (gate-rules `--pool-peaks` against `ariadne_gate29f_smoke`, or a test). State the root cause with evidence: which code holds which clients at the peak — including whether the "render" phase reading is really render work, or another run's tail (the crawl's async writers, the reaper, the scheduler) attributed to the render phase by the gate's phase boundary.
- [ ] **Step 2: Failing test** that pins the cause: e.g. a render pass whose main pool has exactly `renderConcurrency` clients finishes on a fixture large enough to exhibit the excess (a worker that holds a client while asking for a second stalls or deadlocks there), bounded by a test timeout; or, if the excess was misattribution, a gate/peak test that fails on the wrong attribution.
- [ ] **Step 3: Fix** so a render pass never holds more than `renderConcurrency` main-pool clients and no render worker asks for a second client while holding one; or fix the attribution if that was the cause.
- [ ] **Step 4:** the render peak test on the larger fixture reads ≤ `RENDER_RUN_PEAK_CLIENTS` (4) in three runs; `npx tsc --noEmit`; `npm test`.
- [ ] **Step 5: Commit** — `fix(render): <root cause in plain words> (29f G2)`.

### Task 12: Run lanes — a run holds at most N main-pool clients

**Files:** create `src/db/lanes.ts`; modify the crawl job, render pass and rules run entry points to run on a laned Db; `src/db/pool-budget.ts` (peak constants become the lane counts); `test/db/lanes.test.ts`, `test/db/pool-peak.test.ts`; docs (`docs/deploy.md`, `docs/talos-surface.md`) where the budget is described.

**Interfaces:**
- `export function withLanes(db: Db, lanes: number, label: string): Db` — a `Db` whose main-pool checkouts (plain queries and transactions) are capped at `lanes` at once, FIFO, delegating to `db.$pool`; `$live` is the same heartbeat pool, untouched. Refuses `lanes` that is not a positive integer.
- A query that asks for a second lane while its own async chain already holds one (tracked with `AsyncLocalStorage`) throws `<label>: a query asked for a second database connection while this run's same task already holds one` instead of waiting — a hidden double hold must be a loud error, never a silent deadlock (hard rule 7).
- Lane counts: `CRAWL_DB_LANES = WORKER_JOB_PEAK_CLIENTS = 4`, render `= renderConcurrency` (`RENDER_RUN_PEAK_CLIENTS` 4 at the default), `RULES_DB_LANES = RULES_RUN_PEAK_CLIENTS = 2`. The constants' doc comments say they are now caps by construction, with the measured readings kept as history.
- Verify how drizzle's node-postgres driver treats the object it is given (e.g. `instanceof pg.Pool` checks for transactions); the laned object must make drizzle take a dedicated client for every transaction, never run `BEGIN` on a shared object. If that cannot be done without patching drizzle, report BLOCKED with what you found.

- [ ] **Step 1: Failing tests** (`test/db/lanes.test.ts`): with `lanes` 2, five concurrent `select pg_sleep(0.2)` queries never hold more than 2 main-pool clients (sampled) and all finish; a transaction holds one lane for its whole length; a query on the outer laned Db inside that transaction's callback throws the double-hold sentence; `lanes` 0 / 1.5 refused; `$live` unaffected (a heartbeat completes while all lanes are held).
- [ ] **Step 2: Implement** `withLanes`; wire the crawl job (worker and in-process), the render pass and the rules run to run on their laned Db; fix any double-hold the new error surfaces (each is a real bug — list them in the commit message).
- [ ] **Step 3:** `test/db/pool-peak.test.ts` measures the crawl on a fixture big enough for the window to grow past 4 (or with a lowered `maxConcurrency` floor that still exceeds 4) and asserts ≤ `CRAWL_DB_LANES`; render and rules likewise.
- [ ] **Step 4:** `npx tsc --noEmit`; `npm test`. Commit — `feat(db): run lanes cap each run's main-pool clients, so the boot budget holds by construction (29f G2)`.

Then **Task 10 runs again in full** (clause 3's pool peaks per phase must read ≤ their lanes; record the crawl's wall time against 29e's so any slowdown from the crawl lanes is visible).

### Task 10: Gate — tests, 50k gate, the vacuum measurement, the record

**Files:**
- Create: `scripts/gate-29f-multi.ts`
- Create: `docs/gates/phase-29f.md`
- Modify: `CLAUDE.md` ("Phases 0–29f are shipped")

**Interfaces:**
- Consumes: `scripts/gate-rules.ts` (`--stop-before-rules`, `GATE_PAGES`, `GATE_CRAWL_ID`, its JSON output with `derivedMs.vacuumPages` and `derivedWaitMs`), `scripts/gate-first-judgement.ts`'s template-copy helper.
- Produces: `scripts/gate-29f-multi.ts --db ariadne_gate29f_multi --out <dir> [--max-big 3]`. It refuses a database name not starting with `ariadne_gate29f`. Steps, each writing a JSON line to `<dir>/multi.jsonl`:
  1. create the database and migrate; one 2,000-page crawl with `--stop-before-rules` (the probe);
  2. for k = 1..3: one 50k crawl with `--stop-before-rules`; then `create database ariadne_gate29f_copy_k template ariadne_gate29f_multi`, judge the probe there with `GATE_CRAWL_ID`, record `vacuumPages`, `derivedWaitMs`, rules wall time, `pg_total_relation_size('pages')`, `pg_indexes_size('pages')`, `count(*) from pages`; drop the copy;
  3. one 50k crawl judged on the full table (a template copy);
  4. on another copy, the probe and a 50k crawl judged at once (two `gate-rules.ts` processes), recording each one's wall time, `derivedWaitMs`, `vacuumPages`, and exit status.
  The verdict line applies the spec's rule: probe `derivedWaitMs ≤ 5000` at k = 3 AND both concurrent judgements exit 0.

- [ ] **Step 1:** `npx tsc --noEmit` and `npm test` — record the test count and duration. Expected: clean.
- [ ] **Step 2:** The 50k gate: `DATABASE_URL=postgresql://ariadne:ariadne@localhost:5440/postgres npx tsx scripts/gate-rules.ts` against a fresh `ariadne_gate29f_base`, heap 384 MB (the 29e invocation, `docs/gates/phase-29e.md` §3.1). Expected: peak RSS ≤ 306.4 MB, `derivedWaitMs` ≤ 5000.
- [ ] **Step 3:** Write `scripts/gate-29f-multi.ts`, then run it (about three 50k crawls of the local fixture site, no real site) in the background and wait on its completion notice — never a `pgrep` loop.
- [ ] **Step 4:** Write `docs/gates/phase-29f.md`: the gate's four clauses with evidence; G1–G7 test titles; the 50k numbers; the measurement table (rows at 2k+50k, +100k, +150k: pages rows, table size, index size, `vacuumPages`, probe `derivedWaitMs`, rules wall); the concurrent run; the decision rule's verdict. If the rule misses: the gate STOPS and the record lists the three options for the owner (skip the vacuum for a small share, per-table autovacuum thresholds by migration, partition `pages`) with a first cost estimate for each.
- [ ] **Step 5:** Update `CLAUDE.md` to "Phases 0–29f". Commit — `docs(gates): phase 29f gate — <verdict>`.
- [ ] **Step 6:** Update the serena `roadmap` memory and the auto-memory `phase-27-in-progress.md` with the gate verdict. Do not push; the owner decides push, PR and merge.
